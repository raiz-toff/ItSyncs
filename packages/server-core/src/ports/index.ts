/**
 * The server-only Table H interfaces (table-h-interfaces sections 4, 6, 7, 8, 9 and 12).
 *
 * The query and fact shapes that the contract names but does not spell out are the smallest ones
 * that carry what the tables need. A later task that builds a store double may add fields.
 */
import type {
  ByteSize,
  CanonicalKey,
  ChunkIndex,
  ColdStartId,
  ContentHash,
  DeviceId,
  DeviceReport,
  EpochId,
  FileId,
  HistoryCheck,
  HoldId,
  LineageId,
  MaybePromise,
  OperationId,
  JournalEntry as PresentableEntry,
  RejectionCode,
  RevisionId,
  SafeCount,
  Seq,
  ServerTimeMs,
  VaultId,
  VaultPath,
} from "@obsidockd/protocol";
import type {
  ColdStartRecord,
  DeleteHold,
  DeviceFlag,
  DeviceRecord,
  LineageRecord,
  UploadSession,
} from "./entities-device.js";
import type {
  DiskFindingRecord,
  FindingId,
  PendingPlainChange,
  UndoPoint,
  VaultRestoreJob,
} from "./entities-jobs.js";
import type {
  EpochRecord,
  File,
  JournalEntry,
  OperationRecord,
  PositionRecord,
  Revision,
  ServerMeta,
  Vault,
} from "./entities-journal.js";

export * from "./entities-device.js";
export * from "./entities-jobs.js";
export * from "./entities-journal.js";

// ServerStore (section 7).

export interface BootFacts {
  readonly meta: ServerMeta;
  readonly epochs: readonly EpochRecord[];
  readonly vaults: readonly Vault[];
  /** `replaced` when the secret's generation differs from `ServerMeta.secretGeneration`. */
  readonly secretStatus: "current" | "replaced";
  /**
   * The vaults' unfinished restore and undo jobs, so startup can resume them in the lane (section
   * 4.3 step 6, section 4.7). Absent when there are none.
   */
  readonly runningJobs?: readonly VaultRestoreJob[];
}

/** The values a request names, so the store can look each one up. */
export interface RequestFactsQuery {
  readonly vault: VaultId;
  readonly device: DeviceId;
  readonly epochs: readonly EpochId[];
  readonly lineages: readonly LineageId[];
  readonly positions: readonly Seq[];
  readonly coldStartId: ColdStartId | null;
}

/** Facts for Table R. The retention floor comes from `RetentionPort`. */
export interface RequestFacts {
  readonly meta: ServerMeta;
  readonly vault: Vault | null;
  readonly device: DeviceRecord | null;
  readonly epochRecords: readonly EpochRecord[];
  readonly lineageRecords: readonly LineageRecord[];
  readonly positionRecords: readonly PositionRecord[];
  readonly coldStart: ColdStartRecord | null;
  /**
   * True while a change left unfinished at startup keeps the vault closed (FR-135, data-model 2.14).
   * A change that fails while running never sets it (FR-027).
   */
  readonly plainFilesPending: boolean;
}

