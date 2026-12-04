import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmdirSync,
  type Stats,
  unlinkSync,
  writeSync,
} from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import type { ContentHash } from "@obsidockd/protocol";
import { fileErrorCode } from "./errors.js";
import { directoryOf } from "./names.js";

export type EntryKind = "absent" | "file" | "directory" | "symlink" | "other";

export interface DirectoryEntry {
  readonly name: string;
  /** False when the name on disk is not valid Unicode, so `name` cannot open it. */
  readonly exact: boolean;
  readonly kind: Exclude<EntryKind, "absent">;
}

export interface Digest {
  readonly hash: ContentHash;
  readonly size: number;
}

/**
 * The one route for plain-file and blob I/O (table-h-interfaces section 13). Names are relative to
 * the data directory and use `/`. A write stays volatile until `flushFile`, and a name until
 * `flushDirectory` on the directory that holds it. No call follows a symbolic link at the name.
 */
export interface StoreIo {
  kind(name: string): EntryKind;
  /** The size of a file, or null when there is no file at the name. */
  size(name: string): number | null;
  /** Changes when a file's content changes in any ordinary way. Null when there is no file. */
  stamp(name: string): string | null;
  /** The same for two names of one file. Null when there is no file. */
  identity(name: string): string | null;
  list(directory: string): readonly DirectoryEntry[];
  digest(name: string): Digest | null;
  readRange(name: string, offset: number, length: number): Uint8Array | null;
  mkdir(directory: string): void;
  removeDirectory(directory: string): void;
  write(name: string, bytes: Uint8Array): void;
  /**
   * Writes the parts, then `bytes`, then the parts after them, as one file. Null when a part is gone.
   */
  join(
    parts: readonly string[],
    to: string,
    bytes?: Uint8Array,
    after?: readonly string[],
  ): Digest | null;
  /** Replaces a file at the target. */
  rename(from: string, to: string): void;
  remove(name: string): void;
  flushFile(name: string): void;
  flushDirectory(directory: string): void;
  /**
   * `flushFile` for several files, asked for together, which a disk answers far sooner than one
   * after the other. Resolves once every one of them is flushed. Absent: each is flushed in turn.
   */
  flushFiles?(names: readonly string[]): Promise<void>;
  /**
   * `rename` and nothing more: the new name stays volatile until `flushNames`. (`rename` itself
   * flushes the renamed file on Windows, which cannot flush a directory.)
   */
  renameOnly?(from: string, to: string): void;
  /**
   * Makes the names of renamed files durable, asked for together: on Windows by flushing each file,
   * elsewhere by flushing each directory that holds one of them, once.
   */
  flushNames?(names: readonly string[]): Promise<void>;
}

/** How many flushes are asked of the disk at once. */
const FLUSHES_AT_ONCE = 16;

/** Runs `work` for each item, at most `FLUSHES_AT_ONCE` at a time. The first failure is thrown. */
async function together<T>(items: readonly T[], work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const lane = async (): Promise<void> => {
    for (let at = next++; at < items.length; at = next++) await work(items[at] as T);
  };
  const lanes = Array.from({ length: Math.min(FLUSHES_AT_ONCE, items.length) }, lane);
  const ended = await Promise.allSettled(lanes);
  for (const end of ended) if (end.status === "rejected") throw end.reason;
}

const COPY_BYTES = 1 << 20;
const RENAME_TRIES = 20;
const RENAME_WAIT_MS = 10;
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;

const isAbsent = (error: unknown): boolean => {
  const code = fileErrorCode(error);
  return code === "ENOENT" || code === "ENOTDIR";
};

function kindOf(stats: {
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}): Exclude<EntryKind, "absent"> {
  if (stats.isSymbolicLink()) return "symlink";
  if (stats.isFile()) return "file";
  if (stats.isDirectory()) return "directory";
  return "other";
}

function writeAll(handle: number, bytes: Uint8Array): void {
  let written = 0;
  while (written < bytes.length) written += writeSync(handle, bytes, written);
}

/** The real file system, below one directory. */
export class NodeStoreIo implements StoreIo {
  readonly #root: string;
  readonly #windows = process.platform === "win32";

  constructor(root: string) {
    this.#root = path.resolve(root);
  }

