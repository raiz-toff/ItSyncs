/**
 * One generation of a store: one database, and the port's four calls over it. Every write is one
 * strict transaction that first checks the owner and the condition of the store. `Damage` is thrown
 * when records contradict each other, and the transaction it was found in changes nothing.
 */
import type {
  ByteRange,
  ContentHash,
  DeviceStoreSnapshot,
  DeviceSyncState,
  GroupMoveStep,
  IntentStepRow,
  QueueItem,
  StagedContent,
  VaultIntent,
} from "@obsidockd/protocol";
import { crc32Bytes } from "./crc32.js";
import { Damage, MustReplace, PluginStoreError } from "./errors.js";
import { type IdbDatabase, type IdbTransaction, result, runTransaction } from "./idb.js";
import {
  type Condition,
  checkDigest,
  checkOwner,
  conditionOf,
  type Digest,
  type Digests,
  hexOf,
  IDENTITY,
  isArrayBuffer,
  OWNER,
  readMeta,
  STAMP_PREFIX,
  SUSPECT,
  stampBytes,
  stampsOf,
  withRow,
} from "./meta.js";
import { type CommitPlan, KEEPS } from "./plan.js";
import {
  ALL_STORES,
  type CountedTable,
  checkedRow,
  type DecidedRow,
  decodeRow,
  decodeStaged,
  decodeState,
  encodeRow,
  encodeStaged,
  type IntentRow,
  LOGICAL_STORES,
  META,
  PIECES,
  pieceCount,
  ROW_TABLES,
  type RowTable,
  type RowValues,
  removeKey,
  STAGED,
  STATE,
  type StagedRow,
  stepKey,
  storedRow,
} from "./tables.js";

/** The store answers `lost`. `damage` says why, and is null in a store that was never created. */
export interface LostLoad {
  readonly kind: "lost";
  readonly damage: string | null;
}

export interface GenerationLoad {
  readonly kind: "loaded";
  readonly snapshot: DeviceStoreSnapshot;
  readonly stamp: string;
}

interface RawContents {
  readonly tables: ReadonlyMap<CountedTable, readonly unknown[]>;
  readonly state: unknown;
  readonly pieceKeys: readonly unknown[];
}

/** The row's own sum, for the digests. A row that is none cannot be counted out. */
function sumOf(table: string, raw: unknown): number {
  const sum = (raw as { sum?: unknown } | null)?.sum;
  if (typeof sum !== "number") throw new Damage(`${table} holds something that is no row`);
  return sum;
}

function digestOf(rows: readonly { readonly sum: number }[]): Digest {
  let sum = 0;
  for (const row of rows) sum = (sum + row.sum) >>> 0;
  return { count: rows.length, sum };
}

/** A row to write, or with null data one to take away. */
interface Change {
  readonly table: CountedTable;
  readonly key: string;
  readonly data: string | null;
}

/** The decided offers a commit with a state leaves. They stand at the places from 0, with none left out. */
function decidedChanges(plan: CommitPlan, digests: Digests): readonly Change[] {
  if (plan.state === null) return [];
  const { keepDecided, decided } = plan.state;
  const { count } = digests.tables.decided;
  if (keepDecided > count) throw new RangeError(KEEPS);
  const changes: Change[] = decided.map(({ index, data }) => ({
    table: "decided",
    key: removeKey(index),
    data,
  }));
  for (let index = keepDecided + decided.length; index < count; index++) {
    changes.push({ table: "decided", key: removeKey(index), data: null });
  }
  return changes;
}

/** How many steps the store holds of an intent, or null when it holds no such intent or no group's. */
async function stepsHeld(tx: IdbTransaction, stamp: string, key: string): Promise<number | null> {
  const raw = await result<unknown>(tx.objectStore("intents").get(key));
  return raw === undefined ? null : decodeRow("intents", checkedRow(stamp, "intents", raw)).steps;
}

