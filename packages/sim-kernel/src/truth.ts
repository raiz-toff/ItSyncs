/**
 * True state, read straight from the doubles' durable layers (simulation-kernel section 5).
 *
 * The kernel makes each double's disk itself and hands it to the double, so it can read what is
 * really stored at any moment, including while the node that wrote it is crashed. Nothing here asks
 * a machine anything. The one claim is `TrueDevice.items`, which the checkers never accept alone.
 */
import {
  type DeviceStoreDisk,
  emptyDeviceTables,
  FolderCountingMap,
  type LocalVaultDouble,
  VersionedMap,
} from "@obsidockd/device-core/testing";
import {
  type ContentHash,
  type DeviceId,
  type EpochId,
  type FileId,
  type HistoryCheck,
  type RevisionId,
  type Seq,
  sha256ContentHash,
  toSafeCount,
  toServerTimeMs,
  type VaultId,
  type VaultPath,
} from "@obsidockd/protocol";
import { FaultInjectingStorage } from "@obsidockd/protocol/testing";
import type {
  DeviceRecord,
  EpochRecord,
  JournalEntry,
  PositionRecord,
  Revision,
  ServerMeta,
} from "@obsidockd/server-core";
import {
  blobNameFor,
  type InMemoryServerStore,
  type ServerStoreDisk,
} from "@obsidockd/server-core/testing";
import type {
  DeviceRecordView,
  GhostLedger,
  PlainValue,
  RetainedRevisionFact,
  ServerRecordsView,
} from "./ghost/ledger.js";
import type {
  LocalRemoval,
  ReportedItem,
  TrueBlob,
  TrueDevice,
  TrueJournalEntry,
  TrueRevision,
  TrueServer,
} from "./invariants/types.js";
import { type Memo, NO_MEMO } from "./memo.js";

/** The one vault of a scripted run. */
export const SCRIPTED_VAULT: VaultId = "vault-1";

export type VaultDisk = NonNullable<ConstructorParameters<typeof LocalVaultDouble>[1]>;

/** The empty file's hash. A torn write that left nothing behind tore nothing. */
export const EMPTY_CONTENT_HASH: ContentHash = sha256ContentHash(new Uint8Array(0));

export function newServerDisk(epoch: EpochId): ServerStoreDisk {
  const meta: ServerMeta = {
    currentEpoch: epoch,
    secretGeneration: toSafeCount(1),
    secretReplaced: false,
    syncHold: null,
    evidenceAcceptPending: false,
    devicesSuspendedSince: null,
  };
  // The server's first start issues this epoch, so its record exists before any request names it.
  const first: EpochRecord = {
    epoch,
    status: "current",
    origin: "issued",
    cause: "first-start",
    createdAt: toServerTimeMs(0),
  };
  return {
    tables: {
      meta,
      epochs: new Map([[epoch, first]]),
      vaults: new Map(),
      files: new Map(),
      revisions: new Map(),
      entries: new Map(),
      positions: new Map(),
      operations: new Map(),
      devices: new Map(),
      lineages: new Map(),
      coldStarts: new Map(),
      holds: new Map(),
      findings: new Map(),
      undoPoints: new Map(),
      jobs: new Map(),
      pending: new Map(),
      pins: new Map(),
      blobs: new Map(),
      uploads: new Map(),
      inFlight: new Map(),
      diskChanged: new Set(),
    },
    ownedStorage: new FaultInjectingStorage(),
    counters: {
      journal: 0,
      revisions: 0,
      operations: 0,
      files: 0,
      positions: 0,
      nonces: 0,
      cursors: 0,
    },
    scriptedFindings: new Map(),
    snapshotFloors: new Map(),
    retentionFloors: new Map(),
    quotas: new Map(),
  };
}

export function newDeviceDisk(): DeviceStoreDisk {
  return { tables: emptyDeviceTables() };
}

export function newVaultDisk(): VaultDisk {
  return { files: new CountingMap(), temporary: new Map(), torn: [], clockMs: 0, skewMs: 0 };
}

/** What a key of a `CountingMap` held before a recorded change: its row, or undefined for none. */
export interface PriorRow<V> {
  readonly value: V | undefined;
  /** Its place in the map's order then, when it held a row. */
  readonly ordinal: number;
}

/**
 * A map that counts every change made to it. The vault double changes its files in place, so the
 * count is what tells a reader that nothing changed since it last read them (`keyedSortedRows`).
 * Every change to a map goes through `set`, `delete` or `clear`, which all count, and the keys
 * they name are followed as a `VersionedMap` follows them.
 *
 * It also numbers each key in the order it was first put, which is the order the map lists its rows
 * in, and can record what each key held before the changes made while recording (`record`), so the
 * kernel can tell what an intent did to the vault from the files it touched alone.
 */
