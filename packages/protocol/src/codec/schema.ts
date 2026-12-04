/**
 * A small schema library. One declaration gives a message's strict decoder (wire rules W1 to W4),
 * its encoder, and its canonical byte encoding (rule W5, section 8). Fields are read and written in
 * the order the declaration lists them, and the canonical encoding never sorts them.
 */

import type { ByteSize, ChunkIndex, Counter, SafeCount, Seq, ServerTimeMs } from "../numbers.js";
import { isWellFormedString } from "../text.js";
import { ByteWriter } from "./bytes.js";
import {
  decodeByteSize,
  decodeChunkIndex,
  decodeCounter,
  decodeSafeCount,
  decodeSeq,
  decodeServerTimeMs,
  encodeCounter,
  encodeSeq,
} from "./numbers.js";
import { type Decoded, fail, ok } from "./result.js";

/**
 * Methods are declared with method syntax on purpose: their parameters then compare bivariantly,
 * so a `Codec<ByteSize>` is accepted where a `Codec<number>` is expected.
 */
export interface Codec<T> {
  decode(raw: unknown, at: string): Decoded<T>;
  encode(value: T): unknown;
  canon(value: T, out: ByteWriter): void;
}

export interface OptionalCodec<T> extends Codec<T> {
  readonly optional: true;
  /**
   * True for a field added after the first release, at the end of its message: while it is absent
   * the canonical bytes say nothing of it, so they are the bytes of the message as it was before the
   * field existed, and every digest of such a message stays what it was.
   */
  readonly added?: true;
}

type Shape = { readonly [key: string]: Codec<unknown> };

type Simplify<T> = { [K in keyof T]: T[K] } & {};
type Infer<C> = C extends Codec<infer T> ? T : never;
type RequiredKeys<S extends Shape> = {
  [K in keyof S]: S[K] extends OptionalCodec<unknown> ? never : K;
}[keyof S];
type OptionalKeys<S extends Shape> = Exclude<keyof S, RequiredKeys<S>>;
type InferObject<S extends Shape> = Simplify<
  { [K in RequiredKeys<S>]: Infer<S[K]> } & { [K in OptionalKeys<S>]?: Infer<S[K]> }
>;

function describe(raw: unknown): string {
  if (raw === null) return "null";
  if (Array.isArray(raw)) return "an array";
  return typeof raw;
}

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw);
}

export function isPlainRecord(raw: unknown): raw is Record<string, unknown> {
  return isRecord(raw);
}

function prefixed<T>(result: Decoded<T>, at: string): Decoded<T> {
  return result.ok ? result : fail(`${at}: ${result.reason}`);
}

/** A string checked by a guard. The identifier types are all strings. */
export function guardedString<T extends string>(
  name: string,
  guard: (value: unknown) => value is T,
): Codec<T> {
  return {
    decode: (raw, at) =>
      guard(raw)
        ? ok(raw)
        : fail(
            `${at}: not a valid ${name}${typeof raw === "string" ? "" : `, got ${describe(raw)}`}`,
          ),
    encode: (value) => value,
    canon: (value, out) => {
      out.string(value);
    },
  };
}

/** Any string with one UTF-8 form. */
export const text: Codec<string> = {
  decode: (raw, at) =>
    typeof raw === "string" && isWellFormedString(raw)
      ? ok(raw)
      : fail(`${at}: expected a well-formed string, got ${describe(raw)}`),
  encode: (value) => value,
  canon: (value, out) => {
    out.string(value);
  },
};

export const boolean: Codec<boolean> = {
  decode: (raw, at) =>
    typeof raw === "boolean" ? ok(raw) : fail(`${at}: expected a boolean, got ${describe(raw)}`),
  encode: (value) => value,
  canon: (value, out) => {
    out.boolean(value);
  },
};

