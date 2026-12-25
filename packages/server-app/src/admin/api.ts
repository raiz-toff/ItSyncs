/**
 * The admin page and its API, `api/admin/<name>`.
 *
 * A request passes these gates in this order, and each refuses before the next one looks:
 * HTTPS (or this machine itself), the host name, the site it comes from, its rate, the session, and
 * for a change the session's token. A change is always a POST with a JSON body and the header no form
 * can send, so a page of another site cannot make one. Nothing is answered with CORS headers.
 *
 * No password, code, cookie or token is ever logged, and none is ever in an address.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isRevisionId, isWellFormedString, type VaultId } from "@obsidockd/protocol";
import type { OwnerActionKind } from "@obsidockd/server-core";
import type { AdminRecords } from "@obsidockd/server-store";
import { type AppConfig, isVaultName, normalizePublicUrl, slugifyVaultId } from "../config.js";
import type { ServerDriver } from "../driver.js";
import { ownerCommands } from "../how-it-runs.js";
import { BodyLease, REFUSAL_STATUS, readBody } from "../http/body.js";
import {
  ANONYMOUS_IN_FLIGHT,
  addressKey,
  Budget,
  InFlight,
  RateLimiter,
  SMALL_BODY_BYTES,
} from "../http/limits.js";
import { hostName, isForeignName, type Origin } from "../http/origin.js";
import { refuse, reply } from "../http/reply.js";
import { errorFields, type LogFields, type Logger } from "../log.js";
import { bad, type Outcome, type OwnerCalls, plain } from "../owner-calls.js";
import type { PairingCodes } from "../pairing.js";
import { sha256Bytes } from "../runtime-ports.js";
import type { JournalView, Overview } from "../storage.js";
import type { DeviceTokens } from "../tokens.js";
import type { UpdateCheck } from "../update-check.js";
import { Authenticator, setupOf } from "./authenticator.js";
import { type DataHook, OwnerPages, offersOf } from "./owner-pages.js";
import {
  CHALLENGE_MS,
  localPlace,
  MOST_PASSKEYS,
  NAME_MAX,
  Passkeys,
  type Place,
  publicPlace,
} from "./passkeys.js";
import { isCheckable, Passwords, passwordProblem, type ScryptCost } from "./passwords.js";
import { RECOVERY_CODES, RecoveryCodes } from "./recovery-codes.js";
import { type MadeServerCode, ServerCode } from "./server-code.js";
import {
  askCookieOf,
  askSecretOf,
  type Begun,
  cookieOf,
  newSecret,
  type Session,
  Sessions,
  secretOf,
} from "./sessions.js";
import { SetupCode } from "./setup-code.js";
import { LoginThrottle } from "./throttle.js";
import { AdminViews, BadQuery, type Query } from "./views.js";
import { DATA_HEADERS, DATA_POLICY, HSTS } from "./web-files.js";

export const REQUESTED_WITH = "itsyncs-admin";
export const CSRF_HEADER = "x-csrf-token";
/** With no session, for each address. */
export const STRANGERS_PER_MINUTE = 120;
export const SESSION_PER_MINUTE = 600;
/** Contents of versions, up to 2 MB an answer. */
export const CONTENTS_PER_MINUTE = 60;
/** What goes through a whole vault. */
export const SEARCHES_PER_MINUTE = 120;
export const SETUP_PER_MINUTE = 5;
export const SETUP_TOTAL_PER_MINUTE = 30;
const IN_FLIGHT_EACH = 8;
const MAX_URL = 8_000;

/** What the page asks for and this server cannot do, and what it would need. */
export const NOT_OFFERED = {
  "POST keep-both": "The core has no action that ends a conflict while both files stay.",
  "POST quota": "There is no setting for a vault's size yet.",
  "POST self-test": "The server does not call an address somebody types.",
} as const;

/** Done by the data-safety functions when the server has them (`AdminApiOptions.data`). */
export const NEEDS_DATA = {
  "POST export": "The server was started without its export function.",
  "POST backup": "The server was started without its backup function.",
} as const;

const NOT_IMPLEMENTED = "not-implemented";

export interface AdminApiOptions {
  readonly config: AppConfig;
  readonly driver: () => ServerDriver;
  readonly tokens: DeviceTokens;
  readonly codes: PairingCodes;
  readonly calls: OwnerCalls;
  readonly records: AdminRecords;
  readonly overview: Overview;
  readonly journal: JournalView;
  readonly version: string;
  readonly log: Logger;
  readonly nowMs: () => number;
  readonly scryptCost?: ScryptCost;
  /** Tells the owner, under Alerts, that the password was reset. */
  readonly onReset?: (how: ResetHow) => void;
  /** Tells the owner, under Alerts, that the authenticator app was turned on, off or replaced. */
  readonly onAuthenticator?: (change: AuthenticatorChange) => void;
  /** Backup and export for the page (spec 003). Left out or null: the page shows the steps by hand. */
  readonly data?: DataHook | null;
  /** Tells the owner, under Alerts, that a passkey was added, removed or refused. */
  readonly onPasskey?: (change: PasskeyChange) => void;
  /** Whether a newer version exists. Left out or null: the page says nothing about it. */
  readonly updates?: UpdateCheck | null;
  /** Opens a newly created vault in storage and notifies the driver. */
  readonly openVault?: (vault: VaultId) => Promise<boolean>;
  /** All vault IDs ever opened in storage, including retired placeholders. */
  readonly allVaultIds?: () => ReadonlySet<string>;
  /** True when a vault has zero commits and zero paired devices. */
  readonly isVaultUntouched?: (vault: VaultId) => boolean;
}

/** What stood in for the password that was lost. */
export type ResetHow = "recovery-code" | "server-code" | "passkey";

/** What happened to a passkey. `cause` says where it was removed. */
export type PasskeyChange =
  | { readonly kind: "passkey-added" }
  | { readonly kind: "passkey-removed"; readonly cause: "settings" | "server-code" }
  /** Its signature was right and its count went back, so a copy of it may exist. */
  | { readonly kind: "passkey-refused" };

/** What happened to the authenticator app. `cause` says where it was turned off. */
export type AuthenticatorChange =
  | { readonly kind: "authenticator-on" | "authenticator-replaced" }
  | { readonly kind: "authenticator-off"; readonly cause: "settings" | "server-code" };

/** What was given besides the password, where the authenticator app is on. */
type Second =
  | { readonly by: "none" | "authenticator" }
  /** A recovery code in place of the app. It is not used up yet. */
  | { readonly by: "recovery-code"; readonly code: number };

const given = (value: unknown): boolean => value !== undefined && value !== null && value !== "";

/** Whose question it is: only the hash of the browser's cookie is kept. */
const askKeyOf = (secret: string): string =>
  `ask ${Buffer.from(sha256Bytes(secret)).toString("base64url")}`;

interface Ask {
  readonly request: IncomingMessage;
  readonly address: string;
  /** Over HTTPS, or plain HTTP from this machine itself. */
  readonly https: boolean;
  readonly query: Query;
  readonly body: Record<string, unknown>;
}

interface Answer extends Outcome {
  /** A new secret for the cookie, or null to end it. Left out: the cookie stays. */
  readonly cookie?: string | null;
  /** Says which browser asked to sign in with a passkey. */
  readonly ask?: string;
  readonly csrf?: string;
  readonly retryAfter?: number;
  /** It carries what notes hold. */
  readonly sandbox?: boolean;
}

type Handler = (ask: Ask) => Answer | Promise<Answer>;
type SessionHandler = (ask: Ask, session: Session) => Answer | Promise<Answer>;

const ok = (body: unknown): Answer => ({ status: 200, body });
const refused = (status: number, error: string): Answer => ({ status, body: { error } });
const tooMany = (retryAfter: number, error = "rate-limited"): Answer => ({
  ...refused(429, error),
  retryAfter,
});
const missing = (needs: string): Answer => ({
  status: 501,
  body: { error: NOT_IMPLEMENTED, reason: NOT_IMPLEMENTED, needs },
});

