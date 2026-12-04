/**
 * The event trace and its digest. The digest is a hash chain over a canonical byte encoding, so it
 * depends only on the recorded events and never on the Node version, the locale or ICU.
 *
 * Encoding, with every integer big-endian:
 *
 * - string: u32 byte length, then UTF-8, with no Unicode normalisation
 * - event: u64 index, u64 time, string kind, u32 field count, then each field's string key and value
 * - value: one tag byte, then 0 null; 1 boolean as one byte; 2 integer as a sign byte (1 when
 *   negative) and u64 magnitude; 3 string; 4 bytes as u32 length and raw bytes; 5 list as u32 count
 *   and values
 *
 * Chain: `head[0] = H(domainLabel("sim-trace"))` and `head[n + 1] = H(head[n] || event[n])`.
 */
import { ByteWriter, domainLabel } from "@obsidockd/protocol";

const DIGEST_BYTES = 32;
const HEX = "0123456789abcdef";

const TAG_NULL = 0;
const TAG_BOOLEAN = 1;
const TAG_INTEGER = 2;
const TAG_STRING = 3;
const TAG_BYTES = 4;
const TAG_LIST = 5;

export type TraceValue = null | boolean | number | string | Uint8Array | readonly TraceValue[];

/** Fields keep the order they were recorded in, because that order is part of the digest. */
export type TraceField = readonly [key: string, value: TraceValue];

export interface TraceEvent {
  readonly index: number;
  readonly time: number;
  readonly kind: string;
  readonly fields: readonly TraceField[];
}

/** SHA-256 of the input. The kernel passes the plain TypeScript implementation (rule K9). */
export type TraceHash = (bytes: Uint8Array) => Uint8Array;

export interface TraceOptions {
  hash: TraceHash;
  /** Keep every event for `sim replay --trace`. The digest is the same either way. */
  capture?: boolean;
}

function writeValue(out: ByteWriter, value: TraceValue): void {
  if (value === null) {
    out.u8(TAG_NULL);
  } else if (typeof value === "boolean") {
    out.u8(TAG_BOOLEAN).boolean(value);
  } else if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new RangeError("a trace number must be a safe integer");
    out
      .u8(TAG_INTEGER)
      .boolean(value < 0)
      .safeInteger(Math.abs(value));
  } else if (typeof value === "string") {
    out.u8(TAG_STRING).string(value);
  } else if (value instanceof Uint8Array) {
    out.u8(TAG_BYTES).u32(value.length);
    for (const byte of value) out.u8(byte);
  } else {
    out.u8(TAG_LIST).u32(value.length);
    for (const item of value) writeValue(out, item);
  }
}

/** The canonical bytes of one event. */
export function encodeTraceEvent(event: TraceEvent): Uint8Array {
  const out = new ByteWriter();
  out.safeInteger(event.index).safeInteger(event.time).string(event.kind).u32(event.fields.length);
  for (const [key, value] of event.fields) {
    out.string(key);
    writeValue(out, value);
  }
  return out.toBytes();
}

function snapshot(value: TraceValue): TraceValue {
  if (value instanceof Uint8Array) return value.slice();
  if (Array.isArray(value)) return Object.freeze(value.map(snapshot));
  return value;
}

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += `${HEX[byte >> 4]}${HEX[byte & 15]}`;
  return out;
}

export class Trace {
  private readonly hash: TraceHash;
  private readonly captured: TraceEvent[] | null;
  private head: Uint8Array;
  private count = 0;
  private lastTime = 0;

  constructor(options: TraceOptions) {
    this.hash = options.hash;
    this.captured = options.capture === true ? [] : null;
    this.head = this.digestOf(domainLabel("sim-trace"));
  }

  /** How many events have been recorded. */
  get length(): number {
    return this.count;
  }

  /** The chain head as 64 lowercase hex characters. */
  get digest(): string {
    return toHex(this.head);
  }

  /** Every recorded event. Only a capturing trace keeps them. */
  get events(): readonly TraceEvent[] {
    if (this.captured === null) throw new Error("this trace was created without capture");
    return this.captured;
  }

  /** Appends one event at a virtual time that is not before the previous event's. */
  record(time: number, kind: string, fields: readonly TraceField[] = []): TraceEvent {
    if (!Number.isSafeInteger(time) || time < 0) {
      throw new RangeError("a trace time must be a non-negative safe integer");
    }
    if (time < this.lastTime) throw new RangeError("trace time must not go backwards");
    if (kind.length === 0) throw new RangeError("a trace event needs a kind");
    const keys = new Set<string>();
    for (const [key] of fields) {
      if (keys.has(key)) throw new RangeError(`trace field "${key}" appears twice`);
      keys.add(key);
    }
    const event: TraceEvent = Object.freeze({
      index: this.count,
      time,
      kind,
      fields: Object.freeze(
        fields.map(([key, value]): TraceField => Object.freeze([key, snapshot(value)] as const)),
      ),
    });
    const encoded = encodeTraceEvent(event);
    const input = new Uint8Array(DIGEST_BYTES + encoded.length);
    input.set(this.head);
    input.set(encoded, DIGEST_BYTES);
    this.head = this.digestOf(input);
    this.count++;
    this.lastTime = time;
    this.captured?.push(event);
    return event;
  }

  private digestOf(input: Uint8Array): Uint8Array {
    const digest = this.hash(input);
    if (digest.length !== DIGEST_BYTES) throw new RangeError("the trace hash must return 32 bytes");
    return digest;
  }
}
