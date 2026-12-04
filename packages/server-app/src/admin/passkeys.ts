/**
 * Passkeys: a way in that needs no password and no code. A passkey is a key pair that a device or a
 * password manager keeps. The server keeps the public half, sends a random question, and checks the
 * signature that comes back. Everything about those signatures, and about what a passkey says of
 * itself when it is added, is checked by `@simplewebauthn/server`: nothing of it is read here.
 *
 * What is fixed here, and why:
 *
 * - **Where a passkey belongs.** A browser ties a passkey to an address, and signs that address into
 *   every answer. The address is the server's configured public address, when that is `https` and a
 *   name, or `localhost` with the port this server listens on, for a browser on the machine itself.
 *   It is never read from a header of the request, which whoever sends it chooses.
 * - **The person, not only the device.** A passkey alone signs in, so every signature must say that
 *   the person was checked (a fingerprint, a face, a PIN). One that does not is refused.
 * - **No user name.** A passkey is added so that the device finds it by itself, and the sign-in
 *   asks for any passkey of this address. So the server says to nobody which passkeys there are.
 * - **A question works once.** It is 32 random bytes, lasts 5 minutes, belongs to the browser or the
 *   session that asked for it, and is gone as soon as an answer to it is looked at.
 * - **The count.** A passkey that counts its signatures must count on. A count that does not is a
 *   sign of a copy: it is refused, and whoever asked tells the owner. A passkey that stays at 0 is
 *   one a password manager syncs, and is taken.
 * - **No statement about the make.** The server asks for none ("none"), so a passkey says nothing of
 *   who built it, and none is refused for its make.
 */