export interface OpFactsQuery {
  readonly vault: VaultId;
  readonly operationId: OperationId;
  readonly file: FileId | null;
  readonly revisions: readonly RevisionId[];
  /** Live files at these paths, at their canonical keys, or at an ancestor or descendant path. */
  readonly paths: readonly VaultPath[];
  readonly canonicalKeys: readonly CanonicalKey[];
  readonly hashes: readonly ContentHash[];
  /** More files to return beside `file`, such as every member of a folder move. */
  readonly files?: readonly FileId[];
  /** Also return the live conflict copies made from this file (FR-030, Table K row 3). */
  readonly copiesOf?: FileId;
  /**
   * Also return the live conflict copies made from this canonical key, whichever file they were
   * made from (Table K row 3, FR-073).
   */
  readonly copiesAt?: CanonicalKey;
  /**
   * Also return the revisions that hold `hash` and were recorded at `canonicalKey`, or belong to a
   * file live at `canonicalKey` now (Table K rows 4 and 6). Only revisions retention still keeps
   * are returned: one whose content retention may remove counts as removed, even while its bytes
   * wait for maintenance or arrive again by upload, so a match is never made from re-uploaded
   * bytes (FR-069, SP-132).
   */
  readonly historyOf?: { readonly hash: ContentHash; readonly canonicalKey: CanonicalKey };
  /** Also return these delete holds, whatever their state (FR-037). */
  readonly holdIds?: readonly HoldId[];
  /** Also return every disk finding record, open or ended, at these paths (FR-132, FR-139). */
  readonly findingsAt?: readonly VaultPath[];
  /** Also return these disk finding records, whatever their state. */
  readonly findingIds?: readonly FindingId[];
  /** Also return every open (`held` or `flagged`) disk finding record of the vault. */
  readonly openFindings?: boolean;
  /** Also return every plain-file change, pending or applied, that touches one of these paths (FR-140). */
  readonly plainAt?: readonly VaultPath[];
  /** Also return the vault's undo points and restore or undo jobs (section 4.7). */
  readonly restoreJobs?: boolean;
  /** Also return every revision of the vault that carries one of these operation IDs (section 4.7). */
  readonly operationRevisions?: readonly OperationId[];
  /** Also return the position records at these sequences that the vault holds (data-model 2.7). */
  readonly positions?: readonly Seq[];
}

/** Facts for one operation's decision table. */
export interface OpFacts {
  readonly head: Seq;
  /**
   * The server's meta record, so a lane input that finds every sequence used can commit the
   * `sequence-exhausted` hold with the rest of the record unchanged (rule N6).
   */
  readonly meta: ServerMeta;
  /** The vault record, which a commit's `vaultUpdate` continues from. Null before the vault opens. */
  readonly vault: Vault | null;
  readonly operation: OperationRecord | null;
  readonly file: File | null;
  /** The records of the queried `files` the vault knows, in the order queried. */
  readonly files: readonly File[];
  readonly revisions: readonly Revision[];
  readonly liveFiles: readonly File[];
  /**
   * The live files whose `conflictCopyOf` names the queried `copiesOf` by file ID, or the queried
   * `copiesAt` by canonical key, each once. Absent or empty when the query named neither.
   */
  readonly copies?: readonly File[];
  /** The revisions `historyOf` asked for, by sequence then ordinal. Absent or empty when none. */
  readonly history?: readonly Revision[];
  /** The queried hashes the vault durably holds. */
  readonly heldHashes: readonly ContentHash[];
  /** The size of each held hash, so a download can state its total size (FR-101). */
  readonly heldSizes: readonly { readonly hash: ContentHash; readonly size: ByteSize }[];
  /** The holds of the queried operation and file, and those `holdIds` names. */
  readonly holds: readonly DeleteHold[];
  /**
   * The finding records `findingsAt`, `findingIds` and `openFindings` asked for, each once, by finding ID. Absent
   * or empty when the query asked for none.
   */
  readonly findings?: readonly DiskFindingRecord[];
  /** The plain-file changes `plainAt` asked for, in apply order. Absent or empty when none. */
  readonly plainChanges?: readonly PendingPlainChange[];
  /** True once the vault has reached its quota, so the operation is answered `retry-later` (FR-025). */
  readonly quotaReached: boolean;
  /** The vault's undo points, by ID, when `restoreJobs` asked. */
  readonly undoPoints?: readonly UndoPoint[];
  /** The vault's restore and undo jobs, by ID, when `restoreJobs` asked. */
  readonly restoreJobs?: readonly VaultRestoreJob[];
  /** The revisions `operationRevisions` asked for, by file then ordinal. */
  readonly operationRevisions?: readonly Revision[];
  /** The position records `positions` asked for that the vault holds. */
  readonly positionRecords?: readonly PositionRecord[];
}

export interface PageQuery {
  readonly vault: VaultId;
  readonly after: Seq;
  readonly memberOffset: SafeCount | null;
  readonly pageSize: SafeCount | null;
}

/** Only flushed entries, in sequence order (FR-009). */
export interface PageFacts {
  readonly entries: readonly PresentableEntry[];
  readonly head: PositionRecord;
  /** The position records at the page's start and end. */
  readonly start: PositionRecord;
  readonly end: PositionRecord;
  /** A count of entries, never a subtraction (rule N4). */
  readonly remainingBeforePage: SafeCount;
  readonly more: boolean;
  readonly continuation: { readonly seq: Seq; readonly memberOffset: SafeCount } | null;
}