export class CountingMap<K extends string, V> extends FolderCountingMap<K, V> {
  readonly #ordinals = new Map<K, number>();
  #nextOrdinal = 0;
  #recording: Map<K, PriorRow<V>> | null = null;

  get changes(): number {
    return this.version;
  }

  /** The place of the key's row in the map's order, or undefined when it holds none. */
  ordinalOf(key: K): number | undefined {
    return this.#ordinals.get(key);
  }

  /**
   * Runs `call`, recording what every key it changes held before. `done` gets those keys whether the
   * call returned or threw, and before a throw goes on.
   */
  record<T>(call: () => T, done: (touched: ReadonlyMap<K, PriorRow<V>>) => void): T {
    const touched = new Map<K, PriorRow<V>>();
    const outer = this.#recording;
    this.#recording = touched;
    try {
      return call();
    } finally {
      this.#recording = outer;
      if (outer !== null)
        for (const [key, prior] of touched) if (!outer.has(key)) outer.set(key, prior);
      done(touched);
    }
  }

  override set(key: K, value: V): this {
    this.#remember(key);
    if (!this.has(key)) {
      this.#nextOrdinal += 1;
      this.#ordinals.set(key, this.#nextOrdinal);
    }
    return super.set(key, value);
  }

  override delete(key: K): boolean {
    this.#remember(key);
    this.#ordinals.delete(key);
    return super.delete(key);
  }

  override clear(): void {
    for (const key of this.keys()) this.#remember(key);
    this.#ordinals.clear();
    super.clear();
  }

  #remember(key: K): void {
    const recording = this.#recording;
    if (recording === null || recording.has(key)) return;
    recording.set(key, { value: this.get(key), ordinal: this.#ordinals.get(key) ?? 0 });
  }
}

function byText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function bySeq(a: bigint, b: bigint): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Whether `a` is newer than `b` in their file's line: the higher ordinal, then the later sequence,
 * then the higher ID. A conforming store never repeats an ordinal, but a faulty one must not make the
 * answer depend on the order the store lists its revisions in.
 */
function newerThan(a: Revision, b: Revision): boolean {
  const order =
    a.fileOrdinal - b.fileOrdinal || bySeq(a.seq, b.seq) || byText(a.revisionId, b.revisionId);
  return order > 0;
}

/** Turns any stored record into plain comparable data. Bytes become hex text. */
function toPlain(value: unknown): PlainValue {
  if (value === null || value === undefined) return null;
  if (value instanceof Uint8Array) {
    return [...value].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  }
  if (Array.isArray(value)) return value.map(toPlain);
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const out: Record<string, PlainValue> = {};
    for (const key of Object.keys(record).sort()) {
      if (record[key] !== undefined) out[key] = toPlain(record[key]);
    }
    return out;
  }
  return value as PlainValue;
}

/** What the blob store really holds for a hash, or null when it holds nothing. */
export function trueBlob(disk: ServerStoreDisk, hash: ContentHash): TrueBlob | null {
  const bytes = blobBytes(disk, hash);
  return bytes === null
    ? null
    : { contentHash: hash, readable: true, bytesHash: sha256ContentHash(bytes) };
}

/** The bytes the blob store really holds for a hash, or null when it holds none. */
export function blobBytes(disk: ServerStoreDisk, hash: ContentHash): Uint8Array | null {
  // The first name ending in the hash, as a scan of the table finds it, from an index of the table.
  const name = blobNameFor(disk.tables.blobs, hash);
  return name === undefined ? null : (disk.tables.blobs.get(name) as Uint8Array);
}

