/**
 * The authenticator app: a second proof the owner may turn on. The app and the server share a secret
 * of 160 random bits, and both make a 6-digit code from it and the time (RFC 6238 over RFC 4226):
 * HMAC-SHA-1, 6 digits, a new code every 30 seconds. These are the only settings every authenticator
 * app knows, so there is nothing to choose.
 *
 * - The code of now is accepted, and the one before and the one after it, for a clock that is a
 *   little off and for the time typing takes.
 * - A code works once, and none from before the last accepted one works at all.
 * - A code of a time further away is never accepted. It is told apart from a wrong one, so the page
 *   can say that a clock may be wrong. When that time is still to come, its code is refused for good,
 *   so that telling it gives nobody a code to wait for.
 * - A typed code is compared in constant time, and with every time that is looked at, so the answer
 *   takes as long whichever it was.
 *
 * A secret that is being set up is kept in memory alone, for the session that asked. The authenticator
 * that is on stays as it is until a code of the new one was typed.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { AdminRecords } from "@obsidockd/server-store";

export const STEP_MS = 30_000;
export const DIGITS = 6;
export const SECRET_BYTES = 20;
/** Steps each side of now whose code is accepted. */
export const NEAR_STEPS = 1;
/** How far from now a code is still known as one of another time: 15 hours each side. */
export const FAR_STEPS = (15 * 60 * 60 * 1000) / STEP_MS;
/** How long a secret that was shown waits for its first code. */
export const SETUP_MS = 30 * 60 * 1000;
/** The name the entry gets in the app, before the server's address. */
export const ISSUER = "ItSyncs";

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
/** More than six digits with every space a person may add. */
const MAX_TYPED = 20;

/** RFC 4648, without padding: what a person types into an app that cannot scan. */
export function base32(bytes: Uint8Array): string {
  let [bits, value, text] = [0, 0, ""];
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      text += BASE32.charAt((value >>> (bits - 5)) & 31);
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  return bits === 0 ? text : text + BASE32.charAt((value << (5 - bits)) & 31);
}

export const stepOf = (ms: number): number => Math.floor(ms / STEP_MS);

/** The code of one step (RFC 4226, section 5.3). */
export function codeAt(
  secret: Uint8Array,
  step: number,
  digits: number = DIGITS,
  algorithm: "sha1" | "sha256" | "sha512" = "sha1",
): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac(algorithm, secret).update(counter).digest();
  const at = (mac.at(-1) ?? 0) & 15;
  const number = mac.readUInt32BE(at) & 0x7fff_ffff;
  return `${number % 10 ** digits}`.padStart(digits, "0");
}

/** The six digits that were typed, without spaces and dashes. Null for what can be no code. */
export function typedDigits(typed: unknown): string | null {
  if (typeof typed !== "string" || typed.length > MAX_TYPED) return null;
  const plain = typed.replaceAll(/[\s-]/g, "");
  return /^[0-9]{6}$/.test(plain) ? plain : null;
}

export type Found =
  | { readonly kind: "near"; readonly steps: readonly number[] }
  /** A code of a time that is not now. */
  | { readonly kind: "far"; readonly step: number }
  | { readonly kind: "none" };

/**
 * Where the typed code belongs. With `far`, times further away are looked at too, all of them and
 * only when no near one fits.
 */
export function findSteps(secret: Uint8Array, typed: unknown, nowMs: number, far: boolean): Found {
  const digits = typedDigits(typed);
  // Compared in any case, so that what can be no code takes as long as one that is none.
  const given = Buffer.from(digits ?? "000000", "ascii");
  const now = stepOf(nowMs);
  const fits = (step: number): boolean =>
    step >= 0 && timingSafeEqual(given, Buffer.from(codeAt(secret, step), "ascii"));
  const near: number[] = [];
  for (let step = now - NEAR_STEPS; step <= now + NEAR_STEPS; step++) {
    if (fits(step) && digits !== null) near.push(step);
  }
  if (near.length > 0) return { kind: "near", steps: near };
  if (!far) return { kind: "none" };
  let found: number | null = null;
  for (let away = NEAR_STEPS + 1; away <= FAR_STEPS; away++) {
    for (const step of [now - away, now + away]) {
      if (fits(step) && digits !== null) found ??= step;
    }
  }
  return found === null ? { kind: "none" } : { kind: "far", step: found };
}

