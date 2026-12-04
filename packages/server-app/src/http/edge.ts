/**
 * The HTTP edge: one `POST /sync/<kind>` for each protocol message, `POST /pair` and `GET /healthz`.
 *
 * Every answer the machine produced is HTTP 200, a rejection included, and its body says what
 * happened. Any other status comes from the edge and means the machine never saw the request, which
 * a device treats as a lost connection. The edge passes a request with a missing or wrong token on,
 * because only the machine may run Table R, and only then does the rejection carry the epoch.
 */
import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  type DeviceId,
  encodeCapabilitiesResponse,
  encodeResponse,
  isContentHash,
  isWellFormedString,
  REQUEST_KINDS,
  type RequestKind,
  type Response,
  toByteSize,
  type VaultId,
} from "@obsidockd/protocol";
import type { ConnectionId } from "@obsidockd/server-core";
import type { AdminApi } from "../admin/api.js";
import { DATA_HEADERS, PAGE_HEADERS, type WebFiles } from "../admin/web-files.js";
import type { AppConfig } from "../config.js";
import { DEVICE_ROUTE, DeviceApi, type DeviceApiOptions } from "../device-api.js";
import type { Delivered, ServerDriver } from "../driver.js";
import { errorFields, type LogFields, type Logger } from "../log.js";
import type { DeviceNaming } from "../naming.js";
import { SETUP_FIRST } from "../owner-calls.js";
import { newDeviceId, type PairingCodes } from "../pairing.js";
import type { UploadGate } from "../storage.js";
import type { DeviceTokens } from "../tokens.js";
import { BodyLease, REFUSAL_STATUS, readBody } from "./body.js";
import {
  ANONYMOUS_BODY_BUDGET_BYTES,
  ANONYMOUS_IN_FLIGHT,
  ANONYMOUS_IN_FLIGHT_PER_ADDRESS,
  ANONYMOUS_PER_MINUTE,
  ANONYMOUS_SEQUENCED_BODY_BYTES,
  addressKey,
  BODY_BUDGET_BYTES,
  Budget,
  HASHES_PER_REQUEST,
  InFlight,
  ITEMS_PER_REQUEST,
  PAIR_PER_MINUTE,
  PAIR_TOTAL_PER_MINUTE,
  RateLimiter,
  SEQUENCED_BODY_BYTES,
  SEQUENCED_IN_FLIGHT,
  SMALL_BODY_BYTES,
  TRANSFERS_IN_FLIGHT,
  TRANSFERS_TOTAL,
  transferBodyBytes,
} from "./limits.js";
import {
  bearerToken,
  hostName,
  isForeignName,
  isListed,
  type Origin,
  originOf,
  plainAddress,
} from "./origin.js";
import { refuse, reply } from "./reply.js";

/** Longer than the device's reply timer, so only an input the machine never answers reaches it. */
export const ANSWER_TIMEOUT_MS = 120_000;

const API = "/api/admin/";
const SETUP_FIRST_WORDS =
  "Set up the server first: open its address in a browser. Your changes are kept on this device and are sent after that.";

const TRANSFERS: ReadonlySet<string> = new Set([
  "upload-status",
  "upload-chunk",
  "download",
  "capabilities",
]);

type Answer =
  | { readonly kind: "machine"; readonly body: unknown; readonly log: LogFields }
  | { readonly kind: "edge"; readonly status: number; readonly error: string };

interface Exchange {
  settle(answer: Answer): void;
}

export interface EdgeOptions {
  readonly config: AppConfig;
  readonly chunkSize: number;
  readonly driver: () => ServerDriver;
  readonly tokens: DeviceTokens;
  readonly codes: PairingCodes;
  /** Gives a new device a name no other one in use has. Without it, a device keeps the asked one. */
  readonly naming?: DeviceNaming;
  readonly uploads: UploadGate | null;
  readonly onUploadRefused: (device: DeviceId, vault: VaultId, reason: string) => void;
  /** The admin page and its API, or null when this server has none. */
  readonly admin: {
    readonly api: AdminApi | null;
    /** Why there is no API, when there should be one. */
    readonly problem: string | null;
    readonly web: WebFiles | null;
  } | null;
  /** No device may join or sync before there is an admin. */
  readonly waitsForAdmin: () => boolean;
  /** What a device may read of its vault beside the protocol, or null for none. */
  readonly device?: Pick<DeviceApiOptions, "journal" | "records" | "devicesSuspended"> | null;
  readonly log: Logger;
  readonly nowMs?: () => number;
  readonly answerTimeoutMs?: number;
}