/** What the store really holds about every revision naming this content, read at this moment. */
export function retainedRevisionFacts(
  disk: ServerStoreDisk,
  vault: VaultId,
  hash: ContentHash,
): readonly RetainedRevisionFact[] {
  const { tables } = disk;
  const floor = disk.retentionFloors.get(vault) ?? (0n as Seq);
  const revisions = [...tables.revisions.values()];
  const newest = new Map<FileId, Revision>();
  for (const revision of revisions) {
    const known = newest.get(revision.fileId);
    if (known === undefined || newerThan(revision, known)) {
      newest.set(revision.fileId, revision);
    }
  }
  const copies = new Set(
    [...tables.files.values()].filter((f) => f.conflictCopyOf !== null).map((f) => f.fileId),
  );
  const held = new Set(
    [...tables.holds.values()].filter((h) => h.state === "pending").map((h) => h.fileId),
  );
  const undo = new Set(
    [...tables.undoPoints.values()]
      .filter((point) => point.vaultId === vault)
      .flatMap((point) => liveRevisionsAt(disk, point.position.seq)),
  );
  const pinned = [...tables.pins.values()].includes(hash);
  return revisions
    .filter((revision) => revision.contentHash === hash)
    .sort((a, b) => byText(a.revisionId, b.revisionId))
    .map((revision) => ({
      revisionId: revision.revisionId,
      file: revision.fileId,
      path: revision.path,
      belowFloor: revision.seq < floor,
      current: newest.get(revision.fileId) === revision,
      conflictCopy: copies.has(revision.fileId),
      heldDelete: held.has(revision.fileId),
      pinned,
      undoPoint: undo.has(revision.revisionId),
    }));
}

/** The content a revision names, as the server really stored it. */
export function revisionHash(disk: ServerStoreDisk, revision: RevisionId): ContentHash | null {
  for (const stored of disk.tables.revisions.values()) {
    if (stored.revisionId === revision) return stored.contentHash;
  }
  return null;
}

/** The revision each file held at a position, for the files live there. */
export function liveRevisionsAt(disk: ServerStoreDisk, seq: Seq): readonly RevisionId[] {
  const latest = new Map<FileId, Revision>();
  for (const revision of disk.tables.revisions.values()) {
    if (revision.seq > seq) continue;
    const known = latest.get(revision.fileId);
    if (known === undefined || newerThan(revision, known)) {
      latest.set(revision.fileId, revision);
    }
  }
  return [...latest.values()]
    .filter((revision) => revision.state === "live")
    .map((revision) => revision.revisionId)
    .sort(byText);
}

/** A copy of the server's durable tables that later commits cannot reach. */
export function snapshotTables(disk: ServerStoreDisk): ServerStoreDisk["tables"] {
  const copy: Record<string, unknown> = {};
  for (const [name, table] of Object.entries(disk.tables)) {
    if (table instanceof Map) copy[name] = new Map(table);
    else if (table instanceof Set) copy[name] = new Set(table);
    else copy[name] = table;
  }
  return copy as unknown as ServerStoreDisk["tables"];
}

/** The vault's flushed head. Zero before the first commit. */
export function serverHead(disk: ServerStoreDisk): Seq {
  return disk.tables.vaults.get(SCRIPTED_VAULT)?.head ?? (0n as Seq);
}

function deviceRecordView(record: DeviceRecord): DeviceRecordView {
  const {
    deviceId,
    lastContactAt,
    lastRejection,
    currentLineage,
    lastCounter,
    lastRequestDigest,
    lastDeclaredCursor,
    cursorAdvancedAt,
    ...other
  } = record;
  return {
    device: deviceId,
    nonce: toPlain({ currentLineage, lastCounter, lastRequestDigest }),
    cursor: toPlain({ lastDeclaredCursor, cursorAdvancedAt }),
    other: toPlain(other),
    contact: toPlain({ lastContactAt, lastRejection }),
  };
}

/** The server's records as a rejection may and may not change them (INV-8). */
export function serverRecords(disk: ServerStoreDisk, memo: Memo = NO_MEMO): ServerRecordsView {
  const { tables } = disk;
  const all = () => true;
  return {
    journal: sortedRows(
      memo,
      "records/journal",
      tables.entries,
      all,
      (a, b) => bySeq(a.seq, b.seq),
      toPlain,
    ) as PlainValue,
    revisions: sortedRows(
      memo,
      "records/revisions",
      tables.revisions,
      all,
      (a, b) => byText(a.revisionId, b.revisionId),
      toPlain,
    ) as PlainValue,
    operations: sortedRows(
      memo,
      "records/operations",
      tables.operations,
      all,
      (a, b) => byText(a.operationId, b.operationId),
      toPlain,
    ) as PlainValue,
    deviceRecords: [...tables.devices.values()]
      .sort((a, b) => byText(a.deviceId, b.deviceId))
      .map(deviceRecordView),
  };
}
/**
 * What the journal and revision rows were read from, so the next read can add only what is new. An
 * empty one reads everything, which is what a read without the kernel's memo does every time.
 */
