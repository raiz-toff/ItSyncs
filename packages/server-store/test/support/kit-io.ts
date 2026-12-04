import type { ContentHash } from "@obsidockd/protocol";
import { sha256ContentHash } from "@obsidockd/protocol";
import type { StorageIo } from "@obsidockd/protocol/testing";
import type { Digest, DirectoryEntry, EntryKind, StoreIo } from "#src/storage.js";

/** Thrown where a test makes the store die. Nothing may catch it. */
export class SimulatedCrash extends Error {
  constructor() {
    super("the store died here");
    this.name = "SimulatedCrash";
  }
}

const directoryOf = (name: string): string => name.split("/").slice(0, -1).join("/");
const baseOf = (name: string): string => name.slice(name.lastIndexOf("/") + 1);

function fileError(code: string, name: string): Error {
  return Object.assign(new Error(`${code}: ${name}`), { code });
}

/**
 * The store's storage on the kit's fault-injecting layer. That layer cannot remove a directory, so
 * a file, a directory and the mark that a directory is there are kept under names of their own. The
 * mark is an entry of the parent directory, so it lasts exactly as long as a directory's name does.
 */
export class KitStoreIo implements StoreIo {
  readonly #io: StorageIo;
  readonly #root: string;

  constructor(io: StorageIo, root: string) {
    this.#io = io;
    this.#root = root;
    if (!io.list("").includes(root)) {
      io.mkdir(root);
      io.flushDirectory("");
      io.flushDirectory(root);
    }
  }

  #directory(name: string): string {
    const parts = name === "" ? [] : name.split("/");
    return [this.#root, ...parts.map((part) => `d~${part}`)].join("/");
  }

