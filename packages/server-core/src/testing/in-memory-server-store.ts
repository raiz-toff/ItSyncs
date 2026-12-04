import {
  type ChunkIndex,
  type ContentHash,
  type EpochId,
  epochIdFromBytes,
  type FileId,
  genesisCheck,
  historyCheckFromBytes,
  type JournalEntry as PresentableEntry,
  type RevisionId,
  type SafeCount,
  type Seq,
  sha256ContentHash,
  toByteSize,
  toChunkIndex,
  toSafeCount,
  toSeq,
  toServerTimeMs,
  type VaultId,
  type VaultPath,
} from "@obsidockd/protocol";
import {
  cloneData,
  FaultInjectingStorage,
  type FlushKind,
  type StorageIo,
} from "@obsidockd/protocol/testing";
import { deriveFindingId } from "../disk-findings.js";
import type {
  BootFacts,
  ChunkResult,
  ColdStartRecord,
  CommitReceipt,
  CommitTransaction,
  ContentRange,
  DeleteHold,
  DeviceRecord,
  DeviceStateFacts,
  DiskFinding,
  DiskFindingRecord,
  EpochRecord,
  File,
  FindingId,
  JournalEntry,
  LineageRecord,
  ManifestFacts,
  ManifestFile,
  ManifestQuery,
  OpenUpload,
  OperationRecord,
  OpFacts,
  OpFactsQuery,
  PageFacts,
  PageQuery,
  PendingPlainChange,
  PlainFileResult,
  PlainFileStep,
  PositionRecord,
  PutChunk,
  RequestFacts,
  RequestFactsQuery,
  Revision,
  ServedState,
  ServerMeta,
  ServerStore,
  StateAtPage,
  StateAtQuery,
  StoreContent,
  UndoPoint,
  UploadSession,
  UploadStatus,
  Vault,
  VaultRestoreJob,
} from "../ports/index.js";
import {
  firstAfter,
  liveCopies,
  liveFilesAt,
  liveFilesWithKey,
  pendingChangesOf,
  plainChangesAt,
  plainChangesOf,
  readOnce,
} from "./table-indexes.js";

/** Why a plain-file step failed. */
type StepFailureCause = "io" | "disk-changed";

export type CommitResult = CommitReceipt | "precondition-failed" | "content-gone";

/** Thrown by a durable call when a scripted crash lands inside it. */
export class SimulatedServerCrash extends Error {
  constructor() {
    super("the server crashed inside a store write");
    this.name = "SimulatedServerCrash";
  }
}

/** Thrown when bytes do not match the hash they were stored under (FR-027, FR-139). */
export class ContentVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContentVerificationError";
  }
}

/** Thrown when the vault does not hold the content a read names (FR-100). */
export class ContentNotHeldError extends Error {
  constructor(hash: ContentHash) {
    super(`the vault does not hold ${hash}`);
    this.name = "ContentNotHeldError";
  }
}

/** Thrown by a call that must flush while flushes are held back. Use `beginCommit` instead. */
export class FlushesHeldError extends Error {
  constructor() {
    super("flushes are held back, so this call could not resolve");
    this.name = "FlushesHeldError";
  }
}

/** Counts every durable change, by record type, so a rejected request can be proved pure (INV-8). */
export interface ServerMutationCounters {
  journal: number;
  revisions: number;
  operations: number;
  files: number;
  positions: number;
  nonces: number;
  cursors: number;
}

interface UploadRecord {
  readonly session: UploadSession;
  readonly chunks: ReadonlyMap<ChunkIndex, Uint8Array>;
  readonly complete: boolean;
}

interface DisplacedFile {
  /** The vault path the bytes belong to. */
  readonly path: VaultPath;
  /** Where the file was. */
  readonly original: string;
  readonly aside: string;
  /** The hashes the step was allowed to displace. */
  readonly allowed: readonly ContentHash[];
}

/** Written before a step moves anything, so a crash inside the step can be finished or undone. */
interface StepInFlight {
  readonly change: PendingPlainChange;
  readonly target: string | null;
  readonly installHash: ContentHash | null;
  readonly displaced: readonly DisplacedFile[];
  readonly temporary: string | null;
}

/** Every durable table. A table is replaced, never changed in place, so a snapshot stays valid. */
interface Tables {
  meta: ServerMeta;
  readonly epochs: Map<EpochId, EpochRecord>;
  readonly vaults: Map<VaultId, Vault>;
  readonly files: Map<string, File>;
  readonly revisions: Map<string, Revision>;
  readonly entries: Map<string, JournalEntry>;
  readonly positions: Map<string, PositionRecord>;
  readonly operations: Map<string, OperationRecord>;
  readonly devices: Map<string, DeviceRecord>;
  readonly lineages: Map<string, LineageRecord>;
  readonly coldStarts: Map<string, ColdStartRecord>;
  readonly holds: Map<string, DeleteHold>;
  readonly findings: Map<FindingId, DiskFindingRecord>;
  readonly undoPoints: Map<string, UndoPoint>;
  readonly jobs: Map<string, VaultRestoreJob>;
  readonly pending: Map<string, PendingPlainChange>;
  readonly pins: Map<string, ContentHash>;
  readonly blobs: Map<string, Uint8Array>;
  readonly uploads: Map<string, UploadRecord>;
  readonly inFlight: Map<string, StepInFlight>;
  /** The steps whose `lastResult` is `disk-changed`, the one value that decides anything (2.14). */
  readonly diskChanged: Set<string>;
}

/**
 * A fresh store: the meta record and the record of the epoch it names, which the server's first
 * start issued. Every issued epoch keeps a record (FR-116), so check 4b never finds the server's own
 * first epoch unknown (review P7-M1).
 */
function emptyTables(meta: ServerMeta, nowMs: number): Tables {
  const first: EpochRecord = {
    epoch: meta.currentEpoch,
    status: "current",
    origin: "issued",
    cause: "first-start",
    createdAt: toServerTimeMs(nowMs),
  };
  return {
    meta,
    epochs: new Map([[meta.currentEpoch, first]]),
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
  };
}

type TableName = Exclude<keyof Tables, "meta">;

const TABLE_NAMES: readonly TableName[] = [
  "epochs",
  "vaults",
  "files",
  "revisions",
  "entries",
  "positions",
  "operations",
  "devices",
  "lineages",
  "coldStarts",
  "holds",
  "findings",
  "undoPoints",
  "jobs",
  "pending",
  "pins",
  "blobs",
  "uploads",
  "inFlight",
  "diskChanged",
];

/**
 * The tables one write builds on. A table is copied the first time the write reaches it, so a write
 * pays for the tables it uses and shares every other one with the layer it started from. A table is
 * never changed in place once sealed, so sharing it keeps every snapshot valid.
 */
function writableTables(base: Tables): { readonly next: Tables; seal(): Tables } {
  const copies = new Map<TableName, Tables[TableName]>();
  const next = { meta: base.meta } as Tables;
  for (const name of TABLE_NAMES) {
    Object.defineProperty(next, name, {
      enumerable: true,
      get: () => {
        const known = copies.get(name);
        if (known !== undefined) return known;
        const table: Map<unknown, unknown> | Set<unknown> = base[name];
        const copy = (table instanceof Set ? new Set(table) : new Map(table)) as Tables[TableName];
        copies.set(name, copy);
        return copy;
      },
    });
  }
  const seal = (): Tables => {
    const sealed: Record<string, unknown> = { meta: next.meta };
    for (const name of TABLE_NAMES) sealed[name] = copies.get(name) ?? base[name];
    return sealed as unknown as Tables;
  };
  return { next, seal };
}
/** What outlives a crash of the store that writes to it. */
export interface ServerStoreDisk {
  tables: Tables;
  /** Set when the store made its own storage, so a crash can reach it. */
  readonly ownedStorage: FaultInjectingStorage | null;
  readonly counters: ServerMutationCounters;
  readonly scriptedFindings: Map<VaultId, readonly DiskFinding[]>;
  readonly snapshotFloors: Map<VaultId, Seq>;
  readonly retentionFloors: Map<VaultId, Seq>;
  readonly quotas: Map<VaultId, number>;
  /** The generation of a secret replaced outside the store. It outlives a crash, as the secret does. */
  replacedSecretGeneration?: SafeCount;
  /**
   * How many epochs `finishRebuildJournal` has made up. It lives outside the tables, so restoring an
   * older copy of them never leads it to make the same epoch twice (FR-077).
   */
  rebuildEpochsMade?: number;
}

/**
 * A copy of the store's durable state, as a backup would hold it. The tables are never changed in
 * place, so the copy stays valid however much the store writes after it was taken.
 */
export interface ServerStoreSnapshot {
  readonly tables: Tables;
  readonly replacedSecretGeneration: SafeCount | undefined;
  /** The plain file tree of every vault, so a restore can bring the files back as well. */
  readonly plainFiles: ReadonlyMap<VaultId, ReadonlyMap<VaultPath, Uint8Array>>;
}

/** How `restoreSnapshot` treats the plain file tree. */
export interface RestoreSnapshotOptions {
  /**
   * `keep` restores the database alone and leaves the files as they are now, as when only the
   * database was copied back. `restore` brings the files back to the copy as well. Default `keep`.
   */
  readonly plainFiles?: "keep" | "restore";
}

const SEPARATOR = "\u0000";
const key = (...parts: readonly (string | bigint | number)[]): string => parts.join(SEPARATOR);
const pendingKey = (change: PendingPlainChange): string =>
  key(change.vaultId, change.seq, change.fileId, change.ordinal);

const OPEN_FINDING_STATES: ReadonlySet<DiskFindingRecord["state"]> = new Set(["held", "flagged"]);
const isOpenFinding = (finding: DiskFindingRecord): boolean =>
  OPEN_FINDING_STATES.has(finding.state);

/** 7 days, the shortest time an upload session stays valid after its last chunk (FR-099). */
const UPLOAD_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_PAGE_SIZE = 100;
const NO_CHECK = historyCheckFromBytes(new Uint8Array(32));

function bySeq<T extends { readonly seq: Seq }>(a: T, b: T): number {
  return a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : 0;
}