interface ServerRows {
  generation: number;
  epoch: EpochId | null;
  /** The ledger commits already read, and the table rows, in the tables' own order. */
  commits: number;
  positions: PositionRecord[];
  entries: JournalEntry[];
  sources: Revision[];
  epochs: Map<Seq, EpochId>;
  checks: Map<Seq, HistoryCheck>;
  entryKinds: Map<Seq, JournalEntry["kind"]>;
  revisionIds: Set<RevisionId>;
  /** The source of the last revision row, in revision order. */
  last: Revision | null;
  /** The highest sequence any row has, or -1 with none. */
  highest: bigint;
  journal: readonly TrueJournalEntry[];
  revisions: readonly TrueRevision[];
}

function emptyRows(): ServerRows {
  return {
    generation: -1,
    epoch: null,
    commits: 0,
    positions: [],
    entries: [],
    sources: [],
    epochs: new Map(),
    checks: new Map(),
    entryKinds: new Map(),
    revisionIds: new Set(),
    last: null,
    highest: -1n,
    journal: [],
    revisions: [],
  };
}

/** The table each list of rows was last read from, so reading the same table again adds nothing. */
const readFrom = new WeakMap<readonly unknown[], ReadonlyMap<unknown, unknown>>();

/** The values a table added at its end since `before`, or null when it changed in any other way. */
function addedSince<V>(before: readonly V[], table: ReadonlyMap<unknown, V>): V[] | null {
  // A table is never changed in place, so the one these rows were last read from added nothing.
  if (readFrom.get(before) === table) return [];
  readFrom.set(before, table);
  if (table.size < before.length) return null;
  const added: V[] = [];
  let index = 0;
  for (const value of table.values()) {
    if (index >= before.length) added.push(value);
    else if (value !== before[index]) return null;
    index += 1;
  }
  return added;
}

interface SortedRows<V, R> {
  sources: V[];
  sorted: V[];
  rows: readonly R[];
}

/**
 * A table's rows, kept in order. Rows the table added at its end are put in place among the rows
 * already read, after any they compare equal to, as a stable sort of the whole table would. A table
 * that changed in any other way is read again whole.
 */
function sortedRows<V, R>(
  memo: Memo,
  name: string,
  table: ReadonlyMap<unknown, V>,
  keep: (value: V) => boolean,
  compare: (a: V, b: V) => number,
  toRow: (value: V) => R,
): readonly R[] {
  const state = memo.state<SortedRows<V, R>>(name, () => ({ sources: [], sorted: [], rows: [] }));
  let added = addedSince(state.sources, table);
  if (added === null) {
    Object.assign(state, { sources: [], sorted: [], rows: [] });
    added = [...table.values()];
  }
  if (added.length === 0) return state.rows;
  for (const value of added) state.sources.push(value);
  const sorted = [...state.sorted];
  const rows = [...state.rows];
  for (const value of added) {
    if (!keep(value)) continue;
    let low = 0;
    let high = sorted.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (compare(sorted[middle] as V, value) <= 0) low = middle + 1;
      else high = middle;
    }
    sorted.splice(low, 0, value);
    rows.splice(low, 0, toRow(value));
  }
  state.sorted = sorted;
  state.rows = rows;
  return rows;
}

function byRevisionOrder(a: Revision, b: Revision): number {
  return bySeq(a.seq, b.seq) || a.fileOrdinal - b.fileOrdinal || byText(a.revisionId, b.revisionId);
}

/**
 * The journal and the revisions, each in sequence order with its epoch. Rows already read are kept
 * when everything new lies past them: tables that only grew at their end, entries and revisions
 * after every row, and no new commit, position or revision ID touching a row. Rows kept are the
 * same objects, and a list with no new rows is the same list. Anything else reads
 * every row again, so the rows are always exactly what a fresh read gives.
 */