async function intentChanges(
  tx: IdbTransaction,
  plan: CommitPlan,
  stamp: string,
): Promise<readonly Change[]> {
  const held = await Promise.all(plan.intents.map(({ id }) => stepsHeld(tx, stamp, removeKey(id))));
  const changes: Change[] = [];
  plan.intents.forEach(({ id, row, keeps, steps }, i) => {
    const count = held[i] ?? null;
    if (keeps && (count === null || steps.some(({ index }) => index >= count))) {
      throw new RangeError(KEEPS);
    }
    const kept = row === null ? null : keeps ? { ...row, steps: count } : row;
    const data = kept === null ? null : encodeRow("intents", kept).data;
    changes.push({ table: "intents", key: removeKey(id), data });
    for (const { index, data: step } of steps) {
      changes.push({ table: "steps", key: stepKey(id, index), data: step });
    }
    if (keeps) return;
    for (let index = steps.length; index < (count ?? 0); index++) {
      changes.push({ table: "steps", key: stepKey(id, index), data: null });
    }
  });
  return changes;
}

export class Generation {
  readonly name: string;
  readonly #db: IdbDatabase;
  readonly #owner: string;
  readonly #pieceBytes: number;
  /** The stamp this copy last saw intact here. A store under it is never made a second time. */
  #knownStamp: string | null = null;

  constructor(name: string, db: IdbDatabase, owner: string, pieceBytes: number) {
    this.name = name;
    this.#db = db;
    this.#owner = owner;
    this.#pieceBytes = pieceBytes;
  }

  /** Makes this copy the only one that can write here. Answers the durability the browser gives. */
  async claim(vaultId: string): Promise<"wrong-vault" | { readonly durability: string }> {
    let durability = "unknown";
    const own = await this.#write([META], async (tx) => {
      durability = tx.durability ?? "unknown";
      const meta = await readMeta(tx);
      const identity = meta.get(IDENTITY);
      if (
        identity !== undefined &&
        (identity.vaultId !== vaultId || identity.generation !== this.name)
      ) {
        return false;
      }
      const store = tx.objectStore(META);
      store.put({ key: IDENTITY, vaultId, generation: this.name });
      store.put({ key: OWNER, owner: this.#owner });
      return true;
    });
    return own ? { durability } : "wrong-vault";
  }

