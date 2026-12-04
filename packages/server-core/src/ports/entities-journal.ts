/** Journal entities (data-model sections 2.1 to 2.8). */
import type {
  ByteSize,
  CanonicalKey,
  ContentHash,
  DeviceId,
  EpochId,
  FileId,
  HistoryCheck,
  HoldId,
  JournalEntryKind,
  OperationId,
  OperationKind,
  Outcome,
  RevisionChange,
  RevisionId,
  RevisionOrigin,
  RevisionRole,
  RevisionState,
  SafeCount,
  Seq,
  ServerTimeMs,
  VaultId,
  VaultPath,
} from "@obsidockd/protocol";
import type { SyncHold } from "./entities-device.js";

/** One record (2.1). */
export interface ServerMeta {
  /** Flushed before any response carries it (FR-116). */
  readonly currentEpoch: EpochId;
  /** Starts at 1. Increases only when a lost secret is replaced. */
  readonly secretGeneration: SafeCount;
  /** When true, values that fail check 4a get `epoch-mismatch`. */
  readonly secretReplaced: boolean;
  /** Survives restart (FR-080). */
  readonly syncHold: SyncHold | null;
  /** Set in the commit of a new epoch after a detected or confirmed restore, cleared after `accept-journal` (FR-078). */
  readonly evidenceAcceptPending: boolean;
  /** While set, check 3 fails for a token whose `issuedUnderEpoch` differs from the current epoch (FR-083). */
  readonly devicesSuspendedSince: EpochId | null;
}

export type EpochStatus = "current" | "earlier";
export type EpochOrigin = "issued" | "recorded-from-request";
export type EpochCause =
  | "first-start"
  | "restore-detected"
  | "restore-confirmed"
  | "rebuild-journal"
  | "secret-lost";

/** Never reused (FR-077). Exactly one record is `current` (2.2). */
export interface EpochRecord {
  readonly epoch: EpochId;
  readonly status: EpochStatus;
  readonly origin: EpochOrigin;
  readonly cause: EpochCause;
  readonly createdAt: ServerTimeMs;
}

/** (2.3). The retention floor is not stored here. It comes from the retention interface. */
export interface Vault {
  readonly vaultId: VaultId;
  /** Advanced by the gap at each start before any assignment (FR-115). Strictly increases. */
  readonly nextSeq: Seq;
  /** Highest flushed entry. */
  readonly head: Seq;
  /** Chain value at the head. */
  readonly headCheck: HistoryCheck;
  /** Retained entries. Lag is computed from entry counts (rule N4). */
  readonly entryCount: SafeCount;
}

/** (2.4). */
export interface File {
  readonly fileId: FileId;
  readonly vaultId: VaultId;
  /** A changeable attribute (FR-002). */
  readonly path: VaultPath;
  /** At most one live file per key per vault (FR-031, FR-032). */
  readonly canonicalKey: CanonicalKey;
  readonly state: RevisionState;
  readonly latestRevision: RevisionId;
  /** Latest content-changing revision (FR-006). Used by Tables E and M. */
  readonly latestContentRevision: RevisionId;
  /** Latest path-changing revision (FR-006). Used by Tables V and B. */
  readonly latestPathRevision: RevisionId;
  /** Set on a conflict copy (FR-030, Table K row 3). */
  readonly conflictCopyOf: { readonly fileId: FileId; readonly canonicalKey: CanonicalKey } | null;
  /** The last revision written to this file's plain path (FR-038). */
  readonly lastAppliedRevision: RevisionId | null;
}

/** (2.5). A file's revisions form a line ordered by `fileOrdinal`, never by `seq`. */
export interface Revision {
  /** Never reused (FR-004). */
  readonly revisionId: RevisionId;
  readonly fileId: FileId;
  /** Includes the file's latest revision at commit and any named base (FR-003). */
  readonly parents: readonly RevisionId[];
  /** For a delete revision, the hash of the content being deleted, so it stays restorable. */
  readonly contentHash: ContentHash;
  readonly size: ByteSize;
  readonly path: VaultPath;
  readonly canonicalKey: CanonicalKey;
  readonly state: RevisionState;
  /** FR-006. A revival or restore that changes the path has both. */
  readonly changes: readonly RevisionChange[];
  readonly origin: RevisionOrigin;
  /** Server-generated for non-device origins. */
  readonly operationId: OperationId;
  /** The journal entry that created it. */
  readonly seq: Seq;
  /** Starts at 1 and rises by 1. In a `merged` outcome the device-version revision takes the lower ordinal. */
  readonly fileOrdinal: SafeCount;
  readonly role: RevisionRole;
  /** Reserved. Must be empty (FR-092). */
  readonly envelope: null;
}