function serverRows(
  tables: ServerStoreDisk["tables"],
  ledger: GhostLedger,
  rows: ServerRows,
): void {
  const currentEpoch = tables.meta.currentEpoch;
  if (rows.generation !== ledger.generation || rows.epoch !== currentEpoch) {
    Object.assign(rows, emptyRows());
  }
  const commits = ledger.log.commits.slice(rows.commits);
  const positions = addedSince(rows.positions, tables.positions);
  const entries = addedSince(rows.entries, tables.entries);
  const sources = addedSince(rows.sources, tables.revisions);
  const sortedEntries = [...(entries ?? [])].sort((a, b) => bySeq(a.seq, b.seq));
  const sortedSources = [...(sources ?? [])].sort(byRevisionOrder);
  const { highest, last } = rows;
  const touches =
    positions === null ||
    entries === null ||
    sources === null ||
    commits.some(
      (commit) =>
        (commit.generation === ledger.generation && commit.seq <= highest) ||
        commit.revisions.some((revision) => rows.revisionIds.has(revision.revisionId)),
    ) ||
    positions.some((position) => position.seq <= highest) ||
    entries.some((entry) => entry.seq <= highest) ||
    // Every entry and epoch a new revision row reads is already in place, so only its order counts.
    sources.some((revision) => last !== null && byRevisionOrder(revision, last) < 0);
  if (touches) {
    // Nothing touches an empty read, so this reads every row once.
    Object.assign(rows, emptyRows());
    serverRows(tables, ledger, rows);
    return;
  }
  rows.generation = ledger.generation;
  rows.epoch = currentEpoch;
  rows.commits = ledger.log.commits.length;

  for (const commit of commits) {
    if (commit.generation === ledger.generation) rows.epochs.set(commit.seq, commit.epoch);
  }
  for (const position of positions) rows.checks.set(position.seq, position.check);
  for (const entry of sortedEntries) rows.entryKinds.set(entry.seq, entry.kind);
  const epochOf = (seq: Seq): EpochId => rows.epochs.get(seq) ?? currentEpoch;

  const journal = sortedEntries.map(
    (entry): TrueJournalEntry => ({
      epoch: epochOf(entry.seq),
      seq: entry.seq,
      check: rows.checks.get(entry.seq) as HistoryCheck,
      kind: entry.kind,
      operationId: entry.operationId,
    }),
  );
  const revisions = sortedSources.map((revision): TrueRevision => {
    rows.revisionIds.add(revision.revisionId);
    return {
      revisionId: revision.revisionId,
      file: revision.fileId,
      ordinal: revision.fileOrdinal,
      contentHash: revision.contentHash,
      path: revision.path,
      state: revision.state,
      origin: revision.origin,
      role: revision.role,
      // Compaction removes only content-only edits, so a revision without an entry was an edit.
      entryKind:
        rows.entryKinds.get(revision.seq) ??
        ledger.revision(revision.revisionId)?.entryKind ??
        "edit",
      seq: revision.seq,
      epoch: epochOf(revision.seq),
      operationId: revision.operationId,
    };
  });
  for (const row of [...journal, ...revisions]) {
    if (row.seq > rows.highest) rows.highest = row.seq;
  }
  rows.last = sortedSources.at(-1) ?? rows.last;
  // One by one: a table of 200,000 rows is too long to pass as call arguments.
  for (const position of positions) rows.positions.push(position);
  for (const entry of entries) rows.entries.push(entry);
  for (const source of sources) rows.sources.push(source);
  if (journal.length > 0) rows.journal = [...rows.journal, ...journal];
  if (revisions.length > 0) rows.revisions = [...rows.revisions, ...revisions];
}
/**
 * The plain files on the server's disk. Read again only when the storage the store owns has
 * changed, and on every read when the store writes to storage it does not own.
 */
function plainFiles(
  disk: ServerStoreDisk,
  store: InMemoryServerStore,
  memo: Memo,
): TrueServer["plainFiles"] {
  const read = () =>
    store.plainPaths(SCRIPTED_VAULT).map((path) => ({
      path,
      kind: "file" as const,
      contentHash: sha256ContentHash(store.userRead(SCRIPTED_VAULT, path) as Uint8Array),
    }));
  const storage = disk.ownedStorage;
  return storage === null ? read() : memo.part("plain-files", [storage, storage.changes], read);
}

/**
 * The server exactly as its store holds it now. With the kernel's memo, a part whose tables and
 * ledger records did not change since the last snapshot is the same value as before.
 */