function textOrder(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Changes apply in order of `seq`, then `ordinal` (data-model 2.14). */
function byApplyOrder(a: PendingPlainChange, b: PendingPlainChange): number {
  return bySeq(a, b) || a.ordinal - b.ordinal || textOrder(a.fileId, b.fileId);
}

function isAncestorPath(ancestor: string, descendant: string): boolean {
  return descendant.startsWith(`${ancestor}/`);
}

function pathsConflict(a: string, b: string): boolean {
  return a === b || isAncestorPath(a, b) || isAncestorPath(b, a);
}

function escapeName(name: string): string {
  return name.replaceAll("%", "%25").replaceAll("/", "%2F");
}

function unescapeName(name: string): string {
  return name.replaceAll("%2F", "/").replaceAll("%25", "%");
}

export { deriveFindingId };

/** Writes a finding unless an open record already holds the same difference (rule 20). */
function insertFinding(
  tables: Tables,
  record: DiskFindingRecord,
  sameOpen: (a: DiskFindingRecord, b: DiskFindingRecord) => boolean,
): void {
  const known = tables.findings.get(record.findingId);
  if (known !== undefined) {
    tables.findings.set(record.findingId, cloneData({ ...record, occurrence: known.occurrence }));
    return;
  }
  const same = [...tables.findings.values()].filter(
    (other) =>
      other.vaultId === record.vaultId &&
      other.path === record.path &&
      other.category === record.category &&
      other.contentHash === record.contentHash,
  );
  if (same.some((other) => isOpenFinding(other) && sameOpen(other, record))) return;
  const last = Math.max(0, ...same.map((other) => other.occurrence));
  const occurrence = toSafeCount(Math.max(record.occurrence, last + 1));
  const findingId =
    occurrence === record.occurrence
      ? record.findingId
      : deriveFindingId(
          record.vaultId,
          record.path,
          record.category,
          record.contentHash,
          occurrence,
        );
  tables.findings.set(findingId, cloneData({ ...record, findingId, occurrence }));
}

/** The result of a durable call whose flush was held back. */
export class PendingFlush<Result> {
  readonly #result: Result;
  #state: "held" | "flushed" | "lost";

  constructor(result: Result, flushed: boolean) {
    this.#result = result;
    this.#state = flushed ? "flushed" : "held";
  }

  get flushed(): boolean {
    return this.#state === "flushed";
  }

  get lost(): boolean {
    return this.#state === "lost";
  }

  /** The result, available only after the flush, because nothing may be reported earlier. */
  result(): Result {
    if (this.#state !== "flushed") throw new Error(`this write is ${this.#state}`);
    return this.#result;
  }

  /** Only the store calls this. */
  settle(state: "flushed" | "lost"): void {
    this.#state = state;
  }
}

interface HeldWrite {
  readonly tables: Tables;
  readonly ticket: PendingFlush<unknown>;
}

interface ScriptedPlainFailure {
  readonly cause: StepFailureCause;
  readonly vault: VaultId | null;
  readonly path: VaultPath | null;
  remaining: number;
}

/** The parts of the one atomic step that marks a change `applied` (rule 19). */
export type StepFinishPart = "state" | "last-applied" | "missing-finding";
const ALL_FINISH_PARTS: readonly StepFinishPart[] = ["state", "last-applied", "missing-finding"];

export interface InMemoryServerStoreOptions {
  /** Plain-file I/O. By default the store owns a fault-injecting storage of its own. */
  readonly io?: StorageIo;
  /** Names this store's directories, so several stores can share one `io`. */
  readonly instance?: number;
  readonly recordFlush?: (kind: FlushKind, path: string) => void;
  /** The secret's current generation, compared with `ServerMeta.secretGeneration` at boot. */
  readonly secretGeneration?: () => number;
  readonly meta?: ServerMeta;
  readonly nowMs?: number;
}

const FIRST_META: ServerMeta = {
  currentEpoch: "00000000-0000-4000-8000-000000000000" as EpochId,
  secretGeneration: toSafeCount(1),
  secretReplaced: false,
  syncHold: null,
  evidenceAcceptPending: false,
  devicesSuspendedSince: null,
};

/**
 * The `ServerStore` double (table-h-interfaces section 7).
 *
 * The tables have a durable layer and a volatile one. A write enters the volatile layer and reaches
 * the durable layer only when it is flushed, and every read sees the durable layer alone. Plain files
 * live on a `StorageIo`, so a file or a rename that was not flushed is lost in a crash, as on a real
 * disk. The protected methods are the rules a faulty double in the kit's own tests breaks.
 */
export class InMemoryServerStore implements ServerStore {
  readonly #disk: ServerStoreDisk;
  readonly #io: StorageIo;
  readonly #ownedStorage: FaultInjectingStorage | null;
  readonly #root: string;
  readonly #options: InMemoryServerStoreOptions;
  readonly #recordFlush: (kind: FlushKind, path: string) => void;
  #volatile: Tables;
  #held: HeldWrite[] = [];
  #holding = false;
  #dead = false;
  #crashAfterWrites: number | null = null;
  #failPrecondition: ((transaction: CommitTransaction) => boolean) | null = null;
  #plainFailures: ScriptedPlainFailure[] = [];
  readonly #editsAfterCheck = new Map<string, Uint8Array>();
  readonly #editsAfterAside = new Map<string, Uint8Array>();
  /** The changes still `pending` when this instance opened, which FR-135 calls unfinished at startup. */
  readonly #unfinishedAtStartup: ReadonlySet<string>;
  #nowMs: number;

  constructor(options: InMemoryServerStoreOptions = {}, disk?: ServerStoreDisk) {
    this.#options = options;
    this.#recordFlush = options.recordFlush ?? (() => {});
    this.#nowMs = options.nowMs ?? 0;
    this.#root = `server-store-${options.instance ?? 0}`;
    this.#disk = disk ?? {
      tables: emptyTables(cloneData(options.meta ?? FIRST_META), options.nowMs ?? 0),
      ownedStorage: options.io === undefined ? new FaultInjectingStorage(this.#recordFlush) : null,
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
    this.#ownedStorage = this.#disk.ownedStorage;
    this.#io = options.io ?? (this.#ownedStorage as FaultInjectingStorage);
    this.#volatile = this.#disk.tables;
    this.#ensureDirectory(this.#root);
    for (const area of ["plain", "aside", "temporary", "moves"]) {
      this.#ensureDirectory(`${this.#root}/${area}`);
    }
    if (disk !== undefined) this.#recover();
    this.#unfinishedAtStartup = new Set(
      [...this.#disk.tables.pending.values()]
        .filter((change) => change.state === "pending")
        .map(pendingKey),
    );
  }

  // Crash and flush control.

  /** Crashes the store's own storage, ends this instance and opens the same disk again. */
  crash(): InMemoryServerStore {
    if (this.#ownedStorage === null) {
      throw new Error("the harness owns this storage, so crash it there and call reopen");
    }
    this.#ownedStorage.crash();
    return this.reopen();
  }

  /** Ends this instance and opens the same disk again, after its storage dropped unflushed writes. */
  reopen(): InMemoryServerStore {
    this.#dead = true;
    for (const write of this.#held) write.ticket.settle("lost");
    this.#held = [];
    const Store = this.constructor as typeof InMemoryServerStore;
    return new Store({ ...this.#options, nowMs: this.#nowMs }, this.#disk);
  }

  /** From now on writes stay in the volatile layer until released (SP-002). */
  holdFlushes(): void {
    this.#holding = true;
  }

  /** Flushes up to `count` held writes, oldest first, and stops holding once none remain. */
  releaseFlushes(count: number = Number.POSITIVE_INFINITY): void {
    this.#assertRunning();
    let left = count;
    while (left > 0 && this.#held.length > 0) {
      this.#flushOldest();
      left--;
    }
    if (this.#held.length === 0) this.#holding = false;
  }

  heldFlushes(): number {
    return this.#held.length;
  }

  /** The next durable call crashes after this many internal writes. */
  crashInsideNextWrite(writes: number): void {
    this.#crashAfterWrites = writes;
  }

  /** The next commit that matches returns `precondition-failed` and changes nothing. */
  failNextCommitPrecondition(
    match: (transaction: CommitTransaction) => boolean = () => true,
  ): void {
    this.#failPrecondition = match;
  }

  /** The next plain-file steps that match fail with this cause and change nothing (SP-003). */
  failPlainFile(
    cause: StepFailureCause,
    options: { vault?: VaultId; path?: VaultPath; times?: number } = {},
  ): void {
    this.#plainFailures.push({
      cause,
      vault: options.vault ?? null,
      path: options.path ?? null,
      remaining: options.times ?? 1,
    });
  }

  /** The next step at this path has this edit land after its check and before its first rename. */
  landEditAfterCheck(vault: VaultId, path: VaultPath, bytes: Uint8Array): void {
    this.#editsAfterCheck.set(key(vault, path), Uint8Array.from(bytes));
  }

  /** Whether an edit scripted with `landEditAfterCheck` still waits for a step at this path. */
  hasEditAfterCheck(vault: VaultId, path: VaultPath): boolean {
    return this.#editsAfterCheck.has(key(vault, path));
  }

  /** The next step at this path has this edit land after it moved the old file aside. */
  landEditAfterAside(vault: VaultId, path: VaultPath, bytes: Uint8Array): void {
    this.#editsAfterAside.set(key(vault, path), Uint8Array.from(bytes));
  }

  setNow(ms: number): void {
    this.#nowMs = ms;
  }

  /** The secret was lost and replaced, so `loadBoot` reports `replaced` until a commit records it. */
  replaceSecret(): SafeCount {
    const generation = toSafeCount(this.#disk.tables.meta.secretGeneration + 1);
    this.#disk.replacedSecretGeneration = generation;
    return generation;
  }

  // Rollback and `rebuild-journal` (FR-077, FR-084).

  /** Copies the durable state, as a backup taken now would (SP-157, SP-213). */
  snapshotDurable(): ServerStoreSnapshot {
    this.#assertRunning();
    const tables = this.#disk.tables;
    const plainFiles = new Map<VaultId, ReadonlyMap<VaultPath, Uint8Array>>();
    for (const vault of tables.vaults.keys()) {
      const files = new Map<VaultPath, Uint8Array>();
      for (const path of this.plainPaths(vault)) {
        const bytes = this.userRead(vault, path);
        if (bytes !== null) files.set(path, bytes);
      }
      plainFiles.set(vault, files);
    }
    return { tables, replacedSecretGeneration: this.#disk.replacedSecretGeneration, plainFiles };
  }

  /**
   * The server goes down and the operator puts an older copy of its state back, as a backup restore
   * or a rollback by an external tool would. Unflushed writes are lost, the secret comes back with the
   * copy, and the store opens again over the restored state. The mutation counters keep rising, since
   * they count what happened, not what is held (INV-8).
   */
  restoreSnapshot(
    snapshot: ServerStoreSnapshot,
    options: RestoreSnapshotOptions = {},
  ): InMemoryServerStore {
    this.#assertRunning();
    this.#ownedStorage?.crash();
    this.#held = [];
    this.#volatile = this.#disk.tables;
    if (options.plainFiles === "restore") {
      const vaults = new Set([...this.#disk.tables.vaults.keys(), ...snapshot.plainFiles.keys()]);
      for (const vault of vaults) {
        const wanted = snapshot.plainFiles.get(vault) ?? new Map<VaultPath, Uint8Array>();
        for (const path of this.plainPaths(vault)) {
          if (!wanted.has(path)) this.userRemove(vault, path);
        }
        for (const [path, bytes] of wanted) this.userWrite(vault, path, bytes);
      }
    }
    this.#disk.tables = snapshot.tables;
    if (snapshot.replacedSecretGeneration === undefined) delete this.#disk.replacedSecretGeneration;
    else this.#disk.replacedSecretGeneration = snapshot.replacedSecretGeneration;
    return this.reopen();
  }

  /** True while a `rebuild-journal` holds sync (FR-084). */
  rebuildRunning(): boolean {
    return this.#disk.tables.meta.syncHold?.reason === "rebuild-running";
  }

  /**
   * `rebuild-journal` starts: one flushed write holds sync with `rebuild-running`, so every sync
   * request is answered `sync-unavailable` until it ends, including after a restart (FR-080, FR-084).
   * Starting it again while it runs changes nothing. Another hold must end first.
   */
  beginRebuildJournal(): void {
    this.#assertRunning();
    const hold = this.#disk.tables.meta.syncHold;
    if (hold?.reason === "rebuild-running") return;
    if (hold !== null) {
      throw new Error(`rebuild-journal cannot start under the ${hold.reason} hold`);
    }
    this.#commitWrite((next) => {
      next.meta = {
        ...next.meta,
        syncHold: {
          reason: "rebuild-running",
          startedAt: toServerTimeMs(this.#nowMs),
          evidenceEpochs: [],
        },
      };
    });
  }

  /**
   * `rebuild-journal` ends, in one flushed write: a never-used epoch becomes current with cause
   * `rebuild-journal`, every earlier epoch is `earlier`, tokens issued before it are suspended until
   * the owner confirms the device list, and the hold ends (FR-077, FR-083, FR-084). The rebuilt
   * journal holds the same live files, revisions and content, so no file is deleted or changed
   * (SP-167). `evidenceAcceptPending` is set, so the evidence is accepted next, by
   * `finishEvidenceAccept` or by startup step 2, and no second epoch is assigned for the same change.
   */
  finishRebuildJournal(epoch?: EpochId): EpochId {
    this.#assertRunning();
    if (!this.rebuildRunning()) throw new Error("no rebuild-journal is running");
    const tables = this.#disk.tables;
    const chosen = epoch ?? this.#unusedEpoch();
    if (tables.epochs.has(chosen) || tables.meta.currentEpoch === chosen) {
      throw new Error(`epoch ${chosen} was used before`);
    }
    this.#commitWrite((next) => {
      for (const [id, record] of next.epochs) {
        if (record.status === "current") next.epochs.set(id, { ...record, status: "earlier" });
      }
      next.epochs.set(chosen, {
        epoch: chosen,
        status: "current",
        origin: "issued",
        cause: "rebuild-journal",
        createdAt: toServerTimeMs(this.#nowMs),
      });
      next.meta = {
        ...next.meta,
        currentEpoch: chosen,
        syncHold: null,
        evidenceAcceptPending: true,
        devicesSuspendedSince: chosen,
      };
    });
    return chosen;
  }

  /** Clears `evidenceAcceptPending` once `accept-journal` has run (machine-interface 4.3 step 2). */
  finishEvidenceAccept(): void {
    this.#assertRunning();
    if (!this.#disk.tables.meta.evidenceAcceptPending) return;
    this.#commitWrite((next) => {
      next.meta = { ...next.meta, evidenceAcceptPending: false };
    });
  }

  /** What the journal holds now, in the shape the evidence records (table-h-interfaces section 8). */
  journalState(): ServedState {
    const { tables } = this.#disk;
    return {
      epoch: tables.meta.currentEpoch,
      vaults: [...tables.vaults.values()]
        .sort((a, b) => textOrder(a.vaultId, b.vaultId))
        .map(({ vaultId, head, headCheck }) => ({ vault: vaultId, head, headCheck })),
    };
  }

  #unusedEpoch(): EpochId {
    const tables = this.#disk.tables;
    for (;;) {
      const made = (this.#disk.rebuildEpochsMade ?? 0) + 1;
      this.#disk.rebuildEpochsMade = made;
      const bytes = new Uint8Array(16).fill(0xeb);
      new DataView(bytes.buffer).setUint32(12, made);
      const epoch = epochIdFromBytes(bytes);
      if (!tables.epochs.has(epoch) && tables.meta.currentEpoch !== epoch) return epoch;
    }
  }

  /** Every entry the vault keeps, as stored and in sequence order. */
  entryRecords(vault: VaultId): readonly JournalEntry[] {
    // An entry of an earlier version has no device field, which reads as null (data-model 2.6).
    return this.#entriesOf(this.#disk.tables, vault).map((entry) => ({
      ...cloneData(entry),
      device: entry.device ?? null,
    }));
  }

  /** Every restore or undo job recorded for the vault. */
  restoreJobs(vault: VaultId): readonly VaultRestoreJob[] {
    return [...this.#disk.tables.jobs.values()]
      .filter((job) => job.vaultId === vault)
      .map((job) => cloneData(job));
  }

  /** Durable changes so far, by record type. They only ever rise (INV-8). */
  mutationCounters(): ServerMutationCounters {
    return { ...this.#disk.counters };
  }

  // The disk as a user or another program sees it.

  userWrite(vault: VaultId, path: VaultPath, bytes: Uint8Array): void {
    this.#noteUserWrite(vault, path, bytes);
    const name = this.#plainName(vault, path);
    this.#io.write(name, bytes);
    this.#io.flushFile(name);
    this.#io.flushDirectory(this.#vaultArea("plain", vault));
  }

  userRemove(vault: VaultId, path: VaultPath): void {
    const name = this.#plainName(vault, path);
    if (this.#io.read(name) === null) return;
    this.#io.remove(name);
    this.#io.flushDirectory(this.#vaultArea("plain", vault));
  }

  userRead(vault: VaultId, path: VaultPath): Uint8Array | null {
    return this.#io.read(this.#plainName(vault, path));
  }

  /** Every path on the vault's plain file tree, sorted. */
  plainPaths(vault: VaultId): readonly VaultPath[] {
    return this.#io.list(this.#vaultArea("plain", vault)).map((n) => unescapeName(n) as VaultPath);
  }

  /** The bytes steps have moved aside and not yet released. */
  displacedContents(vault: VaultId): readonly Uint8Array[] {
    const area = this.#vaultArea("aside", vault);
    return this.#io.list(area).flatMap((name) => this.#io.read(`${area}/${name}`) ?? []);
  }

  /** Replaces what `scanDisk` reports for differences the plain tree cannot show by itself. */
  scriptFindings(vault: VaultId, findings: readonly DiskFinding[]): void {
    this.#disk.scriptedFindings.set(vault, cloneData(findings));
  }

  findingRecords(vault: VaultId): readonly DiskFindingRecord[] {
    return [...this.#disk.tables.findings.values()]
      .filter((finding) => finding.vaultId === vault)
      .map((finding) => cloneData(finding));
  }

  /** Every pending and applied plain-file change of the vault, in apply order. */
  plainChanges(vault: VaultId): readonly PendingPlainChange[] {
    return plainChangesOf(this.#disk.tables.pending, vault).map((change) => cloneData(change));
  }

  /** Manifest snapshots below this position can no longer be served (FR-121). */
  expireSnapshotsBelow(vault: VaultId, seq: Seq): void {
    this.#disk.snapshotFloors.set(vault, seq);
  }

  /** Revisions below this position lose the protection of history. */
  setRetentionFloor(vault: VaultId, floor: Seq): void {
    this.#disk.retentionFloors.set(vault, floor);
  }

  /** Removes position records below the floor, except any an undo point names (rule 18). */
  prunePositionsBelow(vault: VaultId, floor: Seq): void {
    this.#assertRunning();
    this.#commitWrite((next) => {
      const kept = new Set(
        [...next.undoPoints.values()]
          .filter((point) => point.vaultId === vault)
          .map((point) => point.position.seq),
      );
      for (const [name, position] of next.positions) {
        if (position.vaultId === vault && position.seq < floor && !kept.has(position.seq)) {
          next.positions.delete(name);
        }
      }
    });
  }

  setQuota(vault: VaultId, bytes: number | null): void {
    if (bytes === null) this.#disk.quotas.delete(vault);
    else this.#disk.quotas.set(vault, bytes);
  }

  /** True while the vault's content has reached its quota (FR-025). */
  quotaReached(vault: VaultId): boolean {
    const quota = this.#disk.quotas.get(vault);
    if (quota === undefined) return false;
    let used = 0;
    for (const [name, bytes] of this.#disk.tables.blobs) {
      if (name.startsWith(`${vault}${SEPARATOR}`)) used += bytes.length;
    }
    return used >= quota;
  }

  contentHeld(vault: VaultId, hash: ContentHash): boolean {
    return this.#disk.tables.blobs.has(key(vault, hash));
  }

  /** Removes content that retention may remove. Returns false when a rule still protects it. */
  releaseContent(vault: VaultId, hash: ContentHash): boolean {
    this.#assertRunning();
    if (!this.contentHeld(vault, hash) || this.isProtected(vault, hash)) return false;
    this.#commitWrite((next) => {
      next.blobs.delete(key(vault, hash));
    });
    return true;
  }

  /**
   * A storage fault: the blob store loses this content, whatever rule protects it, so it is no
   * longer available (FR-139). Returns false when the vault did not hold it.
   */
  loseContent(vault: VaultId, hash: ContentHash): boolean {
    this.#assertRunning();
    if (!this.contentHeld(vault, hash)) return false;
    this.#commitWrite((next) => {
      next.blobs.delete(key(vault, hash));
    });
    return true;
  }

  /** Removes every content-only edit superseded by a later entry for the same file (FR-012). */
  compact(vault: VaultId): number {
    this.#assertRunning();
    this.#assertNotHolding();
    const entries = this.#entriesOf(this.#disk.tables, vault);
    const removable = entries.filter((entry, index) =>
      this.compactable(entry, entries.slice(index + 1), (id) =>
        this.#disk.tables.revisions.get(key(vault, id)),
      ),
    );
    if (removable.length === 0) return 0;
    this.#commitWrite((next) => {
      for (const entry of removable) next.entries.delete(key(vault, entry.seq));
      const record = next.vaults.get(vault);
      if (record !== undefined) {
        // A scripted machine under test may have written any count, so it never goes below zero.
        const entryCount = toSafeCount(Math.max(0, record.entryCount - removable.length));
        next.vaults.set(vault, { ...record, entryCount });
      }
    });
    return removable.length;
  }

  // The rules a faulty double breaks.

  /** The disk may be overwritten only when it holds one of the allowed hashes (rule 7). */
  protected mayOverwrite(hash: ContentHash, allowed: ReadonlySet<ContentHash>): boolean {
    return allowed.has(hash);
  }

  /** The bytes moved aside must be the bytes the step checked (rule 22). */
  protected verifyDisplaced(hash: ContentHash, allowed: ReadonlySet<ContentHash>): boolean {
    return allowed.has(hash);
  }

  /** The final rename never replaces a file that appeared after the old one moved aside (rule 22). */
  protected installReplacesOccupant(): boolean {
    return false;
  }

  /** A step waits for every earlier unapplied change touching one of its paths (rule 16). */
  protected waitsForEarlierChanges(): boolean {
    return true;
  }

  /** Every revision a commit carries must be named by its journal entry (rule 23). */
  protected requiresJournalEntry(): boolean {
    return true;
  }

  /**
   * Only a content-only edit superseded by a later entry for the same file may go (rule 9,
   * FR-012). The later entry may be of any kind, a delete included, but it must carry a revision
   * of the file: a revision holds the file's whole state, so a device that never sees the edit
   * still reaches the same file. A `conflict-note` or `hold-resolved` names the file without a
   * revision of it, so it supersedes nothing, and the file's latest entry always stays.
   */
  protected compactable(
    entry: JournalEntry,
    later: readonly JournalEntry[],
    revision: (id: RevisionId) => Revision | undefined,
  ): boolean {
    if (entry.kind !== "edit" || entry.revisions.length !== 1) return false;
    const edited = revision(entry.revisions[0] as RevisionId);
    if (edited === undefined || edited.changes.some((change) => change !== "content")) return false;
    return later.some((other) =>
      other.revisions.some((id) => revision(id)?.fileId === edited.fileId),
    );
  }

  /** `commit` confirms that the durable layer holds this content (rule 13). */
  protected contentDurablyHeld(vault: VaultId, hash: ContentHash): boolean {
    return this.#disk.tables.blobs.has(key(vault, hash));
  }

  /** A finding equal to an open record is not recorded again (rule 20). */
  protected sameOpenFinding(_open: DiskFindingRecord, _found: DiskFindingRecord): boolean {
    return true;
  }

  /** What retention may never remove (rules 13 and 21, FR-069, FR-129). */
  protected isProtected(vault: VaultId, hash: ContentHash): boolean {
    const tables = this.#disk.tables;
    if (tables.pins.has(key(vault, hash))) return true;
    for (const finding of tables.findings.values()) {
      if (finding.vaultId === vault && finding.contentHash === hash && isOpenFinding(finding)) {
        return true;
      }
    }
    for (const change of tables.pending.values()) {
      if (change.vaultId !== vault || change.state !== "pending") continue;
      if (change.contentHash === hash || change.preservedDiskHashes.includes(hash)) return true;
    }
    const floor = this.#disk.retentionFloors.get(vault) ?? toSeq(0n);
    const undoPositions = [...tables.undoPoints.values()]
      .filter((point) => point.vaultId === vault)
      .map((point) => point.position.seq);
    const revisions = this.#revisionsOf(tables, vault);
    const newest = new Map<FileId, Revision>();
    for (const revision of revisions) {
      const known = newest.get(revision.fileId);
      if (known === undefined || revision.fileOrdinal > known.fileOrdinal) {
        newest.set(revision.fileId, revision);
      }
    }
    for (const revision of revisions) {
      if (revision.contentHash !== hash) continue;
      if (revision.seq >= floor || newest.get(revision.fileId) === revision) return true;
    }
    return undoPositions.some((position) =>
      this.#liveAt(tables, vault, position).some(({ revision }) => revision.contentHash === hash),
    );
  }

  /** After a crash, displaced bytes go back or are kept before anything else runs (rule 22). */
  protected recoversInterruptedSteps(): boolean {
    return true;
  }

  /** Marks a change applied. Every part lands in one atomic write (rule 19). */
  protected finishStep(change: PendingPlainChange): void {
    this.recordStepParts(change, ALL_FINISH_PARTS);
  }

  /** Writes the named parts of a finished step in one flushed transaction. */
  protected recordStepParts(change: PendingPlainChange, parts: readonly StepFinishPart[]): void {
    const name = pendingKey(change);
    this.#commitWrite((next) => {
      if (parts.includes("state")) {
        const current = next.pending.get(name) ?? change;
        next.pending.set(name, { ...current, state: "applied" });
        next.inFlight.delete(name);
        next.diskChanged.delete(name);
      }
      if (parts.includes("last-applied")) {
        const fileKey = key(change.vaultId, change.fileId);
        const file = next.files.get(fileKey);
        const revision = this.#revisionOfChange(next, change);
        if (file !== undefined && revision !== null) {
          next.files.set(fileKey, { ...file, lastAppliedRevision: revision.revisionId });
        }
      }
      if (parts.includes("missing-finding")) {
        for (const finding of next.findings.values()) {
          const touched = finding.path === change.toPath || finding.path === change.fromPath;
          if (
            finding.vaultId === change.vaultId &&
            finding.category === "missing" &&
            touched &&
            isOpenFinding(finding)
          ) {
            next.findings.set(finding.findingId, { ...finding, state: "resolved" });
          }
        }
      }
    });
  }

  // ServerStore: reads see only what was flushed.

  loadBoot(): BootFacts {
    this.#assertRunning();
    const { tables } = this.#disk;
    const generation =
      this.#options.secretGeneration?.() ??
      this.#disk.replacedSecretGeneration ??
      tables.meta.secretGeneration;
    return cloneData({
      meta: tables.meta,
      epochs: [...tables.epochs.values()].sort((a, b) => textOrder(a.epoch, b.epoch)),
      vaults: [...tables.vaults.values()].sort((a, b) => textOrder(a.vaultId, b.vaultId)),
      secretStatus: generation === tables.meta.secretGeneration ? "current" : "replaced",
      ...this.#runningJobs(tables),
    });
  }

  /** The unfinished restore and undo jobs, only when there are any (section 4.3 step 6). */
  #runningJobs(tables: Tables): { runningJobs?: VaultRestoreJob[] } {
    const running = [...tables.jobs.values()]
      .filter((job) => job.state === "running")
      .sort((a, b) => textOrder(a.jobId, b.jobId));
    return running.length === 0 ? {} : { runningJobs: running };
  }

  /** The section 4.7 facts a query asked for, and no field at all for one it did not ask. */
  #restoreFacts(
    tables: Tables,
    query: OpFactsQuery,
  ): Pick<OpFacts, "undoPoints" | "restoreJobs" | "operationRevisions" | "positionRecords"> {
    const vault = query.vault;
    const wanted = query.operationRevisions ?? [];
    const positions = query.positions ?? [];
    return {
      ...(query.restoreJobs === true
        ? {
            undoPoints: [...tables.undoPoints.values()]
              .filter((point) => point.vaultId === vault)
              .sort((a, b) => textOrder(a.undoPointId, b.undoPointId)),
            restoreJobs: [...tables.jobs.values()]
              .filter((job) => job.vaultId === vault)
              .sort((a, b) => textOrder(a.jobId, b.jobId)),
          }
        : {}),
      ...(wanted.length > 0
        ? {
            operationRevisions: this.#revisionsOf(tables, vault)
              .filter((revision) => wanted.includes(revision.operationId))
              .sort((a, b) =>
                a.fileId === b.fileId
                  ? a.fileOrdinal - b.fileOrdinal
                  : textOrder(a.fileId, b.fileId),
              ),
          }
        : {}),
      ...(positions.length > 0
        ? {
            positionRecords: positions.flatMap(
              (seq) => this.#positionRecord(tables, vault, seq) ?? [],
            ),
          }
        : {}),
    };
  }

  readRequestFacts(query: RequestFactsQuery): RequestFacts {
    this.#assertRunning();
    const { tables } = this.#disk;
    const device = tables.devices.get(key(query.vault, query.device)) ?? null;
    const coldStart =
      query.coldStartId === null
        ? null
        : (tables.coldStarts.get(key(query.device, query.coldStartId)) ?? null);
    return cloneData({
      meta: tables.meta,
      vault: tables.vaults.get(query.vault) ?? null,
      device,
      epochRecords: query.epochs.flatMap((epoch) => tables.epochs.get(epoch) ?? []),
      lineageRecords: query.lineages.flatMap((lineage) => tables.lineages.get(lineage) ?? []),
      positionRecords: query.positions.flatMap(
        (seq) => this.#positionRecord(tables, query.vault, seq) ?? [],
      ),
      coldStart,
      plainFilesPending: this.#plainFilesKeepVaultClosed(tables, query.vault),
    });
  }

  readOpFacts(query: OpFactsQuery): OpFacts {
    this.#assertRunning();
    const { tables } = this.#disk;
    const vault = query.vault;
    const file = query.file === null ? null : (tables.files.get(key(vault, query.file)) ?? null);
    // The live files at these keys or paths, or an ancestor of or below one (table-indexes.ts).
    const liveFiles = liveFilesAt(tables.files, vault, query.canonicalKeys, query.paths);
    const heldHashes = query.hashes.filter((hash) => tables.blobs.has(key(vault, hash)));
    const { copiesOf, copiesAt, historyOf } = query;
    const copies =
      copiesOf === undefined && copiesAt === undefined
        ? []
        : liveCopies(tables.files, vault, copiesOf, copiesAt);
    const liveAtKey = new Set(
      historyOf === undefined
        ? []
        : liveFilesWithKey(tables.files, vault, historyOf.canonicalKey).map(
            (candidate) => candidate.fileId,
          ),
    );
    const history =
      historyOf === undefined
        ? []
        : this.#revisionsOf(tables, vault)
            .filter(
              (revision) =>
                revision.contentHash === historyOf.hash &&
                (revision.canonicalKey === historyOf.canonicalKey ||
                  liveAtKey.has(revision.fileId)) &&
                this.#retained(tables, vault, revision),
            )
            .sort((a, b) =>
              a.seq === b.seq ? a.fileOrdinal - b.fileOrdinal : a.seq < b.seq ? -1 : 1,
            );
    return cloneData({
      head: tables.vaults.get(vault)?.head ?? toSeq(0n),
      vault: tables.vaults.get(vault) ?? null,
      operation: tables.operations.get(key(vault, query.operationId)) ?? null,
      file,
      files: (query.files ?? []).flatMap((id) => tables.files.get(key(vault, id)) ?? []),
      revisions: query.revisions.flatMap((id) => tables.revisions.get(key(vault, id)) ?? []),
      liveFiles,
      copies,
      history,
      heldHashes,
      heldSizes: heldHashes.map((hash) => ({
        hash,
        size: toByteSize((tables.blobs.get(key(vault, hash)) as Uint8Array).length),
      })),
      holds: [...tables.holds.values()].filter(
        (hold) =>
          hold.vaultId === vault &&
          (hold.operationId === query.operationId ||
            hold.fileId === query.file ||
            (query.holdIds ?? []).includes(hold.holdId)),
      ),
      findings: [...tables.findings.values()]
        .filter(
          (finding) =>
            finding.vaultId === vault &&
            ((query.findingsAt ?? []).includes(finding.path) ||
              (query.findingIds ?? []).includes(finding.findingId) ||
              (query.openFindings === true && isOpenFinding(finding))),
        )
        .sort((a, b) => textOrder(a.findingId, b.findingId)),
      plainChanges: plainChangesAt(tables.pending, vault, query.plainAt ?? []),
      quotaReached: this.quotaReached(vault),
      meta: tables.meta,
      ...this.#restoreFacts(tables, query),
    });
  }

  readPage(query: PageQuery): PageFacts {
    this.#assertRunning();
    const { tables } = this.#disk;
    const vault = query.vault;
    const pageSize = Math.max(1, query.pageSize ?? DEFAULT_PAGE_SIZE);
    const inside = query.memberOffset !== null;
    const remaining = this.#entriesOf(tables, vault).filter((entry) =>
      inside ? entry.seq >= query.after : entry.seq > query.after,
    );
    const entries: PresentableEntry[] = [];
    let used = 0;
    let index = 0;
    let offset: number = query.memberOffset ?? 0;
    let continuation: PageFacts["continuation"] = null;
    while (index < remaining.length && used < pageSize) {
      const entry = remaining[index] as JournalEntry;
      if (entry.members.length === 0) {
        entries.push(this.#present(tables, entry, 0, 0));
        used++;
      } else {
        const take = Math.min(pageSize - used, entry.members.length - offset);
        entries.push(this.#present(tables, entry, offset, take));
        used += take;
        if (offset + take < entry.members.length) {
          continuation = { seq: entry.seq, memberOffset: toSafeCount(offset + take) };
          break;
        }
      }
      offset = 0;
      index++;
    }
    const start = this.#positionAt(tables, vault, query.after);
    const last = entries[entries.length - 1];
    return cloneData({
      entries,
      head: this.#positionAt(tables, vault, tables.vaults.get(vault)?.head ?? toSeq(0n)),
      start,
      end: last === undefined ? start : this.#positionAt(tables, vault, last.seq),
      remainingBeforePage: toSafeCount(remaining.length),
      more: continuation !== null || index < remaining.length,
      continuation,
    });
  }

  readManifest(query: ManifestQuery): ManifestFacts {
    this.#assertRunning();
    const { tables } = this.#disk;
    const vault = query.vault;
    const tokenParts = query.pageToken === null ? null : query.pageToken.split("|");
    if (
      tokenParts !== null &&
      (tokenParts.length !== 2 || !/^\d+$/.test(tokenParts[0] as string))
    ) {
      return { kind: "snapshot-expired" };
    }
    const head = tables.vaults.get(vault)?.head ?? toSeq(0n);
    const snapshot =
      tokenParts !== null ? toSeq(BigInt(tokenParts[0] as string)) : (query.snapshot ?? head);
    const position = this.#positionRecord(tables, vault, snapshot);
    const floor = this.#disk.snapshotFloors.get(vault) ?? toSeq(0n);
    if (position === undefined || snapshot < floor || snapshot > head) {
      return { kind: "snapshot-expired" };
    }
    const live = this.#liveAt(tables, vault, snapshot);
    const after = tokenParts?.[1] ?? "";
    // The live files are in file ID order, so those after the token are the end of the list.
    const remaining = live.slice(firstAfter(live, after, ({ revision }) => revision.fileId));
    const page = remaining.slice(0, Math.max(1, query.pageSize ?? DEFAULT_PAGE_SIZE));
    const last = page[page.length - 1];
    const files: ManifestFile[] = page.map(({ revision }) => ({
      file: revision.fileId,
      path: revision.path,
      revision: revision.revisionId,
      hash: revision.contentHash,
      size: revision.size,
      lastSeq: revision.seq,
    }));
    return cloneData({
      kind: "page",
      snapshot: position,
      totalFiles: toSafeCount(live.length),
      files,
      nextPageToken:
        remaining.length > page.length && last !== undefined
          ? `${snapshot}|${last.revision.fileId}`
          : null,
    });
  }

  readStateAt(query: StateAtQuery): StateAtPage {
    this.#assertRunning();
    const { tables } = this.#disk;
    const live = this.#liveAt(tables, query.vault, query.position);
    const after = query.pageToken ?? "";
    const remaining = live.slice(firstAfter(live, after, ({ revision }) => revision.fileId));
    const page = remaining.slice(0, Math.max(1, query.pageSize ?? DEFAULT_PAGE_SIZE));
    const last = page[page.length - 1];
    return cloneData({
      files: page.map(({ revision, line }) => ({
        file: this.#fileAt(tables, query.vault, revision, line),
        revision,
      })),
      nextPageToken: remaining.length > page.length && last ? last.revision.fileId : null,
    });
  }

  readDeviceStates(vault: VaultId): DeviceStateFacts[] {
    this.#assertRunning();
    const { tables } = this.#disk;
    const entries = this.#entriesOf(tables, vault);
    return [...tables.devices.values()]
      .filter((device) => device.vaultId === vault)
      .sort((a, b) => textOrder(a.deviceId, b.deviceId))
      .map((device) => {
        const cursor = device.lastDeclaredCursor;
        const entriesBehind =
          cursor === null ? null : toSafeCount(entries.filter((e) => e.seq > cursor).length);
        return { device: cloneData(device), entriesBehind };
      });
  }

  /**
   * Only a change left unfinished at startup keeps the vault closed (FR-135, Table R check 4). A change
   * that fails while running does not, because a failure must not withhold the result (FR-027). A step
   * whose last attempt found its file changed on disk does not either, because the disk check decides
   * that file, and neither does a step waiting behind one.
   */
  #plainFilesKeepVaultClosed(tables: Tables, vault: VaultId): boolean {
    const decidedByDiskCheck: string[] = [];
    for (const change of pendingChangesOf(tables.pending, vault)) {
      const name = pendingKey(change);
      const paths = [change.fromPath, change.toPath].filter((path) => path !== null);
      const behind = paths.some((path) => decidedByDiskCheck.some((d) => pathsConflict(d, path)));
      if (tables.diskChanged.has(name) || behind) {
        decidedByDiskCheck.push(...paths);
      } else if (this.#unfinishedAtStartup.has(name)) {
        return true;
      }
    }
    return false;
  }

  readPending(vault: VaultId): readonly PlainFileStep[] {
    this.#assertRunning();
    return pendingChangesOf(this.#disk.tables.pending, vault).map((change) => cloneData(change));
  }

  readContent(query: ContentRange): Uint8Array {
    this.#assertRunning();
    const bytes = this.#disk.tables.blobs.get(key(query.vault, query.hash));
    if (bytes === undefined) throw new ContentNotHeldError(query.hash);
    return bytes.slice(query.offset, query.offset + query.length);
  }

  scanDisk(vault: VaultId): readonly DiskFinding[] {
    this.#assertRunning();
    const { tables } = this.#disk;
    const scripted = this.#disk.scriptedFindings.get(vault) ?? [];
    const reported = new Map<string, DiskFinding>();
    for (const finding of scripted) {
      if (!reported.has(finding.path)) reported.set(finding.path, cloneData(finding));
    }
    const changes = this.plainChanges(vault);
    const unapplied = changes.filter((change) => change.state === "pending");
    /** A step on its way to this content is unfinished work, not a difference. */
    const onItsWay = (path: VaultPath, hash: ContentHash): boolean =>
      unapplied
        .filter((change) => change.toPath === path || change.fromPath === path)
        .some((touching) =>
          changes.some(
            (change) =>
              change.seq === touching.seq && change.toPath === path && change.contentHash === hash,
          ),
        );
    const tracked = new Set<string>();
    const report = (finding: DiskFinding): void => {
      if (!reported.has(finding.path)) reported.set(finding.path, finding);
    };
    for (const file of tables.files.values()) {
      if (file.vaultId !== vault || file.lastAppliedRevision === null) continue;
      const applied = tables.revisions.get(key(vault, file.lastAppliedRevision));
      if (applied === undefined || applied.state !== "live") continue;
      const { path } = applied;
      tracked.add(path);
      const bytes = this.userRead(vault, path);
      if (bytes === null) {
        const moving = unapplied.some(
          (change) =>
            change.fileId === file.fileId && this.#io.read(this.#moveName(change)) !== null,
        );
        if (!moving) report({ category: "missing", path, file: file.fileId });
        continue;
      }
      const hash = sha256ContentHash(bytes);
      if (hash === applied.contentHash || onItsWay(path, hash)) continue;
      const older = this.#revisionsOf(tables, vault)
        .filter((r) => r.fileId === file.fileId && r.fileOrdinal < applied.fileOrdinal)
        .sort((a, b) => b.fileOrdinal - a.fileOrdinal)
        .find((r) => r.contentHash === hash);
      if (older !== undefined) {
        report({
          category: "restored-old-copy",
          path,
          file: file.fileId,
          hash,
          matches: older.revisionId,
        });
      } else if (bytes.length === 0) {
        report({ category: "emptied", path, file: file.fileId });
      } else {
        report({ category: "genuine-edit", path, file: file.fileId, hash, size: bytes.length });
      }
    }
    for (const path of this.plainPaths(vault)) {
      if (tracked.has(path)) continue;
      const bytes = this.userRead(vault, path) as Uint8Array;
      const hash = sha256ContentHash(bytes);
      if (onItsWay(path, hash)) continue;
      // Content a file's revision held at this very path, deleted or moved from it since, is a
      // restored old copy (constitution, "Checking the disk"), never a new file (seed 4027).
      const left = this.#revisionsOf(tables, vault).findLast(
        (r) => r.state === "live" && r.path === path && r.contentHash === hash,
      );
      if (left === undefined) report({ category: "new-file", path, hash, size: bytes.length });
      else {
        const { fileId: file, revisionId: matches } = left;
        report({ category: "restored-old-copy", path, file, hash, matches });
      }
    }
    return [...reported.values()].sort((a, b) => textOrder(a.path, b.path));
  }

  // ServerStore: durable calls.

  storeContent(command: StoreContent): void {
    this.#assertRunning();
    this.#assertNotHolding();
    this.beginStoreContent(command).result();
  }

  /** Stores content with its flush subject to `holdFlushes`. */
  beginStoreContent(command: StoreContent): PendingFlush<void> {
    this.#assertRunning();
    const bytes = this.#contentBytes(command);
    if (bytes.length !== command.size || sha256ContentHash(bytes) !== command.hash) {
      throw new ContentVerificationError(`the bytes do not match ${command.hash}`);
    }
    this.#checkpoint();
    return this.#write((next) => {
      next.blobs.set(key(command.vault, command.hash), Uint8Array.from(bytes));
    });
  }

  commit(transaction: CommitTransaction): CommitResult {
    this.#assertRunning();
    this.#assertNotHolding();
    return this.beginCommit(transaction).result();
  }

  /** Runs a commit with its flush subject to `holdFlushes`. Its result waits for that flush. */
  beginCommit(transaction: CommitTransaction): PendingFlush<CommitResult> {
    this.#assertRunning();
    const failing = this.#failPrecondition;
    if (failing?.(transaction)) {
      this.#failPrecondition = null;
      return new PendingFlush<CommitResult>("precondition-failed", true);
    }
    // The transaction checks run against every earlier write, flushed or not, as a WAL orders them.
    const current = this.#volatile;
    if (!this.#expectHolds(current, transaction)) {
      return new PendingFlush<CommitResult>("precondition-failed", true);
    }
    const referenced = this.#referencedHashes(transaction);
    if (!referenced.every((hash) => this.contentDurablyHeld(transaction.vault, hash))) {
      return new PendingFlush<CommitResult>("content-gone", true);
    }
    this.#assertValid(current, transaction);
    this.#checkpoint();
    return this.#write((next) => this.#applyCommit(next, transaction));
  }

  applyPlainFile(command: PlainFileStep): PlainFileResult {
    this.#assertRunning();
    this.#assertNotHolding();
    const change = this.#disk.tables.pending.get(pendingKey(command));
    if (change === undefined) return { kind: "failed", cause: "io" };
    if (change.state === "applied") return { kind: "applied" };
    if (this.waitsForEarlierChanges() && this.#earlierChangeTouches(change)) {
      return { kind: "waiting" };
    }
    const failure = this.#plainFailures.find(
      (candidate) =>
        candidate.remaining > 0 &&
        (candidate.vault === null || candidate.vault === change.vaultId) &&
        (candidate.path === null ||
          candidate.path === change.toPath ||
          candidate.path === change.fromPath),
    );
    if (failure !== undefined) {
      failure.remaining--;
      return this.#noteFailure(change, { kind: "failed", cause: failure.cause });
    }
    const result = this.#runStep(change);
    return result.kind === "failed" ? this.#noteFailure(change, result) : result;
  }

  /** Records why the attempt failed. A step that applies clears this in the step that finishes it. */
  #noteFailure(
    change: PendingPlainChange,
    result: PlainFileResult & { kind: "failed" },
  ): PlainFileResult {
    const name = pendingKey(change);
    const changed = result.cause === "disk-changed";
    if (changed !== this.#disk.tables.diskChanged.has(name)) {
      this.#commitWrite((next) => {
        if (changed) next.diskChanged.add(name);
        else next.diskChanged.delete(name);
      });
    }
    return result;
  }

  openUpload(command: OpenUpload): UploadStatus {
    this.#assertRunning();
    this.#assertNotHolding();
    const name = key(command.vault, command.device, command.hash, command.epoch);
    const { tables } = this.#disk;
    if (tables.blobs.has(key(command.vault, command.hash))) {
      return { state: "complete", receivedChunks: [], session: null };
    }
    // A complete session whose content has since gone starts again.
    const recorded = tables.uploads.get(name);
    const known = recorded?.complete === true ? undefined : recorded;
    if (known !== undefined && this.#expired(known.session)) {
      this.#checkpoint();
      this.#commitWrite((next) => {
        next.uploads.delete(name);
      });
      return { state: "expired", receivedChunks: [], session: cloneData(known.session) };
    }
    if (known !== undefined) return this.#uploadStatus(known);
    const record: UploadRecord = {
      session: {
        vaultId: command.vault,
        deviceId: command.device,
        contentHash: command.hash,
        epoch: command.epoch,
        chunkSize: command.chunkSize,
        totalSize: command.size,
        received: [],
        lastActivityAt: toServerTimeMs(this.#nowMs),
      },
      chunks: new Map(),
      complete: false,
    };
    this.#checkpoint();
    this.#commitWrite((next) => {
      next.uploads.set(name, record);
    });
    return this.#uploadStatus(record);
  }

  putChunk(command: PutChunk): ChunkResult {
    this.#assertRunning();
    this.#assertNotHolding();
    const name = key(command.vault, command.device, command.hash, command.epoch);
    const known = this.#disk.tables.uploads.get(name);
    if (known === undefined || this.#expired(known.session)) {
      return { accepted: false, state: "expired", receivedChunks: [] };
    }
    const received = known.session.received;
    if (known.complete) return { accepted: true, state: "complete", receivedChunks: [...received] };
    if (!this.#chunkVerifies(known.session, command)) {
      return { accepted: false, state: "open", receivedChunks: [...received] };
    }
    const chunks = new Map(known.chunks);
    chunks.set(command.index, Uint8Array.from(command.bytes));
    const indexes = [...chunks.keys()].sort((a, b) => a - b);
    const session: UploadSession = {
      ...known.session,
      received: indexes,
      lastActivityAt: toServerTimeMs(this.#nowMs),
    };
    if (chunks.size < this.#chunkCount(session)) {
      this.#checkpoint();
      this.#commitWrite((next) => {
        next.uploads.set(name, { session, chunks, complete: false });
      });
      return { accepted: true, state: "open", receivedChunks: indexes };
    }
    const assembled = new Uint8Array(session.totalSize);
    let offset = 0;
    for (const index of indexes) {
      const chunk = chunks.get(index) as Uint8Array;
      assembled.set(chunk, offset);
      offset += chunk.length;
    }
    if (sha256ContentHash(assembled) !== command.hash) {
      this.#checkpoint();
      this.#commitWrite((next) => {
        next.uploads.set(name, {
          session: { ...session, received: [] },
          chunks: new Map(),
          complete: false,
        });
      });
      return { accepted: true, state: "assembled-hash-mismatch", receivedChunks: [] };
    }
    this.#checkpoint();
    this.#commitWrite((next) => {
      next.blobs.set(key(command.vault, command.hash), assembled);
      next.uploads.set(name, { session, chunks: new Map(), complete: true });
    });
    return { accepted: true, state: "complete", receivedChunks: indexes };
  }

  // Tables.

  /** Runs one write that must flush now. */
  #commitWrite(apply: (next: Tables) => void): void {
    this.#assertNotHolding();
    this.#write(apply);
  }

  /** Enters the volatile layer, then flushes unless flushes are held back. */
  #write<Result>(apply: (next: Tables) => Result): PendingFlush<Result> {
    const { next: writable, seal } = writableTables(this.#volatile);
    const result = apply(writable);
    const next = seal();
    this.#volatile = next;
    const ticket = new PendingFlush(result, false);
    this.#held.push({ tables: next, ticket });
    if (!this.#holding) {
      while (this.#held.length > 0) this.#flushOldest();
    }
    return ticket;
  }

  #flushOldest(): void {
    this.#checkpoint();
    const write = this.#held.shift() as HeldWrite;
    this.#disk.tables = write.tables;
    this.#recordFlush("store", `${this.#root}/tables`);
    write.ticket.settle("flushed");
    this.#checkpoint();
  }

  #expectHolds(tables: Tables, transaction: CommitTransaction): boolean {
    const vault = transaction.vault;
    const head = tables.vaults.get(vault)?.head ?? toSeq(0n);
    if (transaction.expect.head !== head) return false;
    return transaction.expect.files.every((expected) => {
      const file = tables.files.get(key(vault, expected.file));
      return (file?.latestRevision ?? "absent") === expected.latestRevision;
    });
  }

  /** Every content hash the transaction relies on (rule 13). */
  #referencedHashes(transaction: CommitTransaction): readonly ContentHash[] {
    const hashes = new Set<ContentHash>();
    for (const revision of transaction.revisions ?? []) hashes.add(revision.contentHash);
    for (const change of transaction.pendingPlain ?? []) {
      if (change.contentHash !== null) hashes.add(change.contentHash);
    }
    for (const pin of transaction.pins ?? []) hashes.add(pin);
    for (const preserved of transaction.preserveDisk ?? []) hashes.add(preserved.hash);
    // A record marked unavailable states that its content cannot be used, so it needs none (FR-139).
    for (const finding of transaction.findings ?? []) {
      if (
        finding.contentHash !== null &&
        isOpenFinding(finding) &&
        finding.unavailableReason === null
      ) {
        hashes.add(finding.contentHash);
      }
    }
    return [...hashes];
  }

  /** A committed entry and a revision are never rewritten (FR-004, FR-011). */
  #assertValid(tables: Tables, transaction: CommitTransaction): void {
    const vault = transaction.vault;
    const entry = transaction.entry;
    if (entry !== undefined) {
      if (tables.entries.has(key(vault, entry.seq))) {
        throw new RangeError("a committed journal entry cannot be rewritten");
      }
      const head = tables.vaults.get(vault)?.head ?? toSeq(0n);
      if (entry.seq <= head) throw new RangeError("a new entry must follow the vault's head");
    }
    for (const revision of transaction.revisions ?? []) {
      if (tables.revisions.has(key(vault, revision.revisionId))) {
        throw new RangeError("a revision identifier cannot be used twice");
      }
    }
    if (!this.requiresJournalEntry()) return;
    const named = new Set(entry?.revisions ?? []);
    for (const revision of transaction.revisions ?? []) {
      if (!named.has(revision.revisionId)) {
        throw new RangeError("a revision must be named by the journal entry committed with it");
      }
    }
  }

  #applyCommit(next: Tables, transaction: CommitTransaction): CommitReceipt {
    const vaultId = transaction.vault;
    const counters = this.#disk.counters;
    const known = next.vaults.get(vaultId);
    const vault: Vault = {
      ...(known ?? {
        vaultId,
        nextSeq: toSeq(1n),
        head: toSeq(0n),
        headCheck: NO_CHECK,
        entryCount: toSafeCount(0),
      }),
      ...(transaction.vaultUpdate ?? {}),
    };
    next.vaults.set(vaultId, vault);
    if (transaction.meta !== undefined) next.meta = cloneData(transaction.meta);
    for (const epoch of transaction.epochs ?? []) next.epochs.set(epoch.epoch, cloneData(epoch));
    if (transaction.entry !== undefined) {
      next.entries.set(key(vaultId, transaction.entry.seq), cloneData(transaction.entry));
      counters.journal++;
    }
    for (const revision of transaction.revisions ?? []) {
      next.revisions.set(key(vaultId, revision.revisionId), cloneData(revision));
      counters.revisions++;
    }
    for (const file of transaction.files ?? []) {
      const name = key(vaultId, file.fileId);
      // Only `applyPlainFile` moves `lastAppliedRevision`, so a stale value cannot rewind it.
      const before = next.files.get(name);
      const lastAppliedRevision =
        before === undefined ? file.lastAppliedRevision : before.lastAppliedRevision;
      next.files.set(name, cloneData({ ...file, lastAppliedRevision }));
      counters.files++;
    }
    if (transaction.position !== undefined) {
      const position = transaction.position;
      next.positions.set(key(vaultId, position.seq), cloneData(position));
      counters.positions++;
    }
    if (transaction.operation !== undefined) {
      const operation = transaction.operation;
      next.operations.set(key(vaultId, operation.operationId), cloneData(operation));
      counters.operations++;
    }
    for (const change of transaction.pendingPlain ?? []) {
      next.pending.set(pendingKey(change), cloneData(change));
    }
    for (const preserved of transaction.preserveDisk ?? []) {
      for (const [name, change] of next.pending) {
        const touches = change.fromPath === preserved.path || change.toPath === preserved.path;
        if (change.vaultId !== vaultId || change.state !== "pending" || !touches) continue;
        if (change.preservedDiskHashes.includes(preserved.hash)) continue;
        next.pending.set(name, {
          ...change,
          preservedDiskHashes: [...change.preservedDiskHashes, preserved.hash],
        });
      }
    }
    for (const pin of transaction.pins ?? []) next.pins.set(key(vaultId, pin), pin);
    if (transaction.device !== undefined) {
      const device = transaction.device;
      const name = key(device.vaultId, device.deviceId);
      const before = next.devices.get(name);
      if (
        (before?.lastCounter ?? null) !== device.lastCounter ||
        !sameBytes(before?.lastRequestDigest ?? null, device.lastRequestDigest)
      ) {
        counters.nonces++;
      }
      if ((before?.lastDeclaredCursor ?? null) !== device.lastDeclaredCursor) counters.cursors++;
      next.devices.set(name, cloneData(device));
    }
    for (const lineage of transaction.lineages ?? []) {
      next.lineages.set(lineage.lineage, cloneData(lineage));
    }
    if (transaction.coldStart !== undefined) {
      const coldStart = transaction.coldStart;
      next.coldStarts.set(key(coldStart.deviceId, coldStart.coldStartId), cloneData(coldStart));
    }
    for (const hold of transaction.holds ?? []) next.holds.set(hold.holdId, cloneData(hold));
    for (const finding of transaction.findings ?? []) {
      insertFinding(next, finding, (open, found) => this.sameOpenFinding(open, found));
    }
    for (const point of transaction.undoPoints ?? []) {
      next.undoPoints.set(point.undoPointId, cloneData(point));
    }
    for (const id of transaction.removeUndoPoints ?? []) next.undoPoints.delete(id);
    for (const job of transaction.jobs ?? []) next.jobs.set(job.jobId, cloneData(job));
    return { head: vault.head, headCheck: vault.headCheck };
  }

  #entriesOf(tables: Tables, vault: VaultId): JournalEntry[] {
    return [...tables.entries.values()].filter((entry) => entry.vaultId === vault).sort(bySeq);
  }

  #revisionsOf(tables: Tables, vault: VaultId): Revision[] {
    const out: Revision[] = [];
    for (const [name, revision] of tables.revisions) {
      if (name.startsWith(`${vault}${SEPARATOR}`)) out.push(revision);
    }
    return out;
  }

  /** The files live at a position, each with its line of revisions up to that position. */
  /**
   * Whether retention still keeps a revision's content as history: at or above the floor, its
   * file's newest revision, pinned, or live at an undo point. Content retention may remove counts
   * as removed, even while its bytes wait for maintenance or arrive again by upload (FR-069).
   */
  #retained(tables: Tables, vault: VaultId, revision: Revision): boolean {
    const floor = this.#disk.retentionFloors.get(vault) ?? toSeq(0n);
    if (revision.seq >= floor) return true;
    if (tables.pins.has(key(vault, revision.contentHash))) return true;
    const newer = this.#revisionsOf(tables, vault).some(
      (other) => other.fileId === revision.fileId && other.fileOrdinal > revision.fileOrdinal,
    );
    if (!newer) return true;
    return [...tables.undoPoints.values()].some(
      (point) =>
        point.vaultId === vault &&
        this.#liveAt(tables, vault, point.position.seq).some(
          (at) => at.revision.revisionId === revision.revisionId,
        ),
    );
  }

  #liveAt(
    tables: Tables,
    vault: VaultId,
    position: Seq,
  ): readonly { revision: Revision; line: readonly Revision[] }[] {
    // Read once for each revisions table, which the store replaces and never changes in place.
    return readOnce(tables.revisions, `live${SEPARATOR}${vault}${SEPARATOR}${position}`, () =>
      this.#readLiveAt(tables, vault, position),
    );
  }

  #readLiveAt(
    tables: Tables,
    vault: VaultId,
    position: Seq,
  ): { revision: Revision; line: readonly Revision[] }[] {
    const lines = new Map<FileId, Revision[]>();
    for (const revision of this.#revisionsOf(tables, vault)) {
      if (revision.seq > position) continue;
      const line = lines.get(revision.fileId);
      if (line === undefined) lines.set(revision.fileId, [revision]);
      else line.push(revision);
    }
    const live: { revision: Revision; line: readonly Revision[] }[] = [];
    for (const line of lines.values()) {
      line.sort((a, b) => a.fileOrdinal - b.fileOrdinal);
      const revision = line[line.length - 1] as Revision;
      if (revision.state === "live") live.push({ revision, line });
    }
    return live.sort((a, b) => textOrder(a.revision.fileId, b.revision.fileId));
  }

  /** The file record as it stood at the revision. */
  #fileAt(tables: Tables, vault: VaultId, revision: Revision, line: readonly Revision[]): File {
    const newestWith = (change: "content" | "path"): RevisionId =>
      line.filter((r) => r.changes.includes(change)).at(-1)?.revisionId ?? revision.revisionId;
    const current = tables.files.get(key(vault, revision.fileId));
    return {
      fileId: revision.fileId,
      vaultId: vault,
      path: revision.path,
      canonicalKey: revision.canonicalKey,
      state: revision.state,
      latestRevision: revision.revisionId,
      latestContentRevision: newestWith("content"),
      latestPathRevision: newestWith("path"),
      conflictCopyOf: current?.conflictCopyOf ?? null,
      lastAppliedRevision: current?.lastAppliedRevision ?? null,
    };
  }

  /** The record at a position. A vault still at head 0 has the genesis position (data-model 2.7). */
  #positionRecord(tables: Tables, vault: VaultId, seq: Seq): PositionRecord | undefined {
    const recorded = tables.positions.get(key(vault, seq));
    if (recorded !== undefined || seq !== 0n) return recorded;
    if ((tables.vaults.get(vault)?.head ?? 0n) !== 0n) return undefined;
    return { vaultId: vault, seq, check: genesisCheck(vault) };
  }

  #positionAt(tables: Tables, vault: VaultId, seq: Seq): PositionRecord {
    return this.#positionRecord(tables, vault, seq) ?? { vaultId: vault, seq, check: NO_CHECK };
  }

  /** Presents an entry, holding only the named members when it is a folder move. */
  #present(tables: Tables, entry: JournalEntry, offset: number, take: number): PresentableEntry {
    const vault = entry.vaultId;
    const members = entry.members.slice(offset, offset + take);
    const named = new Set(members.map((member) => member.revisionId));
    const ids =
      entry.members.length === 0 ? entry.revisions : entry.revisions.filter((id) => named.has(id));
    return {
      epoch: tables.meta.currentEpoch,
      seq: entry.seq,
      kind: entry.kind,
      file: entry.fileId,
      revisions: ids.flatMap((id) => {
        const revision = tables.revisions.get(key(vault, id));
        if (revision === undefined) return [];
        return [
          {
            revisionId: revision.revisionId,
            file: revision.fileId,
            parents: revision.parents,
            contentHash: revision.contentHash,
            size: revision.size,
            path: revision.path,
            state: revision.state,
            changes: revision.changes,
            origin: revision.origin,
            role: revision.role,
          },
        ];
      }),
      members: members.map((member) => ({
        file: member.fileId,
        revision: member.revisionId,
        fromPath: member.fromPath,
        toPath: member.toPath,
      })),
      operationId: entry.operationId,
      autoMerged: entry.autoMerged,
      holdId: entry.holdId,
      envelope: null,
    };
  }

  // Uploads.

  #expired(session: UploadSession): boolean {
    return this.#nowMs - session.lastActivityAt > UPLOAD_LIFETIME_MS;
  }

  #chunkCount(session: UploadSession): number {
    return Math.max(1, Math.ceil(session.totalSize / Math.max(1, session.chunkSize)));
  }

  #chunkVerifies(session: UploadSession, command: PutChunk): boolean {
    const count = this.#chunkCount(session);
    if (command.index >= count) return false;
    const last = session.totalSize - session.chunkSize * (count - 1);
    const size = command.index === count - 1 ? last : session.chunkSize;
    return command.bytes.length === size && sha256ContentHash(command.bytes) === command.chunkHash;
  }

  #uploadStatus(record: UploadRecord): UploadStatus {
    return {
      state: record.complete ? "complete" : "open",
      receivedChunks: record.session.received.map((index) => toChunkIndex(index)),
      session: cloneData(record.session),
    };
  }

  #contentBytes(command: StoreContent): Uint8Array {
    const { source } = command;
    if (source.kind === "bytes") return source.bytes;
    if (source.kind === "upload") {
      const assembled = this.#disk.tables.blobs.get(key(command.vault, command.hash));
      if (assembled === undefined) throw new ContentNotHeldError(command.hash);
      return assembled;
    }
    const found = this.userRead(command.vault, source.path);
    if (found !== null && sha256ContentHash(found) === command.hash) return found;
    // The watcher read these bytes at the path when it reported the change; a later user write
    // there does not take back what was read (seeds 832 and 898 at full length).
    const read = this.#userWrites.get(key(command.vault, source.path))?.get(command.hash);
    if (read !== undefined) return read;
    if (found === null) throw new ContentVerificationError(`nothing at ${source.path}`);
    return found;
  }

  /**
   * Bytes a user wrote to each plain path, by hash, so a `store-content` reading a disk change's
   * bytes from its path gets the bytes the change was reported with, though the user has written
   * the path again since. Volatile, as the read it stands for is.
   */
  readonly #userWrites = new Map<string, Map<ContentHash, Uint8Array>>();

  #noteUserWrite(vault: VaultId, path: VaultPath, bytes: Uint8Array): void {
    const at = key(vault, path);
    const byHash = this.#userWrites.get(at) ?? new Map<ContentHash, Uint8Array>();
    byHash.set(sha256ContentHash(bytes), Uint8Array.from(bytes));
    this.#userWrites.set(at, byHash);
  }

  // Plain files.

  #vaultArea(area: "plain" | "aside" | "temporary" | "moves", vault: VaultId): string {
    const directory = `${this.#root}/${area}/${escapeName(vault)}`;
    this.#ensureDirectory(directory);
    return directory;
  }

  #ensureDirectory(directory: string): void {
    const parts = directory.split("/");
    const name = parts[parts.length - 1] as string;
    const parent = parts.slice(0, -1).join("/");
    if (this.#io.list(parent).includes(name)) return;
    this.#io.mkdir(directory);
    this.#io.flushDirectory(parent);
    this.#io.flushDirectory(directory);
  }

  #plainName(vault: VaultId, path: VaultPath): string {
    return `${this.#vaultArea("plain", vault)}/${escapeName(path)}`;
  }

  /** The temporary name a group member moves through, derived from its sequence and ordinal. */
  #moveName(change: PendingPlainChange): string {
    const name = `${change.seq}-${change.ordinal}-${escapeName(change.fileId)}`;
    return `${this.#vaultArea("moves", change.vaultId)}/${name}`;
  }

  #stepName(area: "aside" | "temporary", change: PendingPlainChange, index: number): string {
    const name = `${change.seq}-${change.ordinal}-${escapeName(change.fileId)}-${index}`;
    return `${this.#vaultArea(area, change.vaultId)}/${name}`;
  }

  #flushRename(from: string, to: string): void {
    this.#io.rename(from, to);
    this.#checkpoint();
    // The new name first, so a crash can leave the file at both names but never at neither.
    this.#io.flushDirectory(directoryOf(to));
    this.#checkpoint();
    if (directoryOf(from) !== directoryOf(to)) this.#io.flushDirectory(directoryOf(from));
    this.#checkpoint();
  }

  #removeFile(name: string): void {
    if (this.#io.read(name) === null) return;
    this.#io.remove(name);
    this.#io.flushDirectory(directoryOf(name));
  }

  /** The revision a change writes: the file's newest revision at or below the change's `seq`. */
  #revisionOfChange(tables: Tables, change: PendingPlainChange): Revision | null {
    let newest: Revision | null = null;
    for (const revision of this.#revisionsOf(tables, change.vaultId)) {
      if (revision.fileId !== change.fileId || revision.seq > change.seq) continue;
      if (newest === null || revision.fileOrdinal > newest.fileOrdinal) newest = revision;
    }
    return newest;
  }

  #earlierChangeTouches(change: PendingPlainChange): boolean {
    const paths = [change.fromPath, change.toPath].filter((path) => path !== null);
    return pendingChangesOf(this.#disk.tables.pending, change.vaultId).some(
      (other) =>
        other.state === "pending" &&
        byApplyOrder(other, change) < 0 &&
        [other.fromPath, other.toPath].some(
          (path) => path !== null && paths.some((own) => pathsConflict(path, own)),
        ),
    );
  }

  #openFinding(
    vault: VaultId,
    path: VaultPath,
    match: (finding: DiskFindingRecord) => boolean,
  ): boolean {
    return [...this.#disk.tables.findings.values()].some(
      (finding) =>
        finding.vaultId === vault &&
        finding.path === path &&
        isOpenFinding(finding) &&
        match(finding),
    );
  }

  /** The hashes a change may displace at a path (rule 7). */
  #allowedAt(change: PendingPlainChange, path: VaultPath): Set<ContentHash> {
    const allowed = new Set(change.preservedDiskHashes);
    const tables = this.#disk.tables;
    const file = tables.files.get(key(change.vaultId, change.fileId));
    const applied =
      file?.lastAppliedRevision == null
        ? undefined
        : tables.revisions.get(key(change.vaultId, file.lastAppliedRevision));
    const held = this.#openFinding(change.vaultId, path, (finding) => finding.state === "held");
    if (applied?.state === "live" && applied.path === path && !held) {
      allowed.add(applied.contentHash);
    }
    return allowed;
  }

  /** Runs one step. Every check happens before anything moves. */
  #runStep(change: PendingPlainChange): PlainFileResult {
    const vault = change.vaultId;
    const refuse: PlainFileResult = { kind: "failed", cause: "disk-changed" };
    const source = sourcePathOf(change);
    const target = change.action === "remove" ? null : change.toPath;
    const moved = source !== null && this.#io.read(this.#moveName(change)) !== null;
    const sourceName =
      source === null ? null : moved ? this.#moveName(change) : this.#plainName(vault, source);
    const sourceBytes = sourceName === null ? null : this.#io.read(sourceName);
    const targetName = target === null ? null : this.#plainName(vault, target);
    const targetBytes = targetName === null ? null : this.#io.read(targetName);
    const applied = this.#lastAppliedRevision(change);
    const installHash =
      change.action === "remove" ? null : (change.contentHash ?? applied?.contentHash ?? null);

    // The step's end state is already on disk, so a repeat changes nothing (rule 8).
    if (change.action === "remove" && sourceBytes === null) return this.#finished(change);
    const settled = targetBytes !== null && sha256ContentHash(targetBytes) === installHash;
    if (
      settled &&
      (sourceBytes === null ||
        source === null ||
        !this.#allowedAt(change, source).has(sha256ContentHash(sourceBytes)))
    ) {
      return this.#finished(change);
    }

    const missingAt = (path: VaultPath | null): boolean =>
      path !== null && this.#openFinding(vault, path, (finding) => finding.category === "missing");
    const displaced: Omit<DisplacedFile, "aside">[] = [];
    if (source !== null && sourceName !== null) {
      if (sourceBytes === null) {
        if (!missingAt(source) && !missingAt(target)) return refuse;
      } else {
        const allowed = this.#allowedAt(change, source);
        if (!this.mayOverwrite(sha256ContentHash(sourceBytes), allowed)) return refuse;
        displaced.push({ path: source, original: sourceName, allowed: [...allowed] });
      }
    }

    const evacuations: { from: string; to: string }[] = [];
    if (target !== null && targetName !== null && !settled) {
      for (const path of this.plainPaths(vault)) {
        if (path === source || !pathsConflict(path, target)) continue;
        const bytes = this.userRead(vault, path) as Uint8Array;
        const member = this.#laterMemberAt(change, path);
        if (member !== null) {
          const allowed = this.#allowedAt(member, path);
          if (!this.mayOverwrite(sha256ContentHash(bytes), allowed)) return refuse;
          evacuations.push({ from: this.#plainName(vault, path), to: this.#moveName(member) });
        } else if (path === target) {
          const allowed = this.#allowedAt(change, target);
          if (!this.mayOverwrite(sha256ContentHash(bytes), allowed)) return refuse;
          displaced.push({ path: target, original: targetName, allowed: [...allowed] });
        } else {
          return refuse;
        }
      }
      if (targetBytes === null && source === null) {
        // The journal put a file here and it has gone: only an open `missing` finding allows a write.
        const wasApplied = applied?.state === "live" && applied.path === target;
        if (wasApplied && !missingAt(target)) return refuse;
      }
    }

    let newBytes: Uint8Array | null = null;
    if (target !== null && !settled) {
      newBytes =
        installHash === null
          ? sourceBytes
          : (this.#disk.tables.blobs.get(key(vault, installHash)) ?? null);
      if (
        newBytes === null &&
        sourceBytes !== null &&
        sha256ContentHash(sourceBytes) === installHash
      ) {
        newBytes = sourceBytes;
      }
      if (newBytes === null) return { kind: "failed", cause: "io" };
    }
    return this.#moveFiles(change, {
      target: settled ? null : targetName,
      installHash,
      newBytes,
      evacuations,
      displaced: displaced.map((file, index) => ({
        ...file,
        aside: this.#stepName("aside", change, index),
      })),
    });
  }

  #lastAppliedRevision(change: PendingPlainChange): Revision | null {
    const tables = this.#disk.tables;
    const file = tables.files.get(key(change.vaultId, change.fileId));
    if (file?.lastAppliedRevision == null) return null;
    return tables.revisions.get(key(change.vaultId, file.lastAppliedRevision)) ?? null;
  }

  /** A later member of the same journal entry whose source is at this path. */
  #laterMemberAt(change: PendingPlainChange, path: VaultPath): PendingPlainChange | null {
    const member = this.plainChanges(change.vaultId).find(
      (other) =>
        other.state === "pending" &&
        other.seq === change.seq &&
        byApplyOrder(other, change) > 0 &&
        sourcePathOf(other) === path,
    );
    return member ?? null;
  }

  /** Moves the old files aside, checks them, installs the new one and marks the change applied. */
  #moveFiles(
    change: PendingPlainChange,
    plan: {
      readonly target: string | null;
      readonly installHash: ContentHash | null;
      readonly newBytes: Uint8Array | null;
      readonly evacuations: readonly { readonly from: string; readonly to: string }[];
      readonly displaced: readonly DisplacedFile[];
    },
  ): PlainFileResult {
    const temporary = plan.target === null ? null : this.#stepName("temporary", change, 0);
    const record: StepInFlight = {
      change,
      target: plan.target,
      installHash: plan.installHash,
      displaced: plan.displaced,
      temporary,
    };
    this.#commitWrite((next) => {
      next.inFlight.set(pendingKey(change), record);
    });
    this.#checkpoint();
    if (temporary !== null && plan.newBytes !== null) {
      this.#io.write(temporary, plan.newBytes);
      this.#checkpoint();
      this.#io.flushFile(temporary);
      this.#checkpoint();
      this.#io.flushDirectory(directoryOf(temporary));
      this.#checkpoint();
    }

    // Everything was checked. An edit can still land from here until the renames finish.
    this.#landScriptedEdit(this.#editsAfterCheck, change);
    for (const file of plan.displaced) this.#flushRename(file.original, file.aside);
    for (const file of plan.displaced) {
      const bytes = this.#io.read(file.aside);
      const hash = bytes === null ? null : sha256ContentHash(bytes);
      if (hash === null || !this.verifyDisplaced(hash, new Set(file.allowed))) {
        this.#abandonStep(record);
        return { kind: "failed", cause: "disk-changed" };
      }
    }
    this.#landScriptedEdit(this.#editsAfterAside, change);
    const targetTaken =
      plan.target !== null &&
      this.#io.read(plan.target) !== null &&
      !plan.evacuations.some((move) => move.from === plan.target);
    if (targetTaken && !this.installReplacesOccupant()) {
      this.#abandonStep(record);
      return { kind: "failed", cause: "disk-changed" };
    }
    for (const move of plan.evacuations) this.#flushRename(move.from, move.to);
    if (temporary !== null && plan.target !== null) this.#flushRename(temporary, plan.target);
    this.finishStep(change);
    this.#checkpoint();
    for (const file of plan.displaced) {
      this.#removeFile(file.aside);
      this.#checkpoint();
    }
    this.#forgetInFlight(change);
    return { kind: "applied" };
  }

  #finished(change: PendingPlainChange): PlainFileResult {
    this.#checkpoint();
    this.finishStep(change);
    this.#checkpoint();
    return { kind: "applied" };
  }

  #forgetInFlight(change: PendingPlainChange): void {
    if (!this.#disk.tables.inFlight.has(pendingKey(change))) return;
    this.#commitWrite((next) => {
      next.inFlight.delete(pendingKey(change));
    });
  }

  #landScriptedEdit(edits: Map<string, Uint8Array>, change: PendingPlainChange): void {
    for (const path of [change.fromPath, change.toPath]) {
      if (path === null) continue;
      const name = key(change.vaultId, path);
      const bytes = edits.get(name);
      if (bytes === undefined) continue;
      edits.delete(name);
      this.userWrite(change.vaultId, path, bytes);
    }
  }

  /** Puts every displaced file back, or keeps it as a finding when its path is taken (rule 22). */
  #abandonStep(record: StepInFlight): void {
    for (const file of record.displaced) this.#restoreDisplaced(record.change, file);
    if (record.temporary !== null) this.#removeFile(record.temporary);
    this.#forgetInFlight(record.change);
  }

  #restoreDisplaced(change: PendingPlainChange, file: DisplacedFile): void {
    const bytes = this.#io.read(file.aside);
    if (bytes === null) return;
    if (this.#io.read(file.original) === null) {
      this.#io.rename(file.aside, file.original);
      this.#io.flushDirectory(directoryOf(file.original));
      this.#io.flushDirectory(directoryOf(file.aside));
      return;
    }
    const hash = sha256ContentHash(bytes);
    if (!file.allowed.includes(hash)) this.#keepAsFinding(change, file, bytes, hash);
    this.#removeFile(file.aside);
  }

  /** Retains displaced bytes nothing else holds and records them for the owner (FR-142). */
  #keepAsFinding(
    change: PendingPlainChange,
    file: DisplacedFile,
    bytes: Uint8Array,
    hash: ContentHash,
  ): void {
    const vault = change.vaultId;
    const { path } = file;
    const baseRevision = this.#lastAppliedRevision(change)?.revisionId ?? null;
    this.#commitWrite((next) => {
      next.blobs.set(key(vault, hash), Uint8Array.from(bytes));
      insertFinding(
        next,
        {
          findingId: deriveFindingId(vault, path, "genuine-edit", hash, 1),
          occurrence: toSafeCount(1),
          vaultId: vault,
          category: "genuine-edit",
          path,
          fileId: change.fileId,
          contentHash: hash,
          baseRevision,
          unavailableReason: null,
          state: "held",
          foundAt: toServerTimeMs(this.#nowMs),
        },
        (open, found) => this.sameOpenFinding(open, found),
      );
    });
  }

  /** Finishes or undoes every step a crash interrupted, before the store serves anything. */
  #recover(): void {
    if (!this.recoversInterruptedSteps()) return;
    for (const record of this.#disk.tables.inFlight.values()) {
      const installed =
        record.target !== null &&
        record.installHash !== null &&
        hashOf(this.#io.read(record.target)) === record.installHash;
      for (const file of record.displaced) {
        const bytes = this.#io.read(file.aside);
        if (bytes === null) continue;
        if (!installed) {
          this.#restoreDisplaced(record.change, file);
          continue;
        }
        const hash = sha256ContentHash(bytes);
        if (!file.allowed.includes(hash)) this.#keepAsFinding(record.change, file, bytes, hash);
        this.#removeFile(file.aside);
      }
      if (record.temporary !== null) this.#removeFile(record.temporary);
      this.#forgetInFlight(record.change);
    }
    // A record is cleared only after its check passed, so anything left aside has been verified.
    for (const area of ["aside", "temporary"] as const) {
      for (const vault of this.#io.list(`${this.#root}/${area}`)) {
        const directory = `${this.#root}/${area}/${vault}`;
        for (const name of this.#io.list(directory)) this.#removeFile(`${directory}/${name}`);
      }
    }
  }

  #checkpoint(): void {
    if (this.#crashAfterWrites === null) return;
    if (this.#crashAfterWrites === 0) {
      this.#crashAfterWrites = null;
      this.#dead = true;
      throw new SimulatedServerCrash();
    }
    this.#crashAfterWrites--;
  }

  #assertRunning(): void {
    if (this.#dead) throw new Error("this store instance ended in a crash");
  }

  #assertNotHolding(): void {
    if (this.#holding) throw new FlushesHeldError();
  }
}

function directoryOf(name: string): string {
  return name.split("/").slice(0, -1).join("/");
}

function hashOf(bytes: Uint8Array | null): ContentHash | null {
  return bytes === null ? null : sha256ContentHash(bytes);
}

function sameBytes(a: Uint8Array | null, b: Uint8Array | null): boolean {
  if (a === null || b === null) return a === b;
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

/** The path a change takes a file from, when that differs from where it writes. */
function sourcePathOf(change: PendingPlainChange): VaultPath | null {
  if (change.action === "remove") return change.fromPath ?? change.toPath;
  if (change.fromPath === null || change.fromPath === change.toPath) return null;
  return change.fromPath;
}
