/**
 * The shared conformance harness (table-h-interfaces section 13).
 *
 * A kit is a function that takes a harness. It reaches the implementation only through `make` and
 * `crashAndReopen`, and it reports only through `assert`, so a kit imports no Node module and later
 * features can run the same kit against their real storage.
 */
import type { ContentHash, RevisionId, VaultId } from "../../ids.js";
import type { MaybePromise } from "../../ports/index.js";

export type FlushKind = "file" | "directory" | "store";

/** One flush to stable storage, in the order it happened. */
export interface FlushRecord {
  readonly order: number;
  readonly kind: FlushKind;
  readonly path: string;
}

/** What `protect` records through the implementation's own store commit. */
export type Protection =
  | { readonly kind: "retention-pin"; readonly vault: VaultId; readonly hash: ContentHash }
  | {
      readonly kind: "undo-point";
      readonly vault: VaultId;
      readonly undoPointId: string;
      readonly revisions: readonly RevisionId[];
    };

/** SQLite cannot sit on `storageIo`, so it reports the settings of every open connection. */
export type DurabilityReport =
  | { readonly engine: "storage-io" }
  | {
      readonly engine: "sqlite";
      readonly connections: readonly {
        readonly journalMode: string;
        readonly synchronous: string;
      }[];
    };

export interface HarnessAssert {
  ok(value: unknown, message: string): void;
  equal(actual: unknown, expected: unknown, message: string): void;
  notEqual(actual: unknown, unexpected: unknown, message: string): void;
  /** Compares plain data, including `bigint` and `Uint8Array`, ignoring object key order. */
  deepEqual(actual: unknown, expected: unknown, message: string): void;
  fail(message: string): never;
  /** How many assertions have run, so a case that checks nothing can be failed. */
  count(): number;
}

/**
 * The only route an implementation may use for plain-file and blob I/O. Every write stays volatile
 * until flushed. A file's bytes need `flushFile`, and its name needs `flushDirectory` on the
 * directory that holds it, as on a real file system.
 */
export interface StorageIo {
  mkdir(directory: string): void;
  write(path: string, bytes: Uint8Array): void;
  read(path: string): Uint8Array | null;
  rename(from: string, to: string): void;
  remove(path: string): void;
  /** The names directly inside a directory, sorted. */
  list(directory: string): readonly string[];
  flushFile(path: string): void;
  flushDirectory(directory: string): void;
}

export interface ConformanceHarness<Subject> {
  make(): MaybePromise<Subject>;
  /** Discards everything the implementation has not flushed, then opens it again. */
  crashAndReopen(subject: Subject): MaybePromise<Subject>;
  flushLog(): readonly FlushRecord[];
  readonly assert: HarnessAssert;
  protect(subject: Subject, protection: Protection): MaybePromise<void>;
  readonly storageIo: StorageIo;
  durabilityReport(): MaybePromise<DurabilityReport>;
}

/** What the harness hands to an implementation's factory. */
export interface HarnessContext {
  readonly storageIo: StorageIo;
  /** Counts up from 1 on every `make`, so instances can keep separate directories. */
  readonly instance: number;
  /** Records a flush made by an implementation that does not use `storageIo`. */
  recordFlush(kind: FlushKind, path: string): void;
}

export interface HarnessHooks<Subject> {
  make(context: HarnessContext): MaybePromise<Subject>;
  /** Opens the implementation again after `storageIo` has dropped what was not flushed. */
  reopen(subject: Subject, context: HarnessContext): MaybePromise<Subject>;
  protect?(subject: Subject, protection: Protection): MaybePromise<void>;
  durabilityReport?(): MaybePromise<DurabilityReport>;
}

export interface CaseFailure {
  readonly caseName: string;
  readonly message: string;
}

/** Thrown by a kit, naming every case the implementation failed. */
export class ConformanceFailure extends Error {
  readonly kit: string;
  readonly failures: readonly CaseFailure[];

  constructor(kit: string, failures: readonly CaseFailure[]) {
    const lines = failures.map((failure) => `  ${failure.caseName}: ${failure.message}`);
    super(`${kit}: ${failures.length} case(s) failed\n${lines.join("\n")}`);
    this.name = "ConformanceFailure";
    this.kit = kit;
    this.failures = failures;
  }
}

export interface KitReport {
  readonly kit: string;
  readonly cases: readonly string[];
  readonly assertions: number;
}

/** Thrown by `harness.assert`. A kit never catches it. */
export class AssertionFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AssertionFailure";
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Structural equality for plain data. */
export function dataEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a instanceof Uint8Array || b instanceof Uint8Array) {
    if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array)) return false;
    return a.length === b.length && a.every((byte, i) => byte === b[i]);
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, i) => dataEqual(item, b[i]));
  }
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => Object.hasOwn(b, key) && dataEqual(a[key], b[key]));
}

