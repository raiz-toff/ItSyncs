import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, statfsSync, statSync } from "node:fs";
import path from "node:path";
import {
  type ContentHash,
  type DeviceId,
  type EpochId,
  epochIdFromBytes,
  type FileId,
  type RevisionId,
  type Seq,
  toSafeCount,
  toSeq,
  toServerTimeMs,
  type VaultId,
  type VaultPath,
} from "@obsidockd/protocol";
import type {
  BootFacts,
  ChunkResult,
  CommitTransaction,
  ContentBytes,
  ContentRange,
  DeleteHold,
  DeviceStateFacts,
  DiskFinding,
  DiskFindingRecord,
  EpochRecord,
  JournalEntry,
  ManifestFacts,
  ManifestQuery,
  OpenUpload,
  OpFacts,
  OpFactsQuery,
  PageFacts,
  PageQuery,
  PlainFileResult,
  PlainFileStep,
  PutChunk,
  RequestFacts,
  RequestFactsQuery,
  ServerMeta,
  ServerStore,
  StateAtPage,
  StateAtQuery,
  StoreContent,
  UploadStatus,
  VaultRestoreJob,
} from "@obsidockd/server-core";
import { BlobStore, hashOfBytes, recordBlob } from "./blobs.js";
import { decodeRecord } from "./codec.js";
import {
  applyCommit,
  assertValid,
  type CommitRefusal,
  type CommitResult,
  expectHolds,
  isOpenFinding,
  putEpoch,
  putMeta,
  referencedHashes,
} from "./commit.js";
import { JOURNAL_FILE, prepareDataFolder, type SafetyCopy } from "./data-folder.js";
import {
  type ConnectionSettings,
  DirectoryLock,
  type Durability,
  JournalDatabase,
  type OpenTransaction,
  SMALL_PAGE,
  type Write,
} from "./database.js";
import { DiskScan, type ScanPaths } from "./disk-scan.js";
import {
  asStoreIo,
  type BlobDamage,
  ContentNotHeldError,
  ContentVerificationError,
  fileErrorCode,
  JournalUnusableError,
  StoreIoError,
  StoreLockedError,
  type StoreProblem,
} from "./errors.js";
import { JournalReads } from "./journal-reads.js";
import {
  endNameClash,
  type KeyConversionAlert,
  type NameClash,
  nameClashes,
  type StoredKeyRules,
  storedKeyRules,
} from "./key-conversion.js";
import { BLOB_AREA, JOURNAL_AREA, plainName, VAULT_AREA } from "./names.js";
import { PathIndex } from "./path-index.js";
import { PlainSteps, type StepMoments } from "./plain-steps.js";
import { PlainTree } from "./plain-tree.js";
import { StoreReads } from "./reads.js";
import { RetentionSteps } from "./retention.js";
import { RuntimeRecords } from "./runtime-records.js";
import { prepareSchema } from "./schema.js";
import type { UpdatePoint } from "./schema-steps.js";
import { DurableDirectories, NodeStoreIo, type StoreIo } from "./storage.js";
import { retentionFloorOf } from "./tables.js";
import {
  recordFinishedUpload,
  UPLOAD_LIMITS,
  type UploadLimits,
  type UploadRefusal,
  Uploads,
} from "./uploads.js";

export interface DiskSpace {
  readonly free: number;
  readonly total: number;
}

export interface SqliteServerStoreOptions {
  /** The data directory. It must be on a local disk. */
  readonly directory: string;
  /** Says which names on disk the disk check may offer, and when two of them collide. */
  readonly paths: ScanPaths;
  readonly nowMs?: () => number;
  readonly random?: (count: number) => Uint8Array;
  /** Told of what the port cannot answer, for the log and the owner. */
  readonly onProblem?: (problem: StoreProblem) => void;
  /** The space of the disk that holds the data, for the disk guard. */
  readonly diskSpace?: () => DiskSpace;
  /** What unfinished uploads may hold. */
  readonly uploadLimits?: UploadLimits;
  /** Plain-file and blob I/O. By default the real disk, below `directory`. */
  readonly io?: StoreIo;
  /** Called around every transaction, so a test can end the process there. */
  readonly transactionPoint?: () => void;
  /** Called inside a plain-file step, so a test can let a user's edit land there. */
  readonly moments?: StepMoments;
  /** Called at each moment of an update of the data folder, so a test can end the process there. */
  readonly updatePoint?: UpdatePoint;
}