  async load(): Promise<GenerationLoad | LostLoad> {
    const { meta, raw } = await runTransaction(this.#db, ALL_STORES, "readonly", async (tx) => {
      const tables: CountedTable[] = [...ROW_TABLES, STAGED];
      const [records, state, pieceKeys, ...rows] = await Promise.all([
        readMeta(tx),
        result<unknown>(tx.objectStore(STATE).get(STATE)),
        result<unknown[]>(tx.objectStore(PIECES).getAllKeys()),
        ...tables.map((name) => result<unknown[]>(tx.objectStore(name).getAll())),
      ]);
      const contents: RawContents = {
        tables: new Map(tables.map((name, i) => [name, rows[i] as unknown[]])),
        state,
        pieceKeys,
      };
      return { meta: records, raw: contents };
    });
    const condition = conditionOf(meta);
    if (condition.kind === "damaged") return { kind: "lost", damage: condition.reason };
    try {
      if (condition.kind === "fresh") {
        this.#checkFresh(condition.digests, raw);
        return { kind: "lost", damage: null };
      }
      const snapshot = this.#snapshot(condition.digests, condition.stamp, raw);
      this.#knownStamp = condition.stamp;
      return { kind: "loaded", snapshot, stamp: condition.stamp };
    } catch (error) {
      if (error instanceof Damage) return { kind: "lost", damage: error.message };
      throw error;
    }
  }

  /**
   * Throws `RangeError` as the double does, and `MustReplace` when the transaction makes a new store
   * and this generation, which is damaged, cannot be the place for it.
   */
  async commit(plan: CommitPlan): Promise<void> {
    const planned = plan.state === null ? null : hexOf(plan.state.stamp);
    const stamp = await this.#write(ALL_STORES, async (tx) => {
      const meta = await readMeta(tx);
      checkOwner(meta, this.#owner);
      const condition = conditionOf(meta);
      if (condition.kind === "damaged") {
        if (planned === null) throw new RangeError(LOST);
        // A core that goes on from the store before the damage would make a store that holds only
        // the rows of this one transaction under a stamp that says it is whole.
        const known = new Set(stampsOf(meta).values());
        if (known.has(planned) || planned === this.#knownStamp) {
          throw new PluginStoreError("damaged", condition.reason);
        }
        throw new MustReplace(condition.reason);
      }
      let digests: Digests = condition.digests;
      if (condition.kind === "fresh") {
        if (planned === null) throw new RangeError(LOST);
        if (planned === this.#knownStamp) {
          throw new PluginStoreError("damaged", "the store was emptied");
        }
        digests = await this.#begin(tx, condition, planned);
      } else if (planned !== null && planned !== condition.stamp) {
        throw new RangeError("a commit cannot change the stamp of an intact store");
      }
      const current = condition.kind === "fresh" ? (planned as string) : condition.stamp;
      await this.#apply(tx, plan, current, digests);
      return current;
    });
    this.#knownStamp = stamp;
  }

  async stage(hash: ContentHash, bytes: Uint8Array): Promise<void> {
    await this.#write([META, STAGED, PIECES], async (tx) => {
      const meta = await readMeta(tx);
      checkOwner(meta, this.#owner);
      const condition = conditionOf(meta);
      if (condition.kind === "damaged") throw new PluginStoreError("damaged", condition.reason);
      const staged = tx.objectStore(STAGED);
      const pieces = tx.objectStore(PIECES);
      const before = await result<unknown>(staged.get(hash));
      const sums: number[] = [];
      for (let at = 0; at < bytes.length; at += this.#pieceBytes) {
        // One piece at a time, so a large file is not held a second time as a whole.
        const piece = bytes.slice(at, at + this.#pieceBytes);
        const put = result(pieces.put(piece.buffer, [hash, sums.length]));
        sums.push(crc32Bytes(piece));
        await put;
      }
      if (before !== undefined) {
        withRow(condition.digests, STAGED, sumOf(STAGED, before), -1);
        const old = decodeStaged(checkedRow("", STAGED, before).data);
        for (let n = sums.length; n < pieceCount(old); n++) pieces.delete([hash, n]);
      }
      const data = encodeStaged({ size: bytes.length, pieceBytes: this.#pieceBytes, sums });
      const row = storedRow("", STAGED, hash, data);
      withRow(condition.digests, STAGED, row.sum, 1);
      staged.put(row);
      tx.objectStore(META).put(condition.digests);
    });
  }

  /** Null only for content that is not staged. Content that is damaged throws `Damage`. */
  readStaged(hash: ContentHash, range?: ByteRange): Promise<Uint8Array | null> {
    return runTransaction(this.#db, [STAGED, PIECES], "readonly", async (tx) => {
      const raw = await result<unknown>(tx.objectStore(STAGED).get(hash));
      if (raw === undefined) return null;
      const row = decodeStaged(checkedRow("", STAGED, raw).data);
      const start = Math.min(range?.offset ?? 0, row.size);
      const end = range === undefined ? row.size : Math.min(start + range.length, row.size);
      const out = new Uint8Array(end - start);
      if (out.length === 0) return out;
      const pieces = tx.objectStore(PIECES);
      const last = Math.floor((end - 1) / row.pieceBytes);
      for (let n = Math.floor(start / row.pieceBytes); n <= last; n++) {
        const piece = checkedPiece(row, n, await result<unknown>(pieces.get([hash, n])));
        const pieceStart = n * row.pieceBytes;
        const from = Math.max(start - pieceStart, 0);
        const to = Math.min(end - pieceStart, piece.length);
        out.set(piece.subarray(from, to), pieceStart + from - start);
      }
      return out;
    });
  }

  /** Notes damage that only a read of content found, so that the next `load` answers `lost`. */
  markSuspect(reason: string): Promise<void> {
    return this.#write([META], async (tx) => {
      checkOwner(await readMeta(tx), this.#owner);
      tx.objectStore(META).put({ key: SUSPECT, reason });
    });
  }

  close(): void {
    this.#db.close();
  }

  #write<T>(names: readonly string[], body: (tx: IdbTransaction) => Promise<T>): Promise<T> {
    return runTransaction(this.#db, names, "readwrite", body);
  }

  /** The first commit of a store. Rows that are already there belong to one whose records are gone. */
  async #begin(
    tx: IdbTransaction,
    condition: Extract<Condition, { kind: "fresh" }>,
    stamp: string,
  ): Promise<Digests> {
    const counts = await Promise.all(
      [...ROW_TABLES, STATE].map((name) => result<number>(tx.objectStore(name).count())),
    );
    const staged = await result<number>(tx.objectStore(STAGED).count());
    if (counts.some((count) => count > 0) || staged !== condition.digests.tables.staged.count) {
      throw new MustReplace("rows are there with no record of them");
    }
    const meta = tx.objectStore(META);
    for (const name of LOGICAL_STORES) {
      meta.put({ key: `${STAMP_PREFIX}${name}`, stamp: stampBytes(stamp) });
    }
    return condition.digests;
  }

  async #apply(
    tx: IdbTransaction,
    plan: CommitPlan,
    stamp: string,
    digests: Digests,
  ): Promise<void> {
    const keys: Change[] = [];
    for (const [table, rows] of plan.tables) {
      for (const [key, data] of rows) keys.push({ table, key, data });
    }
    keys.push(...decidedChanges(plan, digests), ...(await intentChanges(tx, plan, stamp)));
    for (const hash of plan.dropStaged) keys.push({ table: STAGED, key: hash, data: null });
    const before = await Promise.all(
      keys.map(({ table, key }) => result<unknown>(tx.objectStore(table).get(key))),
    );
    keys.forEach(({ table, key, data }, i) => {
      const old = before[i];
      const store = tx.objectStore(table);
      if (old !== undefined) withRow(digests, table, sumOf(table, old), -1);
      if (data !== null) {
        const row = storedRow(stamp, table, key, data);
        withRow(digests, table, row.sum, 1);
        store.put(row);
        return;
      }
      if (old === undefined) return;
      store.delete(key);
      if (table === STAGED) {
        const pieces = pieceCount(decodeStaged(checkedRow("", STAGED, old).data));
        for (let n = 0; n < pieces; n++) tx.objectStore(PIECES).delete([key, n]);
      }
    });
    if (plan.state !== null) {
      const row = storedRow(stamp, STATE, STATE, plan.state.data);
      tx.objectStore(STATE).put(row);
      digests.state = row.sum;
    }
    tx.objectStore(META).put(digests);
  }

  #checkFresh(digests: Digests, raw: RawContents): void {
    for (const table of ROW_TABLES) {
      if (raw.tables.get(table)?.length !== 0) {
        throw new Damage(`${table} holds rows with no record of them`);
      }
    }
    if (raw.state !== undefined) throw new Damage("the sync state is there with no stamp");
    this.#stagedList(digests, raw);
  }

  #snapshot(digests: Digests, stamp: string, raw: RawContents): DeviceStoreSnapshot {
    const stateRow = checkedRow(stamp, STATE, raw.state);
    if (stateRow.sum !== digests.state) throw new Damage("the sync state is from another commit");
    const state = decodeState(stateRow.data);
    if (hexOf(state.storeStamp) !== stamp) throw new Damage("the sync state has another stamp");
    const rows = <Name extends RowTable>(table: Name): RowValues[Name][] => {
      const found = (raw.tables.get(table) ?? []).map((row) => checkedRow(stamp, table, row));
      checkDigest(digests, table, digestOf(found));
      return found.map((row) => decodeRow(table, row));
    };
    return {
      state: withDecided(state, rows("decided")),
      bindings: rows("bindings"),
      queue: rows("queue").sort(byPosition),
      staged: this.#stagedList(digests, raw),
      blocked: rows("blocked"),
      held: rows("held"),
      missing: rows("missing"),
      exclusions: rows("exclusions"),
      intents: withSteps(rows("intents"), rows("steps")),
    };
  }

  /** Every content on the list must have all its pieces, and every piece must belong to one. */
  #stagedList(digests: Digests, raw: RawContents): StagedContent[] {
    const pieces = new Map<string, Set<unknown>>();
    for (const key of raw.pieceKeys) {
      if (!Array.isArray(key) || typeof key[0] !== "string") {
        throw new Damage("a piece of staged content has no valid key");
      }
      const numbers = pieces.get(key[0]) ?? new Set();
      numbers.add(key[1]);
      pieces.set(key[0], numbers);
    }
    const found = (raw.tables.get(STAGED) ?? []).map((row) => checkedRow("", STAGED, row));
    checkDigest(digests, STAGED, digestOf(found));
    for (const row of found) {
      const count = pieceCount(decodeStaged(row.data));
      const numbers = pieces.get(row.key) ?? new Set();
      pieces.delete(row.key);
      if (numbers.size !== count) throw new Damage("staged content has not all its pieces");
      for (let n = 0; n < count; n++) {
        if (!numbers.has(n)) throw new Damage("staged content has not all its pieces");
      }
    }
    if (pieces.size > 0) throw new Damage("a piece of staged content belongs to none");
    return found.map((row) => ({
      contentHash: row.key as ContentHash,
      bytesRef: `staged:${row.key}`,
    }));
  }
}