/** What a log may say about an answer: its kind, its codes and its counts. */
function answerFields(response: Response): LogFields {
  if (response.kind === "rejection") return { result: response.code };
  if (response.kind !== "push-result" && response.kind !== "offer-result") {
    return { result: response.kind };
  }
  const outcomes: Record<string, number> = {};
  for (const { outcome } of response.results) outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
  return { result: response.kind, outcomes };
}

const longerThan = (value: unknown, limit: number): boolean =>
  Array.isArray(value) && value.length > limit;

/**
 * More than a device may send at once (FR-021), or so much that the write lane would work on it for
 * a long time while everybody else waits.
 */
function carriesTooMuch(body: Record<string, unknown>): boolean {
  return (
    longerThan(body.operations, ITEMS_PER_REQUEST) ||
    longerThan(body.offers, ITEMS_PER_REQUEST) ||
    // Each content belongs to an operation of the same push.
    longerThan(body.contents, ITEMS_PER_REQUEST) ||
    // The further contents of a download.
    longerThan(body.more, ITEMS_PER_REQUEST) ||
    longerThan(body.hashes, HASHES_PER_REQUEST)
  );
}

/** Whether an operation names one file twice among the files it moves. No device does. */
function repeatsMembers(body: Record<string, unknown>): boolean {
  if (!Array.isArray(body.operations)) return false;
  return body.operations.some((operation: unknown) => {
    const { members } = (operation ?? {}) as { readonly members?: unknown };
    if (!Array.isArray(members)) return false;
    const files = members.map((member: unknown) => (member as { file?: unknown } | null)?.file);
    return new Set(files).size !== files.length;
  });
}

const isSize = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) >= 0;

/** A short line a device states about itself. */
function isLabel(value: unknown, max: number): value is string {
  if (typeof value !== "string" || value.trim() === "" || value.length > max) return false;
  return isWellFormedString(value) && !/\p{C}/u.test(value);
}

export class HttpEdge {
  readonly #options: EdgeOptions;
  readonly #exchanges = new Map<ConnectionId, Exchange>();
  readonly #sequenced = new InFlight();
  readonly #transfers = new InFlight();
  readonly #anonymousInFlight = new Budget(ANONYMOUS_IN_FLIGHT);
  readonly #anonymousAddresses = new InFlight();
  readonly #transfersTotal = new Budget(TRANSFERS_TOTAL);
  readonly #bodies = new Budget(BODY_BUDGET_BYTES);
  readonly #anonymousBodies = new Budget(ANONYMOUS_BODY_BUDGET_BYTES);
  /** Requests with no valid token, for each address. The live socket shares it. */
  readonly anonymous: RateLimiter;
  readonly #pairing: RateLimiter;
  readonly #pairingTotal: RateLimiter;
  readonly #device: DeviceApi | null;
  #nextConnection = 1;
  #closing = false;

  constructor(options: EdgeOptions) {
    this.#options = options;
    const now = options.nowMs ?? Date.now;
    this.anonymous = new RateLimiter(ANONYMOUS_PER_MINUTE, now);
    this.#pairing = new RateLimiter(PAIR_PER_MINUTE, now);
    this.#pairingTotal = new RateLimiter(PAIR_TOTAL_PER_MINUTE, now);
    const device = options.device ?? null;
    this.#device =
      device === null
        ? null
        : new DeviceApi({
            ...device,
            tokens: options.tokens,
            driver: options.driver,
            waitsForAdmin: options.waitsForAdmin,
            anonymous: this.anonymous,
            nowMs: now,
          });
  }

  /** From now on the edge takes nothing new. */
  beginClose(): void {
    this.#closing = true;
  }