/** A commit that ran and is not flushed. Nothing can read it yet. */
export interface HeldCommit {
  release(): CommitResult;
}

/** Below this share of free space, or this much of it, a vault counts as full (FR-025). */
const GUARD_SHARE = 0.05;
const GUARD_BYTES = 1 << 30;
/**
 * Uploads stop at this share of those bounds. A push is answered `content-missing` before the quota
 * is looked at, so uploads must go on a little longer than commits do, or no device would ever be
 * told that the server is full.
 */
const UPLOAD_GUARD_SHARE = 0.5;
const SECRET_BYTES = 32;

/** What the owner sees of one vault. */
export interface VaultSummary {
  readonly vault: VaultId;
  readonly head: Seq;
  readonly files: number;
  readonly revisions: number;
  readonly contentBytes: number;
  readonly pendingPlainChanges: number;
  readonly openFindings: number;
  readonly openHolds: number;
}

/** Whether an area holds anything of a vault. Names starting with a dot are the server's own. */
function holdsData(io: StoreIo, area: string): boolean {
  const holdsFile = (directory: string): boolean =>
    io
      .list(directory)
      .some((entry) => entry.kind !== "directory" || holdsFile(`${directory}/${entry.name}`));
  if (io.kind(area) !== "directory") return false;
  return io
    .list(area)
    .some(
      (entry) =>
        !entry.name.startsWith(".") &&
        entry.kind === "directory" &&
        holdsFile(`${area}/${entry.name}`),
    );
}

/** The first start's meta record and epoch, and the secret, which a restore brings back with them. */
function firstStart(write: Write, random: (count: number) => Uint8Array, nowMs: number): void {
  const generation = toSafeCount(1);
  const epoch: EpochId = epochIdFromBytes(random(16));
  const meta: ServerMeta = {
    currentEpoch: epoch,
    secretGeneration: generation,
    secretReplaced: false,
    syncHold: null,
    evidenceAcceptPending: false,
    devicesSuspendedSince: null,
  };
  const record: EpochRecord = {
    epoch,
    status: "current",
    origin: "issued",
    cause: "first-start",
    createdAt: toServerTimeMs(nowMs),
  };
  putMeta(write, meta);
  putEpoch(write, record);
  addSecret(write, generation, random(SECRET_BYTES));
}

function addSecret(write: Write, generation: number, key: Uint8Array): void {
  write.run("INSERT INTO secret (generation, key) VALUES (?, ?)", generation, key);
}

/**
 * The durable `ServerStore` (table-h-interfaces section 7): the journal in one SQLite database, the
 * current files as plain files, and every content in a content-addressed blob store.
 *
 * Every call is synchronous and returns after its work is flushed. One process holds the data
 * directory. After a call throws something other than a refusal the port names, the process is
 * expected to end and start again (rule M6), and opening the store puts every interrupted step right.
 */
export class SqliteServerStore implements ServerStore {
  readonly #lock: DirectoryLock;
  readonly #database: JournalDatabase;
  readonly #io: StoreIo;
  readonly #tree: PlainTree;
  readonly #blobs: BlobStore;
  readonly #steps: PlainSteps;
  readonly #reads: StoreReads;
  readonly #scanPaths: ScanPaths;
  readonly #nowMs: () => number;
  readonly #random: (count: number) => Uint8Array;
  readonly #diskSpace: () => DiskSpace;
  readonly #uploads: Uploads;
  /** The changes retention makes, for the feature that will run it. */
  readonly retention: RetentionSteps;
  readonly #openPaths: () => PathIndex;
  #paths: PathIndex | null = null;
  /** What the runtime around the core must remember. */
  readonly records: RuntimeRecords;
  /** What the owner's page shows of the journal. */
  readonly journal: JournalReads;
  /** The data folder. */
  readonly directory: string;
  /** The databases this start brought forward from an older version, each with its safety copy. */
  readonly safetyCopies: readonly SafetyCopy[];