/** What the app is given: as a link, which a QR code holds too, and as a key to type. */
export interface Setup {
  /** The secret in base32, 32 letters and digits. */
  readonly key: string;
  readonly link: string;
  /** How the entry is called in the app: this server's address. */
  readonly name: string;
}

/** `host` tells two servers apart in the app's list. */
export function setupOf(secret: Uint8Array, host: string): Setup {
  const key = base32(secret);
  const label = `${encodeURIComponent(ISSUER)}:${encodeURIComponent(host)}`;
  // SHA-1, 6 digits and 30 seconds are what an app takes when nothing else is said. Not saying them
  // keeps the QR code small.
  const link = `otpauth://totp/${label}?secret=${key}&issuer=${encodeURIComponent(ISSUER)}`;
  return { key, link, name: host };
}

export type CodeResult = "ok" | "wrong" | "other-time";

interface Pending {
  readonly secret: Uint8Array;
  readonly atMs: number;
}

export class Authenticator {
  readonly #records: AdminRecords;
  readonly #nowMs: () => number;
  /** Secrets that were shown and wait for their first code, by the session that asked. */
  readonly #setups = new Map<number, Pending>();

  constructor(records: AdminRecords, nowMs: () => number) {
    this.#records = records;
    this.#nowMs = nowMs;
  }

  on(): boolean {
    return this.#records.authenticator() !== null;
  }

  /** Since when it is on, or null while it is off. */
  since(): number | null {
    return this.#records.authenticator()?.createdAtMs ?? null;
  }

  /**
   * Checks a typed code and uses it up. `far` also tells a code of another time apart from a wrong
   * one: only for somebody who gave another proof already.
   */
  check(typed: unknown, far: boolean): CodeResult {
    const kept = this.#records.authenticator();
    if (kept === null) return "wrong";
    const now = this.#nowMs();
    const found = findSteps(kept.secret, typed, now, far);
    if (found.kind === "near") {
      // Used up in the database, so of two that come at once only one is right.
      return found.steps.some((step) => this.#records.useAuthenticatorStep(step)) ? "ok" : "wrong";
    }
    if (found.kind === "none") return "wrong";
    // Its time is still to come: now that it was told, it never opens anything.
    if (found.step > stepOf(now)) this.#records.refuseAuthenticatorStep(found.step);
    return "other-time";
  }

  /** A new secret for this session to set an app up with. Nothing is on or off by it. */
  begin(session: number): Uint8Array {
    const now = this.#nowMs();
    for (const [id, setup] of this.#setups) {
      if (now - setup.atMs >= SETUP_MS || now < setup.atMs) this.#setups.delete(id);
    }
    const secret = randomBytes(SECRET_BYTES);
    this.#setups.set(session, { secret, atMs: now });
    return secret;
  }

  /**
   * The first code of the app that was set up: with it the authenticator is on, in place of the one
   * before. `none`: this session has no secret that waits.
   */
  confirm(session: number, typed: unknown): CodeResult | "none" {
    const now = this.#nowMs();
    const setup = this.#setups.get(session);
    if (setup === undefined || now - setup.atMs >= SETUP_MS || now < setup.atMs) return "none";
    const found = findSteps(setup.secret, typed, now, true);
    if (found.kind === "far") return "other-time";
    const step = found.kind === "near" ? found.steps.at(-1) : undefined;
    if (step === undefined) return "wrong";
    this.#records.setAuthenticator(setup.secret, step, now);
    this.#setups.clear();
    return "ok";
  }

  /** Turns it off. False when it was off. */
  off(): boolean {
    this.#setups.clear();
    return this.#records.removeAuthenticator();
  }

  /** Whatever was being set up is over: the account was reset. */
  forget(): void {
    this.#setups.clear();
  }
}
