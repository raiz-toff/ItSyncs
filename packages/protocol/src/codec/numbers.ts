/**
 * The validating codec for the number types (data-model rules N1, N2, N7 and wire rules W2, W3).
 * This is the one module where `Number(`, `parseInt(` and `parseFloat(` may appear (rule B11), and
 * none is needed: a sequence never becomes a JavaScript number.
 */
import {
  type ByteSize,
  type ChunkIndex,
  type Counter,
  INT63_MAX,
  isSeq,
  type SafeCount,
  type Seq,
  type ServerTimeMs,
} from "../numbers.js";
import { type Decoded, fail, ok } from "./result.js";

/** N1: the decimal string grammar. */
const DECIMAL_GRAMMAR = /^(0|[1-9][0-9]{0,18})$/;

/** Parses a wire decimal string to a `bigint` in 0 to 2^63 - 1, or null. */
export function parseDecimal63(raw: unknown): bigint | null {
  if (typeof raw !== "string" || !DECIMAL_GRAMMAR.test(raw)) return null;
  const value = BigInt(raw);
  return value <= INT63_MAX ? value : null;
}

function decodeDecimal(raw: unknown, name: string): Decoded<bigint> {
  if (typeof raw !== "string") return fail(`${name} must be a decimal string, not ${typeof raw}`);
  const value = parseDecimal63(raw);
  if (value === null) {
    return fail(`${name} must match the decimal grammar and be at most 2^63 - 1`);
  }
  return ok(value);
}

export function decodeSeq(raw: unknown): Decoded<Seq> {
  return decodeDecimal(raw, "sequence") as Decoded<Seq>;
}

export function decodeCounter(raw: unknown): Decoded<Counter> {
  return decodeDecimal(raw, "counter") as Decoded<Counter>;
}

/** N2 and W3. Negative zero decodes as zero. */
function decodeChecked(raw: unknown, name: string): Decoded<number> {
  if (typeof raw !== "number") return fail(`${name} must be a JSON number, not ${typeof raw}`);
  if (!Number.isSafeInteger(raw)) return fail(`${name} must be a safe integer`);
  if (raw < 0) return fail(`${name} must not be negative`);
  return ok(raw === 0 ? 0 : raw);
}

export function decodeSafeCount(raw: unknown): Decoded<SafeCount> {
  return decodeChecked(raw, "count") as Decoded<SafeCount>;
}

export function decodeByteSize(raw: unknown): Decoded<ByteSize> {
  return decodeChecked(raw, "byte size") as Decoded<ByteSize>;
}

export function decodeChunkIndex(raw: unknown): Decoded<ChunkIndex> {
  return decodeChecked(raw, "chunk index") as Decoded<ChunkIndex>;
}

export function decodeServerTimeMs(raw: unknown): Decoded<ServerTimeMs> {
  return decodeChecked(raw, "server time") as Decoded<ServerTimeMs>;
}

/** The wire form of a `Seq`: a decimal string. */
export function encodeSeq(value: Seq): string {
  return value.toString(10);
}

/** The wire form of a `Counter`: a decimal string. */
export function encodeCounter(value: Counter): string {
  return value.toString(10);
}

/** N7: eight bytes, big-endian. A value outside 0 to 2^63 - 1 throws, because it would wrap silently. */
export function bigintToBytes8(value: Seq | Counter): Uint8Array {
  if (!isSeq(value)) throw new RangeError("value is outside 0 to 2^63 - 1");
  const view = new DataView(new ArrayBuffer(8));
  view.setBigUint64(0, value, false);
  return new Uint8Array(view.buffer);
}