/** The whole state. Rows of a list must stand at its places, with none left out. */
function withDecided(state: DeviceSyncState, rows: readonly DecidedRow[]): DeviceSyncState {
  const { coldStart } = state;
  if (coldStart === null) {
    if (rows.length > 0) throw new Damage("decided offers are there with no reconcile");
    return state;
  }
  const decidedOffers = [...rows]
    .sort((a, b) => a.index - b.index)
    .map(({ index, offer }, place) => {
      if (index !== place) throw new Damage("a decided offer is missing");
      return offer;
    });
  return { ...state, coldStart: { ...coldStart, decidedOffers } };
}

function withSteps(intents: readonly IntentRow[], rows: readonly IntentStepRow[]): VaultIntent[] {
  const steps = new Map<number, GroupMoveStep[]>();
  for (const { intentId, index, step } of [...rows].sort((a, b) => a.index - b.index)) {
    const there = steps.get(intentId) ?? [];
    if (index !== there.length) throw new Damage("a step of an intent is missing");
    there.push(step);
    steps.set(intentId, there);
  }
  const out = intents.map((intent): VaultIntent => {
    const own = steps.get(intent.intentId) ?? [];
    steps.delete(intent.intentId);
    if (own.length !== (intent.steps ?? 0)) throw new Damage("a step of an intent is missing");
    return { ...intent, steps: intent.steps === null ? null : own };
  });
  if (steps.size > 0) throw new Damage("a step belongs to no intent");
  return out;
}

const LOST = "the store is lost and must be created again";

function byPosition(a: QueueItem, b: QueueItem): number {
  return a.position - b.position || (a.operationId < b.operationId ? -1 : 1);
}

function checkedPiece(row: StagedRow, n: number, raw: unknown): Uint8Array {
  if (!isArrayBuffer(raw)) throw new Damage("a piece of staged content is missing");
  const bytes = new Uint8Array(raw);
  const expected = Math.min(row.pieceBytes, row.size - n * row.pieceBytes);
  if (bytes.length !== expected) throw new Damage("a piece of staged content has another size");
  if (row.sums !== null && crc32Bytes(bytes) !== row.sums[n]) {
    throw new Damage("a piece of staged content does not match its checksum");
  }
  return bytes;
}