  private constructor(
    options: SqliteServerStoreOptions,
    lock: DirectoryLock,
    database: JournalDatabase,
    io: StoreIo,
    safetyCopies: readonly SafetyCopy[],
  ) {
    const report = options.onProblem ?? (() => {});
    const directories = new DurableDirectories(io);
    this.#lock = lock;
    this.#database = database;
    this.#io = io;
    this.directory = path.resolve(options.directory);
    this.safetyCopies = safetyCopies;
    this.#scanPaths = options.paths;
    this.#nowMs = options.nowMs ?? Date.now;
    this.#random = options.random ?? randomBytes;
    this.#diskSpace =
      options.diskSpace ??
      (() => {
        const { bavail, blocks, bsize } = statfsSync(options.directory);
        return { free: bavail * bsize, total: blocks * bsize };
      });
    this.#tree = new PlainTree(io, directories);
    this.#blobs = new BlobStore(io, directories, database, report);
    this.#uploads = new Uploads(
      io,
      directories,
      database,
      this.#blobs,
      this.#nowMs,
      options.uploadLimits ?? UPLOAD_LIMITS,
      () => this.#uploadRoom(),
    );
    this.#steps = new PlainSteps({
      io,
      directories,
      database,
      blobs: this.#blobs,
      tree: this.#tree,
      nowMs: this.#nowMs,
      report,
      moments: options.moments ?? {},
    });
    this.retention = new RetentionSteps(database, this.#blobs);
    this.records = new RuntimeRecords(database);
    this.journal = new JournalReads(database.read);
    this.#openPaths = () => PathIndex.open(options.directory, database.read);
    directories.ensure(VAULT_AREA);
    directories.ensure(BLOB_AREA);
    this.#steps.recover();
    this.#steps.noteUnfinished();
    this.#blobs.sweep();
    this.#uploads.sweep();
    this.#reads = new StoreReads({
      read: database.read,
      blobs: this.#blobs,
      unfinishedAtStartup: this.#steps.unfinished,
      quotaReached: (vault) => this.#quotaReached(vault),
    });
  }

  /**
   * Opens the data directory, or makes a new one. Throws `StoreLockedError` while another process
   * has it open, and `JournalUnusableError` rather than start an empty journal beside existing data.
   */
  static open(options: SqliteServerStoreOptions): SqliteServerStore {
    const journal = path.join(options.directory, JOURNAL_AREA);
    mkdirSync(journal, { recursive: true });
    // It holds the secret. Windows ignores the mode.
    chmodSync(journal, 0o700);
    const lock = DirectoryLock.take(path.join(journal, ".obsidockd-lock"));
    if (lock === null) throw new StoreLockedError(options.directory, null);
    let database: JournalDatabase | null = null;
    try {
      // Before any database is opened: a newer one is refused here, an older one copied (spec 003).
      const copies = prepareDataFolder(options.directory, {
        ...(options.nowMs === undefined ? {} : { nowMs: options.nowMs }),
        ...(options.updatePoint === undefined ? {} : { point: options.updatePoint }),
      });
      const io = options.io ?? new NodeStoreIo(options.directory);
      const file = path.join(journal, JOURNAL_FILE);
      const refuseBesideData = (): void => {
        if (!holdsData(io, VAULT_AREA) && !holdsData(io, BLOB_AREA)) return;
        throw new JournalUnusableError(
          "the journal is missing or empty while the vault tree or the blob store holds data",
        );
      };
      if (!existsSync(file) || statSync(file).size === 0) refuseBesideData();
      const random = options.random ?? randomBytes;
      const prepare = (write: Write): void => {
        if (!prepareSchema(write, options.updatePoint, (options.nowMs ?? Date.now)())) return;
        refuseBesideData();
        firstStart(write, random, (options.nowMs ?? Date.now)());
      };
      database = JournalDatabase.open(file, prepare, options.transactionPoint, SMALL_PAGE);
      return new SqliteServerStore(options, lock, database, io, copies);
    } catch (error) {
      database?.close();
      lock.release();
      throw error;
    }
  }

  /** Finds files by a part of their name. Made from the journal alone, when it is first asked. */
  get paths(): PathIndex {
    this.#paths ??= this.#openPaths();
    return this.#paths;
  }

  /** Ends this store. A commit still held back is undone. */
  close(): void {
    this.#paths?.close();
    try {
      this.#database.flush();
    } catch {
      // The store ends for a reason of its own. What was written is the system's to keep.
    }
    this.#database.close();
    this.#lock.release();
  }

  /** The settings of each open connection to the journal, read back from SQLite. */
  connectionSettings(): readonly ConnectionSettings[] {
    return this.#database.settings();
  }

  // Reads.

  loadBoot(): BootFacts {
    return this.#reads.boot();
  }

  readRequestFacts(query: RequestFactsQuery): RequestFacts {
    return this.#reads.requestFacts(query);
  }

  readOpFacts(query: OpFactsQuery): OpFacts {
    return this.#reads.opFacts(query);
  }

  readPage(query: PageQuery): PageFacts {
    return this.#reads.page(query);
  }

  readManifest(query: ManifestQuery): ManifestFacts {
    return this.#reads.manifest(query);
  }

  readStateAt(query: StateAtQuery): StateAtPage {
    return this.#reads.stateAt(query);
  }

  readDeviceStates(vault: VaultId): DeviceStateFacts[] {
    return this.#reads.deviceStates(vault);
  }

  readPending(vault: VaultId): readonly PlainFileStep[] {
    return this.#reads.pending(vault);
  }

  readContent(query: ContentRange): Uint8Array {
    return asStoreIo("reading content", () =>
      this.#blobs.readRange(query.vault, query.hash, query.offset, query.length),
    );
  }

  scanDisk(vault: VaultId): readonly DiskFinding[] {
    const scan = new DiskScan(
      {
        io: this.#io,
        tree: this.#tree,
        read: this.#database.read,
        paths: this.#scanPaths,
        hasMoved: (change) => this.#steps.hasMoved(change),
      },
      vault,
    );
    return asStoreIo("checking the disk", () => scan.run());
  }

  // Durable calls.

  /**
   * Keeps content. With `ahead`, the contents the next calls bring are kept now too, their flushes
   * asked for together (`BlobStore.putFiles`), and the call resolves when all are held; each of
   * those next calls then finds its content held and writes nothing.
   */
  storeContent(command: StoreContent): void | Promise<void> {
    const { vault, hash, size, source } = command;
    if (source.kind === "bytes" && source.ahead !== undefined && source.ahead.length > 0) {
      const first = { hash, size, bytes: source.bytes };
      return this.#storeTogether(vault, [first, ...source.ahead], source.from);
    }
    asStoreIo("storing content", () => {
      if (source.kind === "upload") {
        // The session already verified and flushed it, so it only has to be held still.
        if (this.#blobs.heldSize(vault, hash) === null) throw new ContentNotHeldError(hash);
        this.#blobs.check(vault, hash);
        return;
      }
      if (source.kind === "bytes") {
        const matches = source.bytes.length === size && hashOfBytes(source.bytes) === hash;
        if (!matches) throw new ContentVerificationError(`the bytes do not match ${hash}`);
        if (this.#blobs.holdsIntact(vault, hash)) return;
        this.#blobs.putFile(vault, hash, size, (temporary) => {
          this.#io.write(temporary, source.bytes);
          return { hash, size };
        });
        const { from } = source;
        if (from !== undefined) {
          this.#database.transaction((write) => {
            recordBlob(write, vault, hash, size);
            recordFinishedUpload(write, { vault, hash, ...from }, size, this.#nowMs());
          });
          return;
        }
      } else {
        const name = this.#diskSource(vault, source.path);
        this.#blobs.putFile(vault, hash, size, (temporary) => this.#io.join([name], temporary));
      }
      this.#database.transaction((write) => recordBlob(write, vault, hash, size));
    });
  }

  async #storeTogether(
    vault: VaultId,
    contents: readonly ContentBytes[],
    from: { readonly device: DeviceId; readonly epoch: EpochId } | undefined,
  ): Promise<void> {
    const todo = new Map<ContentHash, ContentBytes>();
    for (const content of contents) {
      const { hash, size, bytes } = content;
      if (bytes.length !== size || hashOfBytes(bytes) !== hash) {
        throw new ContentVerificationError(`the bytes do not match ${hash}`);
      }
      if (!todo.has(hash) && !this.#blobs.holdsIntact(vault, hash)) todo.set(hash, content);
    }
    if (todo.size === 0) return;
    const kept = [...todo.values()];
    try {
      await this.#blobs.putFiles(vault, kept);
    } catch (error) {
      const code = fileErrorCode(error);
      if (code === null) throw error;
      throw new StoreIoError(code, "storing content", error);
    }
    // Not one record before every file is flushed, and all of them in one commit.
    asStoreIo("storing content", () =>
      this.#database.transaction((write) => {
        for (const { hash, size } of kept) {
          recordBlob(write, vault, hash, size);
          if (from !== undefined) {
            recordFinishedUpload(write, { vault, hash, ...from }, size, this.#nowMs());
          }
        }
      }),
    );
  }

  #diskSource(vault: VaultId, at: VaultPath): string {
    if (!this.#tree.representable(at) || this.#tree.look(vault, at) !== "file") {
      throw new ContentVerificationError(`no file at ${at}`);
    }
    return plainName(vault, at);
  }

  /**
   * Commits. `grouped` leaves the flush to `flush`: the commit is in force and every read sees it,
   * and nothing that tells of it may leave the server before `flush` has returned.
   */
  commit(transaction: CommitTransaction, durability: Durability = "flushed"): CommitResult {
    const prepared = this.prepareCommit(transaction, durability);
    return typeof prepared === "string" ? prepared : prepared.release();
  }

  /** True while a grouped commit waits for `flush`. */
  get unflushed(): boolean {
    return this.#database.unflushed;
  }

  /** Makes every grouped commit durable, with one flush for all of them. */
  flush(): void {
    asStoreIo("flushing the journal", () => this.#database.flush());
  }

  /** Runs a commit up to its flush. Nothing is committed before `release`, and no read sees it. */
  prepareCommit(
    transaction: CommitTransaction,
    durability: Durability = "flushed",
  ): HeldCommit | CommitRefusal {
    let open: OpenTransaction<CommitResult>;
    try {
      open = this.#database.begin((write) => {
        if (!expectHolds(write, transaction)) throw new Refusal("precondition-failed");
        for (const hash of referencedHashes(transaction)) {
          if (this.#blobs.heldSize(transaction.vault, hash, write) === null) {
            throw new Refusal("content-gone");
          }
        }
        assertValid(write, transaction);
        return applyCommit(write, transaction, this.#nowMs());
      }, durability);
    } catch (error) {
      if (error instanceof Refusal) return error.refusal;
      throw error;
    }
    return {
      release: () => {
        open.commit();
        return open.result;
      },
    };
  }

  applyPlainFile(command: PlainFileStep): PlainFileResult {
    // A plain file is never written for a change whose commit a power cut could still take back.
    this.flush();
    return this.#steps.apply(command);
  }

  openUpload(command: OpenUpload): UploadStatus {
    return asStoreIo("opening an upload", () => this.#uploads.open(command));
  }

  putChunk(command: PutChunk): ChunkResult {
    return asStoreIo("storing a chunk", () => this.#uploads.put(command));
  }

  // Beyond the port.

  contentHeld(vault: VaultId, hash: ContentHash): boolean {
    return this.#blobs.heldSize(vault, hash) !== null;
  }

  /** Reads every blob of the vault and returns the ones that are missing or corrupt. */
  checkContent(
    vault: VaultId,
  ): readonly { readonly hash: ContentHash; readonly damage: BlobDamage }[] {
    return asStoreIo("checking stored content", () => this.#blobs.checkAll(vault));
  }

  /**
   * A number that is another one after any commit since the last call, and the same one when nothing
   * was committed. The page asks for it often, so it reads no table.
   */
  changeMark(): number {
    return Number(this.#database.read.get("PRAGMA data_version")?.data_version ?? 0);
  }

  /** The secret the server signs with. It is in the journal, so a restore brings it back (FR-010). */
  secret(): { readonly generation: number; readonly key: Uint8Array } {
    const row = this.#database.read.get("SELECT * FROM secret ORDER BY generation DESC LIMIT 1");
    if (row === undefined) throw new JournalUnusableError("the journal has no secret");
    return { generation: Number(row.generation), key: Uint8Array.from(row.key as Uint8Array) };
  }

  /** Replaces a lost secret. `loadBoot` reports `replaced` until a commit records the generation. */
  replaceSecret(): number {
    const generation = this.secret().generation + 1;
    const key = this.#random(SECRET_BYTES);
    this.#database.transaction((write) => addSecret(write, generation, key));
    return generation;
  }

  /** Sets how much content the vault may hold, in bytes. Null removes the limit. */
  setQuota(vault: VaultId, bytes: number | null): void {
    this.#database.transaction((write) =>
      write.run("UPDATE vaults SET quota = ? WHERE vault = ?", bytes, vault),
    );
  }

  #quotaReached(vault: VaultId): boolean {
    const { free, total } = this.#diskSpace();
    if (free < GUARD_BYTES || free < total * GUARD_SHARE) return true;
    const row = this.#database.read.get("SELECT quota FROM vaults WHERE vault = ?", vault);
    if (row === undefined || row.quota === null) return false;
    const used = this.#database.read.get(
      "SELECT coalesce(sum(size), 0) AS bytes FROM blobs WHERE vault = ?",
      vault,
    );
    return (used?.bytes as bigint) >= (row.quota as bigint);
  }

  /** The space of the disk, and whether the disk guard stops new content. */
  diskState(): DiskSpace & { readonly guarded: boolean } {
    const { free, total } = this.#diskSpace();
    return { free, total, guarded: free < GUARD_BYTES || free < total * GUARD_SHARE };
  }

  #uploadRoom(): number {
    const { free, total } = this.#diskSpace();
    return free - Math.max(GUARD_BYTES, total * GUARD_SHARE) * UPLOAD_GUARD_SHARE;
  }

  /** Why an upload may not begin now, or null. */
  uploadRefusal(command: OpenUpload): UploadRefusal | null {
    return this.#uploads.refusal(command);
  }

  /** Why no chunk of this size may be stored now, or null. */
  chunkRefusal(size: number): UploadRefusal | null {
    return this.#uploads.chunkRefusal(size);
  }

  /**
   * Keeps every content where it is until the returned call, for a backup or an export. Abandoned
   * uploads are ended after it, not during.
   */
  holdContent(): () => void {
    return this.retention.holdContent();
  }

  /** Ends abandoned uploads, and removes content they brought that nothing uses. */
  sweepUploads(): { readonly sessions: number; readonly contents: number } {
    // An upload's record goes before its content: ended now, the content would stay for ever.
    if (this.retention.contentHeld) return { sessions: 0, contents: 0 };
    return asStoreIo("ending abandoned uploads", () =>
      this.#uploads.sweepAbandoned((vault, hash) => this.retention.releaseContent(vault, hash)),
    );
  }

  /** Ends every unfinished upload of a device that was removed. */
  forgetUploads(device: string): void {
    asStoreIo("ending a device's uploads", () => this.#uploads.forgetDevice(device));
  }

  summary(vault: VaultId): VaultSummary {
    const count = (sql: string): number =>
      Number(this.#database.read.get(`SELECT coalesce(${sql}`, vault)?.n ?? 0n);
    const row = this.#database.read.get("SELECT head FROM vaults WHERE vault = ?", vault);
    return {
      vault,
      head: (row?.head ?? 0n) as Seq,
      files: count("count(*), 0) AS n FROM files WHERE vault = ? AND state = 'live'"),
      revisions: count("count(*), 0) AS n FROM revisions WHERE vault = ?"),
      contentBytes: count("sum(size), 0) AS n FROM blobs WHERE vault = ?"),
      pendingPlainChanges: count(
        `count(*), 0) AS n FROM plain_changes INDEXED BY plain_changes_pending_target
         WHERE vault = ? AND state = 'pending'`,
      ),
      openFindings: this.findingRecords(vault).filter(isOpenFinding).length,
      openHolds: this.openHolds(vault).length,
    };
  }

  /** The deletes that wait for the owner, oldest first. */
  openHolds(vault: VaultId): readonly DeleteHold[] {
    return this.#database.read
      .all("SELECT record FROM holds WHERE vault = ? ORDER BY rowid", vault)
      .map((row) => decodeRecord<DeleteHold>(row.record))
      .filter((hold) => hold.state === "pending");
  }

  /** The finding records of the vault that wait for the owner. */
  openFindings(vault: VaultId): readonly DiskFindingRecord[] {
    return this.findingRecords(vault).filter(isOpenFinding);
  }

  /** Where the file is, by the journal. */
  pathOf(vault: VaultId, file: string): VaultPath | null {
    const row = this.#database.read.get(
      "SELECT path FROM files WHERE vault = ? AND file = ?",
      vault,
      file,
    );
    return (row?.path ?? null) as VaultPath | null;
  }

  /** Every finding record of the vault, open or ended, in the order they were recorded. */
  findingRecords(vault: VaultId): readonly DiskFindingRecord[] {
    return this.#database.read
      .all("SELECT record FROM findings WHERE vault = ? ORDER BY rowid", vault)
      .map((row) => decodeRecord<DiskFindingRecord>(row.record));
  }

  /**
   * Every entry the vault keeps, as stored and by sequence. An entry of an earlier version has no
   * device field, which reads as null (data-model 2.6).
   */
  entryRecords(vault: VaultId): readonly JournalEntry[] {
    const read = this.#database.read;
    return read
      .all("SELECT seq, record FROM entries WHERE vault = ? ORDER BY seq", vault)
      .map((row) => {
        const seq = toSeq(row.seq as bigint);
        const rest = decodeRecord<Omit<JournalEntry, "vaultId" | "seq" | "revisions" | "members">>(
          row.record,
        );
        const revisions = read.all(
          "SELECT revision FROM entry_revisions WHERE vault = ? AND seq = ? ORDER BY position",
          vault,
          seq,
        );
        const members = read.all(
          `SELECT file, revision, from_path, to_path FROM entry_members
           WHERE vault = ? AND seq = ? ORDER BY position`,
          vault,
          seq,
        );
        return {
          ...rest,
          vaultId: vault,
          seq,
          revisions: revisions.map((named) => named.revision as RevisionId),
          members: members.map((member) => ({
            fileId: member.file as FileId,
            revisionId: member.revision as RevisionId,
            fromPath: member.from_path as VaultPath,
            toPath: member.to_path as VaultPath,
          })),
          device: rest.device ?? null,
        };
      });
  }

  restoreJobs(vault: VaultId): readonly VaultRestoreJob[] {
    return this.#database.read
      .all("SELECT record FROM jobs WHERE vault = ? ORDER BY rowid", vault)
      .map((row) => decodeRecord<VaultRestoreJob>(row.record));
  }

  /** The bytes steps have moved aside, outside the vault tree, and not yet released. */
  displacedContents(vault: VaultId): readonly Uint8Array[] {
    return this.#steps.displacedContents(vault);
  }

  /** The rules that made every key this journal holds (spec 004, rule 12). */
  keyRules(): StoredKeyRules {
    const rules = storedKeyRules(this.#database.read);
    if (rules === null)
      throw new JournalUnusableError("the journal does not say which rules made its keys");
    return rules;
  }

  /**
   * The files that got the name of an older file when the keys were converted, and still wait for
   * their move to a free name. Only the running server can make that move, as an ordinary change.
   */
  nameClashes(): readonly NameClash[] {
    return nameClashes(this.#database.read);
  }

  /** Ends a clash once its file has its new name, or is gone, and tells the owner in the same step. */
  endNameClash(clash: Pick<NameClash, "vault" | "file">, alert: KeyConversionAlert | null): void {
    this.#database.transaction((write) => endNameClash(write, clash, alert, this.#nowMs()));
  }

  /** The position below which retention keeps no history. */
  retentionFloor(vault: VaultId): Seq {
    return retentionFloorOf(this.#database.read, vault);
  }
}

/** Ends a commit's transaction with nothing written. */
class Refusal extends Error {
  readonly refusal: CommitRefusal;
  constructor(refusal: CommitRefusal) {
    super(refusal);
    this.refusal = refusal;
  }
}
