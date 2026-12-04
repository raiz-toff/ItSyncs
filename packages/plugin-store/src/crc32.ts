/** CRC-32. It finds accidental damage. It is no protection against someone who edits the store. */
const TABLE = ((): Uint32Array => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let bit = 0; bit < 8; bit++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/**
 * Eight tables, for eight bytes in each step ("slicing by 8"). The same sums as one byte at a time, in a
 * fraction of the time: staged content is summed on the main thread, so a large file must not hold it.
 */
const TABLES = ((): Uint32Array => {
  const tables = new Uint32Array(256 * 8);
  tables.set(TABLE);
  for (let n = 0; n < 256; n++) {
    let c = TABLE[n] as number;
    for (let k = 1; k < 8; k++) {
      c = (TABLE[c & 0xff] as number) ^ (c >>> 8);
      tables[k * 256 + n] = c;
    }
  }
  return tables;
})();

/** Words are read in the platform's order; the tables are for little-endian words. */
const LITTLE_ENDIAN = new Uint8Array(Uint32Array.of(1).buffer)[0] === 1;

export function crc32Bytes(bytes: Uint8Array): number {
  const t = TABLES;
  let c = 0xffffffff;
  let i = 0;
  // Byte by byte up to a 4-byte boundary, then eight bytes at a time as two words, then the rest.
  // A big-endian platform, which Obsidian has none of, sums byte by byte.
  const head = LITTLE_ENDIAN
    ? Math.min(bytes.length, (4 - (bytes.byteOffset % 4)) % 4)
    : bytes.length;
  for (; i < head; i++) c = (TABLE[(c ^ (bytes[i] as number)) & 0xff] as number) ^ (c >>> 8);
  const pairs = Math.floor((bytes.length - i) / 8);
  if (pairs > 0) {
    const words = new Uint32Array(bytes.buffer, bytes.byteOffset + i, pairs * 2);
    for (let w = 0; w < words.length; w += 2) {
      const a = c ^ (words[w] as number);
      const b = words[w + 1] as number;
      c =
        (t[1792 + (a & 0xff)] as number) ^
        (t[1536 + ((a >>> 8) & 0xff)] as number) ^
        (t[1280 + ((a >>> 16) & 0xff)] as number) ^
        (t[1024 + (a >>> 24)] as number) ^
        (t[768 + (b & 0xff)] as number) ^
        (t[512 + ((b >>> 8) & 0xff)] as number) ^
        (t[256 + ((b >>> 16) & 0xff)] as number) ^
        (t[b >>> 24] as number);
    }
    i += pairs * 8;
  }
  for (; i < bytes.length; i++)
    c = (TABLE[(c ^ (bytes[i] as number)) & 0xff] as number) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Over the UTF-16 code units, low byte first. */
export function crc32Text(text: string): number {
  let c = 0xffffffff;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    c = (TABLE[(c ^ unit) & 0xff] as number) ^ (c >>> 8);
    c = (TABLE[(c ^ (unit >>> 8)) & 0xff] as number) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}