export function readTrueServer(
  disk: ServerStoreDisk,
  store: InMemoryServerStore,
  ledger: GhostLedger,
  memo: Memo = NO_MEMO,
): TrueServer {
  const { tables } = disk;
  const currentEpoch = tables.meta.currentEpoch;

  const rows = memo.state("server-rows", emptyRows);
  serverRows(tables, ledger, rows);
  const { journal, revisions } = rows;

  const blobs = memo.part("blobs", [tables.blobs], () =>
    [...tables.blobs.entries()]
      .map(
        ([name, bytes]): TrueBlob => ({
          contentHash: name.slice(name.indexOf("\u0000") + 1) as ContentHash,
          readable: true,
          bytesHash: sha256ContentHash(bytes),
        }),
      )
      .sort((a, b) => byText(a.contentHash, b.contentHash)),
  );

  return {
    currentEpoch,
    journal,
    revisions,
    operationRecords: sortedRows(
      memo,
      "operations",
      tables.operations,
      () => true,
      (a, b) => byText(a.operationId, b.operationId),
      (record) => ({
        operationId: record.operationId,
        outcome: record.outcome,
        ...(record.result.revision === undefined ? {} : { revision: record.result.revision }),
      }),
    ),
    blobs,
    plainFiles: plainFiles(disk, store, memo),
    // In the order the store applies them (data-model 2.14), read without the store's copy of each.
    plainChanges: sortedRows(
      memo,
      "plain-changes",
      tables.pending,
      (change) => change.vaultId === SCRIPTED_VAULT,
      (a, b) => bySeq(a.seq, b.seq) || a.ordinal - b.ordinal || byText(a.fileId, b.fileId),
      (change) => ({
        seq: change.seq,
        ordinal: change.ordinal,
        action: change.action,
        fromPath: change.fromPath,
        toPath: change.toPath,
        contentHash: change.contentHash,
        state: change.state,
      }),
    ),
    diskFindings: memo.part("findings", [tables.findings], () =>
      store.findingRecords(SCRIPTED_VAULT).map((finding) => ({
        path: finding.path,
        category: finding.category,
        contentHash: finding.contentHash,
        state: finding.state,
      })),
    ),
  };
}

/** What a device reports about its items. A claim, and never enough on its own. */
function reportedItems(disk: DeviceStoreDisk): ReportedItem[] {
  const { tables } = disk;
  return [
    ...[...tables.blocked.values()].map(
      (item): ReportedItem => ({
        kind: "blocked",
        path: item.path,
        file: item.fileId,
        contentHash: item.contentHash,
        targetPath: item.targetPath,
      }),
    ),
    ...[...tables.held.values()].map(
      (item): ReportedItem => ({
        kind: "held",
        path: item.path,
        file: item.fileId,
        contentHash: item.contentHash,
      }),
    ),
    ...[...tables.missing.values()].map(
      (item): ReportedItem => ({
        kind: "missing",
        path: item.path,
        file: item.fileId,
        contentHash: null,
      }),
    ),
    ...[...tables.exclusions.values()].map(
      (item): ReportedItem => ({
        kind: item.kind,
        path: item.path,
        file: item.fileId,
        contentHash: null,
      }),
    ),
    // A record a reconcile has not confirmed says nothing (`KeptCopy.unconfirmed`).
    ...(tables.state?.keptCopies ?? [])
      .filter((copy) => copy.unconfirmed === undefined)
      .map(
        (copy): ReportedItem => ({
          kind: "kept-copy",
          path: copy.path,
          file: copy.file,
          contentHash: copy.contentHash,
        }),
      ),
  ].sort((a, b) => byText(a.path, b.path) || byText(a.kind, b.kind));
}

/** The hash of the file at a path in the vault double, or null when no file is there. */
export function localHash(disk: VaultDisk, path: VaultPath): ContentHash | null {
  const file = disk.files.get(path);
  return file === undefined ? null : sha256ContentHash(file.bytes);
}

type StoredQueue = DeviceStoreDisk["tables"]["queue"];
type StoredQueueItem = StoredQueue extends ReadonlyMap<unknown, infer V> ? V : never;

/** The file or path a queue item targets, following a reference to an earlier queued operation. */
function queueTarget(
  item: StoredQueueItem,
  queue: StoredQueue,
): { readonly file: FileId | null; readonly path: VaultPath | null } {
  const { target } = item;
  if (target.kind === "file") return { file: target.file, path: null };
  if (target.kind === "path") return { file: null, path: target.path };
  if (target.kind === "queued") {
    const earlier = queue.get(target.operationId);
    if (earlier !== undefined && earlier !== item) return queueTarget(earlier, queue);
  }
  return { file: null, path: null };
}

interface KeyedRows<K, V, R> {
  sources: Map<K, V>;
  rows: readonly R[];
  rowOf?: Map<K, R>;
  /** The table last read, and its change count then when it counts its changes. */
  table?: ReadonlyMap<K, V>;
  changes?: number | null;
  /** The number of the table last read, for one a store replaces on commit. */
  tableNumber?: number | undefined;
}

/**
 * How a table shows it did not change. A versioned map, such as the vault double's counting map or
 * a table the device store changes in place: it is the same map at the same version. A table a
 * store replaces on every commit (`replacedOnCommit`): it is the same map of the same size.
 */
function unchangedSince<K, V>(
  state: KeyedRows<K, V, unknown>,
  table: ReadonlyMap<K, V>,
  replacedOnCommit: boolean,
): boolean {
  if (state.table !== table) return false;
  if (table instanceof VersionedMap) return state.changes === table.version;
  return replacedOnCommit && state.sources.size === table.size;
}

