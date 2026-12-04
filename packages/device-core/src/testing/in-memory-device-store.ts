import {
  type Binding,
  type BlockedItem,
  type BlockedKey,
  type ByteRange,
  blockedKey,
  type ContentHash,
  type DecidedOffer,
  type DeviceStore,
  type DeviceStoreSnapshot,
  type DeviceSyncState,
  type DeviceTransaction,
  type FileId,
  type GroupMoveStep,
  type HeldItem,
  type LocalExclusion,
  type MissingItem,
  type OperationId,
  type QueueItem,
  type SafeCount,
  type VaultIntent,
  type VaultPath,
} from "@obsidockd/protocol";
import { cloneData, dataEqual } from "@obsidockd/protocol/testing";
import { VersionedMap } from "./versioned-map.js";

/** The logical stores of a device. Each holds its own stamp record (data-model section 3). */
export const DEVICE_LOGICAL_STORES = [
  "sync-state",
  "bindings",
  "queue",
  "staged",
  "items",
  "intents",
] as const;
export type DeviceLogicalStore = (typeof DEVICE_LOGICAL_STORES)[number];

/** Thrown by `commit` or `stage` when a scripted crash lands inside it. */
export class SimulatedStoreCrash extends Error {
  constructor() {
    super("the device crashed inside a store write");
    this.name = "SimulatedStoreCrash";
  }
}

interface Tables {
  state: DeviceSyncState | null;
  readonly stamps: Map<DeviceLogicalStore, Uint8Array>;
  readonly bindings: Map<FileId, Binding>;
  readonly queue: Map<OperationId, QueueItem>;
  readonly staged: Map<ContentHash, Uint8Array>;
  readonly blocked: Map<BlockedKey, BlockedItem>;
  readonly held: Map<VaultPath, HeldItem>;
  readonly missing: Map<FileId, MissingItem>;
  readonly exclusions: Map<FileId, LocalExclusion>;
  readonly intents: Map<SafeCount, VaultIntent>;
}

/** The tables read only: what a reader of the durable layer is given, such as the tables before a commit. */
export type DeviceTablesView = {
  readonly state: DeviceSyncState | null;
} & {
  readonly [Name in Exclude<keyof Tables, "state">]: Tables[Name] extends Map<infer K, infer V>
    ? ReadonlyMap<K, V>
    : never;
};

/**
 * Empty tables. Each is a `VersionedMap`, changed in place by the store, so a reader follows what
 * changed through its version (`changedSince`) instead of comparing whole tables.
 */
export function emptyDeviceTables(): Tables {
  return {
    state: null,
    stamps: new VersionedMap(),
    bindings: new VersionedMap(),
    queue: new VersionedMap(),
    staged: new VersionedMap(),
    blocked: new VersionedMap(),
    held: new VersionedMap(),
    missing: new VersionedMap(),
    exclusions: new VersionedMap(),
    intents: new VersionedMap(),
  };
}

/**
 * A deep copy of the tables, as a backup or a clone of the device's storage holds them: the same
 * rows in the same order, sharing nothing with the original, each table a new `VersionedMap`.
 */
export function cloneDeviceTables(tables: Tables): Tables {
  const copy = <K, V>(table: Map<K, V>): VersionedMap<K, V> =>
    new VersionedMap(cloneData([...table.entries()]));
  return {
    state: cloneData(tables.state),
    stamps: copy(tables.stamps),
    bindings: copy(tables.bindings),
    queue: copy(tables.queue),
    staged: copy(tables.staged),
    blocked: copy(tables.blocked),
    held: copy(tables.held),
    missing: copy(tables.missing),
    exclusions: copy(tables.exclusions),
    intents: copy(tables.intents),
  };
}

/** The durable layer. It outlives every crash of the store that writes to it. */
export interface DeviceStoreDisk {
  tables: Tables;
  /**
   * How many commits became durable on this layer. A commit changes the tables in place, so this
   * count is what tells a reader that one landed. Absent until the first commit.
   */
  commits?: number;
}

function sortedValues<Key extends string | number, Value>(table: Map<Key, Value>): Value[] {
  return [...table.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, value]) => cloneData(value));
}

function isIntact(tables: Tables): boolean {
  if (tables.state === null) return false;
  const stamp = tables.state.storeStamp;
  return DEVICE_LOGICAL_STORES.every((name) => {
    const recorded = tables.stamps.get(name);
    return recorded !== undefined && dataEqual(recorded, stamp);
  });
}

/** A key named by both a put and a remove would make the result depend on the order. */
function checkTable<Key, Value>(
  puts: readonly Value[] | undefined,
  removes: readonly Key[] | undefined,
  keyOf: (value: Value) => Key,
): void {
  if (puts === undefined || removes === undefined) return;
  const removed = new Set(removes);
  for (const value of puts) {
    if (removed.has(keyOf(value))) {
      throw new RangeError("a transaction both puts and removes the same key");
    }
  }
}