export interface JournalMember {
  readonly fileId: FileId;
  readonly revisionId: RevisionId;
  readonly fromPath: VaultPath;
  readonly toPath: VaultPath;
}

/**
 * The stored entry (2.6). It names its revisions by identifier. `@obsidockd/protocol` has a
 * `JournalEntry` that carries each revision in full, which is what presenting and digesting need.
 * Committed entries are never rewritten (FR-011).
 */
export interface JournalEntry {
  readonly vaultId: VaultId;
  /** Strictly increasing and never reused within an epoch (FR-007). */
  readonly seq: Seq;
  readonly kind: JournalEntryKind;
  /** Set on `conflict-note` and `hold-resolved` entries (FR-036). */
  readonly fileId: FileId | null;
  /** Empty for `conflict-note` and `hold-resolved`. */
  readonly revisions: readonly RevisionId[];
  /** Only for `folder-move`. One entry at one sequence (FR-033). */
  readonly members: readonly JournalMember[];
  readonly operationId: OperationId;
  readonly autoMerged: boolean;
  /** Set on `hold-resolved`, and on the `conflict-note` of an accepted hold that went stale. */
  readonly holdId: HoldId | null;
  /**
   * The device whose push, cold-start offer or accepted held delete made this entry. Null for a
   * change from the server's disk, the web UI, the API or a restore, and for an entry committed
   * before the field existed. Stored only: no served entry, digest or decision has it.
   */
  readonly device: DeviceId | null;
  /** Reserved (FR-092). */
  readonly envelope: null;
}

/**
 * Kept from the retention floor to the head, including when compaction removed the entry at that
 * sequence (FR-010, FR-012) (2.7).
 */
export interface PositionRecord {
  readonly vaultId: VaultId;
  readonly seq: Seq;
  readonly check: HistoryCheck;
}

/** The target an operation record freezes. */
export type OperationTarget =
  | { readonly kind: "path"; readonly path: VaultPath }
  | { readonly kind: "file"; readonly file: FileId }
  | {
      readonly kind: "members";
      readonly members: readonly {
        readonly file: FileId;
        readonly base: RevisionId;
        readonly toPath: VaultPath;
      }[];
    };

/** The outcomes an operation record can hold. Never a deferred outcome or `operation-id-reused`. */
export type RecordedOutcome = Exclude<
  Outcome,
  "content-missing" | "retry-later" | "operation-id-reused"
>;

/** Version-neutral result fields. The response encodes them for the request's version and qualifies references with the current epoch (FR-005, FR-022, FR-091). */
export interface StoredResult {
  readonly revision?: RevisionId;
  readonly contentHash?: ContentHash;
  readonly deviceVersionRevision?: RevisionId;
  readonly position?: { readonly seq: Seq; readonly check: HistoryCheck };
  readonly file?: FileId;
  readonly currentPath?: VaultPath;
  readonly copy?: {
    readonly file: FileId;
    readonly path: VaultPath;
    readonly revision: RevisionId;
  };
  readonly holdId?: HoldId;
  readonly skippedMembers?: readonly FileId[];
  readonly collidingPaths?: readonly VaultPath[];
  readonly reason?: string;
}

/**
 * (2.8). `kind`, `target`, `base` and `contentHash` are frozen: a retry with any different value
 * gets `operation-id-reused` (FR-023). For a merge, `contentHash` is the merged content's hash.
 */
export interface OperationRecord {
  readonly vaultId: VaultId;
  readonly operationId: OperationId;
  readonly kind: OperationKind | "reconcile-offer";
  readonly target: OperationTarget | null;
  readonly base: RevisionId | null;
  readonly contentHash: ContentHash | null;
  readonly outcome: RecordedOutcome;
  readonly result: StoredResult;
  /** Kept at least until this falls below the retention floor (FR-024). */
  readonly decidedAtHead: Seq;
}