function show(value: unknown): string {
  if (value instanceof Uint8Array) return `bytes(${value.length})[${value.join(",")}]`;
  if (typeof value === "bigint") return `${value}n`;
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(show).join(", ")}]`;
  if (isPlainObject(value)) {
    return `{${Object.entries(value)
      .map(([key, item]) => `${key}: ${show(item)}`)
      .join(", ")}}`;
  }
  return `${value}`;
}

function createAssert(): HarnessAssert {
  let assertions = 0;
  return {
    ok(value, message) {
      assertions++;
      if (!value) throw new AssertionFailure(message);
    },
    equal(actual, expected, message) {
      assertions++;
      if (!Object.is(actual, expected)) {
        throw new AssertionFailure(`${message}: got ${show(actual)}, wanted ${show(expected)}`);
      }
    },
    notEqual(actual, unexpected, message) {
      assertions++;
      if (Object.is(actual, unexpected)) {
        throw new AssertionFailure(`${message}: got ${show(actual)}`);
      }
    },
    deepEqual(actual, expected, message) {
      assertions++;
      if (!dataEqual(actual, expected)) {
        throw new AssertionFailure(`${message}: got ${show(actual)}, wanted ${show(expected)}`);
      }
    },
    fail(message) {
      assertions++;
      throw new AssertionFailure(message);
    },
    count: () => assertions,
  };
}

type DirectoryEntry =
  | { readonly kind: "directory" }
  | { readonly kind: "file"; readonly inode: Inode };

interface Inode {
  volatileBytes: Uint8Array;
  durableBytes: Uint8Array;
}

type Directories = Map<string, Map<string, DirectoryEntry>>;

function splitPath(path: string): { directory: string; name: string } {
  const parts = path.split("/");
  if (path === "" || parts.some((part) => part === "" || part === "." || part === "..")) {
    throw new RangeError(`storageIo: invalid path ${JSON.stringify(path)}`);
  }
  return { directory: parts.slice(0, -1).join("/"), name: parts[parts.length - 1] as string };
}

function join(directory: string, name: string): string {
  return directory === "" ? name : `${directory}/${name}`;
}

/** The fault-injecting storage layer. `crash` is held back from the implementation's view. */
export class FaultInjectingStorage implements StorageIo {
  #volatile: Directories = new Map([["", new Map()]]);
  #durable: Directories = new Map([["", new Map()]]);
  #changes = 0;
  readonly #onFlush: (kind: FlushKind, path: string) => void;

  /** Counts every change to what a read or a list sees, so a reader can tell nothing changed. */
  get changes(): number {
    return this.#changes;
  }

  constructor(onFlush: (kind: FlushKind, path: string) => void = () => {}) {
    this.#onFlush = onFlush;
  }

  #directory(directory: string): Map<string, DirectoryEntry> {
    const entries = this.#volatile.get(directory);
    if (entries === undefined) throw new RangeError(`storageIo: no directory ${directory}`);
    return entries;
  }

  #file(path: string): Inode | null {
    const { directory, name } = splitPath(path);
    const entry = this.#volatile.get(directory)?.get(name);
    return entry?.kind === "file" ? entry.inode : null;
  }

  mkdir(directory: string): void {
    const { directory: parent, name } = splitPath(directory);
    const entries = this.#directory(parent);
    if (entries.has(name)) throw new RangeError(`storageIo: ${directory} exists`);
    this.#changes += 1;
    entries.set(name, { kind: "directory" });
    this.#volatile.set(directory, new Map());
  }

  write(path: string, bytes: Uint8Array): void {
    const { directory, name } = splitPath(path);
    const entries = this.#directory(directory);
    const existing = entries.get(name);
    if (existing?.kind === "directory") throw new RangeError(`storageIo: ${path} is a directory`);
    this.#changes += 1;
    if (existing?.kind === "file") {
      existing.inode.volatileBytes = Uint8Array.from(bytes);
      return;
    }
    // A new file's name can reach the disk before its bytes do, so it starts durably empty.
    const inode = { volatileBytes: Uint8Array.from(bytes), durableBytes: new Uint8Array(0) };
    entries.set(name, { kind: "file", inode });
  }

  read(path: string): Uint8Array | null {
    const inode = this.#file(path);
    return inode === null ? null : Uint8Array.from(inode.volatileBytes);
  }

  rename(from: string, to: string): void {
    const source = splitPath(from);
    const target = splitPath(to);
    const sourceEntries = this.#directory(source.directory);
    const entry = sourceEntries.get(source.name);
    if (entry?.kind !== "file") throw new RangeError(`storageIo: no file ${from}`);
    const targetEntries = this.#directory(target.directory);
    if (targetEntries.get(target.name)?.kind === "directory") {
      throw new RangeError(`storageIo: ${to} is a directory`);
    }
    this.#changes += 1;
    sourceEntries.delete(source.name);
    targetEntries.set(target.name, entry);
  }

  remove(path: string): void {
    const { directory, name } = splitPath(path);
    const entries = this.#directory(directory);
    if (entries.get(name)?.kind !== "file") throw new RangeError(`storageIo: no file ${path}`);
    this.#changes += 1;
    entries.delete(name);
  }

  list(directory: string): readonly string[] {
    return [...this.#directory(directory).keys()].sort();
  }

  flushFile(path: string): void {
    const inode = this.#file(path);
    if (inode === null) throw new RangeError(`storageIo: no file ${path}`);
    inode.durableBytes = Uint8Array.from(inode.volatileBytes);
    this.#onFlush("file", path);
  }

  flushDirectory(directory: string): void {
    this.#durable.set(directory, new Map(this.#directory(directory)));
    this.#onFlush("directory", directory);
  }

  /** Drops every write that was not flushed. Only the harness calls this. */
  crash(): void {
    this.#changes += 1;
    const recovered: Directories = new Map();
    const walk = (directory: string): void => {
      const entries = new Map(this.#durable.get(directory) ?? []);
      recovered.set(directory, entries);
      for (const [name, entry] of entries) {
        if (entry.kind === "directory") walk(join(directory, name));
        else entry.inode.volatileBytes = Uint8Array.from(entry.inode.durableBytes);
      }
    };
    walk("");
    this.#volatile = recovered;
    const durable: Directories = new Map();
    for (const [directory, entries] of recovered) durable.set(directory, new Map(entries));
    this.#durable = durable;
  }
}

/** Builds a harness around an implementation's factory. */
export function createHarness<Subject>(hooks: HarnessHooks<Subject>): ConformanceHarness<Subject> {
  const log: FlushRecord[] = [];
  const recordFlush = (kind: FlushKind, path: string): void => {
    log.push({ order: log.length, kind, path });
  };
  const storage = new FaultInjectingStorage(recordFlush);
  let instance = 0;
  const context = (): HarnessContext => ({ storageIo: storage, instance, recordFlush });

  return {
    make() {
      instance++;
      return hooks.make(context());
    },
    crashAndReopen(subject) {
      storage.crash();
      return hooks.reopen(subject, context());
    },
    flushLog: () => [...log],
    assert: createAssert(),
    protect(subject, protection) {
      if (hooks.protect === undefined) throw new Error("this harness has no protect hook");
      return hooks.protect(subject, protection);
    },
    storageIo: storage,
    durabilityReport: () => hooks.durabilityReport?.() ?? { engine: "storage-io" },
  };
}

/** Fails unless every open SQLite connection runs with `wal` and `full` (section 13). */
export async function assertDurableConnections<Subject>(
  harness: ConformanceHarness<Subject>,
): Promise<void> {
  const report = await harness.durabilityReport();
  if (report.engine !== "sqlite") {
    harness.assert.equal(report.engine, "storage-io", "the durability report names its engine");
    return;
  }
  harness.assert.ok(report.connections.length > 0, "the report lists the open connections");
  for (const connection of report.connections) {
    harness.assert.equal(connection.journalMode, "wal", "journal_mode");
    harness.assert.equal(connection.synchronous, "full", "synchronous");
  }
}

/**
 * Runs every case, so one report names everything an implementation got wrong. A case that throws
 * fails, and so does a case that made no assertion, because it proved nothing.
 */
export async function runKit<Subject>(
  harness: ConformanceHarness<Subject>,
  kit: string,
  cases: Readonly<Record<string, () => MaybePromise<void>>>,
): Promise<KitReport> {
  const failures: CaseFailure[] = [];
  for (const [caseName, run] of Object.entries(cases)) {
    const before = harness.assert.count();
    try {
      await run();
      if (harness.assert.count() === before) {
        failures.push({ caseName, message: "the case made no assertion" });
      }
    } catch (error) {
      failures.push({ caseName, message: error instanceof Error ? error.message : `${error}` });
    }
  }
  if (failures.length > 0) throw new ConformanceFailure(kit, failures);
  return { kit, cases: Object.keys(cases), assertions: harness.assert.count() };
}

/** The names of the cases a kit failed, or an empty list when it passed. */
export async function failedKitCases(run: () => Promise<KitReport>): Promise<readonly string[]> {
  try {
    await run();
    return [];
  } catch (error) {
    if (error instanceof ConformanceFailure) return error.failures.map((f) => f.caseName);
    throw error;
  }
}

/** Returns true when the promise or value rejects or throws. */
export async function throwsOrRejects(run: () => MaybePromise<unknown>): Promise<boolean> {
  try {
    await run();
    return false;
  } catch {
    return true;
  }
}