/** One table's puts and removes, checked by `checkTable` beforehand. */
function applyTable<Key, Value>(
  table: Map<Key, Value>,
  puts: readonly Value[] | undefined,
  removes: readonly Key[] | undefined,
  keyOf: (value: Value) => Key,
): void {
  for (const key of new Set(removes ?? [])) table.delete(key);
  for (const value of puts ?? []) table.set(keyOf(value), cloneData(value));
}

/**
 * The `DeviceStore` double (table-h-interfaces section 10). `commit` and `stage` are atomic and
 * durable when they return. A device has several logical stores, so part of it can be lost or carry
 * a different stamp, and `load` then reports `lost` (FR-063).
 */
export class InMemoryDeviceStore implements DeviceStore {
  readonly #disk: DeviceStoreDisk;
  #crashAfterWrites: number | null = null;
  #dead = false;

  constructor(disk: DeviceStoreDisk = { tables: emptyDeviceTables() }) {
    this.#disk = disk;
  }

  load(): DeviceStoreSnapshot | { kind: "lost" } {
    this.#assertRunning();
    const { tables } = this.#disk;
    if (tables.state === null || !isIntact(tables)) return { kind: "lost" };
    return {
      state: cloneData(tables.state),
      bindings: sortedValues(tables.bindings),
      queue: sortedValues(tables.queue).sort(
        (a, b) => a.position - b.position || (a.operationId < b.operationId ? -1 : 1),
      ),
      staged: [...tables.staged.keys()]
        .sort()
        .map((contentHash) => ({ contentHash, bytesRef: `staged:${contentHash}` })),
      blocked: sortedValues(tables.blocked),
      held: sortedValues(tables.held),
      missing: sortedValues(tables.missing),
      exclusions: sortedValues(tables.exclusions),
      intents: sortedValues(tables.intents),
    };
  }

  /**
   * The store's internal writes are the checkpoints a scripted crash can land at. Every one before
   * the last only checks the transaction, so a crash there leaves the durable layer as it was. The
   * whole transaction is then applied with no checkpoint inside, and becomes durable at once.
   */
  commit(transaction: DeviceTransaction): void {
    this.#assertRunning();
    const base = this.#baseFor(transaction);
    this.#checkpoint();
    this.#checkpoint();
    checkTable(transaction.putBindings, transaction.removeBindings, (b) => b.fileId);
    this.#checkpoint();
    checkTable(transaction.putQueue, transaction.removeQueue, (q) => q.operationId);
    this.#checkpoint();
    this.#checkpoint();
    checkTable(transaction.putBlocked, transaction.removeBlocked, blockedKey);
    checkTable(transaction.putHeld, transaction.removeHeld, (h) => h.path);
    checkTable(transaction.putMissing, transaction.removeMissing, (m) => m.fileId);
    checkTable(transaction.putExclusions, transaction.removeExclusions, (e) => e.fileId);
    this.#checkpoint();
    checkTable(transaction.putIntents, transaction.removeIntents, (i) => i.intentId);
    this.#checkpoint();
    const decided = this.#decidedAfter(transaction, base);
    const intents = this.#intentsAfter(transaction, base);
    // The whole transaction becomes durable here, with nothing in between that can crash.
    const next = base ?? this.#disk.tables;
    if (transaction.state !== undefined) {
      const { coldStart, ...rest } = transaction.state;
      next.state = {
        ...cloneData(rest),
        coldStart:
          coldStart === null
            ? null
            : { ...cloneData({ ...coldStart, decidedOffers: [] }), decidedOffers: decided },
      };
    }
    applyTable(next.bindings, transaction.putBindings, transaction.removeBindings, (b) => b.fileId);
    applyTable(next.queue, transaction.putQueue, transaction.removeQueue, (q) => q.operationId);
    for (const hash of transaction.dropStaged ?? []) next.staged.delete(hash);
    applyTable(next.blocked, transaction.putBlocked, transaction.removeBlocked, blockedKey);
    applyTable(next.held, transaction.putHeld, transaction.removeHeld, (h) => h.path);
    applyTable(next.missing, transaction.putMissing, transaction.removeMissing, (m) => m.fileId);
    applyTable(
      next.exclusions,
      transaction.putExclusions,
      transaction.removeExclusions,
      (e) => e.fileId,
    );
    applyTable(next.intents, [], transaction.removeIntents, (i) => i.intentId);
    for (const intent of intents) next.intents.set(intent.intentId, intent);
    if (base !== null) this.#disk.tables = base;
    this.#disk.commits = (this.#disk.commits ?? 0) + 1;
    this.#checkpoint();
    this.#crashAfterWrites = null;
  }

  stage(hash: ContentHash, bytes: Uint8Array): void {
    this.#assertRunning();
    this.#checkpoint();
    this.#disk.tables.staged.set(hash, Uint8Array.from(bytes));
    this.#checkpoint();
    this.#crashAfterWrites = null;
  }

  readStaged(hash: ContentHash, range?: ByteRange): Uint8Array | null {
    this.#assertRunning();
    const bytes = this.#disk.tables.staged.get(hash);
    if (bytes === undefined) return null;
    if (range === undefined) return Uint8Array.from(bytes);
    return bytes.slice(range.offset, range.offset + range.length);
  }