export interface ManifestQuery {
  readonly vault: VaultId;
  /** Null on the first page. */
  readonly snapshot: Seq | null;
  readonly pageToken: string | null;
  readonly pageSize: SafeCount | null;
}

export interface ManifestFile {
  readonly file: FileId;
  readonly path: VaultPath;
  readonly revision: RevisionId;
  readonly hash: ContentHash;
  readonly size: ByteSize;
  readonly lastSeq: Seq;
}

export type ManifestFacts =
  | {
      readonly kind: "page";
      readonly snapshot: PositionRecord;
      readonly totalFiles: SafeCount;
      readonly files: readonly ManifestFile[];
      readonly nextPageToken: string | null;
    }
  /** The snapshot can no longer be served (FR-121). */
  | { readonly kind: "snapshot-expired" };

export interface StateAtQuery {
  readonly vault: VaultId;
  readonly position: Seq;
  readonly pageToken: string | null;
  readonly pageSize: SafeCount | null;
}

/** A page of the files live at a journal position, with the revision each held. */
export interface StateAtPage {
  readonly files: readonly { readonly file: File; readonly revision: Revision }[];
  readonly nextPageToken: string | null;
}

export interface DeviceStateFacts {
  readonly device: DeviceRecord;
  /** Journal entries after the device's declared cursor, counted by the store, or null with no cursor. */
  readonly entriesBehind: SafeCount | null;
}

/** One content with its bytes. */
export interface ContentBytes {
  readonly hash: ContentHash;
  readonly size: ByteSize;
  readonly bytes: Uint8Array;
}

export type ContentSource =
  | {
      readonly kind: "bytes";
      readonly bytes: Uint8Array;
      /**
       * Set for content a device sent inside a push: the device and the epoch, as an upload session
       * names them. A store may then keep it as it keeps the content of a finished upload of that
       * device, which ends with the abandoned uploads when no revision comes to use it.
       */
      readonly from?: { readonly device: DeviceId; readonly epoch: EpochId };
      /**
       * The contents the next `store-content` effects of the same request bring, in their order.
       * A store may keep them now, together with this one. Each still gets its own effect, which
       * then finds it held. A store that ignores this keeps them one by one, with the same result.
       */
      readonly ahead?: readonly ContentBytes[];
    }
  /** Content already assembled by an upload session. */
  | { readonly kind: "upload" }
  /** Read from a disk finding's path and verified against the hash before it is retained (FR-139). */
  | { readonly kind: "disk"; readonly path: VaultPath };

export interface StoreContent {
  readonly vault: VaultId;
  readonly hash: ContentHash;
  readonly size: ByteSize;
  readonly source: ContentSource;
}

/** The `latestRevision` each changed file had when the decision read it, and the vault's head (FR-124). */
export interface CommitExpect {
  readonly head: Seq;
  readonly files: readonly {
    readonly file: FileId;
    readonly latestRevision: RevisionId | "absent";
  }[];
}

/**
 * One atomic step. Each field is optional, because each row of data-model section 6 changes a
 * different set of records. A store applies all of them or none.
 */
export interface CommitTransaction {
  readonly vault: VaultId;
  readonly expect: CommitExpect;
  readonly vaultUpdate?: {
    readonly nextSeq: Seq;
    readonly head: Seq;
    readonly headCheck: HistoryCheck;
    readonly entryCount: SafeCount;
  };
  readonly entry?: JournalEntry;
  readonly revisions?: readonly Revision[];
  readonly files?: readonly File[];
  readonly position?: PositionRecord;
  readonly operation?: OperationRecord;
  readonly pendingPlain?: readonly PendingPlainChange[];
  /** Adds the hash to `preservedDiskHashes` on every unapplied plain-file change for the path (FR-137). */
  readonly preserveDisk?: readonly { readonly path: VaultPath; readonly hash: ContentHash }[];
  /** Content pinned from retention, such as held content a device confirmed (FR-069). */
  readonly pins?: readonly ContentHash[];
  readonly meta?: ServerMeta;
  readonly epochs?: readonly EpochRecord[];
  readonly device?: DeviceRecord;
  readonly lineages?: readonly LineageRecord[];
  readonly coldStart?: ColdStartRecord;
  readonly holds?: readonly DeleteHold[];
  readonly findings?: readonly DiskFindingRecord[];
  readonly undoPoints?: readonly UndoPoint[];
  readonly removeUndoPoints?: readonly UndoPoint["undoPointId"][];
  readonly jobs?: readonly VaultRestoreJob[];
}

