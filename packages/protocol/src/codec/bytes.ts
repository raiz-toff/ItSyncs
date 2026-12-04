import type { Counter, Seq } from "../numbers.js";
import { utf8Encode } from "../text.js";
import { bigintToBytes8 } from "./numbers.js";

const TWO_32 = 4294967296;

/** Writes the canonical byte encoding of wire-protocol section 8. */
export class ByteWriter {
  private readonly bytes: number[] = [];

  u8(value: number): this {
    this.bytes.push(value & 255);
    return this;
  }

  /** A 4-byte big-endian length or count. */
  u32(value: number): this {
    if (!Number.isInteger(value) || value < 0 || value >= TWO_32) {
      throw new RangeError("value does not fit in four bytes");
    }
    this.bytes.push((value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255);
    return this;
  }

  /** A safe integer: 8 bytes, big-endian. */
  safeInteger(value: number): this {
    if (!Number.isSafeInteger(value) || value < 0) throw new RangeError("not a safe integer");
    return this.u32(Math.floor(value / TWO_32)).u32(value % TWO_32);
  }

  /** `Seq` or `Counter`: 8 bytes, big-endian (rule N7). Throws outside 0 to 2^63 - 1. */
  bigint(value: Seq | Counter): this {
    for (const byte of bigintToBytes8(value)) this.bytes.push(byte);
    return this;
  }

  boolean(value: boolean): this {
    return this.u8(value ? 1 : 0);
  }

  /** A string: 4-byte big-endian length of its UTF-8 form, then those bytes. */
  string(value: string): this {
    const encoded = utf8Encode(value);
    this.u32(encoded.length);
    for (const byte of encoded) this.bytes.push(byte);
    return this;
  }

  /** Absent or null. */
  absent(): this {
    return this.u8(0);
  }

  /** Marks a present optional value. The caller then writes the value. */
  present(): this {
    return this.u8(1);
  }

  toBytes(): Uint8Array {
    return Uint8Array.from(this.bytes);
  }
}