  #named(tag: "f" | "e", name: string): string {
    return `${this.#directory(directoryOf(name))}/${tag}~${baseOf(name)}`;
  }

  kind(name: string): EntryKind {
    if (name === "") return "directory";
    if (this.kind(directoryOf(name)) !== "directory") return "absent";
    if (this.#io.read(this.#named("f", name)) !== null) return "file";
    return this.#io.read(this.#named("e", name)) === null ? "absent" : "directory";
  }

  #read(name: string): Uint8Array | null {
    return this.kind(name) === "file" ? this.#io.read(this.#named("f", name)) : null;
  }

  #requireDirectory(name: string): void {
    if (this.kind(name) !== "directory") throw fileError("ENOENT", name);
  }

  size(name: string): number | null {
    return this.#read(name)?.length ?? null;
  }

  stamp(name: string): string | null {
    return this.digest(name)?.hash ?? null;
  }

  identity(name: string): string | null {
    return this.kind(name) === "file" ? name : null;
  }

  list(directory: string): readonly DirectoryEntry[] {
    this.#requireDirectory(directory);
    const entries: DirectoryEntry[] = [];
    for (const stored of this.#io.list(this.#directory(directory))) {
      const name = stored.slice(2);
      if (stored.startsWith("f~")) entries.push({ name, exact: true, kind: "file" });
      if (stored.startsWith("e~")) entries.push({ name, exact: true, kind: "directory" });
    }
    return entries;
  }

  digest(name: string): Digest | null {
    const bytes = this.#read(name);
    if (bytes === null) return null;
    return { hash: sha256ContentHash(bytes) as ContentHash, size: bytes.length };
  }

  readRange(name: string, offset: number, length: number): Uint8Array | null {
    return this.#read(name)?.slice(offset, offset + length) ?? null;
  }

  mkdir(directory: string): void {
    this.#requireDirectory(directoryOf(directory));
    if (this.kind(directory) !== "absent") throw fileError("EEXIST", directory);
    const stored = this.#directory(directory);
    if (!this.#io.list(directoryOf(stored)).includes(baseOf(stored))) this.#io.mkdir(stored);
    this.#io.write(this.#named("e", directory), new Uint8Array(0));
  }

  removeDirectory(directory: string): void {
    if (this.list(directory).length > 0) throw fileError("ENOTEMPTY", directory);
    this.#io.flushDirectory(this.#directory(directory));
    this.#io.remove(this.#named("e", directory));
  }

  write(name: string, bytes: Uint8Array): void {
    this.#requireDirectory(directoryOf(name));
    if (this.kind(name) === "directory") throw fileError("EISDIR", name);
    this.#io.write(this.#named("f", name), bytes);
  }

  join(
    parts: readonly string[],
    to: string,
    bytes: Uint8Array = new Uint8Array(0),
    after: readonly string[] = [],
  ): Digest | null {
    const read = [
      ...parts.map((part) => this.#read(part)),
      bytes,
      ...after.map((part) => this.#read(part)),
    ];
    if (read.some((bytes) => bytes === null)) return null;
    const whole = Uint8Array.from(read.flatMap((bytes) => [...(bytes as Uint8Array)]));
    this.write(to, whole);
    return { hash: sha256ContentHash(whole), size: whole.length };
  }

  rename(from: string, to: string): void {
    this.#requireDirectory(directoryOf(to));
    if (this.kind(from) !== "file") throw fileError("ENOENT", from);
    if (this.kind(to) === "directory") throw fileError("EISDIR", to);
    this.#io.rename(this.#named("f", from), this.#named("f", to));
  }

  remove(name: string): void {
    if (this.kind(name) !== "file") throw fileError("ENOENT", name);
    this.#io.remove(this.#named("f", name));
  }

  flushFile(name: string): void {
    if (this.kind(name) !== "file") throw fileError("ENOENT", name);
    this.#io.flushFile(this.#named("f", name));
  }

  flushDirectory(directory: string): void {
    this.#requireDirectory(directory);
    this.#io.flushDirectory(this.#directory(directory));
  }
}

/** Passes every call on, and dies or fails where a test asks it to. */
export class FaultyIo implements StoreIo {
  readonly #io: StoreIo;
  /** Dies before this many more writes. */
  #crashAfter: number | null = null;
  #dead = false;
  /** The next call naming this file fails. */
  #failing: { readonly name: string; readonly code: string } | null = null;
  /** The write after this many more fails with this code, and those after it work. */
  #failWrite: { after: number; readonly code: string } | null = null;

  constructor(io: StoreIo) {
    this.#io = io;
  }

  crashAfter(writes: number): void {
    this.#crashAfter = writes;
  }

  failNext(name: string, code: string): void {
    this.#failing = { name, code };
  }

  failWriteAfter(writes: number, code: string): void {
    this.#failWrite = { after: writes, code };
  }

  /** True once the failure asked for has happened. */
  get failed(): boolean {
    return this.#failWrite === null;
  }

  /** A moment at which the store may die. Transactions call it too. */
  readonly point = (): void => {
    if (this.#dead) throw new SimulatedCrash();
    if (this.#crashAfter === null) return;
    if (this.#crashAfter > 0) {
      this.#crashAfter--;
      return;
    }
    this.#dead = true;
    throw new SimulatedCrash();
  };

  #see(name: string): void {
    if (this.#dead) throw new SimulatedCrash();
    if (this.#failing?.name !== name) return;
    const { code } = this.#failing;
    this.#failing = null;
    throw fileError(code, name);
  }

  #change(name: string): void {
    this.#see(name);
    this.point();
    if (this.#failWrite === null) return;
    if (this.#failWrite.after > 0) {
      this.#failWrite.after--;
      return;
    }
    const { code } = this.#failWrite;
    this.#failWrite = null;
    throw fileError(code, name);
  }

  kind(name: string) {
    this.#see(name);
    return this.#io.kind(name);
  }
  size(name: string) {
    this.#see(name);
    return this.#io.size(name);
  }
  stamp(name: string) {
    this.#see(name);
    return this.#io.stamp(name);
  }
  identity(name: string) {
    this.#see(name);
    return this.#io.identity(name);
  }
  list(directory: string) {
    this.#see(directory);
    return this.#io.list(directory);
  }
  digest(name: string) {
    this.#see(name);
    return this.#io.digest(name);
  }
  readRange(name: string, offset: number, length: number) {
    this.#see(name);
    return this.#io.readRange(name, offset, length);
  }
  mkdir(directory: string) {
    this.#change(directory);
    this.#io.mkdir(directory);
  }
  removeDirectory(directory: string) {
    this.#change(directory);
    this.#io.removeDirectory(directory);
  }
  write(name: string, bytes: Uint8Array) {
    this.#change(name);
    this.#io.write(name, bytes);
  }
  join(parts: readonly string[], to: string, bytes?: Uint8Array, after?: readonly string[]) {
    this.#change(to);
    return this.#io.join(parts, to, bytes, after);
  }
  rename(from: string, to: string) {
    this.#change(to);
    this.#io.rename(from, to);
  }
  remove(name: string) {
    this.#change(name);
    this.#io.remove(name);
  }
  flushFile(name: string) {
    this.#change(name);
    this.#io.flushFile(name);
  }
  flushDirectory(directory: string) {
    this.#change(directory);
    this.#io.flushDirectory(directory);
  }
  // The flushes asked for together: each file is a moment of its own, at which the store may die
  // or fail, and the storage below does them together where it can.
  async flushFiles(names: readonly string[]) {
    for (const name of names) this.#change(name);
    if (this.#io.flushFiles !== undefined) await this.#io.flushFiles(names);
    else for (const name of names) this.#io.flushFile(name);
  }
  renameOnly(from: string, to: string) {
    this.#change(to);
    if (this.#io.renameOnly !== undefined) this.#io.renameOnly(from, to);
    else this.#io.rename(from, to);
  }
  async flushNames(names: readonly string[]) {
    for (const name of names) this.#change(name);
    if (this.#io.flushNames !== undefined) await this.#io.flushNames(names);
    else for (const name of names) this.#io.flushDirectory(directoryOf(name));
  }
}