import { randomBytes } from "node:crypto";
import { isIP } from "node:net";
import type { AdminRecords, PasskeyRecord, PasskeyUse } from "@obsidockd/server-store";
import {
  type AuthenticationResponseJSON,
  generateAuthenticationOptions,
  generateRegistrationOptions,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";

/** How long a question waits for its answer. */
export const CHALLENGE_MS = 5 * 60 * 1000;
export const CHALLENGE_BYTES = 32;
export const MOST_PASSKEYS = 20;
/** Questions of browsers that are not signed in. The oldest goes when there are more. */
export const MOST_ASKS = 10_000;
export const NAME_MAX = 60;
/** ES256 and RS256: every passkey there is can make one of the two. */
export const ALGORITHMS = [-7, -257];
/** What the browser and the password manager show beside the address. */
export const RP_NAME = "ItSyncs";
export const USER_NAME = "admin";
const USER_SETTING = "passkey-user";
const TRANSPORTS: readonly string[] = [
  "ble",
  "cable",
  "hybrid",
  "internal",
  "nfc",
  "smart-card",
  "usb",
];
/** A passkey's own name, as text: up to 1023 bytes. */
const CREDENTIAL = /^[A-Za-z0-9_-]{1,1366}$/;

/** An address passkeys belong to. */
export interface Place {
  /** The name a browser ties the passkey to. */
  readonly rpId: string;
  /** The page's address as a browser signs it into every answer. */
  readonly origin: string;
}

/**
 * The place of the configured public address, or null when it is none passkeys work at: not `https`,
 * or a number in place of a name, which no browser takes.
 */
export function publicPlace(publicUrl: string | null): Place | null {
  if (publicUrl === null || !URL.canParse(publicUrl)) return null;
  const { protocol, hostname, origin } = new URL(publicUrl);
  if (protocol !== "https:" || hostname.startsWith("[") || isIP(hostname) !== 0) return null;
  return { rpId: hostname, origin };
}

/** For a browser on the server's own machine. `port` is the one this server listens on. */
export function localPlace(port: number): Place {
  return { rpId: "localhost", origin: `http://localhost:${port}` };
}

export type CheckResult =
  | { readonly kind: "ok"; readonly use: PasskeyUse; readonly passkey: PasskeyRecord }
  /** There is no question to answer: none was asked, it waited too long, or it was answered. */
  | { readonly kind: "expired" }
  | { readonly kind: "wrong" }
  /** The signature is right and its count is not later than the one before: a copy may exist. */
  | { readonly kind: "counter"; readonly passkey: PasskeyRecord };

export type AddResult =
  | { readonly kind: "added"; readonly id: number }
  | { readonly kind: "expired" | "wrong" | "exists" | "full" };

interface Pending {
  readonly challenge: string;
  readonly place: Place;
  readonly atMs: number;
}

const isJson = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The questions of one session: to show a passkey again, and to add one. */
const keyOf = (session: number, what: "prove" | "add"): string => `session ${session} ${what}`;

export class Passkeys {
  readonly #records: AdminRecords;
  readonly #nowMs: () => number;
  /** Questions that wait for their answer, by who asked. */
  readonly #pending = new Map<string, Pending>();

  constructor(records: AdminRecords, nowMs: () => number) {
    this.#records = records;
    this.#nowMs = nowMs;
  }

  list(): readonly PasskeyRecord[] {
    return this.#records.passkeys();
  }

  count(): number {
    return this.#records.passkeyCount();
  }

  /**
   * What a passkey calls the one admin. It is random and says nothing, and it stays the same, so a
   * device that is given a second passkey for this server replaces its first.
   */
  #user(): Uint8Array<ArrayBuffer> {
    const kept = this.#records.setting(USER_SETTING);
    if (kept !== null) return new Uint8Array(Buffer.from(kept, "base64url"));
    const made = randomBytes(16);
    this.#records.setSetting(USER_SETTING, made.toString("base64url"));
    return new Uint8Array(made);
  }

  #ask(key: string, place: Place): Uint8Array<ArrayBuffer> {
    const now = this.#nowMs();
    for (const [other, pending] of this.#pending) {
      if (now - pending.atMs >= CHALLENGE_MS || now < pending.atMs) this.#pending.delete(other);
    }
    const challenge = randomBytes(CHALLENGE_BYTES);
    // Put at the end, so the first is the oldest.
    this.#pending.delete(key);
    this.#pending.set(key, { challenge: challenge.toString("base64url"), place, atMs: now });
    while (this.#pending.size > MOST_ASKS) {
      const [oldest] = this.#pending.keys();
      if (oldest === undefined) break;
      this.#pending.delete(oldest);
    }
    return new Uint8Array(challenge);
  }

  /** The question, which is gone with this: no answer is looked at twice. */
  #take(key: string): Pending | null {
    const pending = this.#pending.get(key);
    this.#pending.delete(key);
    if (pending === undefined) return null;
    const age = this.#nowMs() - pending.atMs;
    return age >= 0 && age < CHALLENGE_MS ? pending : null;
  }

  /**
   * A question for any passkey of this place. `key` says who asked: a browser that is not signed in,
   * by its cookie, or a session. The answer is the same whether there is a passkey or none.
   */
  ask(key: string, place: Place): Promise<PublicKeyCredentialRequestOptionsJSON> {
    return generateAuthenticationOptions({
      rpID: place.rpId,
      challenge: this.#ask(key, place),
      timeout: CHALLENGE_MS,
      userVerification: "required",
      allowCredentials: [],
    });
  }

  /** A question for a session that shows its passkey again. */
  askAgain(session: number, place: Place): Promise<PublicKeyCredentialRequestOptionsJSON> {
    return this.ask(keyOf(session, "prove"), place);
  }

  /** What a browser needs to make a new passkey for this place. Nothing is added by it. */
  setup(session: number, place: Place): Promise<PublicKeyCredentialCreationOptionsJSON> {
    const here = this.list().filter((passkey) => passkey.rpId === place.rpId);
    return generateRegistrationOptions({
      rpName: RP_NAME,
      rpID: place.rpId,
      userID: this.#user(),
      userName: USER_NAME,
      userDisplayName: `${RP_NAME} ${USER_NAME}`,
      challenge: this.#ask(keyOf(session, "add"), place),
      timeout: CHALLENGE_MS,
      attestationType: "none",
      // A device that has one already says so, and makes no second.
      excludeCredentials: here.map((passkey) => ({
        id: Buffer.from(passkey.credential).toString("base64url"),
        transports: [...passkey.transports],
      })),
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
      supportedAlgorithmIDs: ALGORITHMS,
    });
  }

  /** The new passkey a browser made for the question `setup` asked. */
  async add(session: number, response: unknown, name: string): Promise<AddResult> {
    const pending = this.#take(keyOf(session, "add"));
    if (pending === null) return { kind: "expired" };
    if (!isJson(response)) return { kind: "wrong" };
    let verified: Awaited<ReturnType<typeof verifyRegistrationResponse>>;
    try {
      verified = await verifyRegistrationResponse({
        response: response as unknown as RegistrationResponseJSON,
        expectedChallenge: pending.challenge,
        expectedOrigin: pending.place.origin,
        expectedRPID: pending.place.rpId,
        requireUserVerification: true,
        supportedAlgorithmIDs: ALGORITHMS,
      });
    } catch {
      return { kind: "wrong" };
    }
    if (!verified.verified) return { kind: "wrong" };
    const { credential, credentialDeviceType, credentialBackedUp, aaguid } =
      verified.registrationInfo;
    if (!CREDENTIAL.test(credential.id)) return { kind: "wrong" };
    const bytes = new Uint8Array(Buffer.from(credential.id, "base64url"));
    if (this.#records.passkeyByCredential(bytes) !== null) return { kind: "exists" };
    const id = this.#records.addPasskey(
      {
        credential: bytes,
        publicKey: credential.publicKey,
        counter: credential.counter,
        transports: (credential.transports ?? []).filter((way) => TRANSPORTS.includes(way)),
        backupEligible: credentialDeviceType === "multiDevice",
        backedUp: credentialBackedUp,
        rpId: pending.place.rpId,
        aaguid,
        name,
      },
      this.#nowMs(),
      MOST_PASSKEYS,
    );
    if (id !== null) return { kind: "added", id };
    return { kind: this.count() >= MOST_PASSKEYS ? "full" : "exists" };
  }

  /**
   * Checks the signature a passkey gave for the question of `key`. Nothing is written: whoever asked
   * writes the new count with what the signature allows, in one stroke.
   */
  async check(key: string, response: unknown): Promise<CheckResult> {
    const pending = this.#take(key);
    if (pending === null) return { kind: "expired" };
    if (!isJson(response) || typeof response.id !== "string" || !CREDENTIAL.test(response.id)) {
      return { kind: "wrong" };
    }
    const passkey = this.#records.passkeyByCredential(
      new Uint8Array(Buffer.from(response.id, "base64url")),
    );
    // A passkey of another address is none here: its browser would not have offered it.
    if (passkey === null || passkey.rpId !== pending.place.rpId) return { kind: "wrong" };
    let verified: Awaited<ReturnType<typeof verifyAuthenticationResponse>>;
    try {
      verified = await verifyAuthenticationResponse({
        response: response as unknown as AuthenticationResponseJSON,
        expectedChallenge: pending.challenge,
        expectedOrigin: pending.place.origin,
        expectedRPID: pending.place.rpId,
        requireUserVerification: true,
        credential: {
          id: response.id,
          publicKey: new Uint8Array(passkey.publicKey),
          // The count is looked at below, so that a count that went back is told apart from a
          // signature that is wrong. With 0 here the library takes any count.
          counter: 0,
          transports: [...passkey.transports],
        },
      });
    } catch {
      return { kind: "wrong" };
    }
    if (!verified.verified || !verified.authenticationInfo.userVerified) return { kind: "wrong" };
    const { newCounter, credentialBackedUp } = verified.authenticationInfo;
    const counts = newCounter > 0 || passkey.counter > 0;
    if (counts && newCounter <= passkey.counter) return { kind: "counter", passkey };
    const use = { id: passkey.id, counter: newCounter, backedUp: credentialBackedUp };
    return { kind: "ok", use, passkey };
  }

  /** The answer of a session that shows its passkey again. */
  checkAgain(session: number, response: unknown): Promise<CheckResult> {
    return this.check(keyOf(session, "prove"), response);
  }

  /** Whatever was asked is over: the account was reset. */
  forget(): void {
    this.#pending.clear();
  }
}
