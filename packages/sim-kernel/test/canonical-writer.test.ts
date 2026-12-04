/**
 * The driver's effect digests (M2) are taken over bytes the kernel's own writer makes. They must be
 * the very bytes protocol's `ByteWriter` makes, or a trace digest would change meaning.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ByteWriter } from "@obsidockd/protocol";
import { CanonicalWriter } from "#src/driver.js";

type Write = (out: {
  u8(v: number): unknown;
  u32(v: number): unknown;
  string(v: string): unknown;
}) => void;

function both(write: Write): [Uint8Array, Uint8Array] {
  const ours = new CanonicalWriter();
  const theirs = new ByteWriter();
  write(ours);
  write(theirs);
  return [ours.toBytes(), theirs.toBytes()];
}

describe("the kernel's canonical writer matches protocol's ByteWriter byte for byte", () => {
  const strings = [
    "",
    "notes/a.md",
    "é",
    "naïve/日本語.md",
    "emoji 😀 in a path",
    "\u0000\u007f\u0080߿ࠀ￿",
    "x".repeat(5000),
  ];

  for (const text of strings) {
    test(`string ${JSON.stringify(text.slice(0, 20))}`, () => {
      const [ours, theirs] = both((out) => out.string(text));
      assert.deepEqual(ours, theirs);
    });
  }

  test("a mix of u8, u32 and strings that outgrows the first buffer", () => {
    const [ours, theirs] = both((out) => {
      for (let i = 0; i < 3000; i++) {
        out.u8(i);
        out.u32(i * 65537);
        out.string(`member ${i} ✓`);
      }
      out.u32(4294967295);
    });
    assert.deepEqual(ours, theirs);
  });

  test("raw bytes are written as u8 writes them", () => {
    const bytes = Uint8Array.from({ length: 3000 }, (_, i) => (i * 7) & 255);
    const ours = new CanonicalWriter().u8(6).bytes(bytes).toBytes();
    const theirs = new ByteWriter().u8(6);
    for (const byte of bytes) theirs.u8(byte);
    assert.deepEqual(ours, theirs.toBytes());
  });

  test("an unpaired surrogate and an out-of-range count throw as ByteWriter's do", () => {
    assert.throws(() => new CanonicalWriter().string("a\ud800b"), RangeError);
    assert.throws(() => new ByteWriter().string("a\ud800b"), RangeError);
    for (const bad of [-1, 1.5, 4294967296]) {
      assert.throws(() => new CanonicalWriter().u32(bad), RangeError);
    }
  });
});