/** The hold, finding or undo point an action names belongs to one vault. */
const TARGET_OF: Partial<Record<OwnerActionKind, "hold" | "finding" | "undo-point">> = {
  "accept-hold": "hold",
  "restore-hold": "hold",
  "decide-later": "hold",
  "use-disk-version": "finding",
  "undo-vault-restore": "undo-point",
  "delete-undo-point": "undo-point",
};

function isName(value: unknown, max: number): value is string {
  if (typeof value !== "string" || value.trim() === "" || value.length > max) return false;
  return isWellFormedString(value) && !/\p{C}/u.test(value);
}

function queryOf(text: string): Query | null {
  const query = new Map<string, string>();
  for (const [name, value] of new URLSearchParams(text)) {
    if (query.has(name) || !isWellFormedString(value)) return null;
    query.set(name, value);
  }
  return query;
}

export class AdminApi {
  readonly #options: AdminApiOptions;
  readonly #views: AdminViews;
  readonly #pages: OwnerPages;
  readonly #sessions: Sessions;
  readonly #passwords: Passwords;
  readonly #throttle: LoginThrottle;
  readonly #recovery: RecoveryCodes;
  readonly #authenticator: Authenticator;
  readonly #passkeys: Passkeys;
  readonly #serverCode: ServerCode;
  readonly #strangers: RateLimiter;
  readonly #rate: RateLimiter;
  readonly #searches: RateLimiter;
  readonly #contents: RateLimiter;
  readonly #setupTries: RateLimiter;
  readonly #setupTotal: RateLimiter;
  readonly #places = new InFlight();
  readonly #strangersIn = new Budget(ANONYMOUS_IN_FLIGHT);
  readonly #bodies = new Budget(1024 * 1024);
  readonly #setup: SetupCode | null;
  #admin = false;

  constructor(options: AdminApiOptions) {
    const { nowMs, records } = options;
    this.#options = options;
    this.#views = new AdminViews(options);
    this.#pages = new OwnerPages({ ...options, nameOf: (device) => this.#views.nameOf(device) });
    this.#sessions = new Sessions(records, nowMs);
    this.#passwords = new Passwords(options.scryptCost);
    this.#throttle = new LoginThrottle(nowMs);
    this.#recovery = new RecoveryCodes(records, nowMs);
    this.#authenticator = new Authenticator(records, nowMs);
    this.#passkeys = new Passkeys(records, nowMs);
    this.#serverCode = new ServerCode(nowMs);
    this.#strangers = new RateLimiter(STRANGERS_PER_MINUTE, nowMs);
    this.#rate = new RateLimiter(SESSION_PER_MINUTE, nowMs);
    this.#contents = new RateLimiter(CONTENTS_PER_MINUTE, nowMs);
    this.#searches = new RateLimiter(SEARCHES_PER_MINUTE, nowMs);
    this.#setupTries = new RateLimiter(SETUP_PER_MINUTE, nowMs);
    this.#setupTotal = new RateLimiter(SETUP_TOTAL_PER_MINUTE, nowMs);
    this.#setup = records.password() === null ? new SetupCode(nowMs) : null;
  }

  /** Prints the setup code, when there is no admin yet. */
  saySetupCode(): void {
    const code = this.setupCode();
    if (code !== null) this.#options.log.setupCode(code);
  }

