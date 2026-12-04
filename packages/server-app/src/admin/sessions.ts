/**
 * The admin's sessions. A session is a cookie with 256 random bits, of which only the SHA-256 is kept.
 *
 * - It ends after 12 hours without a request, and after 7 days in any case.
 * - A sign-in always makes a new one, whatever cookie came with it, so nobody can fix it beforehand.
 * - Its secret changes every hour. The one before works until the new one was used and a minute
 *   longer, so requests sent at once, or an answer that was lost, end nothing.
 * - It belongs to the epoch it began in. After a restore the epoch is another, and the owner signs in
 *   again (Principle VIII).
 * - It knows when the password was last given for it. What changes how the owner gets in asks for
 *   the password again when that is more than 5 minutes ago.
 * - It knows as well when a second proof was last given for it: a code of the authenticator app, or a
 *   recovery code in its place. That is kept in memory alone, so after a restart it is asked again.
 * - A passkey is the password and the second proof in one, so a session a passkey began has both.
 *   It knows as well when a passkey was last shown for it, in memory alone: only that allows a new
 *   password without the one before.
 */
import { randomBytes } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import type { EpochId } from "@obsidockd/protocol";
import type { AdminRecords, NewSession, PasskeyUse, SessionRecord } from "@obsidockd/server-store";
import { sha256Bytes } from "../runtime-ports.js";

export const IDLE_MS = 12 * 60 * 60 * 1000;
export const ABSOLUTE_MS = 7 * 24 * 60 * 60 * 1000;
export const ROTATE_MS = 60 * 60 * 1000;
export const GRACE_MS = 60 * 1000;
/** How often a session in use is written as seen. */
const SEEN_MS = 60 * 1000;
export const MOST_SESSIONS = 20;
/** How long a proof counts for a change of how the owner gets in. */
export const FRESH_MS = 5 * 60 * 1000;

/** Over HTTPS the browser itself refuses the name from any other host, and without `Secure`. */
export const SECURE_COOKIE = "__Host-itsyncs";
/** For a browser on this machine itself, over plain HTTP. */
export const LOCAL_COOKIE = "itsyncs-local";
const SECRET = /^[A-Za-z0-9_-]{43}$/;
/**
 * Before a passkey signs in there is no session, and the question it answers must still belong to
 * one browser. This cookie says which browser asked. It opens nothing by itself.
 */
export const SECURE_ASK_COOKIE = "__Host-itsyncs-ask";
export const LOCAL_ASK_COOKIE = "itsyncs-local-ask";

export interface Session {
  readonly id: number;
  readonly csrf: string;
  /** A new secret for the cookie, or null to leave it. */
  readonly secret: string | null;
  /** When the password was last given for it. */
  readonly provedAtMs: number;
}

export interface Begun {
  readonly secret: string;
  readonly csrf: string;
}

export const newSecret = (): string => randomBytes(32).toString("base64url");

/** The secret a cookie of this name carries, or null. A name sent twice is nobody's. */
function cookieSecret(headers: IncomingHttpHeaders, name: string): string | null {
  const found = (headers.cookie ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.startsWith(`${name}=`))
    .map((part) => part.slice(name.length + 1));
  const [secret] = found;
  return found.length === 1 && secret !== undefined && SECRET.test(secret) ? secret : null;
}

/** The session's secret from the cookies, or null. */
export function secretOf(headers: IncomingHttpHeaders, https: boolean): string | null {
  return cookieSecret(headers, https ? SECURE_COOKIE : LOCAL_COOKIE);
}

/** Which browser asked to sign in with a passkey, or null. */
export function askSecretOf(headers: IncomingHttpHeaders, https: boolean): string | null {
  return cookieSecret(headers, https ? SECURE_ASK_COOKIE : LOCAL_ASK_COOKIE);
}

/** It lasts as long as the question it belongs to. */
export function askCookieOf(secret: string, https: boolean, ms: number): string {
  const name = https ? SECURE_ASK_COOKIE : LOCAL_ASK_COOKIE;
  const secure = https ? "; Secure" : "";
  return `${name}=${secret}; Path=/; Max-Age=${ms / 1000}; HttpOnly; SameSite=Strict${secure}`;
}

