/**
 * Asks whether a newer version of ItSyncs exists, and tells the owner on the admin page. The server
 * only tells: it never updates itself (specs/011-update-notice/spec.md).
 *
 * What is asked, and of whom: one `GET` of the newest release of the public repository, at GitHub's
 * public API. The request carries the five lines of `REQUEST_HEADERS` and nothing else: no version
 * of this server, no id, no name, no count, no cookie, no body. No other host is ever asked, and a
 * redirect is followed only when it stays at the same host.
 *
 * When: once shortly after the start and then once a day at most, each with a random spread, and
 * when the owner presses "Check now". The answer is kept in the admin data, so a restart does not
 * ask again within the day. Nothing is asked while the check is off, and nothing while there is no
 * admin who could see the answer.
 *
 * A check that got no usable answer is nothing to worry about: many servers have no way out to the
 * internet. It is told in one calm line on the page and in one `info` line of the log. It never
 * throws, never waits in anybody's way, and has nothing to do with sync.
 *
 * Nothing GitHub says is shown or trusted, but one thing: the version number, read by `parseVersion`.
 * The links the page shows are built here from the repository's fixed address and that number.
 */
import http from "node:http";
import https from "node:https";
import type { Logger } from "./log.js";

export const REPOSITORY = "raiz-toff/ItSyncs";
export const LATEST_RELEASE_URL = `https://api.github.com/repos/${REPOSITORY}/releases/latest`;
const RELEASES_PAGE = `https://github.com/${REPOSITORY}/releases`;

/** Everything the request says besides its first line and `Host`. */
export const REQUEST_HEADERS: Readonly<Record<string, string>> = {
  // GitHub refuses a request without one. It names the program, and no version of it.
  "User-Agent": "ItSyncs",
  Accept: "application/vnd.github+json",
  // The version of GitHub's API, which is the same for every server.
  "X-GitHub-Api-Version": "2022-11-28",
  Connection: "close",
};

export const DAY_MS = 24 * 60 * 60 * 1000;
/** The first check after a start comes this long after it, at the earliest. */
export const START_WAIT_MS = 30_000;
/** A random part of this is added, so that many servers started together do not ask together. */
export const START_SPREAD_MS = 5 * 60_000;
/** A random part of this is added to the day between two checks. */
export const DAY_SPREAD_MS = 30 * 60_000;
/** "Check now" asks once in this time, and not more often than this in an hour. */
export const NOW_GAP_MS = 60_000;
export const NOW_PER_HOUR = 10;
const HOUR_MS = 60 * 60_000;
/** The whole request, from the first byte sent to the last one read. */
export const TIMEOUT_MS = 8_000;
/** More than this is not read. The answer about one release is far smaller. */
export const MAX_ANSWER_BYTES = 1024 * 1024;
const MAX_REDIRECTS = 3;

const STATE = "update-state";
const SWITCH = "update-check";
const DISMISSED = "update-dismissed";

// Versions