  setupCode(): string | null {
    return this.hasAdmin() ? null : (this.#setup?.shown() ?? null);
  }

  /**
   * A code for an owner who lost every other way in. Only the control socket asks for one. Null while
   * there is no admin: the setup code is for that.
   */
  makeServerCode(): MadeServerCode | null {
    if (!this.hasAdmin()) return null;
    this.#options.log.warn("admin-server-code-made");
    return this.#serverCode.make();
  }

  defaultSet(): string | null {
    return this.#options.records.setting("default-set");
  }

  /** Resolves once no password is being checked. */
  idle(): Promise<void> {
    return this.#passwords.idle();
  }

  /** There is never an account less, so once there was one, nothing is read. */
  hasAdmin(): boolean {
    this.#admin ||= this.#options.records.password() !== null;
    return this.#admin;
  }

  /** `name` is what follows `api/admin/`, with its query. */
  async handle(
    request: IncomingMessage,
    response: ServerResponse,
    name: string,
    origin: Origin,
    viaProxy: boolean,
  ): Promise<void> {
    const started = performance.now();
    const id = randomBytes(6).toString("hex");
    const https = viaProxy && origin.secure;
    const [route = "", search = ""] = name.split("?", 2);
    // What a client calls its route is its own text, so only a name of ours is logged.
    const named = this.#isRoute(route) ? route : "unknown";
    let answer: Answer;
    try {
      answer = await this.#answer(request, response, route, search, origin, viaProxy);
    } catch (cause) {
      if (cause instanceof BadQuery) answer = refused(400, "malformed");
      else {
        this.#options.log.error("admin-failed", { request: id, ...errorFields(cause) });
        answer = refused(500, "internal");
      }
    }
    const quiet = request.method === "GET" && answer.status === 200;
    const ms = Math.round(performance.now() - started);
    const error = (answer.body as { error?: unknown } | null)?.error;
    const fields: LogFields = {
      request: id,
      route: `admin/${named}`,
      status: answer.status,
      ...(typeof error === "string" ? { result: error } : {}),
      ms,
    };
    if (quiet) this.#options.log.debug("request", fields);
    else this.#options.log.info("request", fields);
    const headers: Record<string, string> = { ...DATA_HEADERS, ...(https ? HSTS : {}) };
    if (answer.sandbox === true) headers["content-security-policy"] = `sandbox; ${DATA_POLICY}`;
    const cookies = [
      ...(answer.cookie === undefined ? [] : [cookieOf(answer.cookie, https)]),
      ...(answer.ask === undefined ? [] : [askCookieOf(answer.ask, https, CHALLENGE_MS)]),
    ];
    if (cookies.length > 0) response.setHeader("set-cookie", cookies);
    if (answer.csrf !== undefined) headers[CSRF_HEADER] = answer.csrf;
    if (answer.status === 405) headers.allow = request.method === "GET" ? "POST" : "GET";
    if (answer.status >= 400) {
      const retry = answer.retryAfter;
      if (retry !== undefined) headers["retry-after"] = `${retry}`;
      const isPlain = Object.keys(answer.body as object).length === 1 && typeof error === "string";
      if (isPlain) return refuse(request, response, answer.status, error as string, headers);
    }
    await reply(request, response, answer.status, answer.body, { headers });
  }

  async #answer(
    request: IncomingMessage,
    response: ServerResponse,
    route: string,
    search: string,
    origin: Origin,
    viaProxy: boolean,
  ): Promise<Answer> {
    const { method } = request;
    const https = viaProxy && origin.secure;
    const address = origin.address;
    if ((request.url ?? "").length > MAX_URL) return refused(414, "too-long");
    if (method !== "GET" && method !== "POST") return refused(405, "method-not-allowed");
    if (!origin.secure) {
      // Only what carries no secret and no vault data goes over plain HTTP.
      if (method !== "GET" || route !== "session") return refused(403, "https-required");
      if (!this.#strangers.take(addressKey(address))) return tooMany(5);
      return ok(this.#stateOf("signed-out", false));
    }
    if (!viaProxy && isForeignName(hostName(request.headers.host), this.#options.config)) {
      return refused(421, "unknown-host");
    }
    const foreign = this.#siteRefusal(request, https, viaProxy);
    if (foreign !== null) return refused(403, foreign);

    const name = `${method} ${route}`;
    const secret = secretOf(request.headers, https);
    const epoch = this.#options.driver().epoch();
    const session = epoch === null ? null : this.#sessions.find(secret, epoch);
    const limited =
      session === null
        ? !this.#strangers.take(addressKey(address))
        : !this.#rate.take(`${session.id}`);
    if (limited) return tooMany(5);

    const query = queryOf(search);
    if (query === null) return refused(400, "malformed");
    const open = Object.hasOwn(this.#open, name) ? this.#open[name] : undefined;
    const own = Object.hasOwn(this.#own, name) ? this.#own[name] : undefined;
    const needs = Object.hasOwn(NOT_OFFERED, name)
      ? NOT_OFFERED[name as keyof typeof NOT_OFFERED]
      : undefined;
    if (open === undefined && session === null) {
      if (epoch === null) return refused(503, "starting");
      // The cookie stays: a slow request with an earlier secret must not end the newer one.
      return { status: 401, body: this.#stateOf("signed-out", true) };
    }
    const changed: Pick<Answer, "cookie" | "csrf"> =
      session === null
        ? {}
        : {
            csrf: session.csrf,
            ...(session.secret === null ? {} : { cookie: session.secret }),
          };
    if (open === undefined && own === undefined && needs === undefined) {
      return this.#isRoute(route)
        ? refused(405, "method-not-allowed")
        : refused(404, "no-such-route");
    }
    let body: Record<string, unknown> = {};
    // A stranger's slow bodies never take the places of somebody signed in.
    const strange = session === null;
    const key = strange ? addressKey(address) : `session ${session.id}`;
    if (!this.#places.take(key, IN_FLIGHT_EACH)) return tooMany(1, "too-many-in-flight");
    if (strange && !this.#strangersIn.take(1)) {
      this.#places.give(key);
      return tooMany(1, "too-many-in-flight");
    }
    const lease = new BodyLease([this.#bodies]);
    try {
      if (method === "POST") {
        // Before the body is read: a page without the token has nothing to say.
        if (open === undefined && session !== null && !this.#hasToken(request, session)) {
          return { ...refused(403, "csrf"), ...changed };
        }
        const read = await readBody(request, SMALL_BODY_BYTES, lease, () => {
          if (request.headers.expect !== undefined) response.writeContinue();
        });
        if (!read.ok) return refused(REFUSAL_STATUS[read.refusal], read.refusal);
        body = read.value;
      }
      const ask: Ask = { request, address, https, query, body };
      if (needs !== undefined) return { ...missing(needs), ...changed };
      if (open !== undefined) return { ...changed, ...(await open(ask)) };
      if (own === undefined || session === null) throw new Error("no handler");
      // The body took its time, and the session may have ended meanwhile.
      if (method === "POST" && !this.#stillHere(secret)) return refused(401, "signed-out");
      const answer = await own(ask, session);
      if (method === "POST") this.#views.forget();
      return { ...changed, ...answer };
    } finally {
      lease.release();
      this.#places.give(key);
      if (strange) this.#strangersIn.give(1);
    }
  }

  #isRoute(route: string): boolean {
    return [this.#open, this.#own, NOT_OFFERED, NEEDS_DATA].some(
      (table) => Object.hasOwn(table, `GET ${route}`) || Object.hasOwn(table, `POST ${route}`),
    );
  }

  #stillHere(secret: string | null): boolean {
    const epoch = this.#options.driver().epoch();
    return epoch !== null && this.#sessions.find(secret, epoch) !== null;
  }

  /**
   * Whether the request comes from this server's own page. A browser says where a request comes from
   * in headers no page can change. A change must name its origin, and a read must not be another
   * site's.
   */
  #siteRefusal(request: IncomingMessage, https: boolean, viaProxy: boolean): string | null {
    const { headers } = request;
    const site = headers["sec-fetch-site"];
    if (
      site !== undefined &&
      site !== "same-origin" &&
      !(site === "none" && request.method === "GET")
    )
      return "cross-site";
    const { origin } = headers;
    if (origin !== undefined && !this.#isOwnOrigin(origin, request, https, viaProxy)) {
      return "cross-site";
    }
    if (request.method !== "POST") return null;
    if (origin === undefined || headers["x-requested-with"] !== REQUESTED_WITH) return "cross-site";
    return null;
  }

  #isOwnOrigin(
    origin: string,
    request: IncomingMessage,
    https: boolean,
    viaProxy: boolean,
  ): boolean {
    if (!URL.canParse(origin)) return false;
    const { protocol, host } = new URL(origin);
    if (protocol !== (https ? "https:" : "http:")) return false;
    const { publicUrl } = this.#options.config;
    if (publicUrl !== null && https && new URL(publicUrl).host === host) return true;
    const named = [request.headers.host ?? ""];
    // A trusted proxy that puts its own name into `Host` tells the real one here.
    const forwarded = request.headers["x-forwarded-host"];
    if (viaProxy && typeof forwarded === "string" && !forwarded.includes(",")) {
      named.push(forwarded.trim());
    }
    return named.some((name) => name.toLowerCase().replace(https ? /:443$/ : /:80$/, "") === host);
  }

  #hasToken(request: IncomingMessage, session: Session): boolean {
    const given = Buffer.from(`${request.headers[CSRF_HEADER] ?? ""}`, "utf8");
    const wanted = Buffer.from(session.csrf, "utf8");
    return given.length === wanted.length && timingSafeEqual(given, wanted);
  }

  /** What a page without a session may know: whether there is an admin, and where it was reached. */
  #stateOf(state: "signed-out" | "signed-in", secure: boolean): Record<string, unknown> {
    // The commands that fit how this server was started: one that does not fit fails.
    const { runsIn, setupCode, resetCode, withData } = ownerCommands(this.#options.config);
    if (this.hasAdmin()) {
      return { error: "signed-out", state, secure, runsIn, resetCommand: resetCode, withData };
    }
    return {
      error: "first-start",
      state: "first-start",
      command: setupCode,
      runsIn,
      withData,
      secure,
      address: this.#options.config.publicUrl,
    };
  }

  #begun(begun: Begun): Answer {
    return { status: 200, body: { kind: "done" }, cookie: begun.secret, csrf: begun.csrf };
  }

  #audit(code: string, address: string, result?: string, second?: string): void {
    const { logAddresses } = this.#options.config;
    const fields = {
      ...(logAddresses ? { address } : {}),
      ...(result === undefined ? {} : { result }),
      ...(second === undefined || second === "none" ? {} : { second }),
    };
    if (result === undefined) this.#options.log.info(code, fields);
    else this.#options.log.warn(code, fields);
  }

  // Without a session.

  readonly #open: Readonly<Record<string, Handler>> = {
    "GET session": (ask) => {
      const epoch = this.#options.driver().epoch();
      const secret = secretOf(ask.request.headers, ask.https);
      const session = epoch === null ? null : this.#sessions.find(secret, epoch);
      const { error: _, ...state } = this.#stateOf(
        session === null ? "signed-out" : "signed-in",
        true,
      );
      if (!this.hasAdmin()) return ok(state);
      // Whether a passkey can work at the address this page was opened at. It says nothing about
      // whether there is one.
      return ok({ ...state, passkeys: this.#passkeysHere(ask) });
    },
    "POST setup-check": (ask) => {
      const refusal = this.#setupRefusal(ask, "setup-code-checked");
      return refusal ?? ok({ kind: "done" });
    },
    "POST setup": (ask) => this.#makeAdmin(ask),
    "POST sign-in": (ask) => this.#signIn(ask),
    "POST passkey-ask": (ask) => this.#passkeyAsk(ask),
    "POST passkey-sign-in": (ask) => this.#passkeySignIn(ask),
    "POST recover": (ask) => this.#recover(ask),
    "POST reset": (ask) => this.#reset(ask),
  };

  /** Every step of the first start carries the code, and no cookie. */
  #setupRefusal(ask: Ask, audited: string): Answer | null {
    if (this.hasAdmin() || this.#setup === null) return refused(409, "already-used");
    if (!this.#setupTries.take(addressKey(ask.address)) || !this.#setupTotal.take("all")) {
      return tooMany(60, "too-many-tries");
    }
    const result = this.#setup.check(ask.body.code);
    this.#audit(audited, ask.address, result === "ok" ? undefined : result);
    return result === "ok" ? null : refused(403, result);
  }

  async #makeAdmin(ask: Ask): Promise<Answer> {
    const refusal = this.#setupRefusal(ask, "setup-code-used");
    if (refusal !== null) return refusal;
    const { password } = ask.body;
    const problem = passwordProblem(password);
    if (problem !== null) return refused(400, problem);
    const epoch = this.#options.driver().epoch();
    if (epoch === null) return refused(503, "starting");
    const hashing = this.#passwords.hash(password as string);
    if (hashing === null) return refused(503, "server-busy");
    const kept = await hashing;
    const begun = this.#sessions.createAdmin(kept, epoch);
    if (begun === null) return refused(409, "already-used");
    if (
      typeof ask.body.address === "string" &&
      ask.body.address.trim() !== "" &&
      this.#options.records.publicUrl() === null
    ) {
      const normalized = normalizePublicUrl(ask.body.address, this.#options.config.allowPlainHttp);
      if (normalized.ok) this.#options.records.setPublicUrl(normalized.url);
    }
    this.#setup?.end();
    this.#audit("admin-created", ask.address);
    return this.#begun(begun);
  }

  /**
   * Checks a password, slowly and not too often. `whole` is false where the password is only the
   * first of two proofs: then the try has not succeeded yet, and whoever asks says when it has.
   */
  async #check(ask: Ask, password: unknown, whole = true): Promise<string | Answer> {
    const { records } = this.#options;
    const address = addressKey(ask.address);
    if (!isCheckable(password)) return refused(400, "malformed");
    const kept = records.password();
    if (kept === null) return refused(409, "first-start");
    const wait = this.#throttle.take(address);
    if (wait > 0) {
      this.#audit("admin-password-refused", ask.address, "rate-limited");
      return tooMany(wait);
    }
    const checking = this.#passwords.matches(password, kept);
    if (checking === null) {
      this.#throttle.giveBack(address);
      return refused(503, "server-busy");
    }
    if (!(await checking)) {
      this.#audit("admin-password-refused", ask.address, "wrong-password");
      return refused(403, "wrong-password");
    }
    if (whole) this.#throttle.succeeded(address);
    return kept;
  }

  /** A code of another time: a clock may be wrong, so the server says what its own shows. */
  #otherTime(): Answer {
    const serverTime = new Date(this.#options.nowMs()).toISOString();
    return { status: 403, body: { error: "other-time", serverTime } };
  }

  /**
   * The second proof, where the owner turned one on: `authenticator`, the 6-digit code of the app,
   * or, where `standIn` allows it, `recoveryCode` in its place. It is asked only of somebody who gave
   * a first proof already, and a wrong one is a wrong try like any other. Nothing is asked while no
   * second proof is turned on.
   *
   * A passkey is not asked for here: it signs in alone (`#passkeySignIn`), and a session that showed
   * one has its second proof already.
   */
  #secondProof(ask: Ask, standIn: boolean): Answer | Second {
    if (!this.#authenticator.on()) return { by: "none" };
    const { authenticator, recoveryCode } = ask.body;
    if (given(authenticator)) {
      // Never two in place of one: a recovery code is no help for a code that is wrong.
      if (given(recoveryCode)) return refused(400, "malformed");
      const result = this.#authenticator.check(authenticator, true);
      if (result === "ok") return { by: "authenticator" };
      const reason = result === "wrong" ? "wrong-code" : result;
      this.#audit("admin-authenticator-refused", ask.address, reason);
      return result === "wrong" ? refused(403, reason) : this.#otherTime();
    }
    if (standIn && given(recoveryCode)) {
      const code = this.#recovery.find(recoveryCode);
      if (code !== null) return { by: "recovery-code", code };
      this.#audit("admin-recovery-refused", ask.address, "wrong-code");
      return refused(403, "wrong-code");
    }
    return refused(403, "authenticator-needed");
  }

  /**
   * The password, and where the authenticator app is on, its code or a recovery code in its place.
   * Only both together are a try that succeeded. The password alone is answered with
   * `authenticator-needed`, which nobody hears who does not know the password.
   */
  async #signIn(ask: Ask): Promise<Answer> {
    const checked = await this.#check(ask, ask.body.password, false);
    if (typeof checked !== "string") return checked;
    const address = addressKey(ask.address);
    const epoch = this.#options.driver().epoch();
    if (epoch === null) {
      this.#throttle.giveBack(address);
      return refused(503, "starting");
    }
    const second = this.#secondProof(ask, true);
    if ("status" in second) {
      // The password was right and nothing else was tried: no guess was made.
      if (!given(ask.body.authenticator) && !given(ask.body.recoveryCode)) {
        this.#throttle.giveBack(address);
      }
      return second;
    }
    const replaces = secretOf(ask.request.headers, ask.https);
    const begun = this.#sessions.begin(
      checked,
      replaces,
      epoch,
      second.by === "recovery-code"
        ? { recoveryCode: second.code }
        : second.by === "authenticator"
          ? "proved"
          : "none",
    );
    if (begun === null) {
      return refused(403, second.by === "recovery-code" ? "wrong-code" : "wrong-password");
    }
    this.#throttle.succeeded(address);
    this.#audit("admin-signed-in", ask.address, undefined, second.by);
    return this.#begun(begun);
  }