/** `null` ends the cookie. */
export function cookieOf(secret: string | null, https: boolean): string {
  const name = https ? SECURE_COOKIE : LOCAL_COOKIE;
  const age = secret === null ? 0 : ABSOLUTE_MS / 1000;
  const secure = https ? "; Secure" : "";
  return `${name}=${secret ?? ""}; Path=/; Max-Age=${age}; HttpOnly; SameSite=Strict${secure}`;
}

export class Sessions {
  readonly #records: AdminRecords;
  readonly #nowMs: () => number;
  /** When each session last gave a second proof, by its number. */
  readonly #second = new Map<number, number>();
  /** When a passkey was last shown for each session, by its number. */
  readonly #passkey = new Map<number, number>();

  constructor(records: AdminRecords, nowMs: () => number) {
    this.#records = records;
    this.#nowMs = nowMs;
  }

  /** The session in force, or null. */
  find(secret: string | null, epoch: EpochId): Session | null {
    if (secret === null) return null;
    const now = this.#nowMs();
    const hash = sha256Bytes(secret);
    const row = this.#records.sessionByHash(hash);
    if (row === null) return null;
    if (row.epoch !== epoch || this.#over(row, now)) {
      this.#records.endSession(row.id);
      return null;
    }
    const kept = { id: row.id, csrf: row.csrf, secret: null, provedAtMs: row.provedAtMs };
    if (row.previous !== null && Buffer.from(row.previous).equals(hash)) {
      if (row.previousUntilMs === null) {
        // The answer with the new secret may have been lost, so another one is made after a while.
        return now - row.rotatedAtMs > GRACE_MS ? this.#rotated(row, hash, now) : kept;
      }
      return now < row.previousUntilMs ? kept : null;
    }
    if (row.previous !== null && row.previousUntilMs === null) {
      this.#records.endPrevious(row.id, now + GRACE_MS);
    }
    if (now - row.rotatedAtMs >= ROTATE_MS) return this.#rotated(row, hash, now);
    if (now - row.seenAtMs >= SEEN_MS) this.#records.seen(row.id, now);
    return kept;
  }

