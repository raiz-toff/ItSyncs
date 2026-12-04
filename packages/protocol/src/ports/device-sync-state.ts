/**
 * Device sync entities (data-model sections 3.1 to 3.4). All device entities carry the same
 * `storeStamp`. A missing stamp, a mismatch or an absent required entity means the sync state is
 * lost, and the device runs a cold-start reconcile (FR-063).
 */

import type {
  CanonicalKey,
  ContentHash,
  EpochId,
  FileId,
  JournalPosition,
  OperationId,
  RevisionId,
  RevisionRef,
  SignedEpoch,
  SignedLineage,
  VaultPath,
} from "../ids.js";
import type { SequencedKind } from "../messages/requests.js";
import type { ByteSize, Counter, SafeCount, Seq } from "../numbers.js";
import type { ColdStartProgress } from "./device-items.js";

/**
 * A local file whose reconcile offer the server answered with a copy of its content, kept past the
 * finish step so the file is not sent again as a new file (FR-073, data-model 3.1).
 */
export interface OfferedCopy {
  /** The offered path, in the spelling it was offered under. */
  readonly path: VaultPath;
  readonly contentHash: ContentHash;
  readonly copy: {
    readonly file: FileId;
    readonly path: VaultPath;
    readonly revision: RevisionRef;
  };
  readonly copySeq: Seq | null;
  readonly through: Seq;
}

/**
 * The local copy the device itself moved out of its synced set, following a pulled move of the file
 * into a folder its rules exclude (owner decision H): where the device put it and the revision it
 * held then. It stands beside the file's `excluded` record and ends with it. A pulled entry that
 * gives the file a path the device syncs takes the copy back while it still holds exactly that
 * content.
 */
export interface ExcludedCopy {
  readonly file: FileId;
  readonly path: VaultPath;
  readonly base: RevisionRef;
  readonly baseHash: ContentHash;
  readonly heldContentSeq: Seq;
}

/**
 * The server's delete of a file whose record said the device's rules exclude it (owner ruling of
 * 2026-12-01): where the file's local copy stands, if there is one, and the content the server gave the
 * file. While the local file there holds exactly that content it is the untouched copy of a deleted file:
 * the rules including its path again do not send it as a new file. `told` once the user was told of it.
 *
 * A reconcile that begins records one for every file the device holds at a path its rules exclude
 * (seed 3676): the reconcile drops the binding, offers nothing in that folder and its manifest names no
 * deleted file, so a delete the device never pulled would otherwise leave no trace. Such a record is
 * `unconfirmed`, under the epoch the device held the file in, and says nothing yet. The manifest listing
 * the file ends it, and so does a begin answered under another epoch, whose history may never have had
 * the file. The manifest's last page confirms what is left: the server deleted those files.
 */
export interface KeptCopy {
  readonly file: FileId;
  readonly path: VaultPath;
  readonly contentHash: ContentHash;
  readonly told: boolean;
  /** Absent on a confirmed record, as on every record written before the field existed. */
  readonly unconfirmed?: EpochId;
}

/** The one record of device sync state (3.1). */
export interface DeviceSyncState {
  /** 16 bytes, written when the store is created. */
  readonly storeStamp: Uint8Array;
  /** Null before the first reconcile finishes. */
  readonly epoch: SignedEpoch | null;
  readonly lineage: SignedLineage | null;
  /** Durably recorded before each send (FR-058). */
  readonly counter: Counter;
  /** Saved only at the end of a fully processed page (FR-049). */
  readonly cursor: JournalPosition | null;
  /** Highest position received. Durably raised before any change it causes (FR-013). */
  readonly seen: JournalPosition | null;
  /** At most one (FR-014). Survives restart (FR-043). */
  readonly outstanding: {
    readonly counter: Counter;
    readonly kind: SequencedKind;
    readonly operationIds: readonly OperationId[];
  } | null;
  /** Used to decide *synced* (FR-107). `atHead` is true when the pull showed the cursor at the head. */
  readonly lastPull: { readonly atHead: boolean; readonly epoch: EpochId } | null;
  /** Set in the finish step of a reconcile. The next sequenced request must be the pull (FR-120). */
  readonly firstPullPending: boolean;
  readonly coldStart: ColdStartProgress | null;
  /** Absent means none (data-model 3.1). Cleared when a reconcile begins. */
  readonly offeredCopies?: readonly OfferedCopy[];
  /** Absent means none, as in every store written before the field existed. Cleared with `offeredCopies`. */
  readonly excludedCopies?: readonly ExcludedCopy[];
  /** Absent means none, as in every store written before the field existed. A reconcile keeps it. */
  readonly keptCopies?: readonly KeptCopy[];
  /**
   * The missing files the user chose to download again (FR-134), until each is written or is missing no
   * more. Absent means none, as in every store written before the field existed. Cleared when a
   * reconcile begins.
   */
  readonly downloadAgain?: readonly FileId[];
  /**
   * The missing files whose item went to its path with the server's move of the file (FR-119): the file
   * never stood there on this device. Ends with the item. Absent means none. Cleared when a reconcile begins.
   */
  readonly followedMissing?: readonly FileId[];
  /**
   * The files whose delete the server holds (FR-074) and which the server named in an `already-present`
   * answer to this device's create at their path: it has the held file there with the created bytes
   * (seed 5413). Ends with the missing item. Absent means none. Cleared when a reconcile begins.
   */
  readonly presentOverHold?: readonly FileId[];
}