/**
 * The keys that can have changed since the last read, or null when every row must be compared. A
 * versioned map read before names the keys its changes since named. Any other table a store
 * replaced is followed through the noted commits. A versioned map in place of another is read in
 * full: the one it replaced may have changed in place after it was last read.
 */
function changedKeys<K, V>(
  state: KeyedRows<K, V, unknown>,
  table: ReadonlyMap<K, V>,
  replacedOnCommit: boolean,
): Set<unknown> | null {
  if (table instanceof VersionedMap) {
    if (state.table !== table || state.changes === null || state.changes === undefined) return null;
    const keys = table.changedSince(state.changes);
    return keys === null ? null : new Set(keys);
  }
  return replacedOnCommit ? keysChangedSince(state.tableNumber, table) : null;
}

/**
 * A table's rows, sorted by a key each row holds once, read again only where the table changed.
 * The table may be changed in place, as the vault double changes its files, or replaced, as a store
 * replaces its tables; either way every value it holds now is compared, by identity, with the one
 * read last time. Each value is put by the double as a new object and never changed in place, so a
 * value that is the same object yields the same row, which is kept. Rows whose value changed, was
 * added or went are taken out and put back in place, so the rows are always exactly what a fresh
 * read and sort gives. `compare` must order rows by a key no two rows share.
 */
function keyedSortedRows<K, V, R>(
  memo: Memo,
  name: string,
  table: ReadonlyMap<K, V>,
  toRow: (key: K, value: V) => R,
  compare: (a: R, b: R) => number,
  replacedOnCommit = false,
): readonly R[] {
  const state = memo.state<KeyedRows<K, V, R>>(name, () => ({ sources: new Map(), rows: [] }));
  if (unchangedSince(state, table, replacedOnCommit)) return state.rows;
  const hinted = changedKeys(state, table, replacedOnCommit);
  state.table = table;
  state.tableNumber = replacedOnCommit ? tableNumber(table) : undefined;
  state.changes = table instanceof VersionedMap ? table.version : null;
  let changed: K[] = [];
  let gone: K[] = [];
  if (hinted !== null) {
    // Only the rows the commits since the last read changed can differ.
    let size = state.sources.size;
    for (const key of hinted as Set<K>) {
      const value = table.get(key);
      const known = state.sources.has(key);
      if (value === undefined && !table.has(key)) {
        if (known) {
          gone.push(key);
          size -= 1;
        }
      } else if (state.sources.get(key) !== value || !known) {
        changed.push(key);
        if (!known) size += 1;
      }
    }
    if (size !== table.size) {
      changed = [];
      gone = [];
      state.sources = new Map();
      state.rows = [];
      state.rowOf = new Map();
    }
  }
  if (hinted === null || state.rows.length === 0) {
    changed = [];
    gone = [];
    let kept = 0;
    for (const [key, value] of table) {
      if (state.sources.get(key) === value) kept += 1;
      else changed.push(key);
    }
    if (kept + changed.length - countNew(state.sources, changed) !== state.sources.size) {
      for (const key of state.sources.keys()) if (!table.has(key)) gone.push(key);
    }
  }
  if (changed.length === 0 && gone.length === 0) return state.rows;
  const rowOf = state.rowOf ?? new Map<K, R>();
  if (changed.length + gone.length > Math.max(16, state.rows.length / 8)) {
    const sources = new Map(table);
    const fresh = new Map<K, R>();
    for (const [key, value] of sources) fresh.set(key, toRow(key, value));
    state.sources = sources;
    state.rowOf = fresh;
    state.rows = [...fresh.values()].sort(compare);
    return state.rows;
  }
  const rows = [...state.rows];
  const position = (row: R): number => {
    let low = 0;
    let high = rows.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (compare(rows[middle] as R, row) < 0) low = middle + 1;
      else high = middle;
    }
    return low;
  };
  for (const key of [...gone, ...changed]) {
    const old = rowOf.get(key);
    if (old === undefined) continue;
    rows.splice(position(old), 1);
    rowOf.delete(key);
    state.sources.delete(key);
  }
  for (const key of changed) {
    const value = table.get(key) as V;
    const row = toRow(key, value);
    rows.splice(position(row), 0, row);
    rowOf.set(key, row);
    state.sources.set(key, value);
  }
  state.rowOf = rowOf;
  state.rows = rows;
  return rows;
}

/**
 * Each table a store commit put in place of another, by a number the table is given, so no old table
 * is kept alive: the number of the table it replaced and the keys the commit changed. Only the last
 * few hundred commits are kept, which is far more than one checkpoint ever follows.
 */
