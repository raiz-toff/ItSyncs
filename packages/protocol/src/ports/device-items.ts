/** Device item, intent and reconcile entities (data-model sections 3.5 to 3.7). */
import type {
  ColdStartId,
  ContentHash,
  EpochId,
  FileId,
  HoldId,
  JournalPosition,
  OperationId,
  RevisionRef,
  SignedLineage,
  VaultPath,
} from "../ids.js";
import type { SafeCount, Seq } from "../numbers.js";
import type { Outcome } from "../outcomes.js";

export const BLOCKED_REASONS = [
  "path-collision",
  "path-rejected",
  "not-representable",
  "verification-failed",
  "local-obstacle",
] as const;
export type BlockedReason = (typeof BLOCKED_REASONS)[number];

/** Local content the server refused, or a server file the device could not obtain or write (FR-044, FR-049). */
export interface BlockedItem {
  readonly path: VaultPath;
  readonly reason: BlockedReason;
  readonly fileId: FileId | null;
  readonly operationId: OperationId | null;
  readonly contentHash: ContentHash | null;
  /**
   * Null except for a server file the device holds at `path` whose new path a local file the device
   * keeps occupies: the occupied path. Such an item never stands for the local file at `path`
   * (machine-interface section 5.5 rule 2a, owner decision of 2026-11-22).
   */
  readonly targetPath: VaultPath | null;
}

/**
 * The key of a blocked item: the file and the path together (decision AG, 2026-11-24). Files
 * refused onto one path each keep their own item. An item with no file has the key of its path
 * alone, with a null file.
 */
export type BlockedKey = string & { readonly __brand: "BlockedKey" };

export function blockedKey(item: Pick<BlockedItem, "fileId" | "path">): BlockedKey {
  return JSON.stringify([item.fileId, item.path]) as BlockedKey;
}

/** A local file kept and not sent, because it matches content the server deleted or moved (FR-074). */
export interface HeldItem {
  readonly path: VaultPath;
  readonly contentHash: ContentHash;
  readonly fileId: FileId | null;
  /** The epoch the outcome was decided under. A reconcile under any other epoch offers it again (FR-138). */
  readonly epoch: EpochId;
}

/** A live server file that is absent from the device (FR-119). */
export interface MissingItem {
  readonly fileId: FileId;
  readonly path: VaultPath;
  readonly holdId: HoldId | null;
}

export type LocalExclusionKind = "quarantine" | "placeholder" | "excluded";

export interface LocalExclusion {
  readonly fileId: FileId;
  readonly path: VaultPath;
  readonly kind: LocalExclusionKind;
  /**
   * The server revision a pulled entry or a reconcile manifest named for the file when this record
   * was made (owner decision I, 2026-11-22). Present only on a record of a server file the device
   * was told about; absent on the record of a file the user moved out of the synced set (FR-045)
   * and on records written before the field existed. When the rules include the path again, a
   * record that has it becomes a not-held binding from this revision, so the device fetches the
   * file's current revision (data-model `LocalExclusion`). Absent means not recorded.
   */
  readonly pulled?: { readonly base: RevisionRef; readonly baseHash: ContentHash };
}

export type VaultIntentAction = "write" | "move" | "remove" | "remove-held" | "group-move";

/** Both expectations are required. No intent skips a check (FR-050, FR-071). */
export type ExpectedContent = ContentHash | "absent";

/**
 * `discard` removes the member's copy at `temporaryPath` and changes nothing in the vault: the
 * member could return neither to its target nor to its source, and the server holds that content
 * (machine-interface section 5.5).
 */
export const GROUP_MOVE_STEP_STATES = [
  "pending",
  "at-temporary",
  "done",
  "deferred",
  "discard",
] as const;
export type GroupMoveStepState = (typeof GROUP_MOVE_STEP_STATES)[number];

/** One member of a `group-move`, written in the same `device-commit` as the intent (3.6). */
export interface GroupMoveStep {
  readonly fileId: FileId;
  readonly fromPath: VaultPath;
  readonly toPath: VaultPath;
  /** Null unless the member moves through a temporary path outside the vault. */
  readonly temporaryPath: VaultPath | null;
  /**
   * The member's index in its journal entry. With the entry's sequence it names the member's
   * temporary path, also when a `waiting` group is retried (section 5.5).
   */
  readonly memberIndex: SafeCount;
  readonly expectedSource: ExpectedContent;
  readonly expectedTarget: ExpectedContent;
  readonly state: GroupMoveStepState;
}

/** One recorded local change, applied idempotently (3.6). */
export interface VaultIntent {
  /** Applied in order. An `awaitingCopy` or `waiting` intent never blocks a later one. */
  readonly intentId: SafeCount;
  readonly action: VaultIntentAction;
  /** Durably set in a `device-commit` before the first write. */
  readonly started: boolean;
  /** The intent waits for a conflict copy of unexpected content to be acknowledged. */
  readonly awaitingCopy: boolean;
  /** A `group-move` holding deferred members until their obstacles clear. */
  readonly waiting: boolean;
  /** Required for a `group-move` and null otherwise. */
  readonly steps: readonly GroupMoveStep[] | null;
  /** Index of the next step of a `group-move`, durably advanced after each step is applied. */
  readonly nextStep: SafeCount;
  /**
   * The file whose step this is. The intent is found by it, never by what stands at `path`. Null for
   * a `group-move`, whose steps name their files, and for a step of no file, such as a
   * `remove-held` whose item names none. Absent: a store written before the field existed; the
   * device decides it once, when it loads the store (data-model 3.6).
   */
  readonly fileId?: FileId | null;
  readonly path: VaultPath;
  readonly toPath: VaultPath | null;
  readonly contentHash: ContentHash | null;
  readonly expectedSource: ExpectedContent;
  readonly expectedTarget: ExpectedContent;
}

/** An offer already decided, so a resumed reconcile does not repeat it (FR-073, SC-006). */
export interface DecidedOffer {
  readonly path: VaultPath;
  readonly hash: ContentHash;
  readonly outcome: Outcome;
  /**
   * A local file's offer answered `conflict-copy`, or `already-present` naming a copy: the copy the
   * answer names, `result.position.seq` (null when the answer has no position) and the position the
   * answer was read at. Absent otherwise and in a store written before it (data-model 3.7).
   */
  readonly copy?: {
    readonly file: FileId;
    readonly path: VaultPath;
    readonly revision: RevisionRef;
  };
  readonly copySeq?: Seq | null;
  readonly through?: Seq;
}

/** Content to offer, built from the queue when the reconcile starts (FR-068). */
export interface FrozenOffer {
  readonly operationId: OperationId;
  readonly path: VaultPath;
  /** A queued merge contributes two offers, one for `deviceVersionHash` and one for `contentHash`. */
  readonly hash: ContentHash;
  readonly fromQueuedOperation: boolean;
}

/** Where a cold-start reconcile stands (3.7). A crash resumes from it. */
export interface ColdStartProgress {
  /** Durably recorded before begin is sent (FR-062). */
  readonly coldStartId: ColdStartId;
  /** A response carrying another epoch restarts the reconcile (FR-075). */
  readonly beganUnder: EpochId | null;
  readonly lineage: SignedLineage | null;
  /** Cursor saved at the end (FR-072). */
  readonly snapshot: JournalPosition | null;
  /** Highest position received during the reconcile (FR-013, FR-072). */
  readonly seen: JournalPosition | null;
  /** Lets the device continue after an interruption (SP-149). */
  readonly manifestPage: string | null;
  readonly decidedOffers: readonly DecidedOffer[];
  readonly frozenOffers: readonly FrozenOffer[];
}
