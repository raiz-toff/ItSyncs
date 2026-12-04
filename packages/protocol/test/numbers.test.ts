import assert from "node:assert/strict";
import { test } from "node:test";
import {
  bigintToBytes8,
  decodeByteSize,
  decodeChunkIndex,
  decodeCounter,
  decodeSafeCount,
  decodeSeq,
  decodeServerTimeMs,
  encodeCounter,
  encodeSeq,
  INT63_MAX,
  isCounter,
  isSafeCount,
  isSeq,
  parseDecimal63,
  SAFE_INTEGER_MAX,
  toByteSize,
  toChunkIndex,
  toCounter,
  toSafeCount,
  toSeq,
  toServerTimeMs,
} from "#src/index.js";

const hex = (bytes: Uint8Array): string =>
  [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

test("the limits are 2^63 - 1 and 2^53 - 1", () => {
  assert.equal(INT63_MAX, 9223372036854775807n);
  assert.equal(SAFE_INTEGER_MAX, 9007199254740991);
});

test("N1: a decimal string is accepted only in the exact grammar", () => {
  for (const good of ["0", "1", "10", "9007199254740993", "9223372036854775807"]) {
    const r = decodeSeq(good);
    assert.ok(r.ok, good);
    assert.equal(r.value, BigInt(good));
  }
  const bad = [
    "",
    "00",
    "01",
    "-0",
    "-1",
    "+1",
    " 1",
    "1 ",
    "1\n",
    "\n1",
    "1.0",
    "1e3",
    "0x10",
    "1_000",
    "١٢٣", // Arabic-Indic digits
    "９", // fullwidth digit
    "9223372036854775808", // 2^63
    "9999999999999999999", // 19 nines, above 2^63 - 1
    "10000000000000000000", // 20 digits
    "99999999999999999999999",
  ];
  for (const text of bad) {
    assert.equal(decodeSeq(text).ok, false, JSON.stringify(text));
    assert.equal(decodeCounter(text).ok, false, JSON.stringify(text));
  }
});

test("W2: a Seq or Counter is never a JSON number, bigint or other type", () => {
  for (const raw of [5, 0, 9007199254740991, 5n, null, undefined, true, {}, [], ["5"]]) {
    assert.equal(decodeSeq(raw).ok, false, String(raw));
    assert.equal(decodeCounter(raw).ok, false, String(raw));
  }
});

test("a decimal above 2^53 round-trips exactly through the wire form", () => {
  const values = [
    2n ** 53n - 1n,
    2n ** 53n,
    2n ** 53n + 1n,
    2n ** 53n + 2n,
    2n ** 62n + 12345n,
    INT63_MAX - 1n,
    INT63_MAX,
  ];
  for (const v of values) {
    const seq = toSeq(v);
    const text = encodeSeq(seq);
    assert.equal(text, v.toString(), "the text is the exact decimal");
    const back = decodeSeq(text);
    assert.ok(back.ok);
    assert.equal(back.value, v);
    const counter = decodeCounter(encodeCounter(toCounter(v)));
    assert.ok(counter.ok);
    assert.equal(counter.value, v);
  }
  // A number would have rounded 2^53 + 1 to 2^53. The wire text must not.
  assert.equal(encodeSeq(toSeq(2n ** 53n + 1n)), "9007199254740993");
});

test("round trip holds for a spread of generated values", () => {
  let state = 0x9e3779b97f4a7c15n;
  for (let i = 0; i < 500; i++) {
    state = (state * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n);
    const v = state >> 1n; // 0 to 2^63 - 1
    const back = decodeSeq(encodeSeq(toSeq(v)));
    assert.ok(back.ok);
    assert.equal(back.value, v);
  }
});

test("parseDecimal63 agrees with the decoders", () => {
  assert.equal(parseDecimal63("42"), 42n);
  assert.equal(parseDecimal63("9223372036854775808"), null);
  assert.equal(parseDecimal63(42), null);
});

test("N2: a checked number is a safe, non-negative integer", () => {
  const decoders = [decodeSafeCount, decodeByteSize, decodeChunkIndex, decodeServerTimeMs];
  for (const decode of decoders) {
    for (const good of [0, 1, 4294967296, 9007199254740991]) {
      const r = decode(good);
      assert.ok(r.ok, String(good));
      assert.equal(r.value, good);
    }
    const bad = [
      -1,
      1.5,
      0.1,
      9007199254740992, // 2^53, first unsafe integer
      1e300,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      "5",
      "",
      null,
      undefined,
      true,
      5n,
      [],
      {},
    ];
    for (const raw of bad) assert.equal(decode(raw).ok, false, String(raw));
  }
});

test("negative zero decodes as positive zero", () => {
  const r = decodeSafeCount(-0);
  assert.ok(r.ok);
  assert.ok(Object.is(r.value, 0));
});

test("the guards and constructors enforce the same ranges", () => {
  assert.ok(isSeq(0n));
  assert.ok(isSeq(INT63_MAX));
  assert.equal(isSeq(INT63_MAX + 1n), false);
  assert.equal(isSeq(-1n), false);
  assert.equal(isSeq(5), false);
  assert.equal(isCounter(5), false);
  assert.ok(isCounter(2n ** 60n));
  assert.ok(isSafeCount(SAFE_INTEGER_MAX));
  assert.equal(isSafeCount(SAFE_INTEGER_MAX + 1), false);
  assert.equal(isSafeCount(5n), false);

  assert.throws(() => toSeq(-1n), RangeError);
  assert.throws(() => toSeq(INT63_MAX + 1n), RangeError);
  assert.throws(() => toCounter(2n ** 63n), RangeError);
  assert.throws(() => toSafeCount(1.5), RangeError);
  assert.throws(() => toByteSize(-1), RangeError);
  assert.throws(() => toChunkIndex(2 ** 53), RangeError);
  assert.throws(() => toServerTimeMs(Number.NaN), RangeError);
  assert.equal(toSeq(0n), 0n);
  assert.equal(toByteSize(SAFE_INTEGER_MAX), SAFE_INTEGER_MAX);
});

test("N7: a Seq or Counter is eight bytes, big-endian", () => {
  // Expected bytes written out by hand.
  assert.equal(hex(bigintToBytes8(toSeq(0n))), "0000000000000000");
  assert.equal(hex(bigintToBytes8(toSeq(1n))), "0000000000000001");
  assert.equal(hex(bigintToBytes8(toSeq(256n))), "0000000000000100");
  assert.equal(hex(bigintToBytes8(toSeq(2n ** 53n + 1n))), "0020000000000001");
  assert.equal(hex(bigintToBytes8(toCounter(INT63_MAX))), "7fffffffffffffff");
});
