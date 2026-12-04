/** Plain-file and restore job entities (data-model sections 2.14 to 2.17). */
import type {
  ContentHash,
  FileId,
  JournalPosition,
  RevisionId,
  SafeCount,
  Seq,
  ServerTimeMs,
  VaultId,
  VaultPath,
} from "@obsidockd/protocol";

/** 16 random bytes, unpadded base64url, like the other identifiers of data-model section 1.2. */
export type UndoPointId = string & { readonly __brand: "UndoPointId" };
export type RestoreJobId = string & { readonly __brand: "RestoreJobId" };
/** 32 bytes, unpadded base64url: the SHA-256 of the vault, path, category, content hash and `occurrence`. */
export type FindingId = string & { readonly __brand: "FindingId" };

export type PlainChangeAction = "write" | "remove" | "move";
export type PlainChangeState = "pending" | "applied";

/**
 * A committed change still to apply to the plain file tree (2.14). Changes apply in order of `seq`,
 * then `ordinal`. A change that puts a restored old copy back has no entry of its own, so it takes
 * the vault's `head` as its `seq`.
 */
export interface PendingPlainChange {
  readonly vaultId: VaultId;
  readonly seq: Seq;
  readonly fileId: FileId;
  readonly ordinal: SafeCount;
  readonly action: PlainChangeAction;
  readonly fromPath: VaultPath | null;
  readonly toPath: VaultPath | null;
  /** Enough to finish the change from the blob store after a crash. */
  readonly contentHash: ContentHash | null;
  /** Becomes `applied` only after the file and directory are flushed. */
  readonly state: PlainChangeState;
  /** The step may overwrite a file changed on disk only when the disk holds exactly one of these (FR-137). */
  readonly preservedDiskHashes: readonly ContentHash[];
}

/** Protects every revision live at `position` from retention until the owner deletes it (2.15). There is no automatic expiry (FR-129). */
export interface UndoPoint {
  readonly undoPointId: UndoPointId;
  readonly vaultId: VaultId;
  /** The head when the restore started. */
  readonly position: JournalPosition;
  /** The position the restore targeted. */
  readonly restorePosition: JournalPosition;
  /**
   * The head the owner saw when choosing the restore, which each file's Table E base is read at
   * (FR-126, decision V). Never above `position`. With none, `position` stands for it.
   */
  readonly seenHead?: Seq;
  readonly restoreJobId: RestoreJobId;
  readonly createdAt: ServerTimeMs;
}

export type RestoreJobKind = "restore" | "undo";
export type RestoreJobState = "running" | "finished";

/** A file kept for the owner to review, with the reason, such as `content-not-held` (FR-126, FR-128). */
export interface ListedFile {
  readonly fileId: FileId;
  readonly reason: string;
}

/** One unfinished job per vault (2.16). */
export interface VaultRestoreJob {
  readonly jobId: RestoreJobId;
  readonly kind: RestoreJobKind;
  readonly vaultId: VaultId;
  readonly undoPointId: UndoPointId;
  /** Resume point. A repeated file returns its operation record. */
  readonly nextFile: string | null;
  readonly state: RestoreJobState;
  readonly listed: readonly ListedFile[];
}

export type DiskFindingCategory =
  | "genuine-edit"
  | "new-file"
  | "restored-old-copy"
  | "missing"
  | "unreadable"
  | "emptied"
  | "symlink"
  | "canonical-collision";

export type DiskFindingState = "held" | "flagged" | "applied" | "resolved";

/** (2.17). Finding the same open difference again after a restart adds no second record. */
export interface DiskFindingRecord {
  readonly findingId: FindingId;
  /** Starts at 1, and rises by 1 each time the same difference returns after its record ended. */
  readonly occurrence: SafeCount;
  readonly vaultId: VaultId;
  readonly category: DiskFindingCategory;
  readonly path: VaultPath;
  /** Null for a new file. */
  readonly fileId: FileId | null;
  /** The content found on disk, protected from retention while the record is `held` or `flagged` (FR-139). */
  readonly contentHash: ContentHash | null;
  /** The last revision written to this path when the content was found. "Use the disk version" commits on it. */
  readonly baseRevision: RevisionId | null;
  /** Why "Use the disk version" cannot use this finding. */
  readonly unavailableReason: string | null;
  readonly state: DiskFindingState;
  readonly foundAt: ServerTimeMs;
}