export interface CommitReceipt {
  readonly head: Seq;
  readonly headCheck: HistoryCheck;
}

/** One plain-file step is one pending change. */
export type PlainFileStep = PendingPlainChange;

export type PlainFileResult =
  | { kind: "applied" }
  | { kind: "waiting" }
  | { kind: "failed"; cause: "io" | "disk-changed" };

/** The categories are those of the constitution's Storage and Recovery Rules. Only `genuine-edit` and `new-file` can create a revision on their own (FR-132). */
export type DiskFinding =
  | { category: "genuine-edit"; path: VaultPath; file: FileId; hash: ContentHash; size: number }
  | { category: "new-file"; path: VaultPath; hash: ContentHash; size: number }
  | {
      category: "restored-old-copy";
      path: VaultPath;
      file: FileId;
      hash: ContentHash;
      matches: RevisionId;
    }
  | { category: "emptied"; path: VaultPath; file: FileId }
  | { category: "missing"; path: VaultPath; file: FileId }
  | { category: "unreadable"; path: VaultPath; file: FileId | null }
  | { category: "symlink"; path: VaultPath }
  | { category: "canonical-collision"; path: VaultPath; otherPath: VaultPath };

export interface OpenUpload {
  readonly vault: VaultId;
  readonly device: DeviceId;
  readonly epoch: EpochId;
  readonly hash: ContentHash;
  readonly size: ByteSize;
  readonly chunkSize: ByteSize;
}

export interface UploadStatus {
  readonly state: "open" | "complete" | "expired";
  readonly receivedChunks: readonly ChunkIndex[];
  readonly session: UploadSession | null;
}

export interface PutChunk {
  readonly vault: VaultId;
  readonly device: DeviceId;
  readonly epoch: EpochId;
  readonly hash: ContentHash;
  readonly index: ChunkIndex;
  readonly chunkHash: ContentHash;
  readonly bytes: Uint8Array;
}

export interface ChunkResult {
  /** False when the chunk's hash did not verify (FR-097). */
  readonly accepted: boolean;
  readonly state: "open" | "complete" | "expired" | "assembled-hash-mismatch";
  readonly receivedChunks: readonly ChunkIndex[];
}

export interface ContentRange {
  readonly vault: VaultId;
  readonly hash: ContentHash;
  readonly offset: ByteSize;
  readonly length: ByteSize;
}

export interface ServerStore {
  loadBoot(): MaybePromise<BootFacts>;
  readRequestFacts(query: RequestFactsQuery): MaybePromise<RequestFacts>;
  readOpFacts(query: OpFactsQuery): MaybePromise<OpFacts>;
  readPage(query: PageQuery): MaybePromise<PageFacts>;
  readManifest(query: ManifestQuery): MaybePromise<ManifestFacts>;
  readStateAt(query: StateAtQuery): MaybePromise<StateAtPage>;
  readDeviceStates(vault: VaultId): MaybePromise<DeviceStateFacts[]>;

  storeContent(command: StoreContent): MaybePromise<void>;
  commit(
    transaction: CommitTransaction,
  ): MaybePromise<CommitReceipt | "precondition-failed" | "content-gone">;
  applyPlainFile(command: PlainFileStep): MaybePromise<PlainFileResult>;
  readPending(vault: VaultId): MaybePromise<readonly PlainFileStep[]>;
  scanDisk(vault: VaultId): MaybePromise<readonly DiskFinding[]>;

  openUpload(command: OpenUpload): MaybePromise<UploadStatus>;
  putChunk(command: PutChunk): MaybePromise<ChunkResult>;
  readContent(query: ContentRange): MaybePromise<Uint8Array>;
}

// RetentionPort (section 6).

export interface RetentionPort {
  floor(vault: VaultId): MaybePromise<Seq>;
  contentHeld(vault: VaultId, hash: ContentHash): MaybePromise<boolean>;
  /** The `run-retention` effect. */
  runMaintenance(vault: VaultId): MaybePromise<void>;
}

