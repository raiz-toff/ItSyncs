import assert from "node:assert/strict";
import { test } from "node:test";
import { crc32Bytes, crc32Text } from "#src/crc32.js";
import { Damage } from "#src/errors.js";
import { decodeValue, encodeValue } from "#src/value-codec.js";

const VALUES: readonly unknown[] = [
  null,
  "",
  "Grüße \u0000 😀 \ud800",
  0,
  -5,
  1.5,
  Number.MAX_SAFE_INTEGER,
  0n,
  -1n,
  (1n << 63n) - 1n,
  1n << 200n,
  true,
  [],
  {},
  [undefined, null, [1n]],
  { absent: undefined },
  new Uint8Array(),
  Uint8Array.from({ length: 256 }, (_, i) => i),
  { $big: "5" },
  { $object: { $bytes: "AA" } },
  { $x: 1, y: { $undefined: true } },
  { "": { a: [{ b: new Uint8Array([1]) }] } },
];

test("every value comes back exactly", () => {
  for (const value of VALUES) assert.deepEqual(decodeValue(encodeValue(value)), value);
});

test("what cannot come back is refused", () => {
  const cycle: unknown[] = [];
  cycle.push(cycle);
  for (const value of [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    -0,
    () => 1,
    Symbol("x"),
    new Map(),
    new Date(0),
    JSON.parse('{"__proto__":1}'),
  ]) {
    assert.throws(() => encodeValue(value), TypeError);
  }
  assert.throws(() => encodeValue(cycle), RangeError);
});

test("text no value has is damage", () => {
  for (const text of [
    "",
    "{",
    '{"$big":"5.0"}',
    '{"$big":"-0"}',
    '{"$big":"007"}',
    '{"$big":5}',
    '{"$big":"5","x":1}',
    '{"$bytes":"!"}',
    '{"$bytes":"AB"}',
    '{"$undefined":false}',
    '{"$object":null}',
    '{"$else":1}',
    '[{"__proto__":1}]',
  ]) {
    assert.throws(() => decodeValue(text), Damage, text);
  }
});

test("the checksum is CRC-32", () => {
  const bytes = Uint8Array.from("123456789", (letter) => letter.charCodeAt(0));
  assert.equal(crc32Bytes(bytes), 0xcbf43926);
  const units = Uint8Array.from([0x61, 0x00, 0xe4, 0x20]);
  assert.equal(crc32Text("a⃤"), crc32Bytes(units));
});
