/**
 * Number types of data-model section 1.1.
 *
 * `Seq` and `Counter` are `bigint` in memory (rule N3). A JavaScript number is exact only up to
 * 2^53 - 1, and a restart moves the next sequence forward by 2^32 to 2^33 (FR-115). The checked
 * types are `number`, validated where they enter the program.
 */

export type Seq = bigint & { readonly __brand: "Seq" };
export type Counter = bigint & { readonly __brand: "Counter" };
export type SafeCount = number & { readonly __brand: "SafeCount" };
export type ByteSize = number & { readonly __brand: "ByteSize" };
export type ChunkIndex = number & { readonly __brand: "ChunkIndex" };
export type ServerTimeMs = number & { readonly __brand: "ServerTimeMs" };

/** 2^63 - 1, the largest `Seq` and `Counter`. */
export const INT63_MAX = (1n << 63n) - 1n;
/** 2^53 - 1, the largest checked number. */
export const SAFE_INTEGER_MAX = 9007199254740991;

export function isSeq(value: unknown): value is Seq {
  return typeof value === "bigint" && value >= 0n && value <= INT63_MAX;
}

export function isCounter(value: unknown): value is Counter {
  return typeof value === "bigint" && value >= 0n && value <= INT63_MAX;
}

function isChecked(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function isSafeCount(value: unknown): value is SafeCount {
  return isChecked(value);
}
export function isByteSize(value: unknown): value is ByteSize {
  return isChecked(value);
}
export function isChunkIndex(value: unknown): value is ChunkIndex {
  return isChecked(value);
}
export function isServerTimeMs(value: unknown): value is ServerTimeMs {
  return isChecked(value);
}

/** Brands a `bigint` as a `Seq`. Throws `RangeError` outside 0 to 2^63 - 1. */
export function toSeq(value: bigint): Seq {
  if (!isSeq(value)) throw new RangeError("sequence out of range");
  return value;
}

/** Brands a `bigint` as a `Counter`. Throws `RangeError` outside 0 to 2^63 - 1. */
export function toCounter(value: bigint): Counter {
  if (!isCounter(value)) throw new RangeError("counter out of range");
  return value;
}

function checked(value: number, name: string): number {
  if (!isChecked(value)) throw new RangeError(`${name} is not a safe non-negative integer`);
  return value;
}

export function toSafeCount(value: number): SafeCount {
  return checked(value, "count") as SafeCount;
}
export function toByteSize(value: number): ByteSize {
  return checked(value, "byte size") as ByteSize;
}
export function toChunkIndex(value: number): ChunkIndex {
  return checked(value, "chunk index") as ChunkIndex;
}
export function toServerTimeMs(value: number): ServerTimeMs {
  return checked(value, "server time") as ServerTimeMs;
}
