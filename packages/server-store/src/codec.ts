/**
 * Records as JSON text, exactly: a `bigint` and bytes are written as tagged objects, so a sequence
 * above 2^53 and a digest come back as they went in (rule 4).
 */

const BIGINT = "$bigint";
const BYTES = "$bytes";

function toPlain(value: unknown): unknown {
  if (typeof value === "bigint") return { [BIGINT]: value.toString() };
  if (value instanceof Uint8Array) return { [BYTES]: Buffer.from(value).toString("base64") };
  if (Array.isArray(value)) return value.map(toPlain);
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key.startsWith("$") ? `$${key}` : key] = toPlain(item);
    }
    return out;
  }
  return value;
}

function fromPlain(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(fromPlain);
  if (typeof value !== "object" || value === null) return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === BIGINT) return BigInt(item as string);
    if (key === BYTES) return Uint8Array.from(Buffer.from(item as string, "base64"));
    out[key.startsWith("$$") ? key.slice(1) : key] = fromPlain(item);
  }
  return out;
}

export function encodeRecord(value: unknown): string {
  return JSON.stringify(toPlain(value));
}

export function decodeRecord<T>(text: unknown): T {
  return fromPlain(JSON.parse(text as string)) as T;
}