/** Values that take effect only after the matching intent has been applied (FR-052). */
export interface PendingBinding {
  readonly base: RevisionRef;
  readonly baseHash: ContentHash;
  readonly heldContentSeq: Seq;
  readonly appliedSeq: Seq;
  readonly path: VaultPath;
  readonly canonicalKey: CanonicalKey;
}

/**
 * A device's own number for one local file of its vault, over the file's renames and saves until it
 * is deleted or replaced (data-model 3.11). It has no order and no meaning, is never compared with
 * another but for being the same, and never leaves the device.
 */
export type LocalId = number & { readonly __brand: "LocalId" };

/** One link between a local file and a server file (3.2). */
export interface Binding {
  readonly fileId: FileId;
  /** Local spelling is kept. Names the file's current local path (FR-130). */
  readonly path: VaultPath;
  readonly canonicalKey: CanonicalKey;
  /** The revision the local content is based on. */
  readonly base: RevisionRef;
  /** Changes only when the device holds that content (FR-052). */
  readonly baseHash: ContentHash;
  /** Sequence of the revision whose content is held. An older entry must not change content. */
  readonly heldContentSeq: Seq;
  /** Used to skip the device's own entries (FR-052). */
  readonly lastAck: { readonly revisionId: RevisionId; readonly seq: Seq } | null;
  /** Highest sequence whose effect on this binding is durably applied. */
  readonly appliedSeq: Seq;
  /** Fetch the server's current revision when no local obstacle remains (FR-049). */
  readonly needsCurrent: boolean;
  readonly pending: PendingBinding | null;
  /**
   * Set when the file is deleted on the server. A deleted file's binding stays as a tombstone until
   * the cursor passes the delete (data-model 3.2), so a replayed earlier entry cannot bring the file
   * back. A tombstone names no local file. Absent means false.
   */
  readonly tombstone?: boolean;
  /**
   * A local file this device wrote for the file at `path`, holding `contentHash`, that no longer
   * stands for it: a conflict copy pulled before the device's own copy was acknowledged as that
   * file, whose user's bytes the device adopted elsewhere or whose delete is queued. It is removed,
   * or moved onto the user's file holding the same bytes, only once the entry of an acknowledged
   * delete or move of the file has reached the device (INV-3), and is never recorded as a change
   * meanwhile. Absent means none (data-model 3.2).
   */
  readonly leftover?: {
    readonly path: VaultPath;
    readonly contentHash: ContentHash;
    /** The sequence of the acknowledged delete or move of the file that backs the change, or null. */
    readonly after: Seq | null;
  };
  /**
   * Set on a binding that conflict-copy adoption made never held (`needsCurrent`, `lastAck` null,
   * `heldContentSeq` 0) at a path the device did not get from the server for this file: the path
   * is only where the user's file stood. A never-held file waits for a path a held file occupies
   * (owner decision B), but the server does not hold this file at a local-only path, so the wait
   * does not apply and the file is fetched to where the server holds it (decision AR). Cleared
   * when the file's content is written or a pulled entry sets the binding's path from the server.
   * Absent or false: the path came from the server.
   */
  readonly localPathOnly?: boolean;
  /**
   * Local write order (data-model 3.2). A device-local number, greater than that of every other
   * binding when it is set, and unrelated to any server sequence. It is set when the device
   * establishes that the local file at `path` holds this file's content while another live binding
   * names the same path: the device wrote or moved this file's content there, bound the local file
   * it read there to this file, or recorded the user's move of this file onto the path or the
   * user's save there as this file's edit. Of two bindings naming one path that no other fact
   * separates, the one with the greater value holds the path. It ends when the binding's path changes without such a step, when the file is no
   * longer held, and with the binding. Absent: no such step happened while the path was shared
   * (also every binding of a store written before the field existed).
   */
  readonly localOrder?: SafeCount;
  /**
   * The local file that holds this file's content. Null: none does. Absent: not recorded, as in
   * every store written while the device kept no local IDs (data-model 3.11).
   */
  readonly local?: LocalId | null;
  /**
   * The sequence of a pulled delete of this file that was applied while the file's write waited
   * behind a torn write (FR-125). The delete is recorded nowhere else, since the binding stays live
   * for the write. It stands only while no later entry of the file has been applied
   * (`appliedSeq` equals it), so a revival after the delete ends it. When the write ends without
   * being applied and the mark stands, the binding ends as a tombstone, not as a file to be
   * fetched. Cleared with the pending write, a tombstone, and a path change. Absent: no delete was
   * seen (also every binding of a store written before the field existed).
   */
  readonly deleteSeenAt?: Seq;
  /**
   * On a tombstone only: the reconcile that bound the file by its own committed offer was told later
   * that the file is not at that path. A rollback may have removed it, or the server moved it on: the
   * first pull that passes the offer's sequence says which (FR-071, FR-073).
   */
  readonly unproven?: true;
}

