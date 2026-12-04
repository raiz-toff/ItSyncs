/**
 * What a paired device may read about its own vault beside the sync protocol: the second copies that
 * are still there, the versions of one file, and the content of one version. Nothing here changes the
 * vault. A device puts an old version back as its own edit, through the protocol, so every rule of
 * the protocol protects it (FR-028, FR-034). Its name is the one thing it may change, and only its own.
 *
 * Each request names the device's token, is read in the token's vault alone (constitution VIII), and
 * is refused while the device's token waits for the owner after a restore (FR-083) or while sync is
 * paused. Each device has a small budget of requests, and content is told up to 1 MiB of text.
 *
 * Routes: `/device/conflicts`, `/device/history` (`file`, `after`, `limit`), `/device/version`
 * (`revision`), `/device/files` (`after`, `limit`), each a GET with a query or a POST with the same
 * fields as JSON, and `POST /device/name` (`name`).
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  type DeviceId,
  type FileId,
  isRevisionId,
  isWellFormedString,
  type RevisionId,
  type VaultId,
} from "@obsidockd/protocol";
import type { AdminRecords, JournalReads } from "@obsidockd/server-store";
import { MAX_TEXT_BYTES, textOf } from "./admin/views.js";
import { DATA_POLICY } from "./admin/web-files.js";
import type { ServerDriver } from "./driver.js";
import { BodyLease, readBody } from "./http/body.js";
import { addressKey, Budget, RateLimiter, SMALL_BODY_BYTES } from "./http/limits.js";
import { bearerToken, type Origin } from "./http/origin.js";
import { refuse, reply } from "./http/reply.js";
import type { LogFields } from "./log.js";
import type { JournalView } from "./storage.js";
import type { DeviceTokens } from "./tokens.js";

export const DEVICE_ROUTE = "/device/";
/** Lists and names, for each device in a minute. A history of many pages stays well inside it. */
export const DEVICE_READS_PER_MINUTE = 120;
/** Contents of versions, for each device in a minute. */
export const DEVICE_CONTENTS_PER_MINUTE = 30;
export const DEVICE_PAGE = 50;
/** The most files in one page of `/device/files`. 200,000 files are 100 pages, inside a minute's reads. */
export const DEVICE_FILES_PAGE = 2_000;
const ROUTES = ["conflicts", "history", "version", "files", "name"];
const DEFAULT_PAGE = 20;

/** What every answer of this API carries: no page can be made of it, and nothing keeps it. */
const HEADERS: Readonly<Record<string, string>> = {
  "content-security-policy": `sandbox; ${DATA_POLICY}`,
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
};

export interface DeviceApiOptions {
  readonly tokens: DeviceTokens;
  readonly driver: () => ServerDriver;
  /** Null when this server keeps no journal that can be read beside the write lane. */
  readonly journal: JournalView | null;
  readonly records: Pick<AdminRecords, "nameDevice" | "deviceNames"> | null;
  readonly devicesSuspended: () => boolean;
  readonly waitsForAdmin: () => boolean;
  /** The same budget the sync routes use for a caller with no valid token. */
  readonly anonymous: RateLimiter;
  readonly nowMs?: () => number;
}

interface Asked {
  readonly device: DeviceId;
  readonly vault: VaultId;
  readonly query: URLSearchParams;
  /** The fields of a POST, as they were sent. */
  readonly fields: Readonly<Record<string, unknown>>;
  readonly reads: JournalReads;
  readonly journal: JournalView;
}

type Answer = { readonly status: number; readonly body: unknown };

const ok = (body: unknown): Answer => ({ status: 200, body });
const no = (status: number, error: string): Answer => ({ status, body: { error } });

function pageSize(query: URLSearchParams): number | null {
  const text = query.get("limit");
  if (text === null) return DEFAULT_PAGE;
  if (!/^[1-9]\d{0,2}$/.test(text) || Number(text) > DEVICE_PAGE) return null;
  return Number(text);
}

const isId = (text: string | null): text is string =>
  text !== null && text !== "" && text.length <= 100 && /^[A-Za-z0-9_-]+$/.test(text);

export class DeviceApi {
  readonly #options: DeviceApiOptions;
  readonly #reads: RateLimiter;
  readonly #contents: RateLimiter;
  readonly #bodies = new Budget(SMALL_BODY_BYTES * 16);