const tableNumbers = new WeakMap<ReadonlyMap<unknown, unknown>, number>();
const replacedBy = new Map<
  number,
  { readonly before: number; readonly keys: readonly unknown[] }
>();
const KEPT_COMMITS = 512;
let lastTableNumber = 0;

function tableNumber(table: ReadonlyMap<unknown, unknown>): number {
  let known = tableNumbers.get(table);
  if (known === undefined) {
    lastTableNumber += 1;
    known = lastTableNumber;
    tableNumbers.set(table, known);
  }
  return known;
}

/**
 * Records that a store commit replaced `before` with `after`, changing only the rows at `keys`. A
 * store commit copies the table and puts or removes those rows (or, for a lost store, starts from
 * nothing and puts them), so every key of `after` is in `before` or in `keys`. The count then
 * shows whether every other row of `before` was carried over; when it does not, nothing is noted
 * and a reader compares every row.
 */
export function noteReplacedTable(
  before: ReadonlyMap<unknown, unknown>,
  after: ReadonlyMap<unknown, unknown>,
  keys: readonly unknown[],
): void {
  if (before === after) return;
  const touched = [...new Set(keys)];
  let size = before.size;
  for (const key of touched) {
    if (before.has(key) && !after.has(key)) size -= 1;
    else if (!before.has(key) && after.has(key)) size += 1;
  }
  if (size !== after.size || tableNumbers.has(after)) return;
  replacedBy.set(tableNumber(after), { before: tableNumber(before), keys: touched });
  if (replacedBy.size > KEPT_COMMITS) {
    const oldest = replacedBy.keys().next().value as number;
    replacedBy.delete(oldest);
  }
}

/** The keys changed since the table numbered `from`, through noted commits, or null when unknown. */
function keysChangedSince(
  from: number | undefined,
  table: ReadonlyMap<unknown, unknown>,
): Set<unknown> | null {
  let current = tableNumbers.get(table);
  if (from === undefined || current === undefined) return null;
  const keys = new Set<unknown>();
  for (let links = 0; links < 64; links += 1) {
    if (current === from) return keys;
    const noted: { readonly before: number; readonly keys: readonly unknown[] } | undefined =
      replacedBy.get(current);
    if (noted === undefined) return null;
    for (const key of noted.keys) keys.add(key);
    current = noted.before;
  }
  return null;
}

/** How many of these keys the last read did not hold. */
function countNew<K>(sources: ReadonlyMap<K, unknown>, keys: readonly K[]): number {
  let fresh = 0;
  for (const key of keys) if (!sources.has(key)) fresh += 1;
  return fresh;
}

/** A device exactly as its store and vault double hold it now. */
export function readTrueDevice(
  device: DeviceId,
  store: DeviceStoreDisk,
  vault: VaultDisk,
  removals: readonly LocalRemoval[],
  memo: Memo = NO_MEMO,
): TrueDevice {
  const { tables } = store;
  // The doubles keep copies of the bytes they store and never change one in place.
  const hashOf = (bytes: Uint8Array): ContentHash =>
    memo.row("sha256", bytes, [bytes.length], () => sha256ContentHash(bytes));
  return {
    device,
    files: keyedSortedRows(
      memo,
      `device-files:${device}`,
      vault.files,
      (path, file) => ({ path, contentHash: hashOf(file.bytes) }),
      (a, b) => byText(a.path, b.path),
    ),
    bindings: keyedSortedRows(
      memo,
      `device-bindings:${device}`,
      tables.bindings,
      (_file, binding) => ({
        file: binding.fileId,
        path: binding.path,
        baseHash: binding.baseHash,
        ...(binding.heldContentSeq === 0n && binding.lastAck === null
          ? { unheld: true as const }
          : {}),
      }),
      (a, b) => byText(a.file, b.file),
      true,
    ),
    items: reportedItems(store),
    queue: [...tables.queue.values()]
      .sort((a, b) => a.position - b.position || byText(a.operationId, b.operationId))
      .map((item) => ({
        operationId: item.operationId,
        kind: item.kind,
        ...queueTarget(item, tables.queue),
        contentHash: item.contentHash,
        deviceVersionHash: item.deviceVersionHash,
      })),
    staged: [...tables.staged.entries()]
      .map(([contentHash, bytes]) => ({
        contentHash,
        readable: true,
        bytesHash: hashOf(bytes),
      }))
      .sort((a, b) => byText(a.contentHash, b.contentHash)),
    removals: [...removals],
  };
}