// RestoreEvidencePort (section 8).

/** What the server last served: for each vault, its head and chain value, under an epoch. */
export interface ServedState {
  readonly epoch: EpochId;
  readonly vaults: readonly {
    readonly vault: VaultId;
    readonly head: Seq;
    readonly headCheck: HistoryCheck;
  }[];
}

export type StartupReport =
  | { kind: "ok" }
  | { kind: "journal-behind" }
  | { kind: "hold"; reason: "wrong-volume" | "journal-unusable" | "rebuild-running" };

export interface RestoreEvidencePort {
  startupCheck(): MaybePromise<StartupReport>;
  /** After commit, before any send exposing it. */
  recordServed(state: ServedState): MaybePromise<void>;
  /** After a new epoch commits. */
  acceptJournal(state: ServedState): MaybePromise<void>;
  /** The owner adopted this volume. Repeating it is harmless. */
  adoptVolume(): MaybePromise<void>;
}

// AuthPort (section 9).

export interface AuthPort {
  authenticate(
    token: string,
    vault: VaultId,
  ): MaybePromise<
    { kind: "valid"; device: DeviceId; issuedUnderEpoch: EpochId } | { kind: "invalid" }
  >;
  /** Runs before the cold-start begin response is sent. Resolves only after the binding is durable. Repeating it is harmless. */
  bindLineage(device: DeviceId, lineage: LineageId): MaybePromise<void>;
}

// DeleteGuardPort (section 4).

export interface DeleteRequest {
  vault: VaultId;
  device: DeviceId | "server";
  file: FileId;
  base: RevisionId;
  operationId: OperationId;
  movedOutOfSyncedSet: boolean;
}

export interface DiskChangeBatch {
  vault: VaultId;
  /** The SHA-256 of the batch's sorted finding IDs. */
  batchId: string;
  edited: number;
  created: number;
}

export interface DeleteGuardPort {
  consult(
    request: DeleteRequest,
  ): MaybePromise<{ kind: "apply" } | { kind: "hold"; holdId: HoldId }>;
  /** FR-132. Idempotent per `batchId`. */
  consultDiskChanges(batch: DiskChangeBatch): MaybePromise<{ kind: "apply" } | { kind: "hold" }>;
}

// AlertSink and DeviceStateView (section 12).

export type OwnerAlert =
  | { kind: "quota"; vault: VaultId }
  | {
      kind: "plain-file-failure";
      vault: VaultId;
      path: VaultPath;
      cause: "io" | "disk-changed" | "pending-at-startup";
    }
  | { kind: "restore-suspected"; vault: VaultId | null }
  | { kind: "unverified-value"; vault: VaultId; device: DeviceId }
  | { kind: "superseded-lineage"; vault: VaultId; device: DeviceId }
  /** A cold-start begin naming no lineage replaced a device's active lineage (FR-117). */
  | { kind: "lineage-replaced"; vault: VaultId; device: DeviceId }
  | { kind: "sequence-exhausted"; vault: VaultId }
  | { kind: "wrong-volume" }
  | { kind: "journal-unusable" }
  | { kind: "commit-recheck-exhausted"; vault: VaultId; operationId: OperationId | null }
  | { kind: "disk-changes-held"; vault: VaultId; batchId: string; edited: number; created: number }
  | {
      kind: "conflict-copy-paths-exhausted";
      vault: VaultId;
      file: FileId | null;
      path: VaultPath;
    };

/** Receives every alert once, in order, and never throws into the core. */
export interface AlertSink {
  alert(alert: OwnerAlert): void;
}

/** What the owner sees for one device (FR-105). */
export interface DeviceState {
  readonly device: DeviceId;
  readonly vault: VaultId;
  readonly cursor: Seq | null;
  /** A count of journal entries, never a subtraction of sequences. */
  readonly lag: SafeCount | null;
  readonly report: DeviceReport | null;
  readonly lastRejection: RejectionCode | null;
  /** The server's clock. */
  readonly lastContactAt: ServerTimeMs | null;
  readonly flags: readonly DeviceFlag[];
}

export interface DeviceStateView {
  devices(vault: VaultId): MaybePromise<DeviceState[]>;
}
