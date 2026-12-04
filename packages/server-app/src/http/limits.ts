/** The limits that keep one caller, or many, from using the server up. */
import { isIPv6 } from "node:net";

/** Sequenced requests, whose largest is one push or folder move. */
export const SEQUENCED_BODY_BYTES = 16 * 1024 * 1024;
/**
 * The same with no valid token, which costs the sender nothing. The core decodes and hashes the whole
 * body before it says `not-authorized`, and every ordinary request is far smaller than this.
 */
export const ANONYMOUS_SEQUENCED_BODY_BYTES = 256 * 1024;
export const SMALL_BODY_BYTES = 8 * 1024;
/** Deeper than any message nests. */
export const MAX_JSON_DEPTH = 32;

/** Operations of one push, and offers of one offer request (FR-021). */
export const ITEMS_PER_REQUEST = 200;
/**
 * Content inside a push: the largest file whose content a push may carry, and the most bytes of
 * content in one push. With base64 that is under half of `SEQUENCED_BODY_BYTES`, which still bounds
 * the whole request. A larger file goes through an upload session, in chunks, as before.
 */
export const INLINE_CONTENT_BYTES = 64 * 1024;
export const INLINE_REQUEST_BYTES = 4 * 1024 * 1024;
/**
 * Many contents in one download: the most further contents one answer carries, and the most bytes of
 * them. Each is whole and no larger than one slice of a download; a larger one is asked for alone,
 * in slices, as before.
 */
export const DOWNLOAD_MANY_CONTENTS = 200;
export const DOWNLOAD_MANY_BYTES = 4 * 1024 * 1024;
/** Held contents of one confirmation. A device asks about all of them at once. */
export const HASHES_PER_REQUEST = 20_000;

export const SEQUENCED_IN_FLIGHT = 1;
export const TRANSFERS_IN_FLIGHT = 4;
export const ANONYMOUS_IN_FLIGHT = 32;
export const ANONYMOUS_IN_FLIGHT_PER_ADDRESS = 4;
export const CONNECTIONS_PER_ADDRESS = 128;
export const LOGINS_PER_ADDRESS = 8;
export const TRANSFERS_TOTAL = 64;
/** Request bodies held in memory at once, from everybody, and from callers with no valid token. */
export const BODY_BUDGET_BYTES = 128 * 1024 * 1024;
export const ANONYMOUS_BODY_BUDGET_BYTES = 32 * 1024 * 1024;

export const ANONYMOUS_PER_MINUTE = 60;
export const PAIR_PER_MINUTE = 5;
export const PAIR_TOTAL_PER_MINUTE = 30;

/** Base64 adds a third, and the rest of the message fits in the allowance. */
export function transferBodyBytes(chunkSize: number): number {
  return Math.ceil(chunkSize * 1.4) + 64 * 1024;
}

/** A share of a fixed amount, taken and given back. */
export class Budget {
  readonly #limit: number;
  #used = 0;

  constructor(limit: number) {
    this.#limit = limit;
  }

  take(amount: number): boolean {
    if (this.#used + amount > this.#limit) return false;
    this.#used += amount;
    return true;
  }

  give(amount: number): void {
    this.#used -= amount;
  }

  get used(): number {
    return this.#used;
  }
}

/** How many of something each key has at once. */
export class InFlight {
  readonly #counts = new Map<string, number>();

  take(key: string, limit: number): boolean {
    const count = this.#counts.get(key) ?? 0;
    if (count >= limit) return false;
    this.#counts.set(key, count + 1);
    return true;
  }

  give(key: string): void {
    const count = (this.#counts.get(key) ?? 0) - 1;
    if (count > 0) this.#counts.set(key, count);
    else this.#counts.delete(key);
  }
}

const MINUTE_MS = 60_000;
const MAX_KEYS = 10_000;

interface Bucket {
  left: number;
  atMs: number;
}

/**
 * So many each minute for each key, refilled steadily. The number of keys kept is bounded: past it,
 * every key without a bucket shares one, so a caller with many addresses gains nothing by them.
 */
export class RateLimiter {
  readonly #perMinute: number;
  readonly #nowMs: () => number;
  readonly #buckets = new Map<string, Bucket>();
  #sweptAtMs = Number.NEGATIVE_INFINITY;

  constructor(perMinute: number, nowMs: () => number = Date.now) {
    this.#perMinute = perMinute;
    this.#nowMs = nowMs;
  }

  take(key: string): boolean {
    const bucket = this.#bucket(key);
    if (bucket.left < 1) return false;
    bucket.left--;
    return true;
  }

  /** Gives one back, when what it was taken for turned out to be allowed. */
  refund(key: string): void {
    const bucket = this.#bucket(key);
    bucket.left = Math.min(this.#perMinute, bucket.left + 1);
  }

  #bucket(key: string): Bucket {
    const now = this.#nowMs();
    let name = key;
    if (!this.#buckets.has(name) && this.#buckets.size >= MAX_KEYS) {
      this.#dropFull(now);
      if (this.#buckets.size >= MAX_KEYS) name = "";
    }
    const bucket = this.#buckets.get(name) ?? { left: this.#perMinute, atMs: now };
    const gained = (Math.max(0, now - bucket.atMs) / MINUTE_MS) * this.#perMinute;
    bucket.left = Math.min(this.#perMinute, bucket.left + gained);
    bucket.atMs = now;
    this.#buckets.set(name, bucket);
    return bucket;
  }

  /** A bucket that would be full by now says nothing its absence does not. */
  #dropFull(now: number): void {
    // Once a second at most, so a flood of addresses does not pay for a search each time.
    if (Math.abs(now - this.#sweptAtMs) < 1_000) return;
    this.#sweptAtMs = now;
    for (const [name, bucket] of this.#buckets) {
      if (now - bucket.atMs >= MINUTE_MS) this.#buckets.delete(name);
    }
  }
}

/** One IPv4 address, or the /64 an IPv6 address belongs to, since one caller owns all of it. */
export function addressKey(address: string): string {
  if (!isIPv6(address)) return address;
  const [head = "", tail] = address.split("%")[0]?.toLowerCase().split("::") ?? [];
  const before = head === "" ? [] : head.split(":");
  const after = tail === undefined || tail === "" ? [] : tail.split(":");
  const gap = tail === undefined ? 0 : Math.max(0, 8 - before.length - after.length);
  const groups = [...before, ...Array<string>(gap).fill("0"), ...after];
  return groups
    .slice(0, 4)
    .map((group) => group.replace(/^0+(?=.)/, ""))
    .join(":");
}