export const QUEUE_KINDS = [
  "create",
  "edit",
  "merge",
  "conflict-copy",
  "move",
  "folder-move",
  "delete",
  "reconcile-offer",
] as const;
export type QueueKind = (typeof QUEUE_KINDS)[number];

/** The states of data-model section 5.1. */
export const QUEUE_STATUSES = [
  "recorded",
  "frozen",
  "sent",
  "cleared",
  "blocked",
  "resolving",
  "deferred",
  "reconciling",
  "offered",
  "discarded",
] as const;
export type QueueStatus = (typeof QUEUE_STATUSES)[number];

/** What a queue item names. It may refer to an earlier queue item until that item's outcome supplies the file ID (SP-037). */
export type QueueFileRef =
  | { readonly kind: "file"; readonly file: FileId }
  | { readonly kind: "queued"; readonly operationId: OperationId };

export interface QueueMember {
  readonly target: QueueFileRef;
  readonly base: RevisionRef | null;
  readonly toPath: VaultPath;
  /** The path the user moved this member from (FR-026). */
  readonly derivedFromPath: VaultPath | null;
}

export type QueueTarget =
  | QueueFileRef
  | { readonly kind: "path"; readonly path: VaultPath }
  | { readonly kind: "members"; readonly members: readonly QueueMember[] };

/** One recorded operation (3.3). `kind`, `target`, `base` and `contentHash` freeze before first send. */
export interface QueueItem {
  readonly operationId: OperationId;
  /** Record order. A merge or conflict copy takes the position of the operation it resolves (FR-026). */
  readonly position: SafeCount;
  readonly kind: QueueKind;
  readonly status: QueueStatus;
  readonly target: QueueTarget;
  /** Resolved before first send (FR-026). */
  readonly base: RevisionRef | null;
  readonly contentHash: ContentHash | null;
  /**
   * The byte length of `contentHash`'s content. Every operation carrying content sends its size
   * (wire-protocol 4.1), and FR-019 records every field an operation will send before its first
   * send. Absent or null for an operation without content.
   */
  readonly contentSize?: ByteSize | null;
  /** Used by merges. */
  readonly deviceVersionHash: ContentHash | null;
  /** The byte length of `deviceVersionHash`'s content, for the same reason as `contentSize`. */
  readonly deviceVersionSize?: ByteSize | null;
  /**
   * The revision the device's own version was derived from: the base of the edit a stale
   * resolution resolves. Set on the merge or edit that takes a resolved operation's place, whose
   * own `base` is the server's current revision, so a later round merges from the right base and a
   * revival edit names it (FR-035, FR-111). Absent or null: `base` is that revision.
   */
  readonly versionBase?: RevisionRef | null;
  /** The content this change was made from (FR-136). */
  readonly derivedFromHash: ContentHash | null;
  /** The path the user moved the file from. Folder moves record it per member. */
  readonly derivedFromPath: VaultPath | null;
  /** Consecutive `stale` results. At 3, the device pushes a conflict copy (FR-035). */
  readonly staleRounds: SafeCount;
  /** Marks a delete created by a move out of the synced set (FR-045). */
  readonly movedOutOfSyncedSet: boolean;
  /** Marks a reconcile offer made from a queued operation (FR-068). */
  readonly fromQueuedOperation: boolean;
  /**
   * On a queued create: a scan found no local file of this create at its path, and the device has
   * had no evidence since that its file is back (FR-119, FR-136; owner decisions F of 2026-11-22
   * and X of 2026-11-23). Durable, so that after a restart a file found at that path is a new
   * file and never taken for this create's. Absent or false: not found absent.
   */
  readonly foundAbsent?: boolean;
  /** On a queued create: the local file it was made from. Absent: not recorded (data-model 3.11). */
  readonly local?: LocalId;
  /**
   * On a queued edit, merge or conflict copy of a file: the path the device held that file at when
   * its binding ended with a pulled delete, while this item was still queued. The binding is gone
   * and so is any other record of the path; a reconcile offers the item's content there (FR-068,
   * owner decisions P and AB). Absent or null: the file's binding still says where it is.
   */
  readonly lastPath?: VaultPath | null;
}

/** Exact bytes frozen for a queued operation (3.4). Kept while any queue item names it. */
export interface StagedContent {
  readonly contentHash: ContentHash;
  /** An opaque reference the device store understands. */
  readonly bytesRef: string;
}