  /** Ends every exchange that still waits for the machine. */
  endExchanges(): void {
    for (const exchange of [...this.#exchanges.values()]) {
      exchange.settle({ kind: "edge", status: 503, error: "stopping" });
    }
  }

  openExchanges(): number {
    return this.#exchanges.size;
  }

  originOf(request: IncomingMessage): Origin {
    return originOf(
      request.socket.remoteAddress,
      request.headers,
      this.#options.config.trustedProxies,
    );
  }

  /** The refusal every route but the health check shares, or null. */
  gate(request: IncomingMessage, origin: Origin): { status: number; error: string } | null {
    const { allowedHosts, allowPlainHttp } = this.#options.config;
    if (this.#closing) return { status: 503, error: "stopping" };
    if (allowedHosts.length > 0 && !allowedHosts.includes(hostName(request.headers.host))) {
      return { status: 421, error: "unknown-host" };
    }
    if (!origin.secure && !allowPlainHttp) return { status: 403, error: "https-required" };
    return null;
  }

  /** The same for a device's routes, which wait for the first start. */
  syncGate(
    request: IncomingMessage,
    origin: Origin,
  ): { status: number; error: string; message?: string } | null {
    const gated = this.gate(request, origin);
    if (gated !== null || !this.#options.waitsForAdmin()) return gated;
    return { status: 503, error: SETUP_FIRST, message: SETUP_FIRST_WORDS };
  }

  /** The driver's `send`: hands the answer to the request that waits on the connection. */
  deliver(message: Exclude<Delivered, { to: "live-update" }>): void {
    const exchange = this.#exchanges.get(message.connection);
    if (exchange === undefined) return;
    try {
      if (message.to === "capabilities") {
        const body = encodeCapabilitiesResponse(message.capabilities);
        exchange.settle({ kind: "machine", body, log: { result: "capabilities" } });
        return;
      }
      const body = encodeResponse(message.response);
      exchange.settle({ kind: "machine", body, log: answerFields(message.response) });
    } catch (cause) {
      // Nothing of the machine's state is in doubt: only this answer cannot be put on the wire.
      this.#options.log.error("answer-not-encodable", errorFields(cause));
      exchange.settle({ kind: "edge", status: 500, error: "internal" });
    }
  }

  async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const started = performance.now();
    const id = randomBytes(6).toString("hex");
    const note = (route: string, fields: LogFields): void => {
      const ms = Math.round(performance.now() - started);
      this.#options.log.info("request", { request: id, route, ...fields, ms });
    };
    const url = request.url ?? "";
    if (url === "/healthz") return this.#health(request, response);
    if (await this.#admin(request, response, url)) return;
    if (url.startsWith(DEVICE_ROUTE)) {
      const origin = this.originOf(request);
      const gated = this.gate(request, origin);
      if (gated !== null) {
        note("device", { status: gated.status, result: gated.error });
        return refuse(request, response, gated.status, gated.error);
      }
      if (this.#device === null) {
        note("device", { status: 404, result: "no-such-route" });
        return refuse(request, response, 404, "no-such-route");
      }
      return this.#device.handle(request, response, url, origin, note);
    }

    const route = url === "/pair" ? "pair" : this.#syncKind(url);
    const turnDown = async (status: number, error: string, fields: LogFields = {}) => {
      note(route ?? "unknown", { status, result: error, ...fields });
      const allow: Record<string, string> = status === 405 ? { allow: "POST" } : {};
      await refuse(request, response, status, error, allow);
    };
    if (route === null) return turnDown(404, "no-such-route");
    if (request.method !== "POST") return turnDown(405, "method-not-allowed");
    const origin = this.originOf(request);
    const gated = this.syncGate(request, origin);
    if (gated?.message !== undefined) {
      // A device takes it for a lost connection: it keeps every change, and asks again later.
      note(route, { status: gated.status, result: gated.error });
      const { error, message } = gated;
      const headers = { "retry-after": "60" };
      return reply(request, response, gated.status, { error, message }, { headers });
    }
    if (gated !== null) return turnDown(gated.status, gated.error);
    if (route === "pair") return this.#pair(request, response, origin, note, turnDown);
    return this.#sync(route, request, response, origin, note, turnDown);
  }

  /** True when the request was for the admin page, and is answered. */
  async #admin(request: IncomingMessage, response: ServerResponse, url: string): Promise<boolean> {
    const { admin, config } = this.#options;
    if (admin === null) return false;
    const origin = this.originOf(request);
    const viaProxy = isListed(
      config.trustedProxies,
      plainAddress(request.socket.remoteAddress ?? ""),
    );
    if (url.startsWith(API)) {
      // The API itself says what it answers over plain HTTP, which is less than anything else.
      const gated = this.gate(request, { ...origin, secure: true });
      if (gated !== null) await refuse(request, response, gated.status, gated.error);
      else if (admin.api === null) {
        await refuse(request, response, 503, admin.problem ?? "internal", DATA_HEADERS);
      } else {
        await admin.api.handle(request, response, url.slice(API.length), origin, viaProxy);
      }
      return true;
    }
    const { web } = admin;
    if (web === null || (request.method !== "GET" && request.method !== "HEAD")) return false;
    const name = url.split("?", 1)[0]?.slice(1) ?? "";
    if (!web.has(name)) {
      if (config.basePath === "/" || `${url}/` !== config.basePath) return false;
      // Every address in the page is relative, so it needs the slash.
      response.writeHead(308, { ...PAGE_HEADERS, location: config.basePath, "content-length": 0 });
      response.end();
      return true;
    }
    const gated = this.gate(request, origin);
    if (gated?.error === "https-required" && config.publicUrl?.startsWith("https:") === true) {
      response.writeHead(308, {
        ...PAGE_HEADERS,
        location: config.publicUrl,
        "cache-control": "no-store",
        "content-length": 0,
      });
      response.end();
      return true;
    }
    if (gated !== null) {
      await refuse(request, response, gated.status, gated.error);
      return true;
    }
    const local = !viaProxy && origin.secure;
    if (local && isForeignName(hostName(request.headers.host), config)) {
      await refuse(request, response, 421, "unknown-host");
      return true;
    }
    const set = admin.api?.defaultSet() ?? null;
    web.serve(request, response, name, set, viaProxy && origin.secure);
    return true;
  }

  #syncKind(url: string): RequestKind | null {
    const kind = /^\/sync\/([a-z-]{1,32})$/.exec(url)?.[1];
    return REQUEST_KINDS.find((known) => known === kind) ?? null;
  }

  async #health(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return refuse(request, response, 405, "method-not-allowed", { allow: "GET, HEAD" });
    }
    const up = !this.#closing && !this.#options.driver().crashedOrStopped();
    return reply(request, response, up ? 200 : 503, { status: up ? "ok" : "stopping" });
  }

  // Sync.

  async #sync(
    kind: RequestKind,
    request: IncomingMessage,
    response: ServerResponse,
    origin: Origin,
    note: (route: string, fields: LogFields) => void,
    turnDown: (status: number, error: string, fields?: LogFields) => Promise<void>,
  ): Promise<void> {
    if ((request.headersDistinct.authorization ?? []).length > 1) {
      return turnDown(400, "repeated-header");
    }
    const token = bearerToken(request.headers.authorization);
    const known = this.#options.tokens.identify(token);
    if (known === null && !this.anonymous.take(addressKey(origin.address))) {
      return turnDown(429, "rate-limited");
    }
    const device = known?.device ?? null;
    const about: LogFields = known === null ? {} : { vault: known.vault, device: known.device };
    const release = this.#takeSlot(kind, device, addressKey(origin.address));
    if (release === null) return turnDown(429, "too-many-in-flight", about);
    const lease = this.#lease(device !== null);
    try {
      const limit = TRANSFERS.has(kind)
        ? transferBodyBytes(this.#options.chunkSize)
        : device === null
          ? ANONYMOUS_SEQUENCED_BODY_BYTES
          : SEQUENCED_BODY_BYTES;
      const body = await readBody(
        request,
        kind === "capabilities" ? SMALL_BODY_BYTES : limit,
        lease,
        () => continueIfAsked(request, response),
      );
      if (!body.ok) return await turnDown(REFUSAL_STATUS[body.refusal], body.refusal, about);
      if (body.value.kind !== kind) return await turnDown(400, "kind-differs", about);
      if (carriesTooMuch(body.value)) return await turnDown(413, "too-large", about);
      if (repeatsMembers(body.value)) return await turnDown(400, "malformed", about);
      if (kind === "push" && known !== null) this.#guardInlineContent(known, body.value);
      const refusal = known === null ? null : this.#uploadRefusal(kind, known, body.value);
      if (refusal !== null && known !== null) {
        this.#options.onUploadRefused(known.device, known.vault, refusal);
        return await turnDown(507, "server-full", about);
      }
      const answer = await this.#ask(kind, token, body.value, response);
      if (answer === null) {
        note(kind, { result: "client-gone", ...about });
        return;
      }
      if (answer.kind === "edge") return await turnDown(answer.status, answer.error, about);
      note(kind, { status: 200, ...answer.log, ...about });
      await reply(request, response, 200, answer.body, { compress: true });
      // Until the client has taken the answer, it counts against its device.
      await written(response);
    } finally {
      lease.release();
      release();
    }
  }

  /**
   * Why an upload cannot go on now, or null. The core has no answer for it, and a device takes any
   * answer but the core's as a lost connection: it keeps the edit and asks again later.
   */
  #uploadRefusal(
    kind: RequestKind,
    known: { readonly device: DeviceId; readonly vault: VaultId },
    body: Record<string, unknown>,
  ): string | null {
    const { uploads, driver } = this.#options;
    const epoch = driver().epoch();
    if (uploads === null || epoch === null) return null;
    if (kind === "upload-chunk") {
      return uploads.chunk(typeof body.bytes === "string" ? body.bytes.length : 0);
    }
    const { hash, size, chunkSize } = body;
    // What does not read as an upload is the core's to refuse.
    if (kind !== "upload-status" || !isContentHash(hash)) return null;
    if (!isSize(size) || !isSize(chunkSize) || chunkSize < 1) return null;
    return uploads.open({
      vault: known.vault,
      device: known.device,
      epoch,
      hash,
      size: toByteSize(size),
      chunkSize: toByteSize(chunkSize),
    });
  }

  /**
   * The disk guard for content inside a push. Where an upload of these bytes would be refused now,
   * the push goes on without its contents: its operations are answered `content-missing`, and the
   * upload the device then begins is refused, and the owner told, exactly as before.
   */
  #guardInlineContent(
    known: { readonly device: DeviceId; readonly vault: VaultId },
    body: Record<string, unknown>,
  ): void {
    const { uploads } = this.#options;
    const { contents } = body;
    if (uploads === null || !Array.isArray(contents) || contents.length === 0) return;
    let bytes = 0;
    for (const content of contents) {
      const text = (content as { readonly bytes?: unknown } | null)?.bytes;
      if (typeof text === "string") bytes += text.length;
    }
    // As for an upload: the content is on the disk twice for a moment.
    const refusal = uploads.chunk(bytes * 2);
    if (refusal === null) return;
    delete body.contents;
    this.#options.log.warn("inline-content-refused", { vault: known.vault, device: known.device });
  }

  #lease(known: boolean): BodyLease {
    return new BodyLease(known ? [this.#bodies] : [this.#bodies, this.#anonymousBodies]);
  }

  /** One sequenced request and four transfers for each device, and a few for callers unknown. */
  #takeSlot(kind: RequestKind, device: DeviceId | null, address: string): (() => void) | null {
    const transfer = TRANSFERS.has(kind);
    if (transfer && !this.#transfersTotal.take(1)) return null;
    const table = transfer ? this.#transfers : this.#sequenced;
    const taken =
      device === null
        ? this.#takeAnonymous(address)
        : table.take(device, transfer ? TRANSFERS_IN_FLIGHT : SEQUENCED_IN_FLIGHT);
    if (!taken) {
      if (transfer) this.#transfersTotal.give(1);
      return null;
    }
    return () => {
      if (transfer) this.#transfersTotal.give(1);
      if (device === null) {
        this.#anonymousInFlight.give(1);
        this.#anonymousAddresses.give(address);
      } else table.give(device);
    };
  }

  #takeAnonymous(address: string): boolean {
    if (!this.#anonymousAddresses.take(address, ANONYMOUS_IN_FLIGHT_PER_ADDRESS)) return false;
    if (this.#anonymousInFlight.take(1)) return true;
    this.#anonymousAddresses.give(address);
    return false;
  }

  /**
   * Gives the request to the machine and waits for its answer. Null when the client had gone before
   * the request took its turn, so it never started. A request that did start keeps its device's slot
   * until it is answered, even when nobody waits any more.
   */
  #ask(
    kind: RequestKind,
    token: string | null,
    body: Record<string, unknown>,
    response: ServerResponse,
  ): Promise<Answer | null> {
    const connection: ConnectionId = `http-${this.#nextConnection++}`;
    let resolve: (answer: Answer | null) => void = () => {};
    const promise = new Promise<Answer | null>((done) => {
      resolve = done;
    });
    const timer = setTimeout(() => {
      this.#options.log.error("no-answer", { route: kind });
      finish({ kind: "edge", status: 503, error: "no-answer" });
    }, this.#options.answerTimeoutMs ?? ANSWER_TIMEOUT_MS);
    let settled = false;
    const finish = (answer: Answer | null): void => {
      settled = true;
      clearTimeout(timer);
      this.#exchanges.delete(connection);
      resolve(answer);
    };
    this.#exchanges.set(connection, { settle: finish });
    const driver = this.#options.driver();
    const input = { kind: "request", connection, token, body } as const;
    const gone = (): boolean => settled || response.destroyed;
    const taken = TRANSFERS.has(kind)
      ? driver.transfer(input)
      : driver.request(input, gone, () => finish(gone() ? null : STOPPING));
    if (!taken) finish({ kind: "edge", status: 503, error: "server-busy" });
    return promise;
  }

  // Pairing.

  async #pair(
    request: IncomingMessage,
    response: ServerResponse,
    origin: Origin,
    note: (route: string, fields: LogFields) => void,
    turnDown: (status: number, error: string, fields?: LogFields) => Promise<void>,
  ): Promise<void> {
    if (!this.#pairing.take(addressKey(origin.address)) || !this.#pairingTotal.take("all")) {
      return turnDown(429, "rate-limited");
    }
    const lease = this.#lease(false);
    const body = await readBody(request, SMALL_BODY_BYTES, lease, () =>
      continueIfAsked(request, response),
    );
    // What is left of it is a few short lines.
    lease.release();
    if (!body.ok) return turnDown(REFUSAL_STATUS[body.refusal], body.refusal);
    const { code, deviceName, platform, pluginVersion, replaces: named } = body.value;
    const readable =
      typeof code === "string" &&
      code.length >= 8 &&
      code.length <= 128 &&
      isWellFormedString(code) &&
      isLabel(deviceName, 100) &&
      isLabel(platform, 40) &&
      isLabel(pluginVersion, 40);
    if (!readable) return turnDown(400, "malformed");
    const epoch = this.#options.driver().epoch();
    if (epoch === null) return turnDown(503, "starting");
    const redeemed = this.#options.codes.redeem(code);
    if (redeemed.kind === "refused") return turnDown(403, redeemed.reason);
    const device = newDeviceId();
    const { naming } = this.#options;
    // The page names the device it connects again. Else the device may name the one it was before.
    const replaces = redeemed.replaces ?? naming?.replaced(redeemed.vault, named) ?? null;
    const asked = redeemed.deviceName ?? deviceName;
    const name = naming?.nameFor(redeemed.vault, asked, replaces) ?? asked;
    const token = this.#options.tokens.issue(
      {
        device,
        vault: redeemed.vault,
        name,
        platform,
        pluginVersion,
        pairedAtMs: (this.#options.nowMs ?? Date.now)(),
      },
      epoch,
    );
    if (replaces !== null) naming?.connectedAgain(replaces, device);
    this.#options.codes.connected(code, device);
    note("pair", { status: 200, result: "paired", vault: redeemed.vault, device });
    await reply(request, response, 200, {
      device,
      vault: redeemed.vault,
      token,
      // The name the page shows, so the device shows the same one.
      name,
      ...(this.#options.config.testServer ? { testServer: true } : {}),
    });
  }
}

/** Resolves once the whole answer was handed on, or its connection ended. */
function written(response: ServerResponse): Promise<void> {
  if (response.writableFinished || response.destroyed) return Promise.resolve();
  return new Promise((resolve) => {
    response.once("finish", resolve).once("close", resolve);
  });
}

function continueIfAsked(request: IncomingMessage, response: ServerResponse): void {
  if (request.headers.expect !== undefined) response.writeContinue();
}

const STOPPING: Answer = { kind: "edge", status: 503, error: "stopping" };
