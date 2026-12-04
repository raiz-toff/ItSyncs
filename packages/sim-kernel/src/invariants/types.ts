/**
 * The plain snapshot of true state that the invariant checkers read, together with the ghost ledger.
 *
 * Everything here is read from the doubles, never from a machine's own account of itself. The one
 * exception is `TrueDevice.items`, which is what the device reports. It is a claim, and no checker
 * accepts it without a cause the ledger recorded independently.
 */
import type {
  ContentHash,
  DeviceId,
  EpochId,
  FileId,
  HistoryCheck,
  JournalEntryKind,
  OperationId,
  Outcome,
  RevisionId,
  RevisionOrigin,
  RevisionRole,
  RevisionState,
  Seq,
  VaultPath,
} from "@obsidockd/protocol";
import type { LedgerOperationKind, LedgerTime, LogicalFileId } from "../ghost/ledger.js";

export const INVARIANT_IDS = [
  "INV-1",
  "INV-2",
  "INV-3",
  "INV-4",
  "INV-5",
  "INV-6",
  "INV-7",
  "INV-8",
  "INV-9",
  "INV-10",
  "INV-11",
  "INV-12",
] as const;
export type InvariantId = (typeof INVARIANT_IDS)[number];

/** One violated clause. The run adds the step when it turns this into a `Violation`. */
export interface InvariantFinding {
  readonly invariant: InvariantId;
  /** A stable name for the violated clause. */
  readonly clause: string;
  readonly message: string;
}

export interface TrueRevision {
  readonly revisionId: RevisionId;
  readonly file: FileId;
  readonly ordinal: number;
  readonly contentHash: ContentHash;
  readonly path: VaultPath;
  readonly state: RevisionState;
  readonly origin: RevisionOrigin;
  readonly role: RevisionRole;
  readonly entryKind: JournalEntryKind;
  readonly seq: Seq;
  readonly epoch: EpochId;
  readonly operationId: OperationId;
}

export interface TrueJournalEntry {
  readonly epoch: EpochId;
  readonly seq: Seq;
  readonly check: HistoryCheck;
  readonly kind: JournalEntryKind;
  readonly operationId: OperationId;
}

export interface TrueOperationRecord {
  readonly operationId: OperationId;
  readonly outcome: Outcome;
  /** The revision the recorded result names, when it names one (FR-023). */
  readonly revision?: RevisionId;
}

/** What the blob store really holds for a hash. */
export interface TrueBlob {
  readonly contentHash: ContentHash;
  readonly readable: boolean;
  /** The hash of the stored bytes, computed by the double. Null when they cannot be read. */
  readonly bytesHash: ContentHash | null;
}

export type TruePlainFile =
  | { readonly path: VaultPath; readonly kind: "file"; readonly contentHash: ContentHash }
  | { readonly path: VaultPath; readonly kind: "unreadable" };

export interface TruePlainChange {
  readonly seq: Seq;
  readonly ordinal: number;
  readonly action: "write" | "remove" | "move";
  readonly fromPath: VaultPath | null;
  readonly toPath: VaultPath | null;
  readonly contentHash: ContentHash | null;
  readonly state: "pending" | "applied";
}

export interface TrueDiskFinding {
  readonly path: VaultPath;
  readonly category:
    | "genuine-edit"
    | "new-file"
    | "restored-old-copy"
    | "missing"
    | "unreadable"
    | "emptied"
    | "symlink"
    | "canonical-collision";
  readonly contentHash: ContentHash | null;
  readonly state: "held" | "flagged" | "applied" | "resolved";
}

export interface TrueServer {
  readonly currentEpoch: EpochId;
  readonly journal: readonly TrueJournalEntry[];
  readonly revisions: readonly TrueRevision[];
  readonly operationRecords: readonly TrueOperationRecord[];
  readonly blobs: readonly TrueBlob[];
  readonly plainFiles: readonly TruePlainFile[];
  readonly plainChanges: readonly TruePlainChange[];
  readonly diskFindings: readonly TrueDiskFinding[];
}

export interface TrueLocalFile {
  readonly path: VaultPath;
  readonly contentHash: ContentHash;
}

export interface TrueBinding {
  readonly file: FileId;
  readonly path: VaultPath;
  readonly baseHash: ContentHash;
  /**
   * Present, and true, only for a binding of a file the device has been told about and has never
   * held: no content held and no acknowledgement (FR-050 rule 2a). Absent means held.
   */
  readonly unheld?: true;
}

export type ReportedItemKind =
  | "blocked"
  | "held"
  | "missing"
  | "quarantine"
  | "placeholder"
  | "excluded"
  /** A confirmed `KeptCopy` record: the untouched local copy of a file the server deleted. */
  | "kept-copy";

/** An item the device reports. A claim by the machine under test, and never enough on its own. */
export interface ReportedItem {
  readonly kind: ReportedItemKind;
  readonly path: VaultPath;
  readonly file: FileId | null;
  readonly contentHash: ContentHash | null;
  /** A blocked item's occupied target path (rule 2a). Absent or null for every other item. */
  readonly targetPath?: VaultPath | null;
}

export interface TrueQueueItem {
  readonly operationId: OperationId;
  readonly kind: LedgerOperationKind;
  /** The file this item targets. Null for a target known only by path or still unresolved. */
  readonly file: FileId | null;
  /** The path this item targets, when it names one. */
  readonly path: VaultPath | null;
  readonly contentHash: ContentHash | null;
  readonly deviceVersionHash: ContentHash | null;
}

/** Staged bytes as the store double really holds them. */
export interface TrueStaged {
  readonly contentHash: ContentHash;
  readonly readable: boolean;
  readonly bytesHash: ContentHash | null;
}

/**
 * A file the device itself took out of the vault, logged by the kernel from what the double really
 * held before and after each intent. A user's own delete is not logged here, and neither is a move
 * that landed at its recorded target, including one that completes by removing a source whose
 * target already holds the same bytes.
 */
export interface LocalRemoval {
  /** From `GhostLedger.stamp()`, taken when the double applied the removal. */
  readonly at: LedgerTime;
  readonly path: VaultPath;
  readonly contentHash: ContentHash;
  /** Which logical file was at the path when it was removed, from the ledger's own record. */
  readonly logical: LogicalFileId | null;
  /** What the blob store held for this hash at that moment. */
  readonly serverBytes: TrueBlob | null;
}

export interface TrueDevice {
  readonly device: DeviceId;
  readonly files: readonly TrueLocalFile[];
  readonly bindings: readonly TrueBinding[];
  readonly items: readonly ReportedItem[];
  readonly queue: readonly TrueQueueItem[];
  readonly staged: readonly TrueStaged[];
  readonly removals: readonly LocalRemoval[];
}

export interface TrueState {
  /** True at quiescence, when the clauses the contract limits to quiescence also apply. */
  readonly quiescent: boolean;
  /**
   * The run stopped at a terminal sequence-exhausted hold. Heal and settle are skipped, so INV-1 is
   * not judged, but every duty that holds without quiescence is, and nothing is in progress.
   */
  readonly terminal?: boolean;
  /** The server's virtual clock. */
  readonly nowMs: number;
  readonly server: TrueServer;
  readonly devices: readonly TrueDevice[];
}
