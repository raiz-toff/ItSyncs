import { type ContentHash, isContentHash } from "../../ids.js";
import type { ContentHasher } from "../../ports/index.js";
import { utf8Encode } from "../../text.js";
import { type ConformanceHarness, type KitReport, runKit } from "./harness.js";

const repeated = (length: number): Uint8Array => new Uint8Array(length).fill(0x61);

/** Fixed SHA-256 vectors, including the padding boundaries at 55, 56 and 64 bytes. */
const VECTORS: readonly { name: string; bytes: () => Uint8Array; hash: string }[] = [
  {
    name: "empty",
    bytes: () => new Uint8Array(0),
    hash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  },
  {
    name: "abc",
    bytes: () => utf8Encode("abc"),
    hash: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  },
  {
    name: "two-block message",
    bytes: () => utf8Encode("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
    hash: "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
  },
  {
    name: "55 bytes",
    bytes: () => repeated(55),
    hash: "9f4390f8d30c2dd92ec9f095b65e2b9ae9b0a925a5258e241c9f1e910f734318",
  },
  {
    name: "56 bytes",
    bytes: () => repeated(56),
    hash: "b35439a4ac6f0948b6d6f9e3c6af0f5f590ce20f1bde7090ef7970686ec6738a",
  },
  {
    name: "64 bytes",
    bytes: () => repeated(64),
    hash: "ffe054fe7ae0cb6dc65c3af9b61d5209f439851db43d0ba5997337df154668eb",
  },
  {
    name: "every byte value",
    bytes: () => Uint8Array.from({ length: 256 }, (_, i) => i),
    hash: "40aff2e9d2d8922e47afd4648e6967497158785fbd1da870e7110266bf944880",
  },
  {
    name: "one million bytes",
    bytes: () => repeated(1_000_000),
    hash: "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0",
  },
];

/** Rules of table-h-interfaces section 15 and FR-136. */
export function runContentHasherConformance(
  harness: ConformanceHarness<ContentHasher>,
): Promise<KitReport> {
  const { assert } = harness;
  return runKit(harness, "ContentHasher", {
    "the hash matches fixed SHA-256 vectors": async () => {
      const hasher = await harness.make();
      for (const { name, bytes, hash } of VECTORS) {
        const actual: ContentHash = await hasher.hash(bytes());
        assert.ok(isContentHash(actual), `${name} gives a content hash`);
        assert.equal(actual, `sha256:${hash}`, name);
      }
    },
    "the same bytes give the same hash": async () => {
      const hasher = await harness.make();
      const bytes = utf8Encode("repeat me");
      const first = await hasher.hash(bytes);
      assert.equal(await hasher.hash(bytes), first, "the same array");
      assert.equal(await hasher.hash(Uint8Array.from(bytes)), first, "a copy of the bytes");
    },
    "different bytes of the same length give different hashes": async () => {
      const hasher = await harness.make();
      const a = await hasher.hash(utf8Encode("content-a"));
      const b = await hasher.hash(utf8Encode("content-b"));
      assert.notEqual(a, b, "the hash depends on the content");
    },
    "only the bytes of the given view are hashed": async () => {
      const hasher = await harness.make();
      const backing = utf8Encode("xxabcyy");
      const view = new Uint8Array(backing.buffer, backing.byteOffset + 2, 3);
      assert.equal(
        await hasher.hash(view),
        "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
        "the view holds abc",
      );
    },
    "hashing does not change the bytes": async () => {
      const hasher = await harness.make();
      const bytes = utf8Encode("leave me alone");
      await hasher.hash(bytes);
      assert.deepEqual(bytes, utf8Encode("leave me alone"), "the bytes are unchanged");
    },
  });
}
