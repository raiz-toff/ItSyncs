/**
 * The little of the tar format a backup in one file needs: regular files, written and read in order.
 * Any tar program can list and unpack what this writes. This reads only what this wrote, and takes
 * anything else as damage.
 */
import { closeSync, fsyncSync, openSync, readSync, writeSync } from "node:fs";

const BLOCK = 512;
const NAME_BYTES = 100;
const PREFIX_BYTES = 155;
/** The largest size eleven octal digits can say. */
const OCTAL_LIMIT = 8 ** 11;
const CHUNK = 1 << 20;

/** The archive is cut off, changed, or not one this server wrote. */
export class TarDamagedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TarDamagedError";
  }
}

function writeAll(handle: number, bytes: Uint8Array): void {
  let written = 0;
  while (written < bytes.length) written += writeSync(handle, bytes, written);
}

/** Splits a long name at a `/` into the header's two fields. */
function splitName(name: string): { name: Buffer; prefix: Buffer } {
  const whole = Buffer.from(name, "utf8");
  if (whole.length <= NAME_BYTES) return { name: whole, prefix: Buffer.alloc(0) };
  for (let at = name.indexOf("/"); at >= 0; at = name.indexOf("/", at + 1)) {
    const prefix = Buffer.from(name.slice(0, at), "utf8");
    const rest = Buffer.from(name.slice(at + 1), "utf8");
    if (prefix.length <= PREFIX_BYTES && rest.length <= NAME_BYTES && rest.length > 0) {
      return { name: rest, prefix };
    }
  }
  throw new RangeError(`the name is too long for an archive: ${name}`);
}

function headerOf(name: string, size: number, mtimeSeconds: number): Buffer {
  const header = Buffer.alloc(BLOCK);
  const parts = splitName(name);
  parts.name.copy(header, 0);
  header.write("0000600\0", 100, "latin1");
  header.write("0000000\0", 108, "latin1");
  header.write("0000000\0", 116, "latin1");
  if (size < OCTAL_LIMIT) {
    header.write(`${size.toString(8).padStart(11, "0")}\0`, 124, "latin1");
  } else {
    // Larger than 8 GiB: the size as a binary number, marked by the first bit.
    header[124] = 0x80;
    header.writeBigUInt64BE(BigInt(size), 128);
  }
  header.write(`${Math.floor(mtimeSeconds).toString(8).padStart(11, "0")}\0`, 136, "latin1");
  header.fill(0x20, 148, 156);
  header.write("0", 156, "latin1");
  header.write("ustar\0", 257, "latin1");
  header.write("00", 263, "latin1");
  parts.prefix.copy(header, 345);
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
  return header;
}

/** Writes an archive to a file that must not be there yet. */
export class TarWriter {
  readonly #handle: number;
  readonly #mtime: number;
  #bytes = 0;

  constructor(file: string, atMs: number) {
    // An archive of a backup holds the server's secret, so only its owner may read it.
    this.#handle = openSync(file, "wx", 0o600);
    this.#mtime = atMs / 1000;
  }

  /** How much was written so far. */
  get bytes(): number {
    return this.#bytes;
  }

  /** Adds one file of exactly `size` bytes. `fill` hands over its bytes in order. */
  add(name: string, size: number, fill: (write: (bytes: Uint8Array) => void) => void): void {
    this.#write(headerOf(name, size, this.#mtime));
    let written = 0;
    fill((bytes) => {
      written += bytes.length;
      if (written > size) throw new RangeError(`${name} grew while it was archived`);
      this.#write(bytes);
    });
    if (written !== size) throw new RangeError(`${name} shrank while it was archived`);
    const rest = size % BLOCK;
    if (rest !== 0) this.#write(Buffer.alloc(BLOCK - rest));
  }

  #write(bytes: Uint8Array): void {
    writeAll(this.#handle, bytes);
    this.#bytes += bytes.length;
  }

  /** Writes the end of the archive and flushes all of it. */
  end(): void {
    try {
      this.#write(Buffer.alloc(2 * BLOCK));
      fsyncSync(this.#handle);
    } finally {
      closeSync(this.#handle);
    }
  }

  /** Closes the file of an archive that is given up. */
  abandon(): void {
    try {
      closeSync(this.#handle);
    } catch {
      // It was closed already.
    }
  }
}

export interface TarEntry {
  readonly name: string;
  readonly size: number;
  /** Hands over the file's bytes in order. It may be called once, before the next entry. */
  read(take: (bytes: Uint8Array) => void): void;
}

function textOf(header: Buffer, from: number, length: number): string {
  const field = header.subarray(from, from + length);
  const end = field.indexOf(0);
  return field.subarray(0, end < 0 ? length : end).toString("utf8");
}

function sizeOf(header: Buffer): number {
  if ((header[124] as number) & 0x80) {
    const size = header.readBigUInt64BE(128);
    if (size > BigInt(Number.MAX_SAFE_INTEGER)) throw new TarDamagedError("a size is not possible");
    return Number(size);
  }
  const text = textOf(header, 124, 12).trim();
  if (!/^[0-7]+$/.test(text)) throw new TarDamagedError("a size cannot be read");
  return Number.parseInt(text, 8);
}

function checkHeader(header: Buffer): void {
  const stored = Number.parseInt(textOf(header, 148, 8).trim(), 8);
  let sum = 0;
  for (let at = 0; at < BLOCK; at++) sum += at >= 148 && at < 156 ? 0x20 : (header[at] as number);
  if (stored !== sum) throw new TarDamagedError("a part of the archive is changed");
  if (textOf(header, 257, 6) !== "ustar") throw new TarDamagedError("this is not such an archive");
  const kind = String.fromCharCode(header[156] as number);
  if (kind !== "0" && kind !== "\0") {
    throw new TarDamagedError("the archive holds something that is not a plain file");
  }
}

/** Reads an archive from its start to its end and calls `each` for every file in it. */
export function readTar(file: string, each: (entry: TarEntry) => void): void {
  const handle = openSync(file, "r");
  try {
    const block = Buffer.alloc(BLOCK);
    const chunk = Buffer.allocUnsafe(CHUNK);
    const fill = (into: Buffer, length: number): void => {
      let read = 0;
      while (read < length) {
        const count = readSync(handle, into, read, length - read, null);
        if (count === 0) throw new TarDamagedError("the archive is cut off");
        read += count;
      }
    };
    for (;;) {
      fill(block, BLOCK);
      if (block.every((byte) => byte === 0)) {
        // The end is two empty blocks.
        fill(block, BLOCK);
        if (!block.every((byte) => byte === 0)) throw new TarDamagedError("the end is changed");
        return;
      }
      checkHeader(block);
      const prefix = textOf(block, 345, PREFIX_BYTES);
      const name = `${prefix === "" ? "" : `${prefix}/`}${textOf(block, 0, NAME_BYTES)}`;
      const size = sizeOf(block);
      let left = size;
      const read = (take: (bytes: Uint8Array) => void): void => {
        while (left > 0) {
          const count = Math.min(left, CHUNK);
          fill(chunk, count);
          left -= count;
          take(chunk.subarray(0, count));
        }
      };
      each({ name, size, read });
      // What `each` did not ask for is passed over.
      read(() => {});
      const rest = size % BLOCK;
      if (rest !== 0) fill(block, BLOCK - rest);
    }
  } finally {
    closeSync(handle);
  }
}