export interface Version {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

const VERSION = /^v?(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;

/**
 * A released version: three numbers, with or without a `v` in front. Anything else is null: a
 * pre-release such as `1.0.0-rc.1`, a tag with other words, a text that is no tag at all.
 */
export function parseVersion(text: unknown): Version | null {
  if (typeof text !== "string" || text.length > 40) return null;
  const found = VERSION.exec(text);
  if (found === null) return null;
  return { major: Number(found[1]), minor: Number(found[2]), patch: Number(found[3]) };
}

export const versionText = ({ major, minor, patch }: Version): string =>
  `${major}.${minor}.${patch}`;

/** Below 0: `a` is older. Above 0: `a` is newer. */
export function compareVersions(a: Version, b: Version): number {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

/** Whether `found` is a released version newer than `running`. Texts that are no versions are not. */
export function isNewer(found: string | null, running: string): boolean {
  const [a, b] = [parseVersion(found), parseVersion(running)];
  return a !== null && b !== null && compareVersions(a, b) > 0;
}

/** The page of a release at GitHub, from our own reading of its version. Null: no version. */
export function releasePage(version: string | null): string | null {
  const parsed = parseVersion(version);
  return parsed === null ? null : `${RELEASES_PAGE}/tag/${versionText(parsed)}`;
}

// One request

export interface Answered {
  readonly status: number;
  /** Where a redirect points. Null: nowhere. */
  readonly location: string | null;
  readonly body: Uint8Array;
}

/** Why a request has no answer. */
export class NotAnswered extends Error {
  override readonly name = "NotAnswered";
  readonly why: "timeout" | "too-large" | "no-answer";
  constructor(why: "timeout" | "too-large" | "no-answer") {
    super(why);
    this.why = why;
  }
}

/** Sends one GET. It follows nothing and reads no more than `maxBytes`. */
export type Transport = (
  url: URL,
  headers: Readonly<Record<string, string>>,
  limits: { readonly timeoutMs: number; readonly maxBytes: number; readonly signal?: AbortSignal },
) => Promise<Answered>;

export const nodeTransport: Transport = (url, headers, { timeoutMs, maxBytes, signal }) =>
  new Promise((resolve, reject) => {
    const send = url.protocol === "https:" ? https.request : http.request;
    // A connection of its own, which is closed with the answer.
    const request = send(url, { method: "GET", headers, agent: false });
    let ended = false;
    const end = (run: () => void): void => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      request.destroy();
      run();
    };
    const timer = setTimeout(() => end(() => reject(new NotAnswered("timeout"))), timeoutMs);
    // The server stops: nothing waits for an answer nobody will read.
    signal?.addEventListener("abort", () => end(() => reject(new NotAnswered("no-answer"))), {
      once: true,
    });
    request.on("error", () => end(() => reject(new NotAnswered("no-answer"))));
    request.on("response", (response) => {
      const parts: Buffer[] = [];
      let size = 0;
      response.on("error", () => end(() => reject(new NotAnswered("no-answer"))));
      response.on("data", (part: Buffer) => {
        size += part.length;
        if (size > maxBytes) end(() => reject(new NotAnswered("too-large")));
        else parts.push(part);
      });
      response.on("end", () => {
        const { location } = response.headers;
        const answered: Answered = {
          status: response.statusCode ?? 0,
          location: typeof location === "string" ? location : null,
          body: Buffer.concat(parts),
        };
        end(() => resolve(answered));
      });
    });
    request.end();
  });

/** What one check found. */
export type Found =
  /** The newest release, as our own reading of its tag. */
  | { readonly kind: "release"; readonly version: string }
  /** No release that counts: none yet, a draft, a pre-release, or a tag that is no version. */
  | { readonly kind: "none" }
  | { readonly kind: "not-reached"; readonly why: NotReached; readonly status?: number };

export type NotReached =
  | "timeout"
  | "too-large"
  | "no-answer"
  | "rate-limited"
  | "not-json"
  | "redirect"
  | "status";

/** Reads GitHub's answer about the newest release. Only its tag and two yes-or-no fields count. */
export function readAnswer(answer: Answered): Found {
  const { status } = answer;
  // The repository has no release yet.
  if (status === 404) return { kind: "none" };
  if (status === 403 || status === 429) return { kind: "not-reached", why: "rate-limited", status };
  if (status !== 200) return { kind: "not-reached", why: "status", status };
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(answer.body));
  } catch {
    return { kind: "not-reached", why: "not-json" };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { kind: "not-reached", why: "not-json" };
  }
  const release = value as Readonly<Record<string, unknown>>;
  if (release.draft === true || release.prerelease === true) return { kind: "none" };
  const version = parseVersion(release.tag_name);
  return version === null ? { kind: "none" } : { kind: "release", version: versionText(version) };
}

/** Asks once. A redirect is followed only to the host that was asked, and only a few times. */
export async function askLatest(
  transport: Transport,
  url: URL,
  signal?: AbortSignal,
): Promise<Found> {
  let at = url;
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const answer = await transport(at, REQUEST_HEADERS, {
        timeoutMs: TIMEOUT_MS,
        maxBytes: MAX_ANSWER_BYTES,
        ...(signal === undefined ? {} : { signal }),
      });
      if (answer.status < 300 || answer.status >= 400) return readAnswer(answer);
      const next =
        answer.location !== null && answer.location !== "" && URL.canParse(answer.location, at.href)
          ? new URL(answer.location, at)
          : null;
      if (next === null || next.origin !== url.origin) break;
      at = next;
    }
    return { kind: "not-reached", why: "redirect" };
  } catch (cause) {
    return { kind: "not-reached", why: cause instanceof NotAnswered ? cause.why : "no-answer" };
  }
}

// What is kept, and when it is asked

/** The last check, as the admin data keeps it. */
interface Kept {
  readonly checkedAtMs: number;
  readonly reached: boolean;
  /** The newest release ever found, as its version. It stays through a check that reached nobody. */
  readonly latest: string | null;
}

