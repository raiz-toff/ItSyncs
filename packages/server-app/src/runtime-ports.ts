/** The real clock, randomness and crypto behind the core's ports. */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  type AuthTag,
  authTagFromBytes,
  type CryptoPort,
  isAuthTag,
  type ServerEnv,
  toServerTimeMs,
} from "@obsidockd/protocol";

export function freshBytes(count: number): Uint8Array {
  return Uint8Array.from(randomBytes(count));
}

export const serverEnv: ServerEnv = {
  nowMs: () => toServerTimeMs(Date.now()),
  random: freshBytes,
};

export function sha256Bytes(data: string | Uint8Array): Buffer {
  return createHash("sha256").update(data).digest();
}

function lengthOf(value: number): Buffer {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value);
  return out;
}

/**
 * `CryptoPort` over HMAC-SHA-256 with the server's own secret. Every part is length-prefixed, so
 * moving a byte across a field boundary changes the tag.
 */
export class NodeCrypto implements CryptoPort {
  readonly #secret: Buffer;
  readonly #generation: number;

  constructor(secret: Uint8Array, generation = 1) {
    if (secret.length < 32) throw new RangeError("the server secret needs at least 32 bytes");
    this.#secret = Buffer.from(secret);
    this.#generation = generation;
  }

  hash(bytes: Uint8Array): Uint8Array {
    return Uint8Array.from(sha256Bytes(bytes));
  }

  tag(domain: string, fields: readonly Uint8Array[]): AuthTag {
    const mac = createHmac("sha256", this.#secret);
    const name = Buffer.from(domain, "utf8");
    mac.update(lengthOf(name.length)).update(name).update(lengthOf(fields.length));
    for (const field of fields) mac.update(lengthOf(field.length)).update(field);
    return authTagFromBytes(Uint8Array.from(mac.digest()));
  }

  verify(domain: string, fields: readonly Uint8Array[], tag: AuthTag): boolean {
    if (!isAuthTag(tag)) return false;
    const expected = Buffer.from(this.tag(domain, fields), "ascii");
    const given = Buffer.from(tag, "ascii");
    return expected.length === given.length && timingSafeEqual(expected, given);
  }

  generation(): number {
    return this.#generation;
  }
}