/** A checked number on the wire (rule W3). Canonical form is 8 bytes, big-endian. */
function checkedNumber<T extends number>(decoder: (raw: unknown) => Decoded<T>): Codec<T> {
  return {
    decode: (raw, at) => prefixed(decoder(raw), at),
    encode: (value) => value,
    canon: (value, out) => {
      out.safeInteger(value);
    },
  };
}

export const safeCount: Codec<SafeCount> = checkedNumber(decodeSafeCount);
export const byteSize: Codec<ByteSize> = checkedNumber(decodeByteSize);
export const chunkIndex: Codec<ChunkIndex> = checkedNumber(decodeChunkIndex);
export const serverTimeMs: Codec<ServerTimeMs> = checkedNumber(decodeServerTimeMs);

/** A sequence: a decimal string on the wire (rule W2). */
export const seq: Codec<Seq> = {
  decode: (raw, at) => prefixed(decodeSeq(raw), at),
  encode: (value) => encodeSeq(value),
  canon: (value, out) => {
    out.bigint(value);
  },
};

export const counter: Codec<Counter> = {
  decode: (raw, at) => prefixed(decodeCounter(raw), at),
  encode: (value) => encodeCounter(value),
  canon: (value, out) => {
    out.bigint(value);
  },
};

/** Exactly this string. */
export function literal<T extends string>(value: T): Codec<T> {
  return {
    decode: (raw, at) =>
      raw === value ? ok(value) : fail(`${at}: expected "${value}", got ${describe(raw)}`),
    encode: (v) => v,
    canon: (v, out) => {
      out.string(v);
    },
  };
}

/** Exactly `true`, as `singleHost` states. */
export const literalTrue: Codec<true> = {
  decode: (raw, at) => (raw === true ? ok(true) : fail(`${at}: expected true`)),
  encode: (value) => value,
  canon: (_value, out) => {
    out.boolean(true);
  },
};

/** Exactly `null`, as the reserved envelope field must be (FR-092). */
export const emptyEnvelope: Codec<null> = {
  decode: (raw, at) =>
    raw === null ? ok(null) : fail(`${at}: the envelope field must be empty, got ${describe(raw)}`),
  encode: () => null,
  canon: (_value, out) => {
    out.absent();
  },
};

/** One of a closed set of strings. */
export function oneOf<T extends string>(name: string, values: readonly T[]): Codec<T> {
  return {
    decode: (raw, at) =>
      typeof raw === "string" && (values as readonly string[]).includes(raw)
        ? ok(raw as T)
        : fail(`${at}: not a valid ${name}`),
    encode: (value) => value,
    canon: (value, out) => {
      out.string(value);
    },
  };
}

/** The value, or JSON `null`. A missing field is not null (see `optional` for that). */
export function nullable<T>(inner: Codec<T>): Codec<T | null> {
  return {
    decode: (raw, at) => (raw === null ? ok(null) : inner.decode(raw, at)),
    encode: (value) => (value === null ? null : inner.encode(value)),
    canon: (value, out) => {
      if (value === null) out.absent();
      else {
        out.present();
        inner.canon(value, out);
      }
    },
  };
}

/** A field that may be missing. A missing field is left out of the decoded object. */
export function optional<T>(inner: Codec<T>): OptionalCodec<T> {
  return {
    optional: true,
    decode: (raw, at) => inner.decode(raw, at),
    encode: (value) => inner.encode(value),
    canon: (value, out) => inner.canon(value, out),
  };
}

/**
 * A field added to a message after its first release. It must be the last field of the message, or
 * be followed by such fields only. Absent, it leaves no trace in the canonical bytes.
 */
export function added<T>(inner: Codec<T>): OptionalCodec<T> {
  return { ...optional(inner), added: true };
}

export function array<T>(inner: Codec<T>): Codec<T[]> {
  return {
    decode: (raw, at) => {
      if (!Array.isArray(raw)) return fail(`${at}: expected an array, got ${describe(raw)}`);
      const out: T[] = [];
      for (let i = 0; i < raw.length; i++) {
        const item = inner.decode(raw[i], `${at}[${i}]`);
        if (!item.ok) return item;
        out.push(item.value);
      }
      return ok(out);
    },
    encode: (value) => value.map((item) => inner.encode(item)),
    canon: (value, out) => {
      out.u32(value.length);
      for (const item of value) inner.canon(item, out);
    },
  };
}

