import { type AuthTag, authTagFromBytes, isAuthTag } from "../ids.js";
import type { CryptoPort } from "../ports/index.js";
import { hmacSha256, sha256 } from "../sha256.js";
import { utf8Encode } from "../text.js";

const TEST_SECRET = utf8Encode("obsidockd fixed test secret, never used outside tests");

export interface FixedSecretCryptoOptions {
  readonly secret?: Uint8Array;
  readonly generation?: number;
}

function lengthPrefix(length: number): Uint8Array {
  return Uint8Array.of(length >>> 24, (length >>> 16) & 255, (length >>> 8) & 255, length & 255);
}

/** Length-prefixes every part, so moving a byte across a field boundary changes the tag. */
function tagInput(domain: string, fields: readonly Uint8Array[]): Uint8Array {
  const domainBytes = utf8Encode(domain);
  const parts = [lengthPrefix(domainBytes.length), domainBytes, lengthPrefix(fields.length)];
  for (const field of fields) parts.push(lengthPrefix(field.length), field);
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}

/** The `CryptoPort` double: a test secret and the plain TypeScript SHA-256. */
export class FixedSecretCrypto implements CryptoPort {
  readonly #secret: Uint8Array;
  readonly #generation: number;

  constructor(options: FixedSecretCryptoOptions = {}) {
    this.#secret = Uint8Array.from(options.secret ?? TEST_SECRET);
    this.#generation = options.generation ?? 1;
  }

  hash(bytes: Uint8Array): Uint8Array {
    return sha256(bytes);
  }

  tag(domain: string, fields: readonly Uint8Array[]): AuthTag {
    return authTagFromBytes(hmacSha256(this.#secret, tagInput(domain, fields)));
  }

  verify(domain: string, fields: readonly Uint8Array[], tag: AuthTag): boolean {
    return isAuthTag(tag) && sameText(this.tag(domain, fields), tag);
  }

  generation(): number {
    return this.#generation;
  }

  /** The same secret and generation after a restart or a `rebuild-journal`. */
  reopen(): FixedSecretCrypto {
    return new FixedSecretCrypto({ secret: this.#secret, generation: this.#generation });
  }
}