  /** The next `commit` or `stage` crashes after this many internal writes. */
  crashInsideNextWrite(writes: number): void {
    this.#crashAfterWrites = writes;
  }

  /** Ends this instance and opens the same durable state again. */
  crash(): InMemoryDeviceStore {
    this.#dead = true;
    return new InMemoryDeviceStore(this.#disk);
  }

  /** Partial loss: this logical store and its stamp are gone. */
  loseLogicalStore(name: DeviceLogicalStore): void {
    const { tables } = this.#disk;
    tables.stamps.delete(name);
    if (name === "sync-state") tables.state = null;
    if (name === "bindings") tables.bindings.clear();
    if (name === "queue") tables.queue.clear();
    if (name === "staged") tables.staged.clear();
    if (name === "intents") tables.intents.clear();
    if (name === "items") {
      tables.blocked.clear();
      tables.held.clear();
      tables.missing.clear();
      tables.exclusions.clear();
    }
  }

  /** This logical store now carries a different stamp, as after restoring only part of a backup. */
  disagreeStamp(name: DeviceLogicalStore): void {
    const stamp = this.#disk.tables.stamps.get(name) ?? new Uint8Array(16);
    this.#disk.tables.stamps.set(
      name,
      stamp.map((byte) => byte ^ 0xff),
    );
  }

  /** This logical store keeps its data and loses its stamp record. */
  removeStamp(name: DeviceLogicalStore): void {
    this.#disk.tables.stamps.delete(name);
  }

  /** The decided offers as the commit leaves them: those it keeps, and those its state adds. */
  #decidedAfter(tx: DeviceTransaction, base: Tables | null): readonly DecidedOffer[] {
    const given = tx.state?.coldStart?.decidedOffers ?? [];
    const { keepDecided } = tx;
    if (keepDecided === undefined) return cloneData(given);
    const held = base === null ? (this.#disk.tables.state?.coldStart?.decidedOffers ?? []) : [];
    if ((tx.state?.coldStart ?? null) === null || keepDecided > held.length) {
      throw new RangeError("a commit keeps decided offers the store does not hold");
    }
    return [...held.slice(0, keepDecided), ...cloneData(given)];
  }

  /** The intents the commit puts, those that keep their steps with them. */
  #intentsAfter(tx: DeviceTransaction, base: Tables | null): VaultIntent[] {
    const kept = new Set(tx.keepSteps ?? []);
    const changed = new Map<SafeCount, Map<number, GroupMoveStep>>();
    for (const { intentId, index, step } of tx.putSteps ?? []) {
      if (!kept.has(intentId)) throw new RangeError("a step is put of an intent that keeps none");
      const steps = changed.get(intentId) ?? new Map<number, GroupMoveStep>();
      changed.set(intentId, steps.set(index, cloneData(step)));
    }
    const out = (tx.putIntents ?? []).map((intent) => {
      if (!kept.delete(intent.intentId)) return cloneData(intent);
      const held = base === null ? this.#disk.tables.intents.get(intent.intentId)?.steps : null;
      if (held === undefined || held === null || (intent.steps ?? []).length > 0) {
        throw new RangeError("an intent keeps steps the store does not hold");
      }
      const steps = [...held];
      for (const [index, step] of changed.get(intent.intentId) ?? []) {
        if (index >= steps.length)
          throw new RangeError("a step is put that the store does not hold");
        steps[index] = step;
      }
      return { ...cloneData(intent), steps };
    });
    if (kept.size > 0) throw new RangeError("an intent that is not put keeps its steps");
    return out;
  }

  /**
   * The new tables a commit starts from, or null when it changes the intact store in place. A commit
   * carrying `state` creates the store when it is new or lost, and nothing from before survives
   * that. Any other commit needs an intact store.
   */
  #baseFor(transaction: DeviceTransaction): Tables | null {
    const { tables } = this.#disk;
    const state = transaction.state;
    if (isIntact(tables)) {
      const stamp = (tables.state as DeviceSyncState).storeStamp;
      if (state !== undefined && !dataEqual(state.storeStamp, stamp)) {
        throw new RangeError("a commit cannot change the stamp of an intact store");
      }
      return null;
    }
    if (state === undefined) throw new RangeError("the store is lost and must be created again");
    const created = emptyDeviceTables();
    // Bytes staged before the very first commit belong to the new store. After a loss nothing does.
    if (tables.stamps.size === 0 && tables.state === null) {
      for (const [hash, bytes] of tables.staged) created.staged.set(hash, bytes);
    }
    for (const name of DEVICE_LOGICAL_STORES) {
      created.stamps.set(name, Uint8Array.from(state.storeStamp));
    }
    return created;
  }

  #checkpoint(): void {
    if (this.#crashAfterWrites === null) return;
    if (this.#crashAfterWrites === 0) {
      this.#crashAfterWrites = null;
      this.#dead = true;
      throw new SimulatedStoreCrash();
    }
    this.#crashAfterWrites--;
  }

  #assertRunning(): void {
    if (this.#dead) throw new Error("this store instance ended in a crash");
  }
}