  // Passkeys. One signs in alone: it is the password and the second proof in one.

  /**
   * The address passkeys belong to for the way this request came in: the configured public address
   * over HTTPS, or `localhost` with the port this server listens on for a browser on this machine.
   * Null: there is none. No header of the request is read for it.
   */
  #place(ask: Ask): Place | null {
    if (ask.https) return publicPlace(this.#options.config.publicUrl);
    const port = ask.request.socket.localPort;
    return port === undefined ? null : localPlace(port);
  }

  /**
   * Whether the page that asks was opened at that address, by the name the browser asked for. This
   * only says what the page shows. What a passkey signs is checked against the place itself.
   */
  #passkeysHere(ask: Ask): boolean {
    const place = this.#place(ask);
    if (place === null) return false;
    const { host } = new URL(place.origin);
    const { headers } = ask.request;
    const named = [headers.host ?? ""];
    const forwarded = headers["x-forwarded-host"];
    if (ask.https && typeof forwarded === "string" && !forwarded.includes(",")) {
      named.push(forwarded.trim());
    }
    const usual = ask.https ? /:443$/ : /:80$/;
    return named.some((name) => name.toLowerCase().replace(usual, "") === host);
  }

  #passkeyChanged(ask: Ask, change: PasskeyChange): void {
    this.#options.log.warn(`admin-${change.kind}`, {
      ...("cause" in change ? { result: change.cause } : {}),
      ...(this.#options.config.logAddresses ? { address: ask.address } : {}),
    });
    this.#options.onPasskey?.(change);
  }

  /** Why a passkey's answer is not taken, or null when it is. A count that went back is told. */
  #passkeyRefusal(ask: Ask, kind: "expired" | "wrong" | "counter" | "ok"): Answer | null {
    if (kind === "ok") return null;
    if (kind === "expired") {
      // No signature was looked at, so nothing was guessed.
      this.#throttle.giveBack(addressKey(ask.address));
      return refused(403, "passkey-expired");
    }
    this.#audit("admin-passkey-refused", ask.address, kind === "counter" ? "counter" : "wrong");
    if (kind === "counter") this.#passkeyChanged(ask, { kind: "passkey-refused" });
    return refused(403, "wrong-passkey");
  }

  /**
   * A question for a browser that wants to sign in with a passkey. The answer is the same whether
   * there is a passkey or none, and the question belongs to the browser that gets the cookie.
   */
  async #passkeyAsk(ask: Ask): Promise<Answer> {
    if (!this.hasAdmin()) return refused(409, "first-start");
    const place = this.#place(ask);
    if (place === null) return refused(409, "no-passkeys-here");
    const secret = newSecret();
    const options = await this.#passkeys.ask(askKeyOf(secret), place);
    return { ...ok({ options }), ask: secret };
  }

  /**
   * A passkey alone signs in. Its signature says that the person was checked, so nothing else is
   * asked, also where the authenticator app is on. Whatever is wrong with it, the answer is the
   * same: nobody learns here whether there is a passkey, or an authenticator app.
   */
  async #passkeySignIn(ask: Ask): Promise<Answer> {
    const limited = this.#tryRefusal(ask, "admin-passkey-refused");
    if (limited !== null) return limited;
    const address = addressKey(ask.address);
    const epoch = this.#options.driver().epoch();
    if (epoch === null) {
      this.#throttle.giveBack(address);
      return refused(503, "starting");
    }
    const asked = askSecretOf(ask.request.headers, ask.https);
    const checked =
      asked === null
        ? ({ kind: "expired" } as const)
        : await this.#passkeys.check(askKeyOf(asked), ask.body.passkey);
    const refusal = this.#passkeyRefusal(ask, checked.kind);
    if (refusal !== null || checked.kind !== "ok") return refusal ?? refused(403, "wrong-passkey");
    const replaces = secretOf(ask.request.headers, ask.https);
    const begun = this.#sessions.beginByPasskey(checked.use, replaces, epoch);
    if (begun === null) return this.#passkeyRefusal(ask, "wrong") ?? refused(403, "wrong-passkey");
    this.#throttle.succeeded(address);
    this.#audit("admin-signed-in", ask.address, undefined, "passkey");
    return this.#begun(begun);
  }

  /** Counts a try at a code. The answer that refuses it, or null when it may be looked at. */
  #tryRefusal(ask: Ask, audited: string): Answer | null {
    if (!this.hasAdmin()) return refused(409, "first-start");
    const wait = this.#throttle.take(addressKey(ask.address));
    if (wait === 0) return null;
    this.#audit(audited, ask.address, "rate-limited");
    return tooMany(wait);
  }

  /**
   * The password was lost: one recovery code allows a new one. The code is used up, every session
   * ends, and the browser that did it gets a new one.
   *
   * Where the authenticator app is on, its code is needed too: a recovery code stands in for one
   * proof, never for two. A stranger must not learn here whether the app is on, so only somebody
   * whose recovery code is right is told that the app's code is missing, or that it is of another
   * time. Everybody else hears `wrong-code`, whichever of the two was wrong.
   */
  #recover(ask: Ask): Promise<Answer> {
    const audited = "admin-recovery-refused";
    return this.#newPassword(ask, "recovery-code", audited, () => {
      const wrong = (): Answer => {
        this.#audit(audited, ask.address, "wrong-code");
        return refused(403, "wrong-code");
      };
      const code = this.#recovery.find(ask.body.code);
      if (!this.#authenticator.on()) return code === null ? wrong() : { code, used: () => {} };
      const { authenticator } = ask.body;
      if (!given(authenticator)) {
        if (code === null) return wrong();
        // Nothing was guessed: the one proof that was given is right.
        this.#throttle.giveBack(addressKey(ask.address));
        return refused(403, "authenticator-needed");
      }
      const result = this.#authenticator.check(authenticator, code !== null);
      if (code === null || result === "wrong") return wrong();
      if (result === "ok") return { code, used: () => {} };
      this.#audit("admin-authenticator-refused", ask.address, result);
      return this.#otherTime();
    });
  }

  /**
   * Everything was lost: the code a command on the server's machine printed allows a new password.
   * Every recovery code goes with it, so the page shows a new set next.
   */
  #reset(ask: Ask): Promise<Answer> {
    const audited = "admin-server-code-refused";
    return this.#newPassword(ask, "server-code", audited, () => {
      const result = this.#serverCode.check(ask.body.code);
      if (result === "ok") return { code: null, used: () => this.#serverCode.end() };
      const reason = result === "none" ? "no-code" : "wrong-code";
      this.#audit(audited, ask.address, reason);
      return refused(403, reason);
    });
  }

  /** `proof` looks at what was typed, after the try was counted. */
  async #newPassword(
    ask: Ask,
    how: ResetHow,
    audited: string,
    proof: () => Answer | { readonly code: number | null; readonly used: () => void },
  ): Promise<Answer> {
    const { password } = ask.body;
    const problem = passwordProblem(password);
    if (problem !== null) return refused(400, problem);
    const epoch = this.#options.driver().epoch();
    if (epoch === null) return refused(503, "starting");
    const address = addressKey(ask.address);
    const limited = this.#tryRefusal(ask, audited);
    if (limited !== null) return limited;
    const proved = proof();
    if ("status" in proved) return proved;
    const hashing = this.#passwords.hash(password as string);
    if (hashing === null) {
      // Nothing was used up, and the try was no guess.
      this.#throttle.giveBack(address);
      return refused(503, "server-busy");
    }
    // Before anything waits, so two that come at once cannot both use it.
    proved.used();
    const kept = await hashing;
    // The server's code turns the authenticator app off in the same transaction as the rest, and
    // removes every passkey.
    const turnedOff = how === "server-code" && this.#authenticator.on();
    const removed = how === "server-code" && this.#passkeys.count() > 0;
    const begun = this.#sessions.reset(proved.code, kept, epoch);
    if (begun === null) {
      this.#audit(audited, ask.address, "wrong-code");
      return refused(403, "wrong-code");
    }
    this.#throttle.succeeded(address);
    this.#options.log.warn("admin-password-reset", {
      result: how,
      ...(this.#options.config.logAddresses ? { address: ask.address } : {}),
    });
    this.#options.onReset?.(how);
    if (how === "server-code") {
      this.#authenticator.forget();
      this.#passkeys.forget();
    }
    if (turnedOff) {
      this.#authenticatorChanged(ask, { kind: "authenticator-off", cause: "server-code" });
    }
    if (removed) this.#passkeyChanged(ask, { kind: "passkey-removed", cause: "server-code" });
    this.#views.forget();
    return this.#begun(begun);
  }

  // With a session.

  readonly #own: Readonly<Record<string, SessionHandler>> = {
    "GET status": (ask) =>
      ok({
        ...(plain(this.#views.status(ask.https)) as object),
        offers: [
          ...offersOf(this.#options.data ?? null, false),
          ...(this.#options.openVault === undefined ? [] : ["create-vault"]),
          "rename-vault",
          "server-address",
        ],
      }),
    // The space vaults take, deleted files, and one side of a conflict (spec 007).
    "GET storage": () => ok(plain(this.#views.counted("storage", () => this.#pages.storage()))),
    "GET deleted": (ask) =>
      this.#searches.take("all") ? ok(plain(this.#pages.deleted(ask.query))) : tooMany(5),
    "POST restore-deleted": (ask) => this.#pages.restoreDeleted(ask.body),
    "POST keep-server": (ask) => this.#pages.keep("server", ask.body),
    "POST keep-copy": (ask) => this.#pages.keep("copy", ask.body),
    "POST backup": () => this.#withData("POST backup", (data) => data.backupNow()),
    "POST export": (ask) => {
      const { vault } = ask.body;
      if (!isVaultName(vault) || !this.#options.config.vaults.includes(vault)) {
        return bad("unknown-vault");
      }
      return this.#withData("POST export", (data) => data.exportVault(vault));
    },
    "GET changes": () => ok(this.#views.changes()),
    "GET devices": (ask) => ok(plain(this.#views.devices(ask.query))),
    "GET vaults": () => ok(plain(this.#views.vaults())),
    "GET attention": () => ok(plain(this.#views.attention())),
    "GET holds": (ask) => ok(plain(this.#views.holds(ask.query))),
    "GET findings": (ask) => ok(plain(this.#views.findings(ask.query))),
    "GET alerts": (ask) => ok(plain(this.#views.alerts(ask.query))),
    "GET activity": (ask) => ok(plain(this.#views.activity(ask.query))),
    "GET files": async (ask) => {
      if (!this.#searches.take("all")) return tooMany(5);
      const files = await this.#views.files(ask.query);
      return files === null ? refused(503, "search-not-ready") : ok(plain(files));
    },
    "GET version": (ask) => this.#content(this.#views, "version", ask),
    "GET conflict": (ask) => this.#content(this.#views, "conflict", ask),
    "GET history": (ask) => {
      const history = this.#views.history(ask.query);
      return history === null ? refused(404, "unknown-target") : ok(plain(history));
    },
    "GET conflicts": (ask) => ok(plain(this.#views.conflicts(ask.query))),
    "GET undo-points": () => ok(plain(this.#views.undoPoints())),
    "GET settings": (ask) => ok(plain(this.#views.settings(ask.https))),
    "GET pairing": (ask) => ok(plain(this.#views.pairing(ask.query))),

    "POST sign-out": (ask, session) => {
      this.#sessions.end(session.id);
      this.#audit("admin-signed-out", ask.address);
      return { ...ok({ kind: "done" }), cookie: null };
    },
    "POST sign-out-everywhere": (ask) => {
      this.#sessions.endAll();
      this.#audit("admin-signed-out-everywhere", ask.address);
      return { ...ok({ kind: "done" }), cookie: null };
    },
    "GET account": (ask, session) => {
      const since = this.#authenticator.since();
      const place = this.#place(ask);
      const here = this.#passkeysHere(ask);
      return ok({
        recoveryCodes: {
          left: this.#recovery.left(),
          total: RECOVERY_CODES,
          saved: this.#recovery.saved(),
        },
        authenticator: {
          on: since !== null,
          since: since === null ? null : new Date(since).toISOString(),
          // A second proof was given for this session a short time ago, so none is asked again.
          proved: since !== null && this.#sessions.isSecondFresh(session),
        },
        passkeys: {
          // Whether one can be added and used at the address this page was opened at.
          here,
          // Where they work for a browser that comes this way. Null: nowhere, as no public address
          // is configured.
          address: place?.origin ?? null,
          // A passkey was shown for this session a short time ago: it allows a new password.
          proved: this.#sessions.isPasskeyFresh(session),
          most: MOST_PASSKEYS,
          list: this.#passkeys.list().map((passkey) => ({
            id: passkey.id,
            name: passkey.name,
            addedAt: new Date(passkey.createdAtMs).toISOString(),
            lastUsedAt:
              passkey.lastUsedAtMs === null ? null : new Date(passkey.lastUsedAtMs).toISOString(),
            // A password manager keeps it and has it on the owner's other devices.
            synced: passkey.backedUp,
            // A key to plug in or hold near, which nothing else holds.
            securityKey:
              !passkey.backedUp &&
              !passkey.transports.includes("internal") &&
              passkey.transports.some((way) => ["usb", "nfc", "ble"].includes(way)),
            // The address it belongs to, and whether that is the one of this page.
            address: passkey.rpId,
            here: here && passkey.rpId === place?.rpId,
          })),
        },
      });
    },
    "POST password": (ask) => this.#changePassword(ask),
    "POST reauth": async (ask, session) => {
      if (given(ask.body.passkey)) return this.#passkeyAgain(ask, session);
      const checked = await this.#check(ask, ask.body.password);
      if (typeof checked !== "string") return checked;
      this.#sessions.prove(session.id);
      this.#audit("admin-proved-again", ask.address);
      return ok({ kind: "done" });
    },
    "POST recovery-codes": (ask, session) => {
      if (!this.#sessions.isFresh(session)) return refused(403, "reauth-needed");
      const codes = this.#recovery.make();
      this.#audit("admin-recovery-codes-made", ask.address);
      return ok({ codes });
    },
    "POST recovery-codes-saved": (ask) => {
      if (this.#recovery.find(ask.body.code) === null) return refused(403, "wrong-code");
      this.#recovery.markSaved();
      this.#audit("admin-recovery-codes-saved", ask.address);
      return ok({ kind: "done" });
    },
    "POST authenticator-setup": (ask, session) => this.#authenticatorSetup(ask, session),
    "POST authenticator-on": (ask, session) => this.#authenticatorOn(ask, session),
    "POST authenticator-off": (ask, session) => this.#authenticatorOff(ask, session),
    "POST passkey-again": async (ask, session) => {
      const place = this.#place(ask);
      if (place === null) return refused(409, "no-passkeys-here");
      return ok({ options: await this.#passkeys.askAgain(session.id, place) });
    },
    "POST passkey-setup": (ask, session) => this.#passkeySetup(ask, session),
    "POST passkey-add": (ask, session) => this.#passkeyAdd(ask, session),
    "POST passkey-rename": (ask) => {
      const { id, name } = ask.body;
      if (typeof id !== "number" || !Number.isSafeInteger(id)) return bad("malformed");
      if (!isName(name, NAME_MAX)) return bad("bad-passkey-name");
      if (!this.#options.records.renamePasskey(id, name.trim())) {
        return refused(404, "unknown-passkey");
      }
      this.#audit("admin-passkey-renamed", ask.address);
      return ok({ kind: "done" });
    },
    "POST passkey-remove": (ask, session) => this.#passkeyRemove(ask, session),
    "POST passkey-password": (ask, session) => this.#passwordByPasskey(ask, session),
    "POST pair": (ask) => this.#pair(ask),
    "POST create-vault": (ask) => this.#createVault(ask),
    "POST rename-vault": (ask) => this.#renameVault(ask),
    "POST server-address": (ask, session) => this.#setServerAddress(ask, session),
    "POST remove-device": (ask) => this.#options.calls.removeDevice(ask.body),
    "POST rename-device": (ask) => this.#renameDevice(ask),
    "POST web-delete": (ask) => this.#webDelete(ask),
    "POST owner-action": (ask) => this.#ownerAction(ask),
    "POST restore-missing": (ask) => this.#restoreMissing(ask),
    "POST dismiss-alert": (ask) => this.#dismiss(ask, true),
    "POST bring-alert-back": (ask) => this.#dismiss(ask, false),
    "POST default-set": (ask) => {
      const { set } = ask.body;
      const isSet = typeof set === "string" && /^[a-z][a-z-]{0,31}$/.test(set);
      if (set !== null && !isSet) return bad("malformed");
      this.#options.records.setSetting("default-set", set as string | null);
      return ok({ kind: "done" });
    },
    // Whether a newer version exists (spec 011). Each is refused where the server has no such check.
    "POST update-check": async () => {
      const said = (await this.#options.updates?.checkNow()) ?? "off";
      return said === "checked" ? ok({ kind: "done" }) : ok({ kind: "refused", reason: said });
    },
    "POST update-switch": async (ask) => {
      const { on } = ask.body;
      const { updates } = this.#options;
      if (typeof on !== "boolean") return bad("malformed");
      if (updates === undefined || updates === null) return ok({ kind: "refused", reason: "off" });
      const said = await updates.turn(on);
      return said === "done" ? ok({ kind: "done" }) : ok({ kind: "refused", reason: said });
    },
    "POST update-dismiss": (ask) => {
      const { version, dismissed } = ask.body;
      if (typeof version !== "string" || typeof dismissed !== "boolean") return bad("malformed");
      return this.#options.updates?.dismiss(version, dismissed) === true
        ? ok({ kind: "done" })
        : refused(404, "unknown-target");
    },
  };

  /** A backup or an export. Without the functions the page is told, and it shows no button. */
  async #withData(
    name: keyof typeof NEEDS_DATA,
    run: (data: DataHook) => Promise<object>,
  ): Promise<Answer> {
    const data = this.#options.data ?? null;
    if (data === null) return missing(NEEDS_DATA[name]);
    try {
      return ok({ kind: "done", ...(await run(data)) });
    } catch (cause) {
      this.#options.log.error("admin-data-failed", { route: name, ...errorFields(cause) });
      return ok({ kind: "refused", reason: "not-done" });
    }
  }

  /** What notes hold is told as JSON text, and no browser may make a page of it. */
  #content(views: AdminViews, what: "version" | "conflict", ask: Ask): Answer {
    if (!this.#contents.take("all")) return tooMany(5);
    const found = views[what](ask.query);
    if (found === null) return refused(404, "unknown-target");
    return { ...ok(plain(found)), sandbox: true };
  }

  async #webDelete(ask: Ask): Promise<Answer> {
    const { vault, path, base } = ask.body;
    if (!isVaultName(vault) || !this.#options.config.vaults.includes(vault)) {
      return bad("unknown-vault");
    }
    const isPath = typeof path === "string" && path !== "" && path.length <= 4_096;
    if (!isPath || !isRevisionId(base)) return bad("malformed");
    const known = this.#options.journal.reads.version(vault, base);
    // The base names the file. A path that is another file's is a page that mixed two up.
    if (known === null || known.path !== path) return refused(404, "unknown-target");
    const result = await this.#options.driver().webChange({
      origin: "web",
      action: "delete",
      vault,
      path: known.path,
      base,
    });
    const said =
      result === null
        ? "not-started"
        : result.kind === "done"
          ? `${result.outcome}`
          : result.reason;
    this.#options.log.info("web-delete", { vault, result: said });
    if (result === null) return refused(503, "not-started");
    return ok(plain(result));
  }

  async #changePassword(ask: Ask): Promise<Answer> {
    const { current, password } = ask.body;
    const problem = passwordProblem(password);
    if (problem !== null) return refused(400, problem);
    const checked = await this.#check(ask, current);
    if (typeof checked !== "string") return checked;
    const hashing = this.#passwords.hash(password as string);
    if (hashing === null) return refused(503, "server-busy");
    const kept = await hashing;
    const epoch = this.#options.driver().epoch();
    if (epoch === null) return refused(503, "starting");
    const begun = this.#sessions.changePassword(checked, kept, epoch);
    if (begun === null) return refused(403, "wrong-password");
    this.#audit("admin-password-changed", ask.address);
    return this.#begun(begun);
  }

  // The authenticator app. Every change of it needs a fresh proof of the password.

  #authenticatorChanged(ask: Ask, change: AuthenticatorChange): void {
    this.#options.log.warn(`admin-${change.kind}`, {
      ...("cause" in change ? { result: change.cause } : {}),
      ...(this.#options.config.logAddresses ? { address: ask.address } : {}),
    });
    this.#options.onAuthenticator?.(change);
  }

  /**
   * Where the authenticator app is on, a change of it needs a second proof besides the fresh
   * password: the app's code or a recovery code, given now or a short time ago for this session. A
   * recovery code that is given now is used up. Null: it is proved, or there is nothing to prove.
   */
  #secondForChange(ask: Ask, session: Session): Answer | null {
    if (!this.#authenticator.on()) return null;
    const { authenticator, recoveryCode } = ask.body;
    if (!given(authenticator) && !given(recoveryCode)) {
      return this.#sessions.isSecondFresh(session) ? null : refused(403, "authenticator-needed");
    }
    const limited = this.#tryRefusal(ask, "admin-authenticator-refused");
    if (limited !== null) return limited;
    const second = this.#secondProof(ask, true);
    if ("status" in second) return second;
    if (
      second.by === "recovery-code" &&
      !this.#options.records.useRecoveryCode(second.code, this.#options.nowMs())
    ) {
      return refused(403, "wrong-code");
    }
    this.#throttle.succeeded(addressKey(ask.address));
    this.#sessions.proveSecond(session.id);
    return null;
  }

  /** Where this server is reached, as the browser that asks sees it: the entry's name in the app. */
  #hostOf(ask: Ask): string {
    const { publicUrl } = this.#options.config;
    const { origin } = ask.request.headers;
    const shown = publicUrl ?? origin ?? "";
    return URL.canParse(shown) ? new URL(shown).host : "server";
  }

  /**
   * Shows a new secret to set an app up with. Nothing is turned on or off by it: an app that is on
   * stays on until a code of the new one was typed.
   */
  #authenticatorSetup(ask: Ask, session: Session): Answer {
    if (!this.#sessions.isFresh(session)) return refused(403, "reauth-needed");
    const refusal = this.#secondForChange(ask, session);
    if (refusal !== null) return refusal;
    const secret = this.#authenticator.begin(session.id);
    this.#audit("admin-authenticator-shown", ask.address);
    return ok({ ...setupOf(secret, this.#hostOf(ask)), replaces: this.#authenticator.on() });
  }

  /** The first code of the app that was set up turns it on. */
  #authenticatorOn(ask: Ask, session: Session): Answer {
    if (!this.#sessions.isFresh(session)) return refused(403, "reauth-needed");
    const replaced = this.#authenticator.on();
    const result = this.#authenticator.confirm(session.id, ask.body.authenticator);
    if (result === "none") return refused(409, "no-setup");
    if (result === "other-time") return this.#otherTime();
    if (result === "wrong") return refused(403, "wrong-code");
    // Whoever typed it has the app at hand.
    this.#sessions.proveSecond(session.id);
    this.#authenticatorChanged(ask, {
      kind: replaced ? "authenticator-replaced" : "authenticator-on",
    });
    return ok({ kind: "done" });
  }

  #authenticatorOff(ask: Ask, session: Session): Answer {
    if (!this.#sessions.isFresh(session)) return refused(403, "reauth-needed");
    const refusal = this.#secondForChange(ask, session);
    if (refusal !== null) return refusal;
    if (this.#authenticator.off()) {
      this.#authenticatorChanged(ask, { kind: "authenticator-off", cause: "settings" });
    }
    return ok({ kind: "done" });
  }

  // Passkeys, with a session. Adding or removing one changes how the owner gets in, so it needs the
  // same fresh proofs as a change of the authenticator app.

  /**
   * A session shows its passkey again. That counts as the password given again and as the second
   * proof, as a sign-in with it does. Never together with a password: one proof is sent at a time.
   */
  async #passkeyAgain(ask: Ask, session: Session): Promise<Answer> {
    if (given(ask.body.password)) return refused(400, "malformed");
    const limited = this.#tryRefusal(ask, "admin-passkey-refused");
    if (limited !== null) return limited;
    const checked = await this.#passkeys.checkAgain(session.id, ask.body.passkey);
    const refusal = this.#passkeyRefusal(ask, checked.kind);
    if (refusal !== null || checked.kind !== "ok") return refusal ?? refused(403, "wrong-passkey");
    if (!this.#options.records.usePasskey(checked.use, this.#options.nowMs())) {
      return this.#passkeyRefusal(ask, "wrong") ?? refused(403, "wrong-passkey");
    }
    this.#throttle.succeeded(addressKey(ask.address));
    this.#sessions.provePasskey(session.id);
    this.#audit("admin-proved-again", ask.address, undefined, "passkey");
    return ok({ kind: "done" });
  }

  /** What a browser needs to make a passkey. Nothing is added by it. */
  async #passkeySetup(ask: Ask, session: Session): Promise<Answer> {
    if (!this.#sessions.isFresh(session)) return refused(403, "reauth-needed");
    const refusal = this.#secondForChange(ask, session);
    if (refusal !== null) return refusal;
    const place = this.#place(ask);
    if (place === null) return refused(409, "no-passkeys-here");
    if (this.#passkeys.count() >= MOST_PASSKEYS) return refused(409, "too-many-passkeys");
    return ok({ options: await this.#passkeys.setup(session.id, place) });
  }

  /** The passkey the browser made is checked and kept. From then on it signs in. */
  async #passkeyAdd(ask: Ask, session: Session): Promise<Answer> {
    if (!this.#sessions.isFresh(session)) return refused(403, "reauth-needed");
    if (this.#authenticator.on() && !this.#sessions.isSecondFresh(session)) {
      return refused(403, "authenticator-needed");
    }
    const { name, passkey } = ask.body;
    if (!isName(name, NAME_MAX)) return bad("bad-passkey-name");
    const added = await this.#passkeys.add(session.id, passkey, name.trim());
    if (added.kind === "expired") return refused(409, "no-setup");
    if (added.kind === "exists") return refused(409, "passkey-exists");
    if (added.kind === "full") return refused(409, "too-many-passkeys");
    if (added.kind !== "added") {
      this.#audit("admin-passkey-refused", ask.address, "not-added");
      return refused(403, "wrong-passkey");
    }
    this.#passkeyChanged(ask, { kind: "passkey-added" });
    return ok({ kind: "done", id: added.id });
  }

  /** Removing the last one is as good as removing any: the password stays. */
  #passkeyRemove(ask: Ask, session: Session): Answer {
    const { id } = ask.body;
    if (typeof id !== "number" || !Number.isSafeInteger(id)) return bad("malformed");
    if (!this.#sessions.isFresh(session)) return refused(403, "reauth-needed");
    const refusal = this.#secondForChange(ask, session);
    if (refusal !== null) return refusal;
    if (!this.#options.records.removePasskey(id)) return refused(404, "unknown-passkey");
    this.#passkeyChanged(ask, { kind: "passkey-removed", cause: "settings" });
    return ok({ kind: "done" });
  }

  /**
   * A new password for an owner who forgot theirs and showed a passkey a moment ago. It is a route
   * of its own, so `POST password` goes on asking for the current password. Every session ends, and
   * every other proof stays as it is.
   */
  async #passwordByPasskey(ask: Ask, session: Session): Promise<Answer> {
    const { password } = ask.body;
    const problem = passwordProblem(password);
    if (problem !== null) return refused(400, problem);
    if (!this.#sessions.isPasskeyFresh(session)) return refused(403, "passkey-needed");
    const epoch = this.#options.driver().epoch();
    if (epoch === null) return refused(503, "starting");
    const hashing = this.#passwords.hash(password as string);
    if (hashing === null) return refused(503, "server-busy");
    const kept = await hashing;
    // The hash took its time: the passkey must still count, and the session still be there.
    if (!this.#sessions.isPasskeyFresh(session)) return refused(403, "passkey-needed");
    if (!this.#stillHere(secretOf(ask.request.headers, ask.https))) {
      return refused(401, "signed-out");
    }
    const begun = this.#sessions.setPassword(kept, epoch);
    if (begun === null) return refused(409, "first-start");
    this.#options.log.warn("admin-password-reset", {
      result: "passkey",
      ...(this.#options.config.logAddresses ? { address: ask.address } : {}),
    });
    this.#options.onReset?.("passkey");
    return this.#begun(begun);
  }

  /** While sync waits for the owner, nothing new joins it. */
  #pair(ask: Ask): Answer {
    const phase = this.#options.driver().phase().kind;
    if (phase === "held") return refused(409, "server-held");
    if (phase !== "serving") return refused(503, "starting");
    const { publicUrl } = this.#options.config;
    // Where the server is reached is the server's to say, when it knows.
    return this.#options.calls.pair(
      publicUrl === null ? ask.body : { ...ask.body, server: publicUrl },
    );
  }

  #renameDevice(ask: Ask): Answer {
    const { device, name } = ask.body;
    if (!isName(name, 100)) return bad("bad-device-name");
    const known = this.#options.tokens.list().find((row) => row.device === device && !row.removed);
    if (known === undefined) return refused(404, "unknown-device");
    this.#options.records.nameDevice(known.device, name.trim());
    this.#options.log.info("device-renamed", { device: known.device, vault: known.vault });
    return ok({ kind: "done" });
  }

  async #createVault(ask: Ask): Promise<Answer> {
    if (this.#options.openVault === undefined) {
      return missing("The vaults are named in the server's settings and opened when it starts.");
    }
    const { name, firstStart } = ask.body;
    if (!isName(name, 60)) return ok({ kind: "refused", reason: "bad-vault-name" });
    const trimmed = name.trim();
    const { config, records } = this.#options;
    const names = records.vaultNames();
    const shownOf = (id: string): string => names.get(id) ?? id;
    const notesId = "notes" as VaultId;
    const canReplaceNotes =
      firstStart === true &&
      config.vaultsExplicit !== true &&
      config.vaults.length === 1 &&
      config.vaults[0] === notesId &&
      !names.has(notesId) &&
      (this.#options.isVaultUntouched?.(notesId) ?? false);
    const conflict = config.vaults.some(
      (id) =>
        !(canReplaceNotes && id === notesId) && shownOf(id).toLowerCase() === trimmed.toLowerCase(),
    );
    if (conflict) return ok({ kind: "refused", reason: "vault-exists" });
    const allKnown = this.#options.allVaultIds?.() ?? new Set<string>(config.vaults);
    if (canReplaceNotes && trimmed.toLowerCase() === "notes") {
      records.addCreatedVault(notesId);
      records.nameVault(notesId, trimmed);
      this.#options.log.info("vault-created");
      return ok({ kind: "done", vault: notesId });
    }
    const vaultId = slugifyVaultId(trimmed, allKnown);
    const opened = await this.#options.openVault(vaultId);
    if (!opened) return refused(503, "not-started");
    records.addCreatedVault(vaultId);
    records.nameVault(vaultId, trimmed);
    if (canReplaceNotes && vaultId !== notesId) records.setRetiredDefaultVault(notesId);
    this.#options.log.info("vault-created");
    return ok({ kind: "done", vault: vaultId });
  }

  #renameVault(ask: Ask): Answer {
    const { vault, name } = ask.body;
    const { config, records } = this.#options;
    if (!isVaultName(vault) || !config.vaults.includes(vault)) {
      return refused(404, "unknown-vault");
    }
    if (!isName(name, 60)) return ok({ kind: "refused", reason: "bad-vault-name" });
    const trimmed = name.trim();
    const names = records.vaultNames();
    const shownOf = (id: string): string => names.get(id) ?? id;
    const conflict = config.vaults.some(
      (id) => id !== vault && shownOf(id).toLowerCase() === trimmed.toLowerCase(),
    );
    if (conflict) return ok({ kind: "refused", reason: "vault-exists" });
    records.nameVault(vault, trimmed);
    this.#options.log.info("vault-renamed");
    return ok({ kind: "done" });
  }

  #setServerAddress(ask: Ask, session: Session): Answer {
    if (!this.#sessions.isFresh(session)) return refused(403, "reauth-needed");
    const refusal = this.#secondForChange(ask, session);
    if (refusal !== null) return refusal;
    const { address } = ask.body;
    if (address === null || address === "") {
      this.#options.records.setPublicUrl(null);
      this.#audit("admin-address-changed", ask.address);
      return ok({ kind: "done" });
    }
    if (typeof address !== "string") return bad("malformed");
    const normalized = normalizePublicUrl(address, this.#options.config.allowPlainHttp);
    if (!normalized.ok) return ok({ kind: "refused", reason: normalized.reason });
    this.#options.records.setPublicUrl(normalized.url);
    this.#audit("admin-address-changed", ask.address);
    return ok({ kind: "done", address: normalized.url });
  }

  async #ownerAction(ask: Ask): Promise<Answer> {
    const { reads } = this.#options.journal;
    const body: Record<string, unknown> = { ...ask.body };
    const target = typeof body.target === "string" ? body.target : null;
    const kind = Object.hasOwn(TARGET_OF, `${body.action}`)
      ? TARGET_OF[body.action as OwnerActionKind]
      : undefined;
    if (kind !== undefined && target !== null && (body.vault ?? null) === null) {
      const vault = reads.vaultOfTarget(kind, target);
      if (vault === null) return ok({ kind: "refused", reason: "unknown-target" });
      body.vault = vault;
    }
    if (body.action === "restore-vault" && body.to !== undefined) {
      // The page names a time. The core wants the position the vault had then.
      const { vault, to } = body;
      const known = this.#options.config.vaults.find((name) => name === vault);
      if (known === undefined || !Number.isSafeInteger(to) || target !== null) {
        return bad("malformed");
      }
      const seq = reads.seqAt(known, to as number);
      if (seq === null) return ok({ kind: "refused", reason: "not-in-history" });
      body.target = `${seq}`;
    }
    delete body.to;
    return this.#options.calls.ownerAction(body);
  }

  /**
   * Puts a missing file back in the server's folder, as its newest version is (FR-141). The base is
   * the version the page showed, so a file that changed since is looked at again first.
   */
  async #restoreMissing(ask: Ask): Promise<Answer> {
    const { reads } = this.#options.journal;
    const { target, base } = ask.body;
    const isTarget = typeof target === "string" && target !== "" && target.length < 500;
    if (!isTarget || !isRevisionId(base)) return bad("malformed");
    const vault = reads.vaultOfTarget("finding", target);
    const finding = vault === null ? null : reads.finding(vault, target);
    const no = (reason: string): Answer => ok({ kind: "refused", reason });
    if (finding === null) return no("unknown-target");
    if (finding.state !== "held" && finding.state !== "flagged") return no("finding-not-open");
    if (finding.category !== "missing" || finding.latest === null) return no("finding-unusable");
    if (finding.latest !== base) return no("not-committed");
    return this.#options.calls.ownerAction({ action: "restore-file", vault, target: base, base });
  }

  #dismiss(ask: Ask, away: boolean): Answer {
    const { id } = ask.body;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) return bad("malformed");
    if (away) {
      const at = this.#views.alertAt(id);
      if (at === null) return refused(404, "unknown-target");
      this.#options.records.dismiss(id, at, this.#options.journal.oldestAlert());
    } else this.#options.records.bringBack(id);
    return ok({ kind: "done" });
  }
}