  #rotated(row: SessionRecord, used: Uint8Array, now: number): Session {
    const secret = newSecret();
    this.#records.rotate(row.id, sha256Bytes(secret), used, now);
    return { id: row.id, csrf: row.csrf, secret, provedAtMs: row.provedAtMs };
  }

  /** Over as well when the clock went back by more than a session may last. */
  #over(row: SessionRecord, now: number): boolean {
    const age = now - row.createdAtMs;
    return age >= ABSOLUTE_MS || age <= -ABSOLUTE_MS || now - row.seenAtMs >= IDLE_MS;
  }

  #fresh(epoch: EpochId): Begun & { readonly row: NewSession } {
    const secret = newSecret();
    const csrf = randomBytes(24).toString("base64url");
    return { secret, csrf, row: { hash: sha256Bytes(secret), csrf, epoch } };
  }

  /**
   * A session for the password that was just checked. Null when it was changed meanwhile.
   *
   * `second` says what was given besides the password: nothing, a proof that was checked already, or
   * the recovery code that stands in for it and is used up as the session begins. Null as well when
   * that code was used meanwhile.
   */
  begin(
    password: string,
    replaces: string | null,
    epoch: EpochId,
    second: "none" | "proved" | { readonly recoveryCode: number } = "none",
  ): Begun | null {
    const now = this.#nowMs();
    this.#records.endSessionsBefore(now - ABSOLUTE_MS, now - IDLE_MS);
    const old = replaces === null ? null : this.#records.sessionByHash(sha256Bytes(replaces));
    const begun = this.#fresh(epoch);
    const added = this.#records.addSession(
      password,
      begun.row,
      old?.id ?? null,
      now,
      MOST_SESSIONS,
      typeof second === "string" ? null : second.recoveryCode,
    );
    if (!added) return null;
    if (second !== "none") {
      const made = this.#records.sessionByHash(begun.row.hash);
      if (made !== null) this.proveSecond(made.id);
    }
    return begun;
  }

  /**
   * A session for a passkey whose signature was just checked. A passkey is the password and the
   * second proof in one, so the session has both. Null when the passkey was removed meanwhile, or
   * when a signature with this count or a later one was taken before.
   */
  beginByPasskey(use: PasskeyUse, replaces: string | null, epoch: EpochId): Begun | null {
    const now = this.#nowMs();
    this.#records.endSessionsBefore(now - ABSOLUTE_MS, now - IDLE_MS);
    const old = replaces === null ? null : this.#records.sessionByHash(sha256Bytes(replaces));
    const begun = this.#fresh(epoch);
    const added = this.#records.addSessionByPasskey(
      use,
      begun.row,
      old?.id ?? null,
      now,
      MOST_SESSIONS,
    );
    if (!added) return null;
    const made = this.#records.sessionByHash(begun.row.hash);
    if (made !== null) {
      this.proveSecond(made.id);
      this.#passkey.set(made.id, now);
    }
    return begun;
  }

  /** The admin and the first session. Null when there is an admin already. */
  createAdmin(password: string, epoch: EpochId): Begun | null {
    const begun = this.#fresh(epoch);
    const made = this.#records.createAccount(password, begun.row, this.#nowMs(), MOST_SESSIONS);
    return made ? begun : null;
  }

  /** A new password, and one session in place of all. Null when it was changed meanwhile. */
  changePassword(from: string, to: string, epoch: EpochId): Begun | null {
    const begun = this.#fresh(epoch);
    const now = this.#nowMs();
    return this.#records.changePassword(from, to, begun.row, now, MOST_SESSIONS) ? begun : null;
  }

  /**
   * A new password without the one before, and one session in place of all. `code` is the recovery
   * code that is used up, or null when the server's code allowed it, which also drops every recovery
   * code. Null when the recovery code was used meanwhile.
   */
  reset(code: number | null, password: string, epoch: EpochId): Begun | null {
    const begun = this.#fresh(epoch);
    const reset = { code, password, session: begun.row, dropCodes: code === null };
    return this.#records.resetAccount(reset, this.#nowMs(), MOST_SESSIONS) ? begun : null;
  }

  /**
   * A new password for an owner who showed a passkey a moment ago, and one session in place of all.
   * Every other proof stays as it is. Null when there is no admin.
   */
  setPassword(password: string, epoch: EpochId): Begun | null {
    const begun = this.#fresh(epoch);
    const reset = { code: null, password, session: begun.row, dropCodes: false };
    return this.#records.resetAccount(reset, this.#nowMs(), MOST_SESSIONS) ? begun : null;
  }

  /** Whether the password was given for it a short time ago. A clock that went back proves nothing. */
  isFresh(session: Session): boolean {
    const age = this.#nowMs() - session.provedAtMs;
    return age >= 0 && age < FRESH_MS;
  }

  /** The password was given again. */
  prove(id: number): void {
    this.#records.proveSession(id, this.#nowMs());
  }

  /** Whether a second proof was given for it a short time ago. */
  isSecondFresh(session: Pick<Session, "id">): boolean {
    const age = this.#nowMs() - (this.#second.get(session.id) ?? Number.NEGATIVE_INFINITY);
    return age >= 0 && age < FRESH_MS;
  }

  /** A second proof was given: a code of the authenticator app, or a recovery code in its place. */
  proveSecond(id: number): void {
    const now = this.#nowMs();
    for (const [other, at] of this.#second) {
      if (now - at >= FRESH_MS || now < at) this.#second.delete(other);
    }
    this.#second.set(id, now);
  }

  /** Whether a passkey was shown for it a short time ago: at its sign-in, or since. */
  isPasskeyFresh(session: Pick<Session, "id">): boolean {
    const age = this.#nowMs() - (this.#passkey.get(session.id) ?? Number.NEGATIVE_INFINITY);
    return age >= 0 && age < FRESH_MS;
  }

  /**
   * A passkey was shown for a session that is there already. It counts as the password given again
   * and as the second proof, as at a sign-in with it.
   */
  provePasskey(id: number): void {
    const now = this.#nowMs();
    for (const [other, at] of this.#passkey) {
      if (now - at >= FRESH_MS || now < at) this.#passkey.delete(other);
    }
    this.prove(id);
    this.proveSecond(id);
    this.#passkey.set(id, now);
  }

  end(id: number): void {
    this.#second.delete(id);
    this.#passkey.delete(id);
    this.#records.endSession(id);
  }

  endAll(): number {
    this.#second.clear();
    this.#passkey.clear();
    return this.#records.endAllSessions();
  }
}