  constructor(options: DeviceApiOptions) {
    this.#options = options;
    const now = options.nowMs ?? Date.now;
    this.#reads = new RateLimiter(DEVICE_READS_PER_MINUTE, now);
    this.#contents = new RateLimiter(DEVICE_CONTENTS_PER_MINUTE, now);
  }

  /** Answers a request under `/device/`. The edge has passed its own gate already. */
  async handle(
    request: IncomingMessage,
    response: ServerResponse,
    url: string,
    origin: Origin,
    note: (route: string, fields: LogFields) => void,
  ): Promise<void> {
    const [path = "", search = ""] = url.slice(DEVICE_ROUTE.length).split("?", 2);
    const route = ROUTES.includes(path) ? path : "unknown";
    const answer = await this.#answer(request, path, search, origin);
    const error = (answer.body as { error?: unknown }).error;
    note(`device/${route}`, {
      status: answer.status,
      ...(typeof error === "string" ? { result: error } : {}),
    });
    const headers = { ...HEADERS, ...(answer.status === 429 ? { "retry-after": "20" } : {}) };
    if (answer.status !== 200) {
      await refuse(request, response, answer.status, String(error), headers);
      return;
    }
    await reply(request, response, 200, answer.body, { headers, compress: true });
  }

  async #answer(
    request: IncomingMessage,
    path: string,
    search: string,
    origin: Origin,
  ): Promise<Answer> {
    const { tokens, driver, journal, devicesSuspended, waitsForAdmin } = this.#options;
    if (!ROUTES.includes(path)) return no(404, "no-such-route");
    // A read may be asked as a GET with a query or, as the plugin asks, a POST with the same fields.
    const posted = request.method === "POST";
    if (!posted && (request.method !== "GET" || path === "name")) {
      return no(405, "method-not-allowed");
    }
    if ((request.headersDistinct.authorization ?? []).length > 1) {
      return no(400, "repeated-header");
    }
    const known = tokens.identify(bearerToken(request.headers.authorization));
    if (known === null) {
      if (!this.#options.anonymous.take(addressKey(origin.address))) {
        return no(429, "rate-limited");
      }
      return no(401, "not-authorized");
    }
    if (waitsForAdmin()) return no(503, "setup-first");
    // FR-083: a token issued before a restore waits until the owner confirms the device list.
    const epoch = driver().epoch();
    if (devicesSuspended() && tokens.issuedUnder(known.device) !== epoch) {
      return no(403, "device-suspended");
    }
    if (driver().phase().kind !== "serving") return no(503, "server-paused");
    if (journal === null) return no(503, "not-available");
    const content = path === "version";
    const budget = content ? this.#contents : this.#reads;
    if (!budget.take(known.device)) return no(429, "rate-limited");
    const query = new URLSearchParams(search);
    let fields: Readonly<Record<string, unknown>> = {};
    if (posted) {
      const lease = new BodyLease([this.#bodies]);
      const body = await readBody(request, SMALL_BODY_BYTES, lease, () => undefined);
      lease.release();
      if (!body.ok) return no(400, body.refusal);
      fields = body.value;
      for (const [name, value] of Object.entries(fields)) {
        if (typeof value === "string") query.set(name, value);
        else if (typeof value === "number") query.set(name, String(value));
      }
    }
    const asked: Asked = {
      ...known,
      fields,
      query,
      reads: journal.reads,
      journal,
    };
    switch (path) {
      case "conflicts":
        return this.#conflicts(asked);
      case "history":
        return this.#history(asked);
      case "version":
        return this.#version(asked);
      case "files":
        return this.#files(asked);
      default:
        return this.#name(asked);
    }
  }

  /** The live second copies of the vault, each with its original and both newest versions. */
  #conflicts({ vault, query, reads }: Asked): Answer {
    const limit = pageSize(query);
    const after = query.get("after");
    if (limit === null || (after !== null && !isId(after))) return no(400, "malformed");
    const rows = reads.conflicts(vault, after, limit + 1);
    const shown = rows.slice(0, limit);
    const side = (facts: { file: FileId; path: string; latest: RevisionId }) => {
      const version = reads.version(vault, facts.latest);
      return {
        file: facts.file,
        path: facts.path,
        revision: facts.latest,
        hash: version?.hash ?? null,
        size: version?.size ?? null,
      };
    };
    const conflicts = shown.flatMap((row) => {
      const pair = reads.conflict(vault, row.file);
      if (pair === null) return [];
      return [{ copy: side(pair.copy), original: side(pair.of), madeAtMs: row.madeAtMs }];
    });
    return ok({ conflicts, next: rows.length > limit ? (shown.at(-1)?.file ?? null) : null });
  }

  /**
   * Every live file of the vault: its path, the hash of its content and its size, and nothing of the
   * content itself. By path, a page at a time. `next` is the path to ask after, or null at the end.
   * A device looks at this before its first sync, to say what that sync will do.
   */
  #files({ vault, query, fields, reads }: Asked): Answer {
    const asked = query.get("limit");
    const limit =
      asked === null ? DEVICE_FILES_PAGE : /^[1-9]\d{0,3}$/.test(asked) ? Number(asked) : 0;
    if (limit < 1 || limit > DEVICE_FILES_PAGE) return no(400, "malformed");
    if ("limit" in fields && typeof fields.limit !== "number") return no(400, "malformed");
    const after = "after" in fields ? fields.after : query.get("after");
    const from = after ?? null;
    if (
      from !== null &&
      (typeof from !== "string" || from.length > 1024 || !isWellFormedString(from))
    ) {
      return no(400, "malformed");
    }
    const rows = reads.liveFiles(vault, from, limit + 1);
    const files = rows.slice(0, limit);
    return ok({ files, next: rows.length > limit ? (files.at(-1)?.path ?? null) : null });
  }

  /** The name of each device of the vault that is still paired: the owner's, or its own. */
  #deviceNames(vault: VaultId): ReadonlyMap<string, string> {
    const given = this.#options.records?.deviceNames() ?? new Map<string, string>();
    const names = new Map<string, string>();
    for (const row of this.#options.tokens.list()) {
      if (row.removed || row.vault !== vault) continue;
      const name = (given.get(row.device) ?? row.name).trim();
      if (name !== "") names.set(row.device, name);
    }
    return names;
  }

  /** The versions of one file of the vault, newest first. */
  #history({ vault, query, reads }: Asked): Answer {
    const file = query.get("file");
    const limit = pageSize(query);
    const after = query.get("after");
    if (!isId(file) || limit === null) return no(400, "malformed");
    if (after !== null && !/^\d{1,15}$/.test(after)) return no(400, "malformed");
    const facts = reads.file(vault, file);
    if (facts === null) return no(404, "unknown-file");
    const found = reads.versions(vault, file, after === null ? null : Number(after), limit + 1);
    const shown = found.slice(0, limit);
    const names = this.#deviceNames(vault);
    return ok({
      file,
      path: facts.path,
      deleted: facts.deleted,
      latest: facts.latest,
      versions: shown.map(({ ordinal: _, ...row }) => ({
        ...row,
        // Null for a version the server made, and for a device that is gone.
        deviceName: row.device === null ? null : (names.get(row.device) ?? null),
        current: row.revision === facts.latest,
      })),
      next: found.length > limit ? `${shown.at(-1)?.ordinal}` : null,
    });
  }

  /** The content of one version of a file of the vault, as text, or why it is not told. */
  #version({ vault, query, reads, journal }: Asked): Answer {
    const revision = query.get("revision");
    if (!isRevisionId(revision)) return no(400, "malformed");
    const found = reads.version(vault, revision);
    if (found === null) return no(404, "unknown-version");
    const about = {
      revision,
      file: found.file,
      path: found.path,
      hash: found.hash,
      size: found.size,
      deleted: found.deleted,
    };
    if (found.size > MAX_TEXT_BYTES) return ok({ ...about, kind: "too-large", text: null });
    const bytes = journal.content(found);
    if (bytes === null) return ok({ ...about, kind: "not-kept", text: null });
    const text = textOf(bytes);
    return ok({ ...about, kind: text === null ? "binary" : "text", text });
  }

  /** The device names itself, as the owner sees it in the device list. */
  #name({ device, fields }: Asked): Answer {
    const { records } = this.#options;
    if (records === null) return no(503, "not-available");
    const { name } = fields;
    const readable =
      typeof name === "string" &&
      name.trim() !== "" &&
      name.length <= 100 &&
      isWellFormedString(name) &&
      !/\p{C}/u.test(name);
    if (!readable) return no(400, "bad-device-name");
    records.nameDevice(device, name.trim());
    return ok({ kind: "done", name: name.trim() });
  }
}