/** An array whose elements are distinct, such as a set of changes. */
export function uniqueArray<T extends string>(inner: Codec<T>): Codec<T[]> {
  const base = array(inner);
  return {
    decode: (raw, at) => {
      const r = base.decode(raw, at);
      if (r.ok && new Set(r.value).size !== r.value.length)
        return fail(`${at}: duplicate elements`);
      return r;
    },
    encode: base.encode,
    canon: base.canon,
  };
}

/**
 * A record. Unknown fields are ignored (rule W4). A required field that is missing, or null where
 * null is not allowed, fails the whole record.
 */
export function object<S extends Shape>(shape: S): Codec<InferObject<S>> {
  const keys = Object.keys(shape);
  type Out = InferObject<S>;
  return {
    decode: (raw, at) => {
      if (!isRecord(raw)) return fail(`${at}: expected an object, got ${describe(raw)}`);
      const out: Record<string, unknown> = {};
      for (const key of keys) {
        const field = shape[key] as Codec<unknown>;
        const isOptional = (field as Partial<OptionalCodec<unknown>>).optional === true;
        if (!Object.hasOwn(raw, key) || (isOptional && raw[key] === undefined)) {
          if (isOptional) continue;
          return fail(`${at}.${key}: missing`);
        }
        const value = field.decode(raw[key], `${at}.${key}`);
        if (!value.ok) return value;
        out[key] = value.value;
      }
      return ok(out as Out);
    },
    encode: (value) => {
      const source = value as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const key of keys) {
        const field = shape[key] as Codec<unknown>;
        const v = source[key];
        if (v === undefined && (field as Partial<OptionalCodec<unknown>>).optional === true)
          continue;
        out[key] = field.encode(v);
      }
      return out;
    },
    canon: (value, w) => {
      const source = value as Record<string, unknown>;
      for (const key of keys) {
        const field = shape[key] as Codec<unknown>;
        const v = source[key];
        if ((field as Partial<OptionalCodec<unknown>>).optional === true) {
          if (v === undefined) {
            if ((field as Partial<OptionalCodec<unknown>>).added !== true) w.absent();
          } else {
            w.present();
            field.canon(v, w);
          }
        } else {
          field.canon(v, w);
        }
      }
    },
  };
}

/** A record chosen by its string `kind` field. An unknown kind fails. */
export function variants<T extends { readonly kind: string }>(
  name: string,
  table: { readonly [K in T["kind"]]: Codec<Extract<T, { kind: K }>> },
): Codec<T> {
  const lookup = (kind: unknown): Codec<T> | null =>
    typeof kind === "string" && Object.hasOwn(table, kind)
      ? ((table as Record<string, unknown>)[kind] as Codec<T>)
      : null;
  return {
    decode: (raw, at) => {
      if (!isRecord(raw)) return fail(`${at}: expected an object, got ${describe(raw)}`);
      const codec = lookup(raw.kind);
      if (codec === null) return fail(`${at}.kind: not a known ${name} kind`);
      return codec.decode(raw, at);
    },
    encode: (value) => {
      const codec = lookup(value.kind);
      if (codec === null) throw new RangeError(`not a known ${name} kind`);
      return codec.encode(value);
    },
    canon: (value, out) => {
      const codec = lookup(value.kind);
      if (codec === null) throw new RangeError(`not a known ${name} kind`);
      codec.canon(value, out);
    },
  };
}

/** Reads the canonical bytes of a value. */
export function canonicalBytes<T>(codec: Codec<T>, value: T): Uint8Array {
  const out = new ByteWriter();
  codec.canon(value, out);
  return out.toBytes();
}