/** What the page is told. */
export interface UpdateView {
  /** The version that runs. */
  readonly current: string;
  /** `off-by-setting`: turned off where the server is started, so the page cannot turn it on. */
  readonly check: "on" | "off" | "off-by-setting";
  readonly checkedAt: string | null;
  /** Null: not checked yet, or the check is off. */
  readonly result: "newer" | "current" | "not-reached" | null;
  /** A released version newer than the one that runs. Null: none is known. */
  readonly latest: string | null;
  /** That release's page at GitHub. */
  readonly releasePage: string | null;
  /** The owner hid the notice for `latest`. */
  readonly dismissed: boolean;
}

interface Settings {
  setting(name: string): string | null;
  setSetting(name: string, value: string | null): void;
}

export interface Timers {
  set(run: () => void, ms: number): unknown;
  clear(timer: unknown): void;
}

const NODE_TIMERS: Timers = {
  // The timer keeps no process alive.
  set: (run, ms) => setTimeout(run, ms).unref(),
  clear: (timer) => clearTimeout(timer as NodeJS.Timeout),
};

export interface UpdateCheckOptions {
  /** The version that runs. */
  readonly current: string;
  /** The setting `ITSYNCS_UPDATE_CHECK`. False: nothing is ever asked. */
  readonly allowed: boolean;
  readonly records: Settings;
  /** Nothing is asked while nobody could see the answer. */
  readonly hasAdmin: () => boolean;
  readonly log: Logger;
  readonly nowMs: () => number;
  /** For tests: the address asked in place of GitHub's. */
  readonly url?: string | null;
  readonly transport?: Transport;
  readonly timers?: Timers;
  /** A number from 0 up to 1. */
  readonly random?: () => number;
}

export class UpdateCheck {
  readonly #options: UpdateCheckOptions;
  readonly #url: URL;
  readonly #transport: Transport;
  readonly #timers: Timers;
  readonly #random: () => number;
  #kept: Kept | null;
  #timer: unknown = null;
  #running: Promise<void> | null = null;
  #started = false;
  readonly #stopped = new AbortController();
  /** There was an admin when the timer last rang. */
  #sawAdmin = false;
  /** When "Check now" asked, within the last hour. */
  #asked: number[] = [];
  #mark = 0;

  constructor(options: UpdateCheckOptions) {
    this.#options = options;
    this.#url = new URL(options.url ?? LATEST_RELEASE_URL);
    this.#transport = options.transport ?? nodeTransport;
    this.#timers = options.timers ?? NODE_TIMERS;
    this.#random = options.random ?? Math.random;
    this.#kept = keptOf(options.records.setting(STATE));
  }

  /** Whether the check is on: allowed where the server is started, and not turned off on the page. */
  on(): boolean {
    return this.#options.allowed && this.#options.records.setting(SWITCH) !== "off";
  }

  /** Sets the time of the next check. Nothing is asked here. */
  start(): void {
    this.#started = true;
    this.#sawAdmin = this.#options.hasAdmin();
    this.#plan();
  }

  /** Ends the timer and a request that is under way. Nothing is asked or kept after it. */
  stop(): void {
    this.#started = false;
    this.#unplan();
    this.#stopped.abort();
  }

  /** Resolves when no check is under way. */
  async idle(): Promise<void> {
    await this.#running;
  }

  /** A text that is another one whenever the page would show something else. */
  mark(): string {
    return `${this.#mark}`;
  }

  view(): UpdateView {
    const { current, allowed } = this.#options;
    const on = this.on();
    const kept = on ? this.#kept : null;
    const latest = kept !== null && isNewer(kept.latest, current) ? kept.latest : null;
    return {
      current,
      check: on ? "on" : allowed ? "off" : "off-by-setting",
      checkedAt: kept === null ? null : new Date(kept.checkedAtMs).toISOString(),
      result:
        kept === null
          ? null
          : !kept.reached
            ? "not-reached"
            : latest === null
              ? "current"
              : "newer",
      latest,
      releasePage: releasePage(latest),
      dismissed: latest !== null && this.#options.records.setting(DISMISSED) === latest,
    };
  }