  #at(name: string): string {
    return name === "" ? this.#root : path.join(this.#root, ...name.split("/"));
  }

  #stats(name: string): Stats | null {
    try {
      return lstatSync(this.#at(name));
    } catch (error) {
      if (isAbsent(error)) return null;
      throw error;
    }
  }

  kind(name: string): EntryKind {
    const stats = this.#stats(name);
    return stats === null ? "absent" : kindOf(stats);
  }

  size(name: string): number | null {
    const stats = this.#stats(name);
    return stats?.isFile() ? stats.size : null;
  }

  stamp(name: string): string | null {
    const stats = this.#big(name);
    if (stats === null) return null;
    return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`;
  }

  identity(name: string): string | null {
    const stats = this.#big(name);
    return stats === null ? null : `${stats.dev}:${stats.ino}`;
  }

  #big(name: string) {
    try {
      const stats = lstatSync(this.#at(name), { bigint: true });
      return stats.isFile() ? stats : null;
    } catch (error) {
      if (isAbsent(error)) return null;
      throw error;
    }
  }

  list(directory: string): readonly DirectoryEntry[] {
    const at = this.#at(directory);
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const entries: DirectoryEntry[] = [];
    for (const found of readdirSync(at, { withFileTypes: true, encoding: "buffer" })) {
      let name = found.name.toString("utf8");
      let exact = true;
      try {
        name = decoder.decode(found.name);
      } catch {
        exact = false;
      }
      let kind = kindOf(found);
      // Some file systems leave the type out of a listing.
      if (kind === "other" && exact) {
        const known = this.kind(directory === "" ? name : `${directory}/${name}`);
        if (known === "absent") continue;
        kind = known;
      }
      entries.push({ name, exact, kind });
    }
    return entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  /** Opens a regular file for reading, or null when there is none. */
  #openFile(name: string): number | null {
    // A pipe or a device must never be opened: the open itself could block.
    const kind = this.kind(name);
    if (kind === "absent" || kind === "directory") return null;
    if (kind !== "file") {
      throw Object.assign(new Error(`not a regular file: ${name}`), { code: "ELOOP" });
    }
    let handle: number;
    try {
      handle = openSync(this.#at(name), constants.O_RDONLY | NO_FOLLOW);
    } catch (error) {
      if (isAbsent(error)) return null;
      throw error;
    }
    if (fstatSync(handle).isFile()) return handle;
    closeSync(handle);
    return null;
  }

  /** Reads a file in pieces and returns its digest, or null when there is none. */
  #read(name: string, take: (bytes: Uint8Array) => void): Digest | null {
    const handle = this.#openFile(name);
    if (handle === null) return null;
    try {
      const hash = createHash("sha256");
      const buffer = Buffer.allocUnsafe(COPY_BYTES);
      let size = 0;
      for (;;) {
        const count = readSync(handle, buffer, 0, buffer.length, null);
        if (count === 0) break;
        const piece = buffer.subarray(0, count);
        hash.update(piece);
        take(piece);
        size += count;
      }
      return { hash: `sha256:${hash.digest("hex")}` as ContentHash, size };
    } finally {
      closeSync(handle);
    }
  }

  digest(name: string): Digest | null {
    return this.#read(name, () => {});
  }

  readRange(name: string, offset: number, length: number): Uint8Array | null {
    const handle = this.#openFile(name);
    if (handle === null) return null;
    try {
      const size = fstatSync(handle).size;
      const out = new Uint8Array(Math.max(0, Math.min(length, size - offset)));
      let read = 0;
      while (read < out.length) {
        const count = readSync(handle, out, read, out.length - read, offset + read);
        if (count === 0) break;
        read += count;
      }
      return read === out.length ? out : out.slice(0, read);
    } finally {
      closeSync(handle);
    }
  }

  mkdir(directory: string): void {
    mkdirSync(this.#at(directory));
  }

  removeDirectory(directory: string): void {
    rmdirSync(this.#at(directory));
  }

  write(name: string, bytes: Uint8Array): void {
    const handle = openSync(this.#at(name), "w");
    try {
      writeAll(handle, bytes);
    } finally {
      closeSync(handle);
    }
  }

  join(
    parts: readonly string[],
    to: string,
    bytes?: Uint8Array,
    after: readonly string[] = [],
  ): Digest | null {
    const handle = openSync(this.#at(to), "w");
    try {
      const hash = createHash("sha256");
      let size = 0;
      const take = (piece: Uint8Array): void => {
        hash.update(piece);
        writeAll(handle, piece);
        size += piece.length;
      };
      for (const part of parts) if (this.#read(part, take) === null) return null;
      if (bytes !== undefined) take(bytes);
      for (const part of after) if (this.#read(part, take) === null) return null;
      return { hash: `sha256:${hash.digest("hex")}` as ContentHash, size };
    } finally {
      closeSync(handle);
    }
  }

  #renameWithRetries(from: string, to: string): void {
    for (let tries = 1; ; tries++) {
      try {
        renameSync(this.#at(from), this.#at(to));
        break;
      } catch (error) {
        // On Windows a virus scanner or an indexer may hold either file open for a moment.
        const code = fileErrorCode(error);
        const busy = code === "EPERM" || code === "EACCES" || code === "EBUSY";
        if (!this.#windows || !busy || tries >= RENAME_TRIES) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RENAME_WAIT_MS);
      }
    }
  }

  rename(from: string, to: string): void {
    this.#renameWithRetries(from, to);
    // Windows cannot flush a directory. Flushing the renamed file is the nearest it offers.
    if (this.#windows) this.#flushIfWritable(to);
  }

  renameOnly(from: string, to: string): void {
    this.#renameWithRetries(from, to);
  }

  async flushFiles(names: readonly string[]): Promise<void> {
    await together(names, (name) => this.#flushLater(name, this.#windows ? "r+" : "r"));
  }

  async flushNames(names: readonly string[]): Promise<void> {
    if (this.#windows) {
      await together(names, async (name) => {
        try {
          await this.#flushLater(name, "r+");
        } catch (error) {
          // As `rename` does: a file that cannot be opened for writing is not the store's to flush.
          if (fileErrorCode(error) === null) throw error;
        }
      });
      return;
    }
    const directories = [...new Set(names.map((name) => directoryOf(name)))];
    await together(directories, (directory) => this.#flushLater(directory, "r"));
  }

  async #flushLater(name: string, flags: "r" | "r+"): Promise<void> {
    const handle = await open(this.#at(name), flags);
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  remove(name: string): void {
    unlinkSync(this.#at(name));
  }

  flushFile(name: string): void {
    // Windows flushes only through a handle that may write.
    this.#flush(name, this.#windows ? "r+" : "r");
  }

  flushDirectory(directory: string): void {
    // A directory cannot be opened on Windows, so there is nothing to flush (see `rename`).
    if (!this.#windows) this.#flush(directory, "r");
  }

  #flushIfWritable(name: string): void {
    try {
      this.#flush(name, "r+");
    } catch (error) {
      // A file the user made read-only or still holds open. Its own bytes are not the store's.
      if (fileErrorCode(error) === null) throw error;
    }
  }

  #flush(name: string, flags: "r" | "r+"): void {
    const handle = openSync(this.#at(name), flags);
    try {
      fsyncSync(handle);
    } finally {
      closeSync(handle);
    }
  }
}

/** Makes directories so that each stays, with every directory above it, once `ensure` returns. */
export class DurableDirectories {
  readonly #io: StoreIo;
  /** Directories whose own name this process has flushed, or found made and flushed again. */
  readonly #durable = new Set<string>([""]);

  constructor(io: StoreIo) {
    this.#io = io;
  }

  ensure(directory: string): void {
    if (directory === "") return;
    const kind = this.#io.kind(directory);
    if (kind === "directory" && this.#durable.has(directory)) return;
    this.ensure(directoryOf(directory));
    if (kind === "absent") {
      this.#io.mkdir(directory);
    } else if (kind !== "directory") {
      throw Object.assign(new Error(`not a directory: ${directory}`), { code: "ENOTDIR" });
    }
    // A directory an earlier process made may not have been flushed before that process died.
    this.#io.flushDirectory(directoryOf(directory));
    this.#durable.add(directory);
  }

  /** Removes a directory that is empty. Returns false, changing nothing, when it is not. */
  removeIfEmpty(directory: string): boolean {
    if (this.#io.kind(directory) !== "directory") return false;
    if (this.#io.list(directory).length > 0) return false;
    try {
      this.#io.removeDirectory(directory);
    } catch (error) {
      if (fileErrorCode(error) === null) throw error;
      return false;
    }
    this.#durable.delete(directory);
    this.#io.flushDirectory(directoryOf(directory));
    return true;
  }
}
