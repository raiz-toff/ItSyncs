/**
 * A row's value as text. Big integers become decimal text and bytes become base64url, so nothing
 * depends on how a web view stores them. Fields this package does not know are kept as they are: a
 * core that adds an optional field needs no change here, and a field a row never had stays absent
 * (data-model section 3, "a store written before the field existed").
 */
import { base64UrlDecode, base64UrlEncode } from "@obsidockd/protocol";
import { Damage } from "./errors.js";

const BIG = "$big";
const BYTES = "$bytes";
const UNDEFINED = "$undefined";
const ESCAPED = "$object";
const INTEGER = /^(0|-?[1-9][0-9]*)$/;

/** The same data in types that JSON text keeps. Throws `TypeError` on what it cannot keep. */
export function toPlain(value: unknown): unknown {
  switch (typeof value) {
    case "string":
    case "boolean":
      return value;
    case "number":
      if (!Number.isFinite(value) || Object.is(value, -0)) {
        throw new TypeError("a stored number must be finite and not minus zero");
      }
      return value;
    case "bigint":
      return { [BIG]: value.toString() };
    case "undefined":
      return { [UNDEFINED]: true };
    case "object":
      return value === null ? null : objectToPlain(value);
    default:
      throw new TypeError(`a ${typeof value} cannot be stored`);
  }
}

function objectToPlain(value: object): unknown {
  if (value instanceof Uint8Array) return { [BYTES]: base64UrlEncode(value) };
  if (Array.isArray(value)) return value.map(toPlain);
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError("only plain data can be stored");
  }
  const out: Record<string, unknown> = {};
  let escaped = false;
  for (const [key, item] of Object.entries(value)) {
    if (key === "__proto__") throw new TypeError("a stored field cannot be named __proto__");
    if (key.startsWith("$")) escaped = true;
    out[key] = toPlain(item);
  }
  return escaped ? { [ESCAPED]: out } : out;
}

function fieldsFromPlain(value: object): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === "__proto__") throw new Damage("a field is named __proto__");
    out[key] = fromPlain(item);
  }
  return out;
}

/** The inverse of `toPlain`. Throws `Damage` on anything `toPlain` cannot have written. */
export function fromPlain(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(fromPlain);
  if (typeof value !== "object" || value === null) return value;
  const entries = Object.entries(value);
  const first = entries[0];
  if (first === undefined || !first[0].startsWith("$")) return fieldsFromPlain(value);
  const [tag, item] = first;
  if (entries.length === 1) {
    if (tag === BIG && typeof item === "string" && INTEGER.test(item)) return BigInt(item);
    if (tag === UNDEFINED && item === true) return undefined;
    if (tag === ESCAPED && typeof item === "object" && item !== null) return fieldsFromPlain(item);
    if (tag === BYTES && typeof item === "string") {
      const bytes = base64UrlDecode(item);
      if (bytes !== null && bytes !== undefined) return bytes;
    }
  }
  throw new Damage(`a value has an unknown form (${tag})`);
}

export function encodeValue(value: unknown): string {
  return JSON.stringify(toPlain(value));
}

export function decodeValue(text: string): unknown {
  let plain: unknown;
  try {
    plain = JSON.parse(text);
  } catch {
    throw new Damage("a value is not readable text");
  }
  return fromPlain(plain);
}