  /**
   * The owner pressed "Check now". `too-soon`: it was asked a moment ago, or often in the last
   * hour, and nothing was asked again.
   */
  async checkNow(): Promise<"checked" | "too-soon" | "off"> {
    if (this.#stopped.signal.aborted || !this.on()) return "off";
    if (this.#running === null) {
      const now = this.#options.nowMs();
      this.#asked = this.#asked.filter((at) => at > now - HOUR_MS && at <= now);
      const last = this.#kept?.checkedAtMs ?? Number.NEGATIVE_INFINITY;
      const justNow = last <= now && now - last < NOW_GAP_MS;
      if (justNow || this.#asked.length >= NOW_PER_HOUR) return "too-soon";
      this.#asked.push(now);
    }
    await this.#check();
    this.#plan();
    return "checked";
  }

  /** The switch on the page. Turning it on asks at once, as "Check now" does. */
  async turn(on: boolean): Promise<"done" | "off-by-setting"> {
    if (!this.#options.allowed) return on ? "off-by-setting" : "done";
    if (on === this.on()) return "done";
    this.#options.records.setSetting(SWITCH, on ? null : "off");
    this.#mark += 1;
    this.#options.log.info("update-check-turned", { result: on ? "on" : "off" });
    if (on) await this.checkNow();
    this.#plan();
    return "done";
  }

  /** Hides the notice for one version, or shows it again. False: that is not the version found. */
  dismiss(version: unknown, away: boolean): boolean {
    const { latest } = this.view();
    if (latest === null || version !== latest) return false;
    this.#options.records.setSetting(DISMISSED, away ? latest : null);
    this.#mark += 1;
    return true;
  }

  #unplan(): void {
    if (this.#timer !== null) this.#timers.clear(this.#timer);
    this.#timer = null;
  }

  /** The next check: a day and a little after the last one, and never at once after a start. */
  #plan(soon = false): void {
    this.#unplan();
    if (!this.#started || !this.on()) return;
    const now = this.#options.nowMs();
    const first = now + START_WAIT_MS + this.#random() * START_SPREAD_MS;
    const last = this.#kept?.checkedAtMs ?? null;
    // A clock that went back must not put the check off for longer than a day.
    const next =
      soon || last === null || last > now ? first : last + DAY_MS + this.#random() * DAY_SPREAD_MS;
    this.#timer = this.#timers.set(() => void this.#ring(), Math.max(first, next) - now);
  }

  /** The timer rang. Whatever goes wrong here stays here: nobody waits for it. */
  async #ring(): Promise<void> {
    this.#timer = null;
    try {
      if (!this.#started || !this.on()) return;
      const admin = this.#options.hasAdmin();
      // An owner who has just finished the first start reads about the check before it is made.
      if (!admin || !this.#sawAdmin) {
        this.#sawAdmin = admin;
        return this.#plan(true);
      }
      const last = this.#kept?.checkedAtMs ?? null;
      const now = this.#options.nowMs();
      // "Check now" asked meanwhile, and the day counts from then.
      if (last === null || last > now || now - last >= DAY_MS) await this.#check();
      this.#plan();
    } catch {
      this.#options.log.info("update-check", { result: "not-done" });
      // Tried again in a day. Nothing is read here that could go wrong a second time.
      if (this.#started && this.#timer === null) {
        this.#timer = this.#timers.set(() => void this.#ring(), DAY_MS);
      }
    }
  }

  /** One check at a time. Whoever asks while one is under way waits for that one. */
  #check(): Promise<void> {
    this.#running ??= this.#ask().finally(() => {
      this.#running = null;
    });
    return this.#running;
  }

  async #ask(): Promise<void> {
    const { log, records, nowMs, current } = this.#options;
    let found: Found;
    try {
      found = await askLatest(this.#transport, this.#url, this.#stopped.signal);
    } catch {
      found = { kind: "not-reached", why: "no-answer" };
    }
    // Stopped or turned off while the answer was on its way: it is not kept.
    if (this.#stopped.signal.aborted || !this.on()) return;
    const before = this.#kept?.latest ?? null;
    const latest = found.kind === "release" ? found.version : found.kind === "none" ? null : before;
    this.#kept = { checkedAtMs: nowMs(), reached: found.kind !== "not-reached", latest };
    this.#mark += 1;
    const result =
      found.kind === "not-reached"
        ? found.why
        : found.kind === "none"
          ? "no-release"
          : isNewer(found.version, current)
            ? "newer"
            : "current";
    log.info("update-check", {
      result,
      ...(found.kind === "not-reached" && found.status !== undefined
        ? { status: found.status }
        : {}),
    });
    try {
      records.setSetting(STATE, JSON.stringify(this.#kept));
    } catch {
      // The answer holds in memory until the next start, which then asks again.
      log.info("update-check", { result: "not-kept" });
    }
  }
}

function keptOf(text: string | null): Kept | null {
  if (text === null) return null;
  try {
    const value = JSON.parse(text) as Partial<Kept> | null;
    if (typeof value !== "object" || value === null) return null;
    const { checkedAtMs, reached, latest } = value;
    if (typeof checkedAtMs !== "number" || !(Math.abs(checkedAtMs) <= 8.64e15)) return null;
    const version = parseVersion(latest);
    return {
      checkedAtMs,
      reached: reached === true,
      latest: version === null ? null : versionText(version),
    };
  } catch {
    return null;
  }
}
