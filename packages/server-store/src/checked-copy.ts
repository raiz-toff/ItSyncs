/** File copies that know the SHA-256 of what they wrote, for a backup, a restore and an export. */
import { createHash } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  writeSync,
} from "node:fs";
import path from "node:path";

const CHUNK = 1 << 20;

export interface Measured {
  readonly size: number;
  /** In lower-case hex. */
  readonly sha256: string;
}

/** Takes bytes in order and says their size and hash. */
export class Measure {
  readonly #hash = createHash("sha256");
  #size = 0;

  take(bytes: Uint8Array): void {
    this.#hash.update(bytes);
    this.#size += bytes.length;
  }

  end(): Measured {
    return { size: this.#size, sha256: this.#hash.digest("hex") };
  }
}

/** Lets everything else that waits in this process run, such as a device's request. */
export const breathe = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Hands over a file's bytes in order and returns their size and hash. */
export function readMeasured(file: string, take: (bytes: Uint8Array) => void = () => {}): Measured {
  const handle = openSync(file, "r");
  try {
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(CHUNK);
    let size = 0;
    for (;;) {
      const count = readSync(handle, buffer, 0, buffer.length, null);
      if (count === 0) break;
      const piece = buffer.subarray(0, count);
      hash.update(piece);
      take(piece);
      size += count;
    }
    return { size, sha256: hash.digest("hex") };
  } finally {
    closeSync(handle);
  }
}

/** A file that is being written, which must not be there yet. Its bytes are flushed at the end. */
export class NewFile {
  readonly #handle: number;
  readonly #hash = createHash("sha256");
  #size = 0;

  constructor(file: string) {
    mkdirSync(path.dirname(file), { recursive: true });
    this.#handle = openSync(file, "wx", 0o600);
  }

  write(bytes: Uint8Array): void {
    let written = 0;
    while (written < bytes.length) written += writeSync(this.#handle, bytes, written);
    this.#hash.update(bytes);
    this.#size += bytes.length;
  }

  /** Flushes and closes the file, and returns what it holds. */
  end(): Measured {
    try {
      fsyncSync(this.#handle);
    } finally {
      closeSync(this.#handle);
    }
    return { size: this.#size, sha256: this.#hash.digest("hex") };
  }

  abandon(): void {
    try {
      closeSync(this.#handle);
    } catch {
      // It was closed already.
    }
  }
}

/** Copies a file to a name that is not taken, flushed, and returns what the copy holds. */
export function copyMeasured(from: string, to: string): Measured {
  const target = new NewFile(to);
  try {
    readMeasured(from, (bytes) => target.write(bytes));
  } catch (error) {
    target.abandon();
    throw error;
  }
  return target.end();
}

export function writeNewFile(file: string, bytes: Uint8Array): Measured {
  const target = new NewFile(file);
  try {
    target.write(bytes);
  } catch (error) {
    target.abandon();
    throw error;
  }
  return target.end();
}

/** Every file below a folder, with `/` in its name, in the order of the names. */
export function filesBelow(folder: string): string[] {
  const out: string[] = [];
  const walk = (at: string): void => {
    const entries = readdirSync(path.join(folder, ...at.split("/")), { withFileTypes: true });
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const name = at === "" ? entry.name : `${at}/${entry.name}`;
      if (entry.isDirectory()) walk(name);
      else out.push(name);
    }
  };
  walk("");
  return out;
}

/** A size as a person reads it. */
export function sizeWords(bytes: number): string {
  if (bytes < 1000) return `${bytes} bytes`;
  const units = ["kB", "MB", "GB", "TB"];
  let value = bytes / 1000;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit++;
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
}
