/**
 * Pairing codes: single use, 10 minutes, and two forms of one secret. The long form travels in the
 * deep link. The short form is typed by hand.
 *
 * A wrong code names no pairing, so it counts against the short form of every open one, and the
 * fifth ends those short forms. The long form stays usable, because 256 random bits cannot be
 * guessed, so nobody can stop a pairing by sending wrong codes.
 */
import { randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type { DeviceId, VaultId } from "@obsidockd/protocol";
import type { RuntimeRecords } from "@obsidockd/server-store";
import { sha256Bytes } from "./runtime-ports.js";

export const CODE_LIFETIME_MS = 10 * 60 * 1000;
export const WRONG_TRIES = 5;
const MAX_OPEN = 20;
/** No letter or digit that is easily taken for another. */
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const SHORT_LENGTH = 8;

export interface NewPairing {
  /** Names the pairing. It is no secret and opens nothing. */
  readonly id: string;
  readonly vault: VaultId;
  readonly longCode: string;
  readonly shortCode: string;
  readonly expiresAtMs: number;
}

/** Where the codes' hashes are kept. Each call returns once its change is durable. */
export type PairingRecords = Pick<
  RuntimeRecords,
  "pairings" | "addPairing" | "usePairing" | "countWrongTry" | "dropPairingsBefore"
>;

export type PairingState =
  | { readonly kind: "waiting" }
  | { readonly kind: "connected"; readonly device: DeviceId }
  | { readonly kind: "expired" };

/** Pairings whose device is remembered, for the page that shows the code. */
const CONNECTED_KEPT = 100;

interface Pairing {
  /** The record's ID, or 0 when nothing keeps it. */
  readonly id: number;
  readonly vault: VaultId;
  readonly deviceName: string | null;
  /** The device the page connects again, kept in memory alone: a restart forgets it. */
  readonly replaces: DeviceId | null;
  readonly long: Buffer;
  readonly short: Buffer;
  readonly expiresAtMs: number;
  wrongTries: number;
  used: boolean;
}

export type Redeemed =
  | {
      readonly kind: "ok";
      readonly vault: VaultId;
      readonly deviceName: string | null;
      readonly replaces: DeviceId | null;
    }
  | { readonly kind: "refused"; readonly reason: "code-invalid" | "code-used" };

/** The hashes of a code as it was typed, taken as the long form and as the short one. */
function hashesOf(code: string): { readonly long: Buffer; readonly short: Buffer } {
  const short = code.replaceAll(/[\s-]/g, "").toUpperCase();
  return { long: sha256Bytes(code), short: sha256Bytes(short) };
}

export class PairingCodes {
  readonly #nowMs: () => number;
  readonly #records: PairingRecords | null;
  #open: Pairing[] = [];
  /** For the page that waits. Lost with a restart, which the page shows as an expired code. */
  readonly #names = new Map<string, Pairing>();
  readonly #connected = new Map<string, DeviceId>();

  /** With no records, everything is kept in memory alone. */
  constructor(nowMs: () => number = Date.now, records: PairingRecords | null = null) {
    this.#nowMs = nowMs;
    this.#records = records;
    this.#open = (records?.pairings() ?? []).map((row) => ({
      id: row.id,
      vault: row.vault,
      deviceName: row.deviceName,
      replaces: null,
      long: Buffer.from(row.longHash),
      short: Buffer.from(row.shortHash),
      expiresAtMs: row.expiresAtMs,
      wrongTries: row.wrongTries,
      used: row.used,
    }));
  }

  /** Null when too many codes are open. */
  create(
    vault: VaultId,
    deviceName: string | null,
    replaces: DeviceId | null = null,
  ): NewPairing | null {
    this.#dropExpired();
    if (this.#open.filter((pairing) => !pairing.used).length >= MAX_OPEN) return null;
    // Hexadecimal, so it never begins with a hyphen, which a command line takes for an option.
    const longCode = randomBytes(32).toString("hex");
    let shortCode = "";
    for (let i = 0; i < SHORT_LENGTH; i++) shortCode += ALPHABET.charAt(randomInt(ALPHABET.length));
    const expiresAtMs = this.#nowMs() + CODE_LIFETIME_MS;
    const long = sha256Bytes(longCode);
    const short = sha256Bytes(shortCode);
    const record = { vault, deviceName, longHash: long, shortHash: short, expiresAtMs };
    const id = this.#records?.addPairing(record) ?? 0;
    const pairing = {
      id,
      vault,
      deviceName,
      replaces,
      long,
      short,
      expiresAtMs,
      wrongTries: 0,
      used: false,
    };
    this.#open.push(pairing);
    const name = randomBytes(12).toString("hex");
    this.#names.set(name, pairing);
    return { id: name, vault, longCode, shortCode, expiresAtMs };
  }

  /** Uses a code up. Every open code is compared, in constant time, before anything is decided. */
  redeem(code: string): Redeemed {
    this.#dropExpired();
    const { long, short } = hashesOf(code);
    let found: Pairing | null = null;
    for (const pairing of this.#open) {
      const byLong = timingSafeEqual(pairing.long, long);
      const byShort = timingSafeEqual(pairing.short, short);
      if (byLong || (byShort && pairing.wrongTries < WRONG_TRIES)) found = pairing;
    }
    if (found === null) {
      if (this.#open.length > 0) this.#records?.countWrongTry();
      for (const pairing of this.#open) pairing.wrongTries++;
      return { kind: "refused", reason: "code-invalid" };
    }
    if (found.used) return { kind: "refused", reason: "code-used" };
    this.#records?.usePairing(found.id);
    found.used = true;
    return {
      kind: "ok",
      vault: found.vault,
      deviceName: found.deviceName,
      replaces: found.replaces,
    };
  }

  /** Remembers which device a code was used for, for the page that shows the code. */
  connected(code: string, device: DeviceId): void {
    const { long, short } = hashesOf(code);
    for (const [name, pairing] of this.#names) {
      if (!pairing.used) continue;
      if (!timingSafeEqual(pairing.long, long) && !timingSafeEqual(pairing.short, short)) continue;
      this.#connected.set(name, device);
    }
    for (const oldest of this.#connected.keys()) {
      if (this.#connected.size <= CONNECTED_KEPT) break;
      this.#connected.delete(oldest);
    }
  }

  /** How far a pairing is. One that is not known has expired. */
  stateOf(id: string): PairingState {
    this.#dropExpired();
    const device = this.#connected.get(id);
    if (device !== undefined) return { kind: "connected", device };
    const pairing = this.#names.get(id);
    return { kind: pairing !== undefined && !pairing.used ? "waiting" : "expired" };
  }

  #dropExpired(): void {
    const now = this.#nowMs();
    if (this.#open.every((pairing) => pairing.expiresAtMs > now)) return;
    this.#records?.dropPairingsBefore(now);
    this.#open = this.#open.filter((pairing) => pairing.expiresAtMs > now);
    for (const [name, pairing] of this.#names) {
      if (pairing.expiresAtMs <= now) this.#names.delete(name);
    }
  }
}

export function newDeviceId(): DeviceId {
  return `device-${randomBytes(16).toString("hex")}`;
}
