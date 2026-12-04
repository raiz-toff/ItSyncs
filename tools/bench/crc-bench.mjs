/**
 * The plugin store's CRC-32 against the one-byte-at-a-time way it had before: the same sums for every
 * length, and the time for a large file.
 *
 *   node tools/bench/crc-bench.mjs
 */
import { randomFillSync } from "node:crypto";
import { performance } from "node:perf_hooks";
import { crc32Bytes } from "../../packages/plugin-store/dist/src/crc32.js";

const TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let bit = 0; bit < 8; bit++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  TABLE[n] = c >>> 0;
}
function byteAtATime(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

for (let length = 0; length < 300; length++) {
  const bytes = randomFillSync(new Uint8Array(length));
  for (const offset of [0, 1, 3]) {
    const view = bytes.subarray(Math.min(offset, length));
    if (crc32Bytes(view) !== byteAtATime(view)) throw new Error(`not the same at ${length}+${offset}`);
  }
}
const big = randomFillSync(new Uint8Array(30 * 1024 * 1024));
if (crc32Bytes(big) !== byteAtATime(big)) throw new Error("not the same for 30 MiB");
const time = (fn) => {
  const began = performance.now();
  for (let i = 0; i < 3; i++) fn(big);
  return (performance.now() - began) / 3;
};
const before = time(byteAtATime);
const after = time(crc32Bytes);
console.log(`same sums for lengths 0 to 299 and 30 MiB`);
console.log(`30 MiB: one byte at a time ${before.toFixed(0)} ms, now ${after.toFixed(0)} ms (${(before / after).toFixed(1)}x)`);
