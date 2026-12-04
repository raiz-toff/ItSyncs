/**
 * Ghost identity: which user file and which user save every byte in a run belongs to
 * (simulation-kernel section 12, rules G1 to G8).
 *
 * Identity is assigned where the work happens. Every user action on the vault double gets its IDs
 * here, at the moment the script performs it, and nothing a machine writes afterwards can change
 * them. A hash is only evidence used to compare bytes. It never says whose bytes they are.
 *
 * The link from a server file to a logical file comes from three facts the machine cannot fake: the
 * operation seen on the wire, the read that returned its bytes, and the store's committed journal
 * entry naming that operation. Bindings, paths a machine reports and result fields are not evidence.
 */
import type {
  ContentHash,
  DeviceId,
  FileId,
  OperationId,
  RevisionId,
  Seq,
  VaultPath,
} from "@obsidockd/protocol";
import type { InvariantFinding } from "../invariants/types.js";
import type {
  Acknowledgement,
  CommitRecord,
  CommittedRevision,
  LedgerTime,
  SentOperation,
} from "./ledger.js";

/** One user file, from the save that created it to its delete. A reused path is a new one. */
export type LogicalFileId = string & { readonly __logicalFile: unique symbol };

/** One save. Two saves of identical bytes are two versions. */
export type VersionId = string & { readonly __version: unique symbol };

export interface VersionRef {
  readonly logical: LogicalFileId;
  readonly version: VersionId;
}

/**
 * Where the bytes at a path came from. `machine` means a machine wrote them with nothing on the wire
 * to explain them, so they are never provenance for an operation.
 */
export type VersionOrigin = "save" | "seed" | "applied" | "machine";

export interface GhostVersion extends VersionRef {
  readonly device: DeviceId;
  readonly at: LedgerTime;
  readonly path: VaultPath;
  readonly contentHash: ContentHash;
  readonly origin: VersionOrigin;
  /** The version this one replaced in its file on this device. */
  readonly replaces: VersionId | null;
}

/** Why a revision exists (G5). */
export type RevisionExplanation =
  | "seed"
  | "device-operation"
  | "merge"
  | "conflict-copy"
  | "owner-action"
  | "server-origin"
  | "disk-finding";

/** A fact about one file a response carried, kept only once the true store confirms it. */
interface Delivery {
  readonly at: LedgerTime;
  readonly device: DeviceId;
  readonly file: FileId;
  readonly path: VaultPath;
  readonly contentHash: ContentHash;
}

/** What the identity record needs from the ledger around it. */
export interface IdentityHost {
  sentOperation(operationId: OperationId): SentOperation | null;
  revision(revisionId: RevisionId): CommittedRevision | null;
  lineOf(file: FileId): readonly CommittedRevision[];
  staleMoveAnswered(
    device: DeviceId,
    file: FileId,
    from: VaultPath,
    to: VaultPath,
    before: LedgerTime,
  ): boolean;
  liveRevisionAt(path: VaultPath): CommittedRevision | null;
  ownerExplains(revision: CommittedRevision, at: LedgerTime): boolean;
  serverOriginExplains(revision: CommittedRevision, at: LedgerTime): boolean;
  diskFindingExplains(revision: CommittedRevision, at: LedgerTime): boolean;
  diskChangeContinues(revision: CommittedRevision, at: LedgerTime): FileId | null;
  /**
   * The user moved this file to `toPath` on this device before `before`. With `by`, the move
   * operation being judged, that user move is used (G9): it must not already be carried out, nor
   * a later move of the file, by another operation.
   * With `after`, only a move after that ledger time is used. With `file`, the server file the
   * operation names, a later move of another local file does not count (FR-030).
   */
  userMoved(
    device: DeviceId,
    logical: LogicalFileId,
    toPath: VaultPath,
    before: LedgerTime,
    by?: OperationId,
    after?: LedgerTime,
    file?: FileId,
  ): boolean;
  /** Decision AP: a move the device inherited in the queue its `device-clone` source had. */
  inheritedMoveOf(
    device: DeviceId,
    logical: LogicalFileId,
    toPath: VaultPath,
    by?: OperationId,
    file?: FileId,
  ): boolean;
  /**
   * With `behindCopy` null: an ask for the logical file's own server file, which the user's removal
   * of an adopted conflict copy is not. Otherwise: an ask a delete that follows a conflict copy may
   * use (owner decision G), which must pass `behindCopy`, given when the ask was recorded.
   */
  userAskedToDelete(
    device: DeviceId,
    logical: LogicalFileId,
    before: LedgerTime,
    behindCopy?: ((askAt: LedgerTime) => boolean) | null,
  ): boolean;
  /** Decision AP: a delete the device inherited in the queue its `device-clone` source had. */
  inheritedDeleteOf(device: DeviceId, logical: LogicalFileId, at: LedgerTime): boolean;
  /** FR-045, decision G: a delete of the file the device wrote back after one that follows a copy. */
  userDeletedWrittenBack(device: DeviceId, logical: LogicalFileId, before: LedgerTime): boolean;
  /** Decisions AP and G: the copied queue item that named this file, with the source and time. */
  inheritedCreateDeleteFrom(
    device: DeviceId,
    operationId: OperationId,
    sentAt: LedgerTime,
  ): { readonly source: DeviceId; readonly at: LedgerTime; readonly create: OperationId } | null;
  inheritedFileDeleteFrom(
    device: DeviceId,
    operationId: OperationId,
    file: FileId,
    sentAt: LedgerTime,
  ): { readonly source: DeviceId; readonly at: LedgerTime } | null;
  /** The version at the path the user's delete recorded at `at` emptied, when known. */
  deletedVersionAt(device: DeviceId, at: LedgerTime): VersionId | null;
  userDeletedBetween(
    device: DeviceId,
    logical: LogicalFileId,
    after: LedgerTime,
    before: LedgerTime,
  ): boolean;
  hashedInReconcile(
    device: DeviceId,
    path: VaultPath,
    after: LedgerTime,
  ): readonly {
    readonly at: LedgerTime;
    readonly began: LedgerTime;
    readonly contentHash: ContentHash | null;
  }[];
  movedOutTo(
    device: DeviceId,
    logical: LogicalFileId,
    path: VaultPath,
    before: LedgerTime,
  ): boolean;
  acknowledgedAt(device: DeviceId, file: FileId, path: VaultPath, before: LedgerTime): boolean;
  ownMoveStands(
    device: DeviceId,
    path: VaultPath,
    contentHash: ContentHash,
    version: VersionId,
    before: LedgerTime,
  ): { readonly at: LedgerTime; readonly from: VaultPath } | null;
  moveQueuedTo(
    device: DeviceId,
    logical: LogicalFileId,
    path: VaultPath,
    after: LedgerTime,
  ): boolean;
  deletedAfterRead(
    device: DeviceId,
    logical: LogicalFileId,
    path: VaultPath,
    version: VersionId,
    queuedAt: LedgerTime,
    before: LedgerTime,
  ): LedgerTime | null;
  userDeletedWhileDownBetween(
    device: DeviceId,
    logical: LogicalFileId,
    after: LedgerTime,
    before: LedgerTime,
  ): boolean;
  userDeleteLostToCrashBetween(
    device: DeviceId,
    logical: LogicalFileId,
    after: LedgerTime,
    before: LedgerTime,
  ): boolean;
  userDeletedUnderRuleBetween(
    device: DeviceId,
    logical: LogicalFileId,
    after: LedgerTime,
    before: LedgerTime,
  ): boolean;
  acknowledgedBefore(device: DeviceId, operationId: OperationId, before: LedgerTime): boolean;
  /** When this device's last cold-start reconcile before `before` began, or null. */
  lastReconcileStart(device: DeviceId, before: LedgerTime): LedgerTime | null;
  /** Whether a reconcile of this device that began after `after` was open between two times. */
  reconcileOpenDuring(
    device: DeviceId,
    after: LedgerTime,
    from: LedgerTime,
    until: LedgerTime,
  ): boolean;
  /** Whether this device was inside one cold-start reconcile from the first time to the second. */
  reconcileOpenThrough(device: DeviceId, first: LedgerTime, second: LedgerTime): boolean;
  /** When this device last durably took in the entry at this sequence before `before`, or null. */
  entryTakenInAt(device: DeviceId, seq: Seq, before: LedgerTime): LedgerTime | null;
  userDeletedAdoptedCopy(device: DeviceId, file: FileId, before: LedgerTime): boolean;
  queuedMergeProvenance(
    device: DeviceId,
    mergedHash: ContentHash,
    before: LedgerTime,
  ): VersionRef | null;
  nextDeleteAskAt(
    device: DeviceId,
    logical: LogicalFileId,
    before: LedgerTime,
    behindCopy?: ((askAt: LedgerTime) => boolean) | null,
  ): LedgerTime | null;
  unobservedRemovalAt(
    device: DeviceId,
    logical: LogicalFileId,
    path: VaultPath,
    after: LedgerTime,
  ): boolean;
  unobservedMoveOnto(
    device: DeviceId,
    logical: LogicalFileId,
    path: VaultPath,
    after: LedgerTime,
    before?: LedgerTime,
  ): boolean;
  /**
   * When the user moved this logical file from `path` on this device after `after` and before
   * `before`, while it was down and in a move it never took in; null when the user did not.
   */
  unobservedMoveFromAt(
    device: DeviceId,
    logical: LogicalFileId,
    path: VaultPath,
    after: LedgerTime,
    before: LedgerTime,
  ): LedgerTime | null;
  /**
   * The logical files the device durably reports missing at `path` now: bound there, the local
   * file gone with no delete event, no hold (FR-119, `GhostLedger.noteMissingItem`).
   */
  reportedMissingAt(device: DeviceId, path: VaultPath): readonly LogicalFileId[];
  /**
   * The logical files the device durably reports missing, with no hold, at another path than
   * `path`, where the journal entry that last gave the device their server file moved it to from
   * `path` (`GhostLedger.reportedMissingMovedFrom`).
   */
  reportedMissingMovedFrom(device: DeviceId, path: VaultPath): readonly LogicalFileId[];
  /**
   * When the harness last made this logical file's local file disappear from `path` on the
   * device with no vault event (a scripted disappearance), or null when it never did.
   */
  disappearedAt(device: DeviceId, logical: LogicalFileId, path: VaultPath): LedgerTime | null;
  /** The file's last unobserved move onto `path` only brought it back where the device knew it. */
  cameBackUnobserved(device: DeviceId, logical: LogicalFileId, path: VaultPath): boolean;
  /** The user's last move of this file onto `path` there is one the device took in. */
  lastMoveOntoTakenIn(device: DeviceId, logical: LogicalFileId, path: VaultPath): boolean;
  /**
   * After the user's last move of this file onto `path` on this device, and before the user's next
   * move or delete of it there, the device's own reconcile offer at `path`, carrying a version of
   * this file, was committed as this file's server file and acknowledged to the device.
   */
  offerBoundWhereMovedOnto(device: DeviceId, logical: LogicalFileId, path: VaultPath): boolean;
  /**
   * The leaving of `path` recorded at `at` on this device was made by a user move of `owner` that
   * decision AL followed to `member` (`GhostLedger.moveFollowedFrom`).
   */
  moveFollowedFrom(
    device: DeviceId,
    path: VaultPath,
    at: LedgerTime,
    owner: LogicalFileId,
    member: LogicalFileId,
  ): boolean;
  /**
   * Whether an offer this device sent at `path` was answered, to it, between `after` and `before`,
   * with a conflict copy of a server file other than `file`.
   */
  offerAnsweredCopyOfOtherAt(
    device: DeviceId,
    path: VaultPath,
    after: LedgerTime,
    before: LedgerTime,
    file: FileId,
  ): boolean;
  /**
   * After `after`, the device's own reconcile offer at `path`, sent after `after`, was
   * acknowledged to it as `committed`, bound to that operation, naming a live revision at `path`
   * of a server file other than `file` (`GhostLedger.offerCommittedAsOtherFileAt`).
   */
  offerCommittedAsOtherFileAt(
    device: DeviceId,
    path: VaultPath,
    after: LedgerTime,
    file: FileId,
  ): boolean;
  tornWriteAt(device: DeviceId, path: VaultPath, contentHash: ContentHash): boolean;
  /** The device crashed after `after` and had not restarted by `at`. */
  downSince(device: DeviceId, after: LedgerTime, at: LedgerTime): boolean;
  /** The device durably committed something between `after` and its first crash since. */
  committedSinceUntilCrash(device: DeviceId, after: LedgerTime): boolean;
  /** The last entry of `file` delivered to this device between these times is its delete. */
  deleteDeliveredLast(
    device: DeviceId,
    file: FileId,
    after: LedgerTime,
    before: LedgerTime,
  ): boolean;
  /** The explained edits and conflict copies sent before `before` with these bytes. */
  contentSentBefore(hash: ContentHash, before: LedgerTime): readonly SentOperation[];
  /** The device applied a move of the file to `path`, which the journal shows, after `after`. */
  appliedJournaledMove(device: DeviceId, file: FileId, path: VaultPath, after: LedgerTime): boolean;
  /** The device came to bind the file elsewhere than at `path`, or held it as its copy there. */
  boundElsewhere(
    device: DeviceId,
    logical: LogicalFileId,
    file: FileId,
    path: VaultPath,
    after: LedgerTime,
    before: LedgerTime,
  ): boolean;
  /** The harness made the file disappear there, and the device then reported it missing. */
  disappearedAndReported(
    device: DeviceId,
    logical: LogicalFileId,
    path: VaultPath,
    after: LedgerTime,
    before: LedgerTime,
  ): boolean;
  /** That move was never taken in, and the device reported the file missing there since. */
  movedOffUnseen(
    device: DeviceId,
    logical: LogicalFileId,
    path: VaultPath,
    leftAt: LedgerTime,
    before: LedgerTime,
  ): boolean;
  /** A reconcile began under a rule, since ended, covering where the user moved the file from. */
  excludedWhereMovedFrom(
    device: DeviceId,
    logical: LogicalFileId,
    path: VaultPath,
    window: { readonly start: LedgerTime; readonly finish: LedgerTime },
    before: LedgerTime,
  ): boolean;
  /** The device durably put a missing item of this file at another path than `path` since. */
  missingItemPutElsewhere(
    device: DeviceId,
    logical: LogicalFileId,
    path: VaultPath,
    after: LedgerTime,
  ): boolean;
  /**
   * The user moved `original` unseen to where `made` is, back from there as `into` before the device
   * looked there, and then on to `toPath`, a move no other operation carried out.
   */
  returnedThenMovedOn(
    sent: SentOperation,
    original: LogicalFileId,
    into: LogicalFileId,
    made: { readonly path: VaultPath; readonly at: LedgerTime },
    toPath: VaultPath,
  ): boolean;
  /** A finished reconcile bound the local file to this server file by its bytes, before it left. */
  boundByHashBeforeLeaving(
    device: DeviceId,
    left: { readonly at: LedgerTime; readonly path: VaultPath; readonly contentHash: ContentHash },
    file: FileId,
  ): boolean;
  /**
   * Where and when the user's rename under the device's own rule last took this file from a path the
   * device then reported it missing at, and the creates it durably queued since with its versions.
   */
  missingUnderOwnRule(
    device: DeviceId,
    logical: LogicalFileId,
  ): {
    readonly path: VaultPath;
    readonly leftAt: LedgerTime;
    readonly created: readonly VersionId[];
  } | null;
  /** The harness recorded a local move of this device onto `path` at this ledger time. */
  ownMoveOnto(device: DeviceId, path: VaultPath, at: LedgerTime): boolean;
  /** Seed 3636: that move carried these bytes. */
  ownMoveCarried(
    device: DeviceId,
    path: VaultPath,
    at: LedgerTime,
    contentHash: ContentHash,
  ): boolean;
  /** A response delivered the file's delete to the device and then an entry that revived it. */
  deliveredDeleteThenRevival(
    device: DeviceId,
    file: FileId,
    after: LedgerTime,
    before: LedgerTime,
  ): boolean;
  /** The user's own delete of this version there was recorded and the device never took it in. */
  userDeleteNeverTakenIn(device: DeviceId, path: VaultPath, version: VersionId): boolean;
  /** The harness started the device again after `after` and before `before`. */
  restartedBetween(device: DeviceId, after: LedgerTime, before: LedgerTime): boolean;
  /**
   * The user moved this file onto `path` on this device after `after` and before `before`, the
   * device never took that move in, and it had crashed after `after` and not restarted by then.
   */
  movedOntoWhileDown(
    device: DeviceId,
    logical: LogicalFileId,
    path: VaultPath,
    after: LedgerTime,
    before: LedgerTime,
  ): boolean;
  rolledBackWhole(file: FileId): boolean;
  /** The same, and the removed file was made by this operation's commit (seed 3127). */
  rolledBackWholeBy(file: FileId, operationId: OperationId): boolean;
  /**
   * Whether one cold-start reconcile of this device was open at both ledger times: it began before
   * the earlier one, and neither finished nor began again before the later one.
   */
  inOneReconcile(device: DeviceId, first: LedgerTime, second: LedgerTime): boolean;
  reconcileBefore(
    device: DeviceId,
    at: LedgerTime,
  ): { readonly start: LedgerTime; readonly finish: LedgerTime } | null;
  offeredInReconcile(
    device: DeviceId,
    logical: LogicalFileId,
    window: { readonly start: LedgerTime; readonly finish: LedgerTime },
  ): boolean;
  /** The reconcile offers of this logical file's bytes the device sent in that reconcile. */
  offersInReconcile(
    device: DeviceId,
    logical: LogicalFileId,
    window: { readonly start: LedgerTime; readonly finish: LedgerTime },
  ): readonly SentOperation[];
  unrecordedMoveInto(
    device: DeviceId,
    logical: LogicalFileId,
    path: VaultPath,
    window: { readonly start: LedgerTime; readonly finish: LedgerTime },
    before: LedgerTime,
  ): boolean;
  /**
   * Whether the user moved this file to `path` during that reconcile with no move of it queued
   * since, and in that reconcile, after the move, the device was answered a download of a revision
   * of `file` at the path the user moved it from and wrote that content there.
   */
  fetchedWhereMovedFrom(
    device: DeviceId,
    logical: LogicalFileId,
    file: FileId,
    path: VaultPath,
    window: { readonly start: LedgerTime; readonly finish: LedgerTime },
    before: LedgerTime,
  ): boolean;
  movedBackIntoSyncedSet(
    device: DeviceId,
    logical: LogicalFileId,
    toPath: VaultPath,
    before: LedgerTime,
  ): boolean;
  /**
   * Whether the user's own moves took this logical file on this device from `from` to `to` inside
   * the reconcile that was open when the device sent an offer at `offeredAt`, before that offer,
   * with that reconcile still the open one at `before`.
   */
  userMovedInOpenReconcile(
    device: DeviceId,
    logical: LogicalFileId,
    from: VaultPath,
    to: VaultPath,
    offeredAt: LedgerTime,
    before: LedgerTime,
  ): boolean;
  /**
   * Whether the user moved this logical file on this device from `from`, after `after` and before
   * `before`, in a move the device queued no move for: one made while the device was down, one made
   * in the reconcile open at `before`, or one out of the synced set, which the device takes as a
   * delete (FR-045).
   */
  userMovedQueuedWorkAway(
    device: DeviceId,
    logical: LogicalFileId,
    from: VaultPath,
    after: LedgerTime,
    before: LedgerTime,
  ): boolean;
  /** FR-119: whether the device took the local file of this missing file for a new file there. */
  recordedApartOverMissing(
    device: DeviceId,
    logical: LogicalFileId,
    path: VaultPath,
    before: LedgerTime,
  ): { readonly at: LedgerTime; readonly contentHash: ContentHash } | null;
  /** When the device durably queued this operation's content, or null when it did not. */
  copyQueuedAt(device: DeviceId, operationId: OperationId): LedgerTime | null;
  /** FR-068 with FR-119: whether a pulled move took this missing file's binding to `path`. */
  missingFollowedTo(
    device: DeviceId,
    logical: LogicalFileId,
    file: FileId,
    from: VaultPath,
    path: VaultPath,
    before: LedgerTime,
  ): boolean;
  /** Where the user saved these bytes under a rule of the device that stood ever since, or null. */
  savedUnderStandingRule(
    device: DeviceId,
    contentHash: ContentHash,
    before: LedgerTime,
  ): VaultPath | null;
  /**
   * The selective-sync rule of this device covering `path` that the harness ended last before
   * `before`, by the ledger times it began and ended, or null when none ended or one stood then.
   */
  exclusionLiftedBefore(
    device: DeviceId,
    path: VaultPath,
    before: LedgerTime,
  ): { readonly began: LedgerTime; readonly ended: LedgerTime } | null;
  /** When this device durably queued this operation as a create at this path, or null. */
  createQueuedAt(device: DeviceId, operationId: OperationId, path: VaultPath): LedgerTime | null;
  /** When this device durably queued this operation's content, as a create or an edit, or null. */
  workQueuedAt(device: DeviceId, operationId: OperationId): LedgerTime | null;
  /**
   * The device durably queued a create of this version at `path` after it had durably queued a
   * delete of the logical file (seed 3004).
   */
  createQueuedBehindDelete(
    device: DeviceId,
    deleted: LogicalFileId,
    version: VersionId,
    path: VaultPath,
  ): boolean;
  /**
   * Where the user's first move of this logical file from `path` on this device, after `after` and
   * before `before`, took it out of the synced set, or null when it did not (seed 5383).
   */
  userMovedOutTo(
    device: DeviceId,
    logical: LogicalFileId,
    path: VaultPath,
    after: LedgerTime,
    before: LedgerTime,
  ): VaultPath | null;
  /**
   * Where the user's own moves took this logical file on this device from `from`, after `after`
   * and before `before`, or null when none did or one was never taken in (decision AT).
   */
  userMovedAwayTo(
    device: DeviceId,
    logical: LogicalFileId,
    from: VaultPath,
    after: LedgerTime,
    before: LedgerTime,
  ): VaultPath | null;
  /**
   * Where the user's own moves of this logical file on this device, made after `after`, took it
   * from `from`, one move starting where the last ended. Null when no such move left `from`, when
   * one of them left the synced set, or when the device is already judged never to have taken one
   * in (owner decision F).
   */
  userMovedOnFrom(
    device: DeviceId,
    logical: LogicalFileId,
    from: VaultPath,
    after: LedgerTime,
  ): VaultPath | null;
  /**
   * The moves `userMovedOnFrom` follows were moves of the local file that is `member` from now on:
   * the ledger's record of them, and of the queue items the device recorded for them, names it.
   */
  userMovesContinueAs(
    device: DeviceId,
    logical: LogicalFileId,
    from: VaultPath,
    after: LedgerTime,
    member: LogicalFileId,
  ): void;
  /**
   * The versions of this device's creates acknowledged `already-present` as `file` before `before`,
   * the revision named holding exactly the queued bytes (Table K).
   */
  createsFoundPresent(device: DeviceId, file: FileId, before: LedgerTime): readonly VersionRef[];
  /**
   * Decision AS: the user's own delete of this logical file on this device at `path`, made after
   * `after` and before `before`, is a delete of the local file that is `member` from now on. True
   * when the ledger recorded exactly such a delete and the device is not already judged never to
   * have taken it in (owner decision F).
   */
  userDeleteContinuesAs(
    device: DeviceId,
    logical: LogicalFileId,
    path: VaultPath,
    after: LedgerTime,
    before: LedgerTime,
    member: LogicalFileId,
  ): boolean;
  /**
   * Decisions AL and AS together: after `after` and before `before` the user moved this logical
   * file's local file on from `path`, move by move, and then deleted it where the last move put it.
   * Where those moves took it, or null. The ledger keeps them until the device durably queues the
   * last of the moves for that local file (`continuationTakenIn`).
   */
  userMovedThenDeleted(
    device: DeviceId,
    logical: LogicalFileId,
    path: VaultPath,
    after: LedgerTime,
    before: LedgerTime,
    member: LogicalFileId,
  ): readonly VaultPath[] | null;
  /**
   * The same for the user's move of that local file out of the synced set from `path` (FR-045):
   * when the user made it, or null.
   */
  userMoveOutContinuesAs(
    device: DeviceId,
    logical: LogicalFileId,
    path: VaultPath,
    after: LedgerTime,
    before: LedgerTime,
    member: LogicalFileId,
  ): LedgerTime | null;
  copiesAcknowledged(
    device: DeviceId,
    file: FileId,
    before: LedgerTime | null,
  ): readonly VersionRef[];
  offeredCopiesAdopted(
    device: DeviceId,
    file: FileId,
    before: LedgerTime | null,
  ): readonly { readonly copied: VersionRef; readonly at: LedgerTime }[];
  editsAcknowledged(device: DeviceId, file: FileId): readonly VersionRef[];
  readsOf(
    device: DeviceId,
    contentHash: ContentHash,
  ): readonly {
    readonly at: LedgerTime;
    readonly path: VaultPath;
    readonly version: VersionRef | null;
  }[];
}

export class GhostIdentity {
  readonly #host: IdentityHost;
  #logicalCount = 0;
  #versionCount = 0;
  readonly #versions = new Map<VersionId, GhostVersion>();
  readonly #occupants = new Map<DeviceId, Map<VaultPath, VersionRef>>();
  readonly #paths = new Map<
    DeviceId,
    Map<LogicalFileId, { at: LedgerTime; path: VaultPath | null }[]>
  >();
  /** A logical file folded into another: same bytes, same path, confirmed by the true store. */
  readonly #absorbedInto = new Map<LogicalFileId, LogicalFileId>();
  readonly #fileOfLogical = new Map<LogicalFileId, FileId>();
  readonly #logicalOfFile = new Map<FileId, LogicalFileId>();
  readonly #copies = new Map<LogicalFileId, Set<LogicalFileId>>();
  readonly #copyFiles = new Set<FileId>();
  /** The one create accepted for the user's file moved away after each conflict copy (decision AT). */
  readonly #createdAfterCopy = new Map<FileId, OperationId>();
  readonly #seedOperations = new Set<OperationId>();
  readonly #explained = new Map<RevisionId, RevisionExplanation>();
  readonly #realized = new Map<VersionId, Set<RevisionId>>();
  /** When the true store first held a version as its file's current revision, on its device. */
  readonly #matchedCurrent = new Map<VersionId, LedgerTime>();
  /** Versions an operation on the wire carried. Those are discharged by an acknowledgement only. */
  readonly #pushed = new Set<VersionId>();
  /** The deliveries by device and path, by device and content, and by all three, in order. */
  readonly #deliveriesBy = new Map<string, Delivery[]>();
  readonly #queued = new Map<string, VersionRef>();
  /** Queue items whose frozen offer already made a second file after a move in a reconcile (G9). */
  readonly #offeredAfterMove = new Set<string>();
  readonly #judged = new Set<OperationId>();
  readonly #findings: InvariantFinding[] = [];

  constructor(host: IdentityHost) {
    this.#host = host;
  }

  /** Every identity violation seen so far, in the order it happened. */
  get findings(): readonly InvariantFinding[] {
    return this.#findings;
  }

  report(finding: InvariantFinding): void {
    this.#findings.push(finding);
  }

  // Identity of user files (G1).

  #freshLogical(): LogicalFileId {
    this.#logicalCount += 1;
    return `L${this.#logicalCount}` as LogicalFileId;
  }

  #freshVersion(
    logical: LogicalFileId,
    fields: Omit<GhostVersion, "logical" | "version">,
  ): VersionRef {
    this.#versionCount += 1;
    const version = `V${this.#versionCount}` as VersionId;
    this.#versions.set(version, Object.freeze({ ...fields, logical, version }));
    return { logical, version };
  }

  /** The logical file this one now counts as. A file folded into another counts as that other. */
  canonical(logical: LogicalFileId): LogicalFileId {
    let current = logical;
    for (;;) {
      const next = this.#absorbedInto.get(current);
      if (next === undefined) return current;
      current = next;
    }
  }

  version(version: VersionId): GhostVersion | null {
    return this.#versions.get(version) ?? null;
  }

  /**
   * Whether the device wrote a server file's bytes at this path (a delivered revision, origin
   * `applied`) after `after` and before `before`.
   */
  appliedAt(device: DeviceId, path: VaultPath, after: LedgerTime, before: LedgerTime): boolean {
    for (const version of this.#versions.values()) {
      if (
        version.device === device &&
        version.path === path &&
        version.origin === "applied" &&
        version.at > after &&
        version.at < before
      ) {
        return true;
      }
    }
    return false;
  }

  /** Whether the device ever held a file with these bytes, written or saved. */
  heldContent(device: DeviceId, contentHash: ContentHash): boolean {
    for (const version of this.#versions.values()) {
      if (version.device === device && version.contentHash === contentHash) return true;
    }
    return false;
  }

  /** What is at a path on a device now, or null when nothing the harness knows of is there. */
  occupant(device: DeviceId, path: VaultPath): VersionRef | null {
    const ref = this.#occupants.get(device)?.get(path);
    if (ref === undefined) return null;
    return { logical: this.canonical(ref.logical), version: ref.version };
  }

  /**
   * Each stay of a local file at a path on a device: since when a file has stood there, how it came
   * to stand there, and when it left (null while it stands). The user put it there (a save at an
   * empty path, a seeded file, the user's own move), a move the server's journal shows and a
   * response delivered to this device brought it (`pulled`), or a machine did with nothing more
   * behind it: a write, or a move no delivered journal move explains. A save over the file standing
   * there continues its stay; a machine's write there starts a new one.
   */
  readonly #stays = new Map<string, Stay[]>();

  #startStay(device: DeviceId, path: VaultPath, at: LedgerTime, by: Stay["by"]): void {
    this.#endStay(device, path, at);
    const key = vacatedKey(device, path);
    const stays = this.#stays.get(key) ?? [];
    stays.push({ since: at, by, until: null });
    this.#stays.set(key, stays);
  }

  #endStay(device: DeviceId, path: VaultPath, at: LedgerTime): void {
    const stays = this.#stays.get(vacatedKey(device, path));
    const last = stays?.at(-1);
    if (stays === undefined || last === undefined || last.until !== null) return;
    stays[stays.length - 1] = { ...last, until: at };
  }

  /** The stay at this path on this device that began at exactly this ledger time, or null. */
  stayFrom(
    device: DeviceId,
    path: VaultPath,
    since: LedgerTime,
  ): { readonly until: LedgerTime | null } | null {
    const stays = this.#stays.get(vacatedKey(device, path)) ?? [];
    return stays.find((stay) => stay.since === since) ?? null;
  }

  /** Whether one stay at this path on this device spans the two ledger times. */
  stoodThrough(device: DeviceId, path: VaultPath, since: LedgerTime, until: LedgerTime): boolean {
    const stays = this.#stays.get(vacatedKey(device, path)) ?? [];
    return stays.some((s) => s.since <= since && (s.until === null || s.until >= until));
  }

  /** The stay of the local file that stood at this path on this device at a ledger time. */
  #stayAt(device: DeviceId, path: VaultPath, at: LedgerTime): Stay | null {
    const stays = this.#stays.get(vacatedKey(device, path)) ?? [];
    return stays.findLast((s) => s.since <= at && (s.until === null || s.until > at)) ?? null;
  }

  #place(
    device: DeviceId,
    path: VaultPath,
    ref: VersionRef,
    at: LedgerTime,
    keepsPath = false,
  ): void {
    const occupants = this.#occupants.get(device) ?? new Map<VaultPath, VersionRef>();
    occupants.set(path, ref);
    this.#occupants.set(device, occupants);
    this.#vacated.delete(vacatedKey(device, path));
    this.#machineTaken.delete(vacatedKey(device, path));
    if (!keepsPath) this.#notePath(device, ref.logical, path, at);
  }

  /**
   * FR-030 (seed 428 at 78 actions): once this device's conflict copy of a version of a logical
   * file was acknowledged as a copy file, the device's local file at the copy's path is that copy,
   * while the ledger keeps it under the logical file (`adoptedCopy`). The device then fetches the
   * logical file's own server file, so the logical file stands at two paths on the device: its
   * own file, and the adopted copy. A save in the adopted copy is the copy file's work
   * (`#carriesToCopy`), and it does not say where the logical file's own file is: that stays where
   * the ledger has it.
   *
   * Only when the file saved over is the adopted copy: a version this device's acknowledged
   * conflict copy carried as a copy file of this logical file, or a save that replaced it in turn,
   * standing where the device's own move put it, with no move of the user's since; and the ledger has the logical file at another path on this device, with a file of that
   * logical file standing there now. With no such file elsewhere the adopted copy is the only place
   * the logical file is, and a save in any other file moves the path as before.
   */
  #savedInAdoptedCopy(
    device: DeviceId,
    path: VaultPath,
    prior: VersionRef,
    at: LedgerTime,
  ): boolean {
    const logical = this.canonical(prior.logical);
    const own = this.pathOf(logical, device);
    if (own === null || own === path || this.occupant(device, own)?.logical !== logical) {
      return false;
    }
    if (this.#stayAt(device, path, at)?.by !== "machine") return false;
    return this.#copyFilesOf(logical).some((copy) =>
      this.adoptedVersionOf(device, copy, prior.version, at),
    );
  }

  #notePath(
    device: DeviceId,
    logical: LogicalFileId,
    path: VaultPath | null,
    at: LedgerTime,
  ): void {
    const byLogical = this.#paths.get(device) ?? new Map();
    const key = this.canonical(logical);
    const history = byLogical.get(key) ?? [];
    history.push({ at, path });
    byLogical.set(key, history);
    this.#paths.set(device, byLogical);
  }

  /** Where this logical file is on this device at a ledger time, following recorded moves. */
  pathOf(
    logical: LogicalFileId,
    device: DeviceId,
    until = Number.POSITIVE_INFINITY,
  ): VaultPath | null {
    const history = this.#paths.get(device)?.get(this.canonical(logical)) ?? [];
    let path: VaultPath | null = null;
    for (const entry of history) {
      if (entry.at > until) break;
      path = entry.path;
    }
    return path;
  }

  /**
   * The user saved at a path. A save over an existing file is a new version of that file, whatever
   * its bytes. A save at an empty path is a new logical file, even when the path was used before.
   */
  userSaved(
    device: DeviceId,
    path: VaultPath,
    contentHash: ContentHash,
    at: LedgerTime,
  ): VersionRef {
    const prior = this.occupant(device, path);
    const vacated = prior === null ? this.#continuesVacated(device, path) : null;
    // Owner decision AA: content put where the device reports the file that left missing is a new
    // file, until the device itself takes it for that file returning (`foldReturned`).
    const overMissing = prior === null ? this.#missingLeft(device, path, vacated) : null;
    const left = overMissing === null ? vacated : null;
    const continued = left?.logical ?? null;
    const logical = prior?.logical ?? continued ?? this.#freshLogical();
    const ref = this.#freshVersion(logical, {
      device,
      at,
      path,
      contentHash,
      origin: "save",
      replaces: prior?.version ?? null,
    });
    if (prior === null) this.#noteStarted(ref.version, device, path, left);
    if (left === null && overMissing === null && prior === null) {
      this.#noteStartedWhereMovedFrom(ref.version, device, path);
    }
    if (prior === null) this.#startStay(device, path, at, "user");
    if (overMissing !== null) this.#noteStartedOverMissing(ref, overMissing);
    const inCopy = prior !== null && this.#savedInAdoptedCopy(device, path, prior, at);
    this.#place(device, path, ref, at, inCopy);
    this.#noteHeldByServer(device, path, at);
    return ref;
  }

  /**
   * A starting file the harness put in place. Seeding is a harness event, so its path counts. A
   * cloned store's binding holding the bytes (`clonedFile`) names the file before the live revision.
   * Decision AW: `inherited` is the version the `device-clone` source held at this path, with these
   * bytes, when the harness copied its vault. The copy is that version of the source's file, so the
   * new version is linked to it (`inheritedFrom`) and owes the same duty. Which server file the
   * clone's local file belongs to is still decided as for any seeded file (G3): the new server file
   * a clone's own offer starts is its own, never a second server file of the source's (seed 486).
   */
  seeded(
    device: DeviceId,
    path: VaultPath,
    contentHash: ContentHash,
    at: LedgerTime,
    clonedFile: FileId | null = null,
    inherited: VersionRef | null = null,
  ): VersionRef {
    const live = this.#host.liveRevisionAt(path);
    const linked =
      (clonedFile === null ? null : this.linkOf(clonedFile)) ??
      (live === null ? null : this.linkOf(live.file));
    const logical =
      linked ?? this.#unlinkedSeedAt(path, contentHash)?.logical ?? this.#freshLogical();
    const ref = this.#freshVersion(logical, {
      device,
      at,
      path,
      contentHash,
      origin: "seed",
      replaces: null,
    });
    if (inherited !== null) {
      this.#inherited.set(ref.version, inherited.version);
      const copies = this.#inheritedBy.get(inherited.version) ?? [];
      this.#inheritedBy.set(inherited.version, [...copies, ref.version]);
    }
    this.#place(device, path, ref, at);
    this.#startStay(device, path, at, "user");
    return ref;
  }

  /** Decision AW: each version a `device-clone` target's vault started with, to its source's. */
  readonly #inherited = new Map<VersionId, VersionId>();
  /** The same links from the source's version to the clones' copies of it. */
  readonly #inheritedBy = new Map<VersionId, readonly VersionId[]>();

  /** Decision AW: the versions `device-clone` targets started with as copies of this version. */
  inheritedCopiesOf(version: VersionId): readonly VersionId[] {
    return this.#inheritedBy.get(version) ?? [];
  }

  /**
   * Decision AW: the version of the `device-clone` source this version is a copy of, when the
   * harness put it in the clone's vault as the copy of the source's file with the same bytes.
   */
  inheritedFrom(version: VersionId): VersionId | null {
    return this.#inherited.get(version) ?? null;
  }

  /**
   * Decision AW (seed 516): whether two logical files carry one duty: they are the same, or a
   * version of one is the `device-clone` copy of a version of the other, so the two share a duty
   * root though decision AW keeps them separate logical files. Equal bytes alone link nothing.
   */
  cloneLinked(a: LogicalFileId, b: LogicalFileId): boolean {
    const one = this.canonical(a);
    const other = this.canonical(b);
    if (one === other) return true;
    for (const [copy, source] of this.#inherited) {
      const from = this.version(source);
      const to = this.version(copy);
      if (from === null || to === null) continue;
      const pair = [this.canonical(from.logical), this.canonical(to.logical)];
      if (pair.includes(one) && pair.includes(other)) return true;
    }
    return false;
  }

  /** What is at each path on a device now. */
  occupantsOf(device: DeviceId): { readonly path: VaultPath; readonly ref: VersionRef }[] {
    return [...(this.#occupants.get(device) ?? [])].map(([path, ref]) => ({
      path,
      ref: { logical: this.canonical(ref.logical), version: ref.version },
    }));
  }

  #unlinkedSeedAt(path: VaultPath, contentHash: ContentHash): VersionRef | null {
    for (const occupants of this.#occupants.values()) {
      const ref = occupants.get(path);
      if (ref === undefined) continue;
      const version = this.version(ref.version);
      if (
        version?.origin === "seed" &&
        version.contentHash === contentHash &&
        this.fileOf(ref.logical) === null
      ) {
        return { logical: this.canonical(ref.logical), version: ref.version };
      }
    }
    return null;
  }

  /**
   * The file left this path for that one. The bytes are at the new path either way, but only the
   * user's rename or a journaled move delivered to this device says where the file now belongs. A
   * machine's own move does not, so `machineFrom` names where a machine's move really started.
   */
  moved(
    device: DeviceId,
    from: VaultPath,
    to: VaultPath,
    at: LedgerTime,
    machineFrom: VaultPath | null = null,
  ): VersionRef | null {
    const occupants = this.#occupants.get(device);
    const ref = occupants?.get(from);
    if (occupants === undefined || ref === undefined) return null;
    if (machineFrom === null) this.#vacateEvicted(device, to, at);
    occupants.delete(from);
    occupants.set(to, ref);
    this.#vacate(device, from, ref, at);
    this.#noteArrival(device, to, ref, at);
    this.#vacated.delete(vacatedKey(device, to));
    this.#machineTaken.delete(vacatedKey(device, to));
    const logical = this.canonical(ref.logical);
    const journaled =
      machineFrom !== null &&
      (this.#journalMoved(device, logical, machineFrom, to) ||
        this.#followedStaleMove(device, logical, machineFrom, to, at));
    if (machineFrom === null || journaled) this.#notePath(device, ref.logical, to, at);
    this.#endStay(device, from, at);
    this.#startStay(
      device,
      to,
      at,
      machineFrom === null ? "user" : journaled ? "pulled" : "machine",
    );
    return { logical, version: ref.version };
  }

  /**
   * SP-096, FR-041, Table O `move-stale` (seed 246 at 172 actions): the device's own move of the
   * user's file from the path the user moved it to, to the path the server has the file at, after
   * the server refused the user's move as stale. The server never had the file at `from`, so
   * `#journalMoved` does not see it, yet the journal's move and the answer are what moved it.
   * When `to` is in a folder the device excludes, the file leaves the synced set there (decision
   * H) and nothing is written, so without this the ledger kept the file at `from` and refused the
   * create the device sends once the folder is included again (decision I, data-model 3.5).
   *
   * Only when all hold: the ledger has this logical file at `from` on this device; it has a
   * server file; the last move this device sent for that server file names `from`; the true
   * server answered that operation `move-stale` naming `to`, before this move; a response
   * delivered `to` to this device for that server file; and the true store has it live at `to`.
   * A machine's move with no such answer behind it stays the machine's.
   */
  #followedStaleMove(
    device: DeviceId,
    logical: LogicalFileId,
    from: VaultPath,
    to: VaultPath,
    at: LedgerTime,
  ): boolean {
    if (this.pathOf(logical, device) !== from) return false;
    const file = this.fileOf(logical);
    if (file === null) return false;
    if (!this.#host.staleMoveAnswered(device, file, from, to, at)) return false;
    if (!this.#deliveriesOf("path", device, to).some((d) => d.file === file && d.at < at)) {
      return false;
    }
    const last = this.#host.lineOf(file).at(-1);
    return last !== undefined && last.state === "live" && last.path === to;
  }

  /**
   * FR-119 (seeds 152, 382, 418, 732): the user moves a file onto `path` where the ledger still
   * records another file, though the harness made that file's local copy disappear there with no
   * vault event (a scripted disappearance) and nothing was written there since. That file left the
   * path then, unseen by the device, so it is recorded as what left the path last, and the file
   * moved in is judged as one moved onto the path of a file that left (`foldMovedOntoVacated`,
   * `foldUnsyncedMovedOntoVacated`). Not while the device durably reports that file missing at
   * the path: then it is the missing file's return that is judged (`foldReturned`, decision AA).
   */
  #vacateEvicted(device: DeviceId, path: VaultPath, at: LedgerTime): void {
    const held = this.#occupants.get(device)?.get(path);
    const version = held === undefined ? null : this.version(held.version);
    if (held === undefined || version === null) return;
    const logical = this.canonical(held.logical);
    const gone = this.#host.disappearedAt(device, logical, path);
    if (gone === null || gone < version.at) return;
    if (this.#host.reportedMissingAt(device, path).some((l) => this.canonical(l) === logical)) {
      return;
    }
    this.#occupants.get(device)?.delete(path);
    this.#vacate(device, path, held, gone);
    this.#endStay(device, path, at);
    this.#evicted.set(held.version, gone);
    if (this.pathOf(logical, device) === path) this.#notePath(device, logical, null, at);
  }

  /** The version each scripted disappearance took from its path (`#vacateEvicted`), and when. */
  readonly #evicted = new Map<VersionId, LedgerTime>();

  /**
   * Whether the file of this vacancy left `path` without the device knowing: by a user delete or
   * move the device never took in, or by a scripted disappearance (`#vacateEvicted`).
   */
  #leftUnseen(device: DeviceId, logical: LogicalFileId, path: VaultPath, left: Vacancy): boolean {
    if (this.#evicted.get(left.version) === left.at) return true;
    return this.#host.unobservedRemovalAt(device, logical, path, left.at);
  }

  /** The file left the vault, by the user's delete or a machine's removal. */
  removed(device: DeviceId, path: VaultPath, at: LedgerTime): VersionRef | null {
    const occupants = this.#occupants.get(device);
    const ref = occupants?.get(path);
    if (occupants === undefined || ref === undefined) return null;
    occupants.delete(path);
    this.#vacate(device, path, ref, at);
    this.#notePath(device, ref.logical, null, at);
    this.#endStay(device, path, at);
    return { logical: this.canonical(ref.logical), version: ref.version };
  }

  /**
   * A machine wrote bytes to a path. They belong to a server file only when a response the true
   * store confirms delivered exactly these bytes for this path. Otherwise they are the machine's.
   */
  locallyWritten(
    device: DeviceId,
    path: VaultPath,
    contentHash: ContentHash,
    at: LedgerTime,
  ): VersionRef {
    const prior = this.occupant(device, path);
    const delivered = this.#lastDelivery(device, path, contentHash, at);
    const linked =
      delivered === undefined
        ? this.#deliveredToLocalPath(device, prior, contentHash, at)
        : this.linkOf(delivered.file);
    const logical = linked ?? prior?.logical ?? this.#freshLogical();
    const ref = this.#freshVersion(logical, {
      device,
      at,
      path,
      contentHash,
      origin: linked === null ? "machine" : "applied",
      replaces: prior?.version ?? null,
    });
    this.#place(device, path, ref, at);
    this.#startStay(device, path, at, "machine");
    return ref;
  }

  /**
   * FR-130 (seed 466): the device writes a delivered revision at the file's local path, which may
   * differ from the path the server journals while a move of it is queued. Bytes delivered for the
   * very file the device holds at the written path are that file's applied content. Null otherwise.
   */
  #deliveredToLocalPath(
    device: DeviceId,
    prior: VersionRef | null,
    contentHash: ContentHash,
    at: LedgerTime,
  ): LogicalFileId | null {
    if (prior === null) return null;
    const held = this.canonical(prior.logical);
    const delivered = this.#deliveriesOf("content", device, contentHash).some(
      (d) => d.at < at && this.linkOf(d.file) === held,
    );
    return delivered ? held : null;
  }

  /**
   * FR-125: a pulled write of `intended` bytes tore and left the prefix `prefix` at a path where
   * this device held no file, so `locallyWritten` gave the prefix a new logical file of its own.
   * The prefix belongs to the file being written, as it does for a file the device held, when the
   * vault double recorded it as torn there and a response the true store confirms delivered
   * `intended` for this path to this device. Any other machine bytes stay the machine's (G4).
   */
  tornWriteOf(
    device: DeviceId,
    path: VaultPath,
    prefix: ContentHash,
    intended: ContentHash,
    at: LedgerTime,
  ): VersionRef | null {
    const held = this.occupant(device, path);
    if (held === null || !this.#host.tornWriteAt(device, path, prefix)) return null;
    const was = this.version(held.version);
    if (was === null || was.origin !== "machine" || was.contentHash !== prefix) return null;
    if (was.replaces !== null || this.fileOf(held.logical) !== null) return null;
    const delivered = this.#lastDelivery(device, path, intended, at);
    const linked = delivered === undefined ? null : this.linkOf(delivered.file);
    if (linked === null || linked === held.logical) return null;
    const ref = this.#freshVersion(linked, {
      device,
      at,
      path,
      contentHash: prefix,
      origin: "machine",
      replaces: null,
    });
    this.#notePath(device, held.logical, null, at);
    this.#place(device, path, ref, at);
    return ref;
  }

  // User deletes and moves a device never took in (owner decision F of 2026-11-22).

  /** What last left each path on each device, its bytes and when, until something is placed there. */
  readonly #vacated = new Map<string, Vacancy>();
  /**
   * The first version of a file the user started at a path an unobserved delete or move emptied,
   * which continues the file that left (`#continuesVacated`, `foldIntoVacated`), with the bytes the
   * device last saw at that path and when they left.
   */
  readonly #continued = new Map<VersionId, Vacancy>();
  /** The first version of each other file a user save started at an empty path: what left it. */
  readonly #startedAfter = new Map<VersionId, Vacancy>();

  #vacate(device: DeviceId, path: VaultPath, ref: VersionRef, at: LedgerTime): void {
    const contentHash = this.version(ref.version)?.contentHash;
    if (contentHash === undefined) return;
    const logical = this.canonical(ref.logical);
    this.#machineTaken.delete(vacatedKey(device, path));
    this.#vacated.set(vacatedKey(device, path), {
      logical,
      at,
      contentHash,
      version: ref.version,
    });
    this.#vacatedBy.set(
      `${vacatedKey(device, path)}\u0000${logical}`,
      this.#vacated.get(vacatedKey(device, path)) as Vacancy,
    );
  }

  /**
   * What each file a machine itself put at a path covers: what had left that path last before, the
   * version the machine put there, and the last user move onto the path known then.
   */
  readonly #machineCovers = new Map<
    string,
    { readonly vacancy: Vacancy; readonly version: VersionId; readonly arrival: unknown }
  >();

  /**
   * Owner decisions F and X (seeds 521, 870, 904). A device holds a queued create whose file left
   * its path by a user delete or move; the path is free, so the device puts a server file there,
   * and later takes it away again (a pulled move or delete). A file the device itself put at a path
   * and itself took away changes nothing of what the user left there: a vault event at the path
   * still means, for the device, that the create's file is back, as when no file had passed
   * through. So the path is again vacated by what left it before the machine's file came.
   *
   * `coverBefore` is asked before the machine's write, move or removal touches `path`: it returns
   * what the path's next occupant will cover (the vacancy of a file with no server file, at an
   * empty path) or what the machine's file standing there covers. That cover holds only while the
   * very version the machine put there is still there and no user move has brought a file onto the
   * path since: a user save over it or a user move makes the file at the path the user's business.
   */
  coverBefore(device: DeviceId, path: VaultPath): Vacancy | null {
    const key = vacatedKey(device, path);
    const held = this.#occupants.get(device)?.get(path);
    if (held === undefined) {
      const vacated = this.#vacated.get(key);
      if (vacated === undefined || this.fileOf(vacated.logical) !== null) return null;
      return vacated;
    }
    const cover = this.#machineCovers.get(key);
    if (cover === undefined || cover.version !== held.version) return null;
    return cover.arrival === this.#arrivals.get(key) ? cover.vacancy : null;
  }

  /** A machine put a file at `path`; `covered` is what `coverBefore` returned before it did. */
  machinePlaced(device: DeviceId, path: VaultPath, covered: Vacancy | null): void {
    const key = vacatedKey(device, path);
    const held = this.#occupants.get(device)?.get(path);
    if (covered === null || held === undefined) {
      this.#machineCovers.delete(key);
      return;
    }
    const arrival = this.#arrivals.get(key);
    this.#machineCovers.set(key, { vacancy: covered, version: held.version, arrival });
  }

  /**
   * A machine took the file at `path` away; `covered` is what `coverBefore` returned before.
   * `taken` is the version the machine removed, or moved away, and when (`GhostLedger`).
   */
  machineTook(
    device: DeviceId,
    path: VaultPath,
    covered: Vacancy | null,
    taken: (VersionRef & { readonly at: LedgerTime }) | null = null,
  ): void {
    const key = vacatedKey(device, path);
    this.#machineCovers.delete(key);
    this.#machineTaken.delete(key);
    if (covered === null || this.#occupants.get(device)?.has(path) === true) return;
    this.#vacated.set(key, covered);
    const contentHash = taken === null ? undefined : this.version(taken.version)?.contentHash;
    if (taken === null || contentHash === undefined) return;
    this.#machineTaken.set(key, {
      logical: this.canonical(taken.logical),
      at: taken.at,
      contentHash,
      version: taken.version,
    });
  }

  /**
   * Decision AU with decisions F and X (seed 1802): the file a machine's removal, or its own move
   * (seed 4319), took from each path when that gave the path back the vacancy of an earlier file (`machineTook`), so
   * the path is vacated by that earlier file and not by the removed one. It holds until something
   * is placed at the path or leaves it again.
   */
  readonly #machineTaken = new Map<string, Vacancy>();
  /** The first version of a file a user save started at such a path: what the machine took. */
  readonly #startedAfterTaken = new Map<VersionId, Vacancy>();

  /**
   * The file that left this path on this device by a user delete or move the device never took in,
   * when that was the last thing to leave the path and the file is nowhere on the device now.
   */
  #vacatedUnobserved(device: DeviceId, path: VaultPath): Vacancy | null {
    return this.#vacatedUnobservedFrom(device, path, this.#vacated.get(vacatedKey(device, path)));
  }

  /**
   * `#vacatedUnobserved` counted back from `last`, a leaving of `path` that need not be the latest:
   * the file the device still binds the path to, past every file that only passed through the
   * path unseen (seed 555) or whose whole life there fell while the device was not looking (seed
   * 25). Null when the device knows of no such file. `beforeArrival` is set when `last` is what a
   * file moved onto the path found there (seed 975): the path's latest arrival is then that file's
   * own, so a file that passed through before it is judged by its own arrival.
   */
  #vacatedUnobservedFrom(
    device: DeviceId,
    path: VaultPath,
    last: Vacancy | undefined,
    beforeArrival = false,
  ): Vacancy | null {
    let vacated = last;
    for (;;) {
      const found = this.#leftUnobserved(device, path, vacated);
      const before =
        found === null
          ? this.#passedThroughUnseen(device, path, vacated, beforeArrival)
          : this.#unseenLifeBefore(device, path, found);
      if (before === undefined || vacated === undefined || before.at >= vacated.at) return found;
      vacated = before;
    }
  }

  /**
   * Owner decision F (seed 555): the file that left `path` last had reached it only by a user move
   * the device never took in, and left it by a user delete or move the device never took in, and
   * no read on the device returned its bytes at that path. The device never knew it there, so for
   * the device the path still holds what left it before that file arrived, wherever that file is
   * now (seed 935: moved back where the device last saw it). Undefined otherwise.
   */
  #passedThroughUnseen(
    device: DeviceId,
    path: VaultPath,
    vacated: Vacancy | undefined,
    ownArrival = false,
  ): Vacancy | undefined {
    if (vacated === undefined) return undefined;
    const logical = this.canonical(vacated.logical);
    if (this.pathOf(logical, device) === path) return undefined;
    if (!this.#host.unobservedRemovalAt(device, logical, path, vacated.at)) return undefined;
    if (!this.#reachedUnobserved(device, logical, path)) return undefined;
    const arrival = ownArrival
      ? this.#arrivalsOf.get(`${vacatedKey(device, path)}\u0000${logical}`)
      : this.#arrivals.get(vacatedKey(device, path));
    if (arrival === undefined || arrival.left === null) return undefined;
    if (this.canonical(arrival.logical) !== logical || arrival.at > vacated.at) return undefined;
    for (const version of this.#versions.values()) {
      if (this.canonical(version.logical) !== logical) continue;
      const read = this.#host
        .readsOf(device, version.contentHash)
        .some((r) => r.path === path && r.at > (arrival.first?.at ?? arrival.at));
      if (read) return undefined;
    }
    return arrival.left;
  }

  /**
   * Owner decision F (seed 25): the file that left `path` unobserved was started there by a user
   * save after another file left it, and the device never knew it: no read on the device returned
   * any of its versions and it has no server file. Its whole life fell while the device was not
   * looking, so for the device the path still holds the file that left before it, which is then
   * what a later save there continues. Undefined otherwise.
   */
  #unseenLifeBefore(device: DeviceId, path: VaultPath, left: Vacancy): Vacancy | undefined {
    const logical = this.canonical(left.logical);
    if (this.fileOf(logical) !== null) return undefined;
    let root = this.version(left.version);
    while (root !== null && root.replaces !== null) root = this.version(root.replaces);
    if (root === null || root.origin !== "save" || root.device !== device || root.path !== path) {
      return undefined;
    }
    const before = this.#startedAfter.get(root.version);
    if (before === undefined || this.canonical(before.logical) === logical) return undefined;
    for (const version of this.#versions.values()) {
      if (version.device !== device || this.canonical(version.logical) !== logical) continue;
      const read = this.#host
        .readsOf(device, version.contentHash)
        .some((r) => r.version !== null && this.canonical(r.version.logical) === logical);
      if (read) return undefined;
    }
    return before;
  }

  #leftUnobserved(device: DeviceId, path: VaultPath, vacated: Vacancy | undefined): Vacancy | null {
    if (vacated === undefined || this.pathOf(vacated.logical, device) !== null) return null;
    const logical = this.canonical(vacated.logical);
    if (!this.#leftUnseen(device, logical, path, vacated)) return null;
    if (this.#reachedUnobserved(device, logical, path)) return null;
    if (this.#endedByDelete(device, logical, vacated.at)) return null;
    return { ...vacated, logical };
  }

  /**
   * Decision AD with F (user-choices seed 530): after the file left its path unobserved, at `left`, the
   * device durably took in a delete of its server file (INV-6's record) and no later entry of that file.
   * The delete ended the device's binding, so a file it finds at the path is a new file, as after a
   * rebuilt store. A delete taken in before the file left, or followed by a revival or restore the
   * device took in too, ends nothing here.
   */
  #endedByDelete(device: DeviceId, logical: LogicalFileId, left: LedgerTime): boolean {
    const file = this.fileOf(logical);
    if (file === null) return false;
    const taken = (seq: Seq) =>
      this.#host.entryTakenInAt(device, seq, Number.POSITIVE_INFINITY as LedgerTime);
    const last = this.#host.lineOf(file).findLast((r) => taken(r.seq) !== null);
    return last?.state === "deleted" && (taken(last.seq) ?? left) > left;
  }

  /**
   * The file reached this path only by a user move the device never took in, so the device never
   * bound the path to it: a file the user starts there after the file leaves is, to the device, a
   * new local file at a path it knows nothing of, and its create starts a new server file (FR-045).
   */
  #reachedUnobserved(device: DeviceId, logical: LogicalFileId, path: VaultPath): boolean {
    if (!this.#host.unobservedMoveOnto(device, logical, path, 0)) return false;
    // It reached the path again since by a move the device took in (seed 2955): it bound it there.
    if (this.#host.lastMoveOntoTakenIn(device, logical, path)) return false;
    // A file moved away and back, all unobserved, is for the device still where it was (seed 255).
    if (this.#host.cameBackUnobserved(device, logical, path)) return false;
    // The device never took the move in, but its own reconcile then found the file at the path,
    // offered it there and was told the offer is the file's server file: it binds the path to it
    // (seed 411 at 186 actions).
    return !this.#host.offerBoundWhereMovedOnto(device, logical, path);
  }

  /**
   * A save at an empty path continues, instead of a new file, the file a user delete or move the
   * device never took in took away from that path. The device still binds the path to that file's
   * server file and cannot tell the new file from an edit of it (FR-045, FR-119).
   */
  #continuesVacated(device: DeviceId, path: VaultPath): Vacancy | null {
    const left = this.#vacatedUnobserved(device, path);
    if (left === null || this.#rebuiltStoreBindsElsewhere(device, left, path)) return null;
    if (this.#offerRebound(device, left, path)) return null;
    if (this.#deliveryRebound(device, left, path)) return null;
    return left;
  }

  /**
   * Owner decision F with FR-049 (seed 5472): after the file left `path` unobserved, a response
   * told this device where the file's server file is, at another path, and the ledger then had the
   * logical file at that path on this device: the device applied it there, so it binds the file
   * there and no longer at `path`. A file the user then starts at `path` is a new file, which the
   * device sends as a create, as after a rebuilt store (`#rebuiltStoreBindsElsewhere`). Told from
   * the harness's own records alone: the deliveries the true store confirms and where the ledger
   * had the file. A delivery from before the file left, one at `path` itself or after which the
   * last delivery names `path` again, and a delivery the device never applied leave the save
   * continuing the file that left.
   */
  #deliveryRebound(device: DeviceId, left: Vacancy, path: VaultPath): boolean {
    const file = this.fileOf(left.logical);
    if (file === null) return false;
    const since = this.#deliveriesTo(device).filter((d) => d.file === file && d.at > left.at);
    if (since.length === 0) return false;
    const last = since.reduce((a, b) => (b.at > a.at ? b : a));
    if (last.path === path) return false;
    const history = this.#paths.get(device)?.get(this.canonical(left.logical)) ?? [];
    return since.some(
      (d) => d.path !== path && history.some((entry) => entry.path === d.path && entry.at >= d.at),
    );
  }

  /**
   * FR-071 (seed 818): after the file left `path` unobserved, the device's own reconcile offer at
   * `path` was committed as another server file there and the device was told so. A new file
   * committed at a path ends the binding the device had there, so it binds `path` to that new
   * server file, no longer to the file that left, and a file the user then starts there is not
   * that file's edit. An offer sent before the file left, an offer at another path, one that
   * ended as a conflict copy or was never acknowledged, and one committed as the left file's own
   * server file end nothing.
   */
  #offerRebound(device: DeviceId, left: Vacancy, path: VaultPath): boolean {
    const file = this.fileOf(left.logical);
    if (file === null) return false;
    return this.#host.offerCommittedAsOtherFileAt(device, path, left.at, file);
  }

  /** When each device's store was last destroyed. */
  readonly #storeDestroyedAt = new Map<DeviceId, LedgerTime>();

  /**
   * Seed 246 at 156 actions: the binding that made a save at an emptied path an edit of the file
   * that left it was lost with the device's store, and the store the device rebuilt has that file
   * at another path. The store was destroyed after the file left `path`, and the last response
   * since then that told this device where the file's server file is, one the true store confirms
   * (`delivered`), names another path. The device binds nothing at `path` any more, so a file the
   * user starts there is a new file, which the device sends as a create (FR-045, FR-070).
   *
   * Nothing wider: a store destroyed before the file left, a destroyed store with no delivery of
   * the file since (the reconcile may bind the path to it again), a delivery since at this very
   * path, a delivery elsewhere from before the destruction, and another device's or another
   * file's records all leave the save continuing the file that left.
   */
  #rebuiltStoreBindsElsewhere(device: DeviceId, left: Vacancy, path: VaultPath): boolean {
    const destroyed = this.#storeDestroyedAt.get(device);
    if (destroyed === undefined || destroyed <= left.at) return false;
    const file = this.fileOf(left.logical);
    if (file === null) return false;
    let last: Delivery | undefined;
    for (const delivery of this.#deliveriesTo(device)) {
      if (delivery.file !== file || delivery.at <= destroyed) continue;
      if (last === undefined || delivery.at > last.at) last = delivery;
    }
    return last !== undefined && last.path !== path;
  }

  /**
   * A user save started a file at an empty path. What left the path last is kept with the first
   * version: a save that continues a vacated file records it in `#continued` now, and any other
   * keeps it for `foldIntoVacated`, which may learn only later that it left unobserved.
   */
  #noteStarted(
    version: VersionId,
    device: DeviceId,
    path: VaultPath,
    continues: Vacancy | null,
  ): void {
    const vacated = this.#vacated.get(vacatedKey(device, path));
    if (vacated === undefined) return;
    // The continued file's own leaving, which is not the last when another file passed through.
    if (continues !== null) this.#continued.set(version, continues);
    else this.#startedAfter.set(version, vacated);
    const taken = this.#machineTaken.get(vacatedKey(device, path));
    if (continues === null && taken !== undefined) this.#startedAfterTaken.set(version, taken);
  }

  /**
   * When `version` is the first version of a file that continues a vacated one, what the device last
   * saw at that path: the file that left, its bytes and when. Null for any other version.
   */
  continuedFrom(version: VersionId): Vacancy | null {
    return this.#continued.get(version) ?? null;
  }

  /**
   * Owner decision AA of 2026-11-23 (FR-119; seed 188). The first version of each file the user
   * started at an empty path where the device then durably reported the file that had left missing:
   * what left the path, and whether the ledger had by then judged that it left unobserved
   * (`judged`: the save would otherwise have continued it at once).
   */
  readonly #startedOverMissing = new Map<
    VersionId,
    { readonly vacancy: Vacancy; readonly judged: boolean }
  >();

  /**
   * What the file a user save starts at the empty `path` would continue, when the device reports
   * that very file missing there: `continues` when the save would continue it now, or else what
   * left the path last, which a later judgement might make it continue (`foldIntoVacated`). Null
   * when the device reports no such file missing at the path.
   *
   * A running device records content at a missing file's path as a new file, a create, and the
   * missing file keeps its item. Only a startup scan that finds a file there, with no other file
   * recorded at the path, takes it for the missing file returning, and it says so durably by
   * ending the item (`foldReturned`). So the ledger starts a new logical file, in the missing
   * file's family, and follows what the device then records, not whether it is up or down.
   */
  #missingLeft(
    device: DeviceId,
    path: VaultPath,
    continues: Vacancy | null,
  ): { readonly vacancy: Vacancy; readonly judged: boolean } | null {
    // Seed 152 at 230 actions: the same holds once a pulled move took the missing file's server
    // file, and with it the device's missing item, from this path to another. The device binds
    // nothing here any more, so content the user saves here can only be a new file.
    const missing = [
      ...this.#host.reportedMissingAt(device, path),
      ...this.#host.reportedMissingMovedFrom(device, path),
    ].map((l) => this.canonical(l));
    if (missing.length === 0) return null;
    if (continues !== null) {
      if (missing.includes(this.canonical(continues.logical))) {
        return { vacancy: continues, judged: true };
      }
      return this.#missingBesideCopy(device, path, continues, missing);
    }
    const last = this.#vacated.get(vacatedKey(device, path));
    if (last === undefined || !missing.includes(this.canonical(last.logical))) return null;
    return { vacancy: last, judged: false };
  }

  /**
   * Seeds 5065, 5388: the file that left `path` last ended as a conflict copy, acknowledged to this
   * device, which the server has at another path: the device binds it there, and nothing of it at
   * `path`. What it does bind at `path` is the file it durably reports missing there. So a file the
   * user starts at `path` does not continue the copied one; what it may continue is that missing
   * file, by the device's own commit (`foldReturned`). Null when the file that left is no such copy,
   * or no missing file has left `path` in the ledger.
   */
  #missingBesideCopy(
    device: DeviceId,
    path: VaultPath,
    continues: Vacancy,
    missing: readonly LogicalFileId[],
  ): { readonly vacancy: Vacancy; readonly judged: boolean } | null {
    const file = this.fileOf(continues.logical);
    if (file === null || !this.#copyFiles.has(file)) return null;
    if (this.#host.copiesAcknowledged(device, file, null).length === 0) return null;
    if (this.#host.lineOf(file).some((revision) => revision.path === path)) return null;
    for (const logical of missing) {
      const own = this.#vacatedBy.get(`${vacatedKey(device, path)} ${logical}`);
      if (own !== undefined) {
        return { vacancy: own, judged: this.#leftUnseen(device, logical, path, own) };
      }
    }
    return null;
  }

  /**
   * Owner decision AA after a pulled move, with another file in between (seed 3750). The first
   * version of each file the user started at an empty path from which a pulled move had taken the
   * device's missing item of some file (`reportedMissingMovedFrom`), and those files. Other files
   * may have come to the path and left it since, and the ledger may learn only later that they
   * passed through unseen, so what left the path last does not name the missing file
   * (`#missingLeft`). The device binds nothing of it here all the same: `foldIntoVacated` never
   * folds the started file into it. Into any other file it may still be folded.
   */
  readonly #startedWhereMovedFrom = new Map<VersionId, ReadonlySet<LogicalFileId>>();

  #noteStartedWhereMovedFrom(version: VersionId, device: DeviceId, path: VaultPath): void {
    const missing = this.#host.reportedMissingMovedFrom(device, path);
    if (missing.length > 0) this.#startedWhereMovedFrom.set(version, new Set(missing));
  }

  /** Whether `target` was such a missing file when the user started `version`. */
  #missingItemHadMovedOn(version: VersionId, target: LogicalFileId): boolean {
    for (const logical of this.#startedWhereMovedFrom.get(version) ?? []) {
      if (this.canonical(logical) === target) return true;
    }
    return false;
  }

  #noteStartedOverMissing(
    ref: VersionRef,
    over: { readonly vacancy: Vacancy; readonly judged: boolean },
  ): void {
    this.#startedOverMissing.set(ref.version, over);
    const original = this.canonical(over.vacancy.logical);
    const members = this.#copies.get(original) ?? new Set<LogicalFileId>();
    this.#copies.set(original, members.add(ref.logical));
  }

  /**
   * Owner decision F2 as decision AA keeps it (FR-119; seeds 188, 100, 835, 61, 44): the device
   * ended its missing item for the file `returned` at `path` while keeping it bound there. Its
   * startup scan found a file at the path, with no other file recorded there, and took it for the
   * missing file returning. So the user's file standing at the path then is folded into that
   * file, whatever came and went at the path since the missing file left it, and whether the user
   * saved it there or moved it there. The device's commit is the fact; the ledger adds only what
   * it must know itself:
   * - the file at the path has no server file of its own and the device durably queued nothing
   *   for it (`#syncedOn`): a file the device recorded as a create, or whose move it took in, is
   *   its own file (decision AA);
   * - the missing file is not that file (the device wrote it back) and is nowhere else on the
   *   device;
   * - the missing file left the path by a user delete or move the device never took in, or the
   *   harness made it disappear there with no vault event (`#leftForReturn`);
   * - the harness started the device again after the file now at the path came to stand there
   *   (`#stayAt`): only a startup scan takes a file for the missing one returning. Content the
   *   user put there while the device has run ever since is a new file, a create, whatever the
   *   device's commit says (decision AA; checker audit F1, finding 1), so an edit of the missing
   *   file carrying it stays a conflicting link.
   *
   * `movedOn` is for a file the scan found at the path and the user moved on before the device's
   * commit landed (`GhostLedger.noteMissingFileReturned`, seed 2843): it stands at `toPath` now, and
   * the conditions are asked of `path` as the device's check found it, at `foundAt`.
   */
  foldReturned(
    device: DeviceId,
    returned: LogicalFileId,
    path: VaultPath,
    at: LedgerTime,
    movedOn: { readonly foundAt: LedgerTime; readonly toPath: VaultPath } | null = null,
  ): boolean {
    const target = this.canonical(returned);
    const held = this.occupant(device, movedOn?.toPath ?? path);
    if (held === null || held.logical === target || this.fileOf(held.logical) !== null)
      return false;
    if (this.#syncedOn(device, held.logical)) return false;
    const root = this.#firstStartedAt(held, path);
    const over = root === null ? undefined : this.#startedOverMissing.get(root.version);
    const marked = over !== undefined && this.canonical(over.vacancy.logical) === target;
    const beside = this.#leftBesideAdoptedCopy(device, target, path, at);
    const where = this.pathOf(target, device);
    const asCopy = this.#leftAsAdoptedCopy(device, target, path, at);
    const underRule = this.#leftUnderOwnRule(device, target, path);
    const left =
      marked && over.judged
        ? over.vacancy
        : (this.#leftForReturn(device, target, path) ??
          this.#leftBeforeMovedHere(device, target, path, held) ??
          beside?.left ??
          asCopy?.left ??
          underRule?.left ??
          this.#leftBoundByHash(device, target, path));
    if (left === null) return false;
    // Seed 418: the ledger keeps the adopted copy's local file under the copied logical file.
    const through = asCopy !== null && asCopy.left === left ? asCopy : null;
    const into = through?.left.logical ?? target;
    const foundAt = movedOn?.foundAt ?? at;
    const stay = this.#stayAt(device, path, foundAt);
    if (stay === null || !this.#host.restartedBetween(device, stay.since, foundAt)) return false;
    const arrived = this.#firstAtPath(held, path);
    if (arrived === null) return false;
    this.#absorb(
      held.logical,
      into,
      at,
      through !== null
        ? through.ownPath === null
          ? null
          : { device, path: through.ownPath }
        : beside !== null && beside.left === left
          ? { device, path: beside.copyPath }
          : underRule !== null && underRule.left === left
            ? { device, path: underRule.ownPath }
            : where !== null && this.#writtenOver(device, target, where)
              ? { device, path: where }
              : null,
    );
    if (this.canonical(held.logical) !== into) return false;
    if (root !== null) {
      this.#startedOverMissing.delete(root.version);
      this.#startedAfter.delete(root.version);
    }
    const vacancy = { ...left, logical: into };
    // A file started at the path by a save continues the missing file; any other was moved there.
    if (arrived.replaces === null && arrived.origin === "save") {
      this.#continued.set(arrived.version, vacancy);
    } else this.#movedOnto.set(arrived.version, vacancy);
    const ownPath = underRule !== null && underRule.left === left ? underRule.ownPath : null;
    this.#notePath(device, into, through?.ownPath ?? ownPath ?? movedOn?.toPath ?? path, at);
    return true;
  }

  /**
   * FR-067 with FR-119 and decision F2 (SP-128, INV-3's seed 986; seed 4956): how the missing file
   * `target` left `path`, for `foldReturned`, when the device bound it there by its bytes: another
   * server file held the same bytes at the path before, so the ledger kept the local file under that
   * file's logical file. The local file that left the path last held, when a reconcile the device
   * has finished checked it, the bytes the head of `target`'s server file had at that very path
   * (`boundByHashBeforeLeaving`), and left by a user delete or move the device never took in;
   * `target` is nowhere on the device.
   */
  #leftBoundByHash(device: DeviceId, target: LogicalFileId, path: VaultPath): Vacancy | null {
    const file = this.fileOf(target);
    if (file === null || this.pathOf(target, device) !== null) return null;
    let last: Vacancy | null = null;
    const key = `${vacatedKey(device, path)} `;
    for (const [where, left] of this.#vacatedBy) {
      if (where.startsWith(key) && (last === null || left.at > last.at)) last = left;
    }
    if (last === null) return null;
    const logical = this.canonical(last.logical);
    if (logical === target || !this.#host.unobservedRemovalAt(device, logical, path, last.at)) {
      return null;
    }
    const { at, contentHash } = last;
    return this.#host.boundByHashBeforeLeaving(device, { at, path, contentHash }, file)
      ? last
      : null;
  }

  /**
   * FR-119 with decisions I and BE (seeds 5150, 5520): how the missing file `target` left the device,
   * for `foldReturned`, when its logical file still stands at one path of it. The user renamed the
   * file while the device's own rule covered it, the device reported it missing where it bound it,
   * and once the rule ended it queued the renamed local file as a create. For the device that local
   * file is a new file, as it is for the path the ledger has the logical file at (`ownPath`), and
   * the missing file is nowhere. All must hold:
   * - the harness has the user's rename, made under the rule, and the device's missing item put
   *   where it took the file from; what it took is what last left that path of the file;
   * - the device has since durably queued a create holding that version or a later save of it;
   * - the one local file of the logical file on the device is that version or a later save of it;
   * - `path`, where the device's item is now, is where the rename took the file from, or the last
   *   delivery of the file's server file, made after that, names it.
   */
  #leftUnderOwnRule(
    device: DeviceId,
    target: LogicalFileId,
    path: VaultPath,
  ): { readonly left: Vacancy; readonly ownPath: VaultPath } | null {
    const ownPath = this.pathOf(target, device);
    if (ownPath === null || ownPath === path) return null;
    const gone = this.#host.missingUnderOwnRule(device, target);
    if (gone === null) return null;
    const left = this.#vacatedBy.get(`${vacatedKey(device, gone.path)}\u0000${target}`);
    if (left === undefined || left.at !== gone.leftAt) return null;
    if (gone.path !== path) {
      const last = this.#lastDeliveryOf(device, target);
      if (last === null || last.at <= left.at || last.path !== path) return null;
    }
    if (!gone.created.some((version) => this.#savedAfter(version, left.version))) return null;
    const standing = this.occupantsOf(device).filter(
      (o) => this.canonical(o.ref.logical) === target,
    );
    const own = standing[0];
    if (own === undefined || standing.length !== 1 || own.path !== ownPath) return null;
    if (!this.#savedAfter(own.ref.version, left.version)) return null;
    return { left: { ...left, logical: target }, ownPath };
  }

  /**
   * FR-030 with FR-119 and decision F2 (seed 418): how the missing file `target` left `path`, for
   * `foldReturned`, when it is the server file of a conflict copy this device adopted. The ledger
   * keeps the adopted copy's local file under the logical file that was copied, so that file's
   * version is what left the path. All must hold: that version is, by the harness's record of this
   * device's acknowledged copy, the copied one or a user save that replaced it in turn; it left
   * `path` by a user delete or move the device never took in, or a scripted disappearance; and no
   * such version stands anywhere on the device. `ownPath` is where the copied logical file's own
   * file stands, beside the copy.
   */
  #leftAsAdoptedCopy(
    device: DeviceId,
    target: LogicalFileId,
    path: VaultPath,
    at: LedgerTime,
  ): { readonly left: Vacancy; readonly ownPath: VaultPath | null } | null {
    const file = this.fileOf(target);
    if (file === null || !this.#copyFiles.has(file)) return null;
    const standing = this.occupantsOf(device);
    if (standing.some((o) => this.adoptedVersionOf(device, file, o.ref.version, at))) return null;
    let last: Vacancy | null = null;
    const key = `${vacatedKey(device, path)} `;
    for (const [where, left] of this.#vacatedBy) {
      if (!where.startsWith(key) || (last !== null && left.at <= last.at)) continue;
      if (this.canonical(left.logical) === target) continue;
      if (this.adoptedVersionOf(device, file, left.version, left.at)) last = left;
    }
    if (last === null) return null;
    const logical = this.canonical(last.logical);
    if (!this.#leftUnseen(device, logical, path, last)) return null;
    const own = standing.filter((o) => this.canonical(o.ref.logical) === logical);
    return { left: { ...last, logical }, ownPath: own[0]?.path ?? null };
  }

  /**
   * How the missing file `target` left `path` on the device, for `foldReturned`: its own leaving
   * of the path, by a user delete or move the device never took in, when it is nowhere on the
   * device now; or, when the ledger still records it at the path, the harness's scripted
   * disappearance of it there, with the bytes it held then. Null otherwise: a file the user
   * removed with the device taking that in, one that is elsewhere on the device, and one with no
   * recorded reason to be gone are never returned to.
   */
  #leftForReturn(device: DeviceId, target: LogicalFileId, path: VaultPath): Vacancy | null {
    const where = this.pathOf(target, device);
    if (where === null || this.#writtenOver(device, target, where)) {
      const own = this.#vacatedBy.get(`${vacatedKey(device, path)}\u0000${target}`);
      if (own === undefined) return null;
      // Seed 5645: a scripted disappearance is such a leaving too (`#vacateEvicted`).
      if (this.#leftUnseen(device, target, path, own)) return own;
      // Seed 2459: the local file that left was the device's create by then, not the missing file.
      const apart = this.#host.recordedApartOverMissing(device, target, path, own.at);
      if (apart === null) return null;
      const had = this.#lastHeldBefore(device, target, apart.contentHash, apart.at);
      return had === null ? null : { ...own, contentHash: apart.contentHash, version: had.version };
    }
    if (where !== path) return null;
    const gone = this.#host.disappearedAt(device, target, path);
    if (gone === null) return null;
    let last: GhostVersion | null = null;
    // Seed 3218: a file moved to the path holds there what it was last given elsewhere on the device.
    let moved: GhostVersion | null = null;
    for (const version of this.#versions.values()) {
      if (version.device !== device || version.at > gone) continue;
      if (this.canonical(version.logical) !== target) continue;
      if (moved === null || version.at >= moved.at) moved = version;
      if (version.path !== path) continue;
      if (last === null || version.at >= last.at) last = version;
    }
    if (last === null && this.pathOf(target, device, gone) === path) last = moved;
    if (last === null) return null;
    return { logical: target, at: gone, contentHash: last.contentHash, version: last.version };
  }

  /** The last version of this logical file with these bytes made on the device before `before`. */
  #lastHeldBefore(
    device: DeviceId,
    target: LogicalFileId,
    contentHash: ContentHash,
    before: LedgerTime,
  ): GhostVersion | null {
    let last: GhostVersion | null = null;
    for (const version of this.#versions.values()) {
      if (version.device !== device || version.contentHash !== contentHash) continue;
      if (version.at >= before || this.canonical(version.logical) !== target) continue;
      if (last === null || version.at >= last.at) last = version;
    }
    return last;
  }

  /**
   * Seed 2339: the last path the ledger has for this logical file on the device holds another file
   * now, which the machine put there, and no local file of it stands anywhere on the device: the
   * device wrote a server file where a reconcile had answered the user's file with a conflict copy
   * (FR-066), so for the ledger too the file is nowhere.
   */
  #writtenOver(device: DeviceId, target: LogicalFileId, where: VaultPath): boolean {
    const there = this.occupant(device, where);
    if (there === null || there.logical === target) return false;
    if (this.occupantsOf(device).some((o) => this.canonical(o.ref.logical) === target))
      return false;
    // The machine's own write replaced a version of the file there.
    let version = this.version(there.version);
    while (version !== null && version.replaces !== null) {
      const before = this.version(version.replaces);
      if (before === null) return false;
      if (this.canonical(before.logical) === target) return version.origin === "applied";
      version = before;
    }
    return false;
  }

  /**
   * FR-030 with FR-119 (seed 152): how the missing file `target` left `path`, for `foldReturned`,
   * when the ledger still has that logical file at one other path of the device, the path of its
   * adopted conflict copy (`adoptedCopy`). The device binds that path to the copy's server file, so
   * the logical file's own file is nowhere on it, as when the copy did not stand there
   * (`#evictedBesideAdoptedCopy`). Only when the file left `path` by a user delete or move the
   * device never took in, and the one local file of it on the device is, by the harness's record of
   * this device's acknowledged copy, the copied version or a user save that replaced it in turn.
   */
  #leftBesideAdoptedCopy(
    device: DeviceId,
    target: LogicalFileId,
    path: VaultPath,
    at: LedgerTime,
  ): { readonly left: Vacancy; readonly copyPath: VaultPath } | null {
    const own = this.#vacatedBy.get(`${vacatedKey(device, path)} ${target}`);
    if (own === undefined || !this.#host.unobservedRemovalAt(device, target, path, own.at)) {
      return null;
    }
    const copyPath = this.pathOf(target, device);
    if (copyPath === null || copyPath === path) return null;
    const standing = this.occupantsOf(device).filter(
      (o) => this.canonical(o.ref.logical) === target,
    );
    const copy = standing[0];
    if (copy === undefined || standing.length !== 1 || copy.path === path) return null;
    // Seed 5189: or the device itself has since moved the copy on, as the bound file it is there.
    if (copy.path !== copyPath) {
      const stay = this.#stayAt(device, copy.path, at);
      if (stay === null || !this.#host.ownMoveOnto(device, copy.path, stay.since)) return null;
    }
    const adopted = this.#copyFilesOf(target).some((file) =>
      this.adoptedVersionOf(device, file, copy.ref.version, at),
    );
    return adopted ? { left: { ...own, logical: target }, copyPath } : null;
  }

  /**
   * FR-119 for a missing file the server moved while it was missing (seeds 502, 135): how the
   * missing file `target` left the device, for `foldReturned`, when it never stood at `path` there.
   * The device binds it at `path` only because a pulled move or restore put the binding there, so
   * its missing item names a path the file never had on that device, and the file the startup scan
   * finds there is still that file returning. All must hold:
   * - the file is nowhere on the device, and it left the last path it had there by a user delete or
   *   move the device never took in;
   * - the last delivery of its server file to the device, made after it left, names `path`; or an
   *   earlier one made after it left does (seeds 1573, 2614), and the device has since durably put
   *   its missing item at no other path: later entries naming other paths were delivered, but the
   *   device crashed before it followed them, or a file it keeps stood at the path they name;
   * - the file now at `path` first stood there while the device was down: it had crashed after the
   *   missing file left and had not restarted (decision AA: content put there while the device runs
   *   is a new file). When the last delivery is older than the leaving (seed 84), the file never
   *   stood at `path` on the device and it came there by a user move the device never took in,
   *   made while it was down.
   * What left is the missing file's own leaving of that other path. Null otherwise.
   */
  #leftBeforeMovedHere(
    device: DeviceId,
    target: LogicalFileId,
    path: VaultPath,
    held: VersionRef,
  ): Vacancy | null {
    if (this.pathOf(target, device) !== null) return null;
    let own: Vacancy | null = null;
    for (const entry of this.#paths.get(device)?.get(target) ?? []) {
      if (entry.path === null || entry.path === path) continue;
      const left = this.#vacatedBy.get(`${vacatedKey(device, entry.path)} ${target}`);
      if (left === undefined || (own !== null && left.at <= own.at)) continue;
      if (this.#host.unobservedRemovalAt(device, target, entry.path, left.at)) own = left;
    }
    if (own === null) return null;
    const last = this.#lastDeliveryNaming(device, target, path, own.at);
    if (last === null) return null;
    const arrived = this.#firstAtPath(held, path);
    if (arrived === null) return null;
    if (this.#lastDeliveryOf(device, target)?.path !== path) {
      if (arrived.at <= last.at) return null;
      if (this.#host.missingItemPutElsewhere(device, target, path, last.at)) return null;
    }
    if (last.at > own.at) {
      if (this.#host.downSince(device, own.at, arrived.at)) return own;
      // Seed 1119 at 187 actions: the file came there by a user move the device never took in,
      // made while it was down after the delivery that put the missing file's binding at `path`.
      // The ledger makes such a file new only at the restart that follows (`unobservedMove`), so
      // its first version there is stamped after that restart; the move itself is the arrival.
      const made = this.#rehomed.get(held.logical);
      if (made === undefined || made.device !== device || made.path !== path) return null;
      return this.#host.movedOntoWhileDown(device, made.original, path, last.at, made.at)
        ? own
        : null;
    }
    // The delivery came before the file left its last path (seed 84 at 174 actions). The device
    // had it bound at `path` and missing all along, so only what stood at `path` matters: the file
    // never stood there on this device, and the file now there came by a user move the device
    // never took in, made while it was down, as when one unobserved folder move took both away and
    // in. A file that came any other way, or while the device ran, is a new file.
    const standing = this.#paths.get(device)?.get(target) ?? [];
    if (standing.some((entry) => entry.path === path)) return null;
    const made = this.#rehomed.get(held.logical);
    if (made === undefined || made.device !== device || made.path !== path) return null;
    return this.#host.movedOntoWhileDown(device, made.original, path, -1, made.at) ? own : null;
  }

  /**
   * Decision AU of 2026-11-26 (FR-119, decision F2 extended; seed 483): the save that started the
   * user's file now at `path`, when that file may be the file `left` returning after the device
   * itself emptied the path at `removedAt`. All must hold:
   * - `left` is nowhere on the device, and the file at the path is another one, with no server
   *   file of its own and nothing the device durably queued for it (`#syncedOn`: a file the device
   *   recorded as a create is its own file, decision AA);
   * - that file was started at the path by a user save on this device, and what left the path last
   *   before that save is `left`, at `removedAt`: nothing else stood there in between;
   * - the device did not report `left` missing at the path when the save was made (decision AA).
   * Whether the removal applied a pulled delete that a crash interrupted, and whether the save
   * fell in that down time, is the ledger's to say (`GhostLedger`). Null otherwise.
   */
  startedAfterRemoval(
    device: DeviceId,
    left: LogicalFileId,
    path: VaultPath,
    removedAt: LedgerTime,
  ): GhostVersion | null {
    const target = this.canonical(left);
    if (this.pathOf(target, device) !== null) return null;
    const held = this.occupant(device, path);
    if (held === null || held.logical === target || this.#syncedOn(device, held.logical)) {
      return null;
    }
    const root = this.#firstStartedAt(held, path);
    if (root === null || root.origin !== "save" || root.device !== device || root.path !== path) {
      return null;
    }
    if (root.replaces !== null || this.#startedOverMissing.has(root.version)) return null;
    const vacated = this.#emptiedBy(root.version, removedAt);
    if (vacated === null) return null;
    return this.canonical(vacated.logical) === target ? root : null;
  }

  /**
   * Decision AU for a file the user moved there (seed 4713), as decision F2 treats one moved onto the
   * path of a file that left: the user's own move of another file onto `path`, when that file may
   * be `left` returning after the device itself emptied the path at `removedAt`. All must hold:
   * `left` is nowhere on the device; the file at the path is one an unobserved move left there
   * (`unobservedMove`), with no server file and nothing the device queued for it; that move is the last
   * arrival at the path, and what had emptied it is that very removal (`#emptiedBy`'s two cases); and
   * the device did not report `left` missing there. Returns when the user moved it, and as what.
   */
  movedInAfterRemoval(
    device: DeviceId,
    left: LogicalFileId,
    path: VaultPath,
    removedAt: LedgerTime,
  ): { readonly at: LedgerTime; readonly first: GhostVersion; readonly left: Vacancy } | null {
    const target = this.canonical(left);
    if (this.pathOf(target, device) !== null) return null;
    const held = this.occupant(device, path);
    if (held === null || held.logical === target || this.#syncedOn(device, held.logical)) {
      return null;
    }
    if (this.#host.reportedMissingAt(device, path).some((l) => this.canonical(l) === target)) {
      return null;
    }
    const made = this.#rehomed.get(held.logical);
    if (made === undefined || made.device !== device || made.path !== path) return null;
    const arrival = this.#arrivals.get(vacatedKey(device, path));
    if (arrival === undefined || arrival.at >= made.at) return null;
    if (this.canonical(arrival.logical) !== this.canonical(made.original)) return null;
    const emptied = [arrival.left, arrival.taken].find((v) => v?.at === removedAt) ?? null;
    if (emptied === null || this.canonical(emptied.logical) !== target) return null;
    const first = this.#firstAtPath(held, path);
    return first === null ? null : { at: arrival.at, first, left: emptied };
  }

  /** `foldStartedAfterRemoval` for the file `movedInAfterRemoval` names. */
  foldMovedInAfterRemoval(
    device: DeviceId,
    left: LogicalFileId,
    path: VaultPath,
    removedAt: LedgerTime,
    carried: VersionId,
    at: LedgerTime,
  ): boolean {
    const moved = this.movedInAfterRemoval(device, left, path, removedAt);
    if (moved === null || !this.#savedAfter(carried, moved.first.version)) return false;
    const target = this.canonical(left);
    const member = moved.first.logical;
    this.#absorb(member, target, at);
    if (this.canonical(member) !== target) return false;
    this.#movedOnto.set(moved.first.version, { ...moved.left, logical: target });
    this.#notePath(device, target, path, at);
    return true;
  }

  /**
   * What emptied the path the user's save started `version` at, when that was the removal at
   * `removedAt`. Decisions F and X (seed 1802): that removal may have given the path back the
   * vacancy of an earlier file of the user's that the machine's file had covered, so the path
   * records that earlier file as having left it; what emptied it last is still the removal, and
   * the bytes the device last saw there are the removed file's.
   */
  #emptiedBy(version: VersionId, removedAt: LedgerTime): Vacancy | null {
    const vacated = this.#startedAfter.get(version);
    if (vacated === undefined) return null;
    if (vacated.at === removedAt) return vacated;
    const taken = this.#startedAfterTaken.get(version);
    return taken !== undefined && taken.at === removedAt ? taken : null;
  }

  /**
   * Decision AU: folds the file `startedAfterRemoval` names into `left`, as a save where an
   * unobserved delete emptied the path continues the deleted file (`foldIntoVacated`). `carried`
   * is the version the device read there: it must be the save that started the file or one that
   * replaced it save by save, with nothing a machine wrote in between.
   */
  foldStartedAfterRemoval(
    device: DeviceId,
    left: LogicalFileId,
    path: VaultPath,
    removedAt: LedgerTime,
    carried: VersionId,
    at: LedgerTime,
  ): boolean {
    const root = this.startedAfterRemoval(device, left, path, removedAt);
    const held = this.occupant(device, path);
    if (root === null || held === null || !this.#savedAfter(carried, root.version)) return false;
    const vacated = this.#emptiedBy(root.version, removedAt);
    if (vacated === null) return false;
    const target = this.canonical(left);
    this.#absorb(held.logical, target, at);
    if (this.canonical(held.logical) !== target) return false;
    this.#startedAfter.delete(root.version);
    this.#startedAfterTaken.delete(root.version);
    this.#continued.set(root.version, { ...vacated, logical: target });
    this.#notePath(device, target, path, at);
    return true;
  }

  /**
   * The file a user save started at `path` where the device's own move at `movedAt` took `left`
   * away, to `to`, for the move whose commit a crash lost (seed 5658). All must hold: `left` stands
   * at `to`, in a save the user made there after the move; the file at `path` is not that file, has
   * no server file and nothing the device queued for it, and began with a user save there; and what
   * had left the path last is `left`, in that very move. Returns both files' versions there.
   */
  startedAfterLostMove(
    device: DeviceId,
    left: LogicalFileId,
    path: VaultPath,
    to: VaultPath,
    movedAt: LedgerTime,
  ): { readonly root: GhostVersion; readonly moved: GhostVersion; readonly left: Vacancy } | null {
    const target = this.canonical(left);
    if (path === to || this.pathOf(target, device) !== to) return null;
    const held = this.occupant(device, path);
    if (held === null || held.logical === target || this.#syncedOn(device, held.logical)) {
      return null;
    }
    const root = this.#firstStartedAt(held, path);
    if (root === null || root.origin !== "save" || root.device !== device || root.path !== path) {
      return null;
    }
    if (root.replaces !== null || this.#startedOverMissing.has(root.version)) return null;
    const vacated = this.#emptiedBy(root.version, movedAt);
    if (vacated === null || this.canonical(vacated.logical) !== target) return null;
    const there = this.occupant(device, to);
    if (there === null || there.logical !== target) return null;
    let moved = this.version(there.version);
    // User-choices seed 875: the version a judged move made of the user's save there, of the same bytes.
    for (let step = 0; moved !== null && moved.replaces !== null && step < 9; step += 1) {
      const before = this.version(moved.replaces);
      if (before === null || before.path !== to || before.contentHash !== moved.contentHash) break;
      moved = before;
    }
    if (moved === null || moved.origin !== "save" || moved.device !== device) return null;
    return moved.path === to && moved.at > movedAt ? { root, moved, left: vacated } : null;
  }

  /**
   * Seed 5658, as decision F2 judges a move the device never took in: the moved file becomes a new
   * logical file where it stands (`unobservedMove`), and the file `startedAfterLostMove` names
   * continues `left` at `path`. `carried` is the version the device read there: the save that
   * started that file or one that replaced it save by save.
   */
  foldStartedAfterLostMove(
    device: DeviceId,
    left: LogicalFileId,
    path: VaultPath,
    to: VaultPath,
    movedAt: LedgerTime,
    carried: VersionId,
    at: LedgerTime,
  ): boolean {
    const found = this.startedAfterLostMove(device, left, path, to, movedAt);
    if (found === null || !this.#savedAfter(carried, found.root.version)) return false;
    const target = this.canonical(left);
    if (this.unobservedMove(device, target, at) === null) return false;
    this.#absorb(found.root.logical, target, at);
    if (this.canonical(found.root.logical) !== target) return false;
    this.#startedAfter.delete(found.root.version);
    this.#startedAfterTaken.delete(found.root.version);
    this.#continued.set(found.root.version, { ...found.left, logical: target });
    this.#notePath(device, target, path, at);
    return true;
  }

  /**
   * The last delivery of this logical file's server file to this device when it names `path`, or
   * else the last one made after `after` that does, or null.
   */
  #lastDeliveryNaming(
    device: DeviceId,
    logical: LogicalFileId,
    path: VaultPath,
    after: LedgerTime,
  ): Delivery | null {
    const last = this.#lastDeliveryOf(device, logical);
    if (last === null || last.path === path) return last;
    let named: Delivery | null = null;
    for (const delivery of this.#deliveriesTo(device)) {
      if (delivery.file !== last.file || delivery.path !== path || delivery.at <= after) continue;
      if (named === null || delivery.at > named.at) named = delivery;
    }
    return named;
  }

  /** The last delivery of this logical file's server file to this device, or null. */
  #lastDeliveryOf(device: DeviceId, logical: LogicalFileId): Delivery | null {
    const file = this.fileOf(logical);
    if (file === null) return null;
    let last: Delivery | null = null;
    for (const delivery of this.#deliveriesTo(device)) {
      if (delivery.file === file && (last === null || delivery.at > last.at)) last = delivery;
    }
    return last;
  }

  /**
   * The first version of the file now at `path` that stood at this path without a break: the save
   * that started it there, or the version a move brought there.
   */
  #firstAtPath(held: VersionRef, path: VaultPath): GhostVersion | null {
    let first = this.version(held.version);
    while (first !== null && first.replaces !== null) {
      const before = this.version(first.replaces);
      if (before === null || before.path !== path || before.device !== first.device) break;
      if (this.canonical(before.logical) !== this.canonical(first.logical)) break;
      first = before;
    }
    return first;
  }

  /**
   * A file the user started at this path while the ledger did not yet know that the file before it
   * left unobserved is folded into that file, as a later save would have continued it. Only a file
   * started by a user save at an empty path after that, with no server file of its own, is folded. `gone`
   * names that file where the user deleted it there since (user-choices seed 1002), or moved it on to
   * `stands` since (seed 941).
   */
  foldIntoVacated(
    device: DeviceId,
    left: LogicalFileId,
    path: VaultPath,
    at: LedgerTime,
    gone: VersionRef | null = null,
    stands: VaultPath | null = null,
  ): boolean {
    const target = this.canonical(left);
    const own = this.#ownFileBesideLeftCopy(device, target, path, at);
    if (own === null && this.pathOf(target, device) !== null) return false;
    const held = gone ?? this.occupant(device, path);
    if (held === null || held.logical === target || this.fileOf(held.logical) !== null)
      return false;
    const root = this.#firstStartedAt(held, path);
    if (root === null || root.origin !== "save" || root.device !== device || root.path !== path) {
      return false;
    }
    // Owner decision AA: a file started where the device reported the file that left missing is
    // its own file, unless the device takes it for that file returning (`foldReturned`).
    if (this.#startedOverMissing.has(root.version)) return false;
    if (this.#missingItemHadMovedOn(root.version, target)) return false;
    const vacated = this.#leftBefore(device, path, target, this.#startedAfter.get(root.version));
    if (vacated === undefined) return false;
    // FR-119 (seed 1338): a scripted disappearance is such a leaving too (`#vacateEvicted`).
    if (!this.#leftUnseen(device, target, path, vacated)) return false;
    if (this.#reachedUnobserved(device, target, path)) return false;
    if (this.#endedByDelete(device, target, vacated.at)) return false;
    this.#absorb(held.logical, target, at, own === null ? null : { device, path: own });
    if (this.canonical(held.logical) !== target) return false;
    this.#continueBetween(device, path, root.version, vacated);
    this.#continued.set(root.version, vacated);
    // The file left the device before the new one started there, so it is now at that path.
    // With the logical file's own file elsewhere that is still where it is (seed 5189). A file the user
    // deleted there since (`gone`) is nowhere.
    if (gone === null || own !== null || stands !== null) {
      this.#notePath(device, target, own ?? stands ?? path, at);
    }
    return true;
  }

  /**
   * Decision F (user-choices seed 1042): `version`, which began where an earlier file left this path
   * unseen, is now found to continue a later one that also began there after that leaving and left
   * unseen in turn (`vacated`). Then it is that later one that began where the earlier file left.
   */
  #continueBetween(device: DeviceId, path: VaultPath, version: VersionId, vacated: Vacancy): void {
    const earlier = this.#continued.get(version);
    if (earlier === undefined || earlier.at >= vacated.at) return;
    const between = this.#firstStartedAt(vacated, path);
    if (between === null || between.origin !== "save" || between.replaces !== null) return;
    if (between.device !== device || between.path !== path || between.at <= earlier.at) return;
    if (between.at >= vacated.at || this.#continued.has(between.version)) return;
    this.#continued.set(between.version, earlier);
  }

  /**
   * FR-030 with decision F (seed 5189): what left `path` is the adopted conflict copy of the logical
   * file `target` (`adoptedVersionOf`), and the one place the ledger has that logical file on the
   * device is its own file, which is no version of that copy. The device binds `path` to the copy's
   * server file, so a file the user started there continues the copy. Returns where the own file is.
   */
  #ownFileBesideLeftCopy(
    device: DeviceId,
    target: LogicalFileId,
    path: VaultPath,
    at: LedgerTime,
  ): VaultPath | null {
    const own = this.pathOf(target, device);
    if (own === null || own === path) return null;
    const there = this.occupant(device, own);
    const left = this.#vacatedBy.get(`${vacatedKey(device, path)}\u0000${target}`);
    if (there === null || there.logical !== target || left === undefined) return null;
    const beside = this.#copyFilesOf(target).some(
      (copy) =>
        this.adoptedVersionOf(device, copy, left.version, at) &&
        !this.adoptedVersionOf(device, copy, there.version, at),
    );
    return beside ? own : null;
  }

  /**
   * The first version of the file now at `path`: the save that started it there. A file that took
   * in a later file started at the same path (`foldIntoVacated`, seed 494: Y saved and deleted
   * unobserved, Z saved there, Z folded into Y) began with its own first save, so the walk goes on
   * from the folded file's first version to the version of this same file that left the path
   * before it. A version continued from another file is where this file starts.
   */
  #firstStartedAt(held: VersionRef, path: VaultPath): GhostVersion | null {
    const file = this.canonical(held.logical);
    const seen = new Set<VersionId>();
    let root = this.version(held.version);
    for (;;) {
      while (root !== null && root.replaces !== null) root = this.version(root.replaces);
      if (root === null || seen.has(root.version)) return root;
      seen.add(root.version);
      const before = this.#continued.get(root.version);
      if (before === undefined || this.canonical(before.logical) !== file) return root;
      const earlier = this.version(before.version);
      if (earlier === null || earlier.path !== path) return root;
      root = earlier;
    }
  }

  /**
   * FR-130 with a moved-in file (seed 239): a running device's delete check of `left`'s path found
   * a file the user saved elsewhere and then moved onto that path, a file the device never took in
   * (no server file, nothing durably queued for it). For the device a file it never knew appeared
   * at the path, as for a save there, so it sends the bytes as an edit of what it still binds
   * there. That file is folded into `left`, as decision F's same-path rule for a move does for a
   * down device (`foldUnsyncedMovedOntoVacated`). Only when: `left` is nowhere on the device; the
   * user's move onto the path is the last arrival there and that file is still there; what left
   * the path last before it arrived was `left`, by a removal judged never taken in; and the
   * arrived file was started by a user save on this device.
   */
  foldArrivalIntoVacated(
    device: DeviceId,
    left: LogicalFileId,
    path: VaultPath,
    at: LedgerTime,
  ): boolean {
    const target = this.canonical(left);
    if (this.pathOf(target, device) !== null) return false;
    const held = this.occupant(device, path);
    if (held === null) return false;
    const arrived = this.canonical(held.logical);
    if (arrived === target || this.#syncedOn(device, arrived)) return false;
    const arrival = this.#arrivals.get(vacatedKey(device, path));
    if (arrival === undefined || arrival.left === null || arrival.first !== undefined) return false;
    if (this.canonical(arrival.logical) !== arrived) return false;
    if (this.canonical(arrival.left.logical) !== target) return false;
    let root = this.version(held.version);
    while (root !== null && root.replaces !== null) root = this.version(root.replaces);
    if (root === null || root.origin !== "save" || root.device !== device) return false;
    if (!this.#host.unobservedRemovalAt(device, target, path, arrival.left.at)) return false;
    this.#absorb(arrived, target, at);
    if (this.canonical(arrived) !== target) return false;
    this.#continued.set(root.version, { ...arrival.left, logical: target });
    this.#notePath(device, target, path, at);
    return true;
  }

  /**
   * Seeds 4613, 5546: `foldIntoVacated` where the file that left the path, `left`, had meanwhile been
   * committed as a second server file, whose logical file is `member`, and the user's delete of it
   * was followed there (decision AS). The device binds the path to that file, so the file the user
   * started there after the delete continues it. Only when: `member` and `left` are nowhere on the
   * device; a user save on this device started the file now at the path after `left` left it by a
   * removal judged never taken in; that file has no server file and the device queued nothing for it.
   */
  foldIntoFollowed(
    device: DeviceId,
    left: LogicalFileId,
    member: LogicalFileId,
    path: VaultPath,
    at: LedgerTime,
  ): boolean {
    const target = this.canonical(member);
    const was = this.canonical(left);
    if (this.pathOf(target, device) !== null || this.pathOf(was, device) !== null) return false;
    const held = this.occupant(device, path);
    if (held === null || held.logical === target || this.#syncedOn(device, held.logical)) {
      return false;
    }
    const root = this.#firstStartedAt(held, path);
    if (root === null || root.origin !== "save" || root.device !== device || root.path !== path) {
      return false;
    }
    if (root.replaces !== null || this.#startedOverMissing.has(root.version)) return false;
    const vacated = this.#startedAfter.get(root.version);
    if (vacated === undefined || this.canonical(vacated.logical) !== was) return false;
    if (!this.#host.unobservedRemovalAt(device, was, path, vacated.at)) return false;
    this.#absorb(held.logical, target, at);
    if (this.canonical(held.logical) !== target) return false;
    this.#continued.set(root.version, { ...vacated, logical: target });
    this.#notePath(device, target, path, at);
    return true;
  }

  /** What last left each path on each device, kept per file that left it. */
  readonly #vacatedBy = new Map<string, Vacancy>();

  /**
   * The vacancy a new file started at `path` continues when `target` is folded into it: what left
   * the path last when that was `target`, or else `target`'s own leaving when every file that came
   * to the path after it has left it again and is still elsewhere on the device (FR-130: the user
   * moved another file through the path before saving the new one, and the device's delete check of
   * `target` found the new file there). Undefined otherwise.
   *
   * Decision AL (seed 763): what left the path last is also `target`'s leaving when it was the
   * user's move that `userMovesContinueAs` followed from the old logical file to `target`. Those
   * moves are the new file's moves, so the leaving that move made is the new file's.
   */
  #leftBefore(
    device: DeviceId,
    path: VaultPath,
    target: LogicalFileId,
    last: Vacancy | undefined,
  ): Vacancy | undefined {
    if (last === undefined || this.canonical(last.logical) === target) return last;
    if (this.#host.moveFollowedFrom(device, path, last.at, last.logical, target)) {
      return { ...last, logical: target };
    }
    const own = this.#vacatedBy.get(`${vacatedKey(device, path)}\u0000${target}`);
    if (own === undefined || own.at >= last.at) return undefined;
    const through = this.canonical(last.logical);
    const elsewhere = this.pathOf(through, device);
    if (elsewhere === path) return undefined;
    if (
      elsewhere === null &&
      !this.#passedUnseenAfter(device, path, last, target) &&
      !this.#livedUnseenAfter(device, path, last, target)
    )
      return undefined;
    return { ...own, logical: target };
  }

  /**
   * FR-130 with two files in a row (seed 62 at 138 actions): after `target` left `path`, every file
   * that left the path since, counted back from `last`, lived its whole life there unseen. Each was
   * started at the path by a user save after the file before it left, the device read none of its
   * versions and it has no server file (`#unseenLifeBefore`, the rule of seed 25 for a down
   * device), and the ledger judged its leaving never taken in (`#leftUnseen`). The chain must end
   * at `target`: for the device the path then still holds `target`, as it does past a file that
   * only passed through unseen.
   */
  #livedUnseenAfter(
    device: DeviceId,
    path: VaultPath,
    last: Vacancy,
    target: LogicalFileId,
  ): boolean {
    let left = last;
    for (;;) {
      const logical = this.canonical(left.logical);
      if (logical === target) return true;
      if (this.pathOf(logical, device) !== null) return false;
      if (!this.#leftUnseen(device, logical, path, left)) return false;
      const before = this.#unseenLifeBefore(device, path, left);
      if (before === undefined || before.at >= left.at) return false;
      left = before;
    }
  }

  /**
   * Owner decision F (seeds 883, 335): the file that left `path` last is nowhere on the device, and
   * it passed through the path unseen (`#passedThroughUnseen`, seed 555): the device took in
   * neither the move that brought it there nor its leaving, and read none of its bytes there. What
   * left the path before it arrived was `target`, so for the device the path still held `target`.
   */
  #passedUnseenAfter(
    device: DeviceId,
    path: VaultPath,
    last: Vacancy,
    target: LogicalFileId,
  ): boolean {
    const before = this.#passedThroughUnseen(device, path, last);
    return before !== undefined && this.canonical(before.logical) === target;
  }

  /**
   * Owner decision F, same path (seeds 883, 335): `through` left `path` unobserved, but it had only
   * passed through it unseen, so a file the user started there afterwards does not continue it
   * (`#reachedUnobserved`). It continues the file that left the path before `through` arrived, whose
   * own leaving may have been judged long before (a crash right after it): that file is tried here.
   */
  foldIntoVacatedBefore(
    device: DeviceId,
    through: LogicalFileId,
    path: VaultPath,
    at: LedgerTime,
  ): boolean {
    const last = this.#vacatedBy.get(`${vacatedKey(device, path)}\u0000${this.canonical(through)}`);
    const before = this.#passedThroughUnseen(device, path, last);
    if (before === undefined) return false;
    return this.foldIntoVacated(device, before.logical, path, at);
  }

  /**
   * The user moved this file on this device and the device never took that in. Where the file now
   * is, it becomes a new logical file with a version of the same bytes, recorded in the moved
   * file's family, and the moved file leaves the device. The device sends the new one as a create,
   * a new server file for the same work, and its later edits go to that file (G3 stays one-to-one).
   * The new version replaces the moved one with the same bytes, so an acknowledgement of it meets
   * the moved version's duty on that new server file (G2, INV-7).
   *
   * The logical file may stand at two paths of the device, as when a local file of it is a held item
   * (FR-074), and the last save made in one of them is not where the moved file is (seed 2386). So
   * with `place`, where the harness's own records show the moved local file to stand, the file
   * there is the new one, when it is another path than the logical file's. The logical file then
   * stays at its own path.
   */
  unobservedMove(
    device: DeviceId,
    moved: LogicalFileId,
    at: LedgerTime,
    place: VaultPath | null = null,
    alone = false,
  ): VersionRef | null {
    const original = this.canonical(moved);
    const own = this.pathOf(original, device);
    const apart = place !== null && place !== own && (own !== null || alone);
    const path = apart ? place : own;
    if (path === null) return null;
    const held = this.occupant(device, path);
    if (held === null || held.logical !== original) return null;
    const was = this.version(held.version);
    if (was === null) return null;
    const member =
      this.#copyCreatedAt(device, original, path, was.version, at) ?? this.#freshLogical();
    const ref = this.#freshVersion(member, {
      device,
      at,
      path,
      contentHash: was.contentHash,
      origin: was.origin,
      replaces: was.version,
    });
    if (!apart) this.#notePath(device, original, null, at);
    this.#place(device, path, ref, at);
    const members = this.#copies.get(original) ?? new Set<LogicalFileId>();
    this.#copies.set(original, members.add(member));
    this.#moveCopies.push([original, member]);
    this.#rehomed.set(member, { device, path, original, replaced: was.version, at });
    this.#movedVersions.set(ref.version, was.version);
    return ref;
  }

  /**
   * FR-119 with FR-030 (user-choices seed 183, device A): the create that `#rehomedFor` would name was
   * sent, committed and acknowledged as a conflict copy before the move was judged never taken in. The
   * device had found the moved file at `path`, durably queued it there as a create after the user's
   * move onto it, and adopted the local file as that copy, so the file there is the copy's logical file
   * and no other new one. The version there is the one the create carried or a later save of it, and
   * that logical file stands nowhere else on the device. Null when one of these does not hold.
   */
  #copyCreatedAt(
    device: DeviceId,
    original: LogicalFileId,
    path: VaultPath,
    version: VersionId,
    at: LedgerTime,
  ): LogicalFileId | null {
    for (const [key, ref] of this.#queued) {
      if (!key.startsWith(`${device}/`) || this.canonical(ref.logical) !== original) continue;
      const operationId = key.slice(device.length + 1) as OperationId;
      const queuedAt = this.#host.createQueuedAt(device, operationId, path);
      if (queuedAt === null || queuedAt >= at) continue;
      if (!this.#savedAfter(version, ref.version)) continue;
      if (!this.#host.unobservedMoveOnto(device, original, path, 0, queuedAt)) continue;
      for (const file of this.#copyFilesOf(original)) {
        const member = this.linkOf(file);
        if (member === null || this.pathOf(member, device) !== null) continue;
        if (!this.#copies.get(original)?.has(member)) continue;
        if (this.copiedTo(device, file, at).some((v) => v.version === ref.version)) return member;
      }
    }
    return null;
  }

  /** Each version `unobservedMove` made where a moved file now is, with the one it replaced there. */
  readonly #movedVersions = new Map<VersionId, VersionId>();

  /**
   * The version an unobserved move's new file took over: the same bytes in the same local file, so
   * what the user did to make that one is what made this one. Null for any other version.
   */
  movedVersionOf(version: VersionId): VersionId | null {
    return this.#movedVersions.get(version) ?? null;
  }

  /**
   * Each new logical file `unobservedMove` made: on which device and at which path, of which moved
   * file, the version of that file it replaced there, and when.
   */
  readonly #rehomed = new Map<
    LogicalFileId,
    {
      readonly device: DeviceId;
      readonly path: VaultPath;
      readonly original: LogicalFileId;
      readonly replaced: VersionId;
      readonly at: LedgerTime;
    }
  >();

  /**
   * FR-119 and owner decision F with a create queued before the crash (seed 846, device C). The
   * user moved a file and the device never took the move in, but it found the file at the new path
   * and durably queued it there as a create: the new file with fresh history that FR-119 expects.
   * The device then crashed before sending it. At the crash the move is judged never taken in, so
   * the file at the new path becomes a new logical file (`unobservedMove`) and the moved file is
   * no longer there; the queued create still holds the version of the moved file the device read.
   * That create is the new logical file's create. Returns that file, or null.
   *
   * All must hold: the operation is a create naming a path and no file, or a reconcile's offer of
   * it (below); `ref` is the version its
   * queue item has held since the device durably queued it as a create at that path, where a read
   * had returned it (`GhostLedger.recordEditRecorded`); the user had moved the file onto that path
   * before, by a move since judged never taken in (a move the device queued an item for is taken
   * in); and after the item was queued and before it was sent, that judgement made the file at
   * that path a new logical file, replacing there the version the item holds or one that replaced
   * it save by save. The path history is not asked: the reconcile may have fetched the moved
   * file's server file at the old path meanwhile (decision J), which puts the moved file there. A
   * create at another path, a create holding another file's version and a create of a file whose
   * move the device took in are not accepted here.
   *
   * A create the device also sent before the crash, and whose answer it never had, is still that
   * create while the server has committed nothing for it: the device sends it again from the queue,
   * so its commit is judged with `until` the time of that commit (seed 1402).
   *
   * FR-068 (seed 3516): the same when a cold-start reconcile after the restart offers that queued
   * create as queued work (`#queuedCreateOf`): the offer carries the item's version at its path.
   */
  #rehomedFor(
    sent: SentOperation,
    ref: VersionRef,
    until: LedgerTime = sent.at,
  ): LogicalFileId | null {
    if (sent.file !== null || sent.path === null) return null;
    const device = sent.device;
    const path = sent.path;
    const item =
      sent.kind === "create"
        ? this.queuedProvenance(device, sent.operationId)?.version === ref.version
          ? sent.operationId
          : null
        : this.#queuedCreateOf(sent, ref, path);
    if (item === null) return null;
    const queuedAt = this.#host.createQueuedAt(device, item, path);
    if (queuedAt === null) return null;
    const owner = this.canonical(ref.logical);
    if (!this.#host.unobservedMoveOnto(device, owner, path, 0, queuedAt)) return null;
    for (const [member, made] of this.#rehomed) {
      if (made.device !== device || made.path !== path) continue;
      if (this.canonical(made.original) !== owner) continue;
      if (made.at <= queuedAt || made.at >= until) continue;
      if (this.#savedAfter(made.replaced, ref.version)) return member;
    }
    return null;
  }

  /**
   * FR-068 with `#rehomedFor` (seed 4346): a cold-start reconcile offers a queued create's bytes at
   * the path after the queued moves. The create was queued where an unobserved move had taken the
   * file, and the crash made the file there a new logical file (`unobservedMove`), all as
   * `#rehomedFor` asks. After that the user moved that new file on, and the device took the move in
   * against the queued create. `#offeredAtLaterPath` follows the path history of the logical file the
   * read named, and the ledger itself renamed the local file at the crash, so it cannot see that
   * move of the very local file the bytes were read in.
   *
   * All must hold: the offer is one of queued work and names a path and no file; a read on this
   * device returned the bytes with the version a create still unanswered has held since it was
   * queued at a path; the user had moved the file onto that path by a move judged never taken in;
   * after the create was queued and before the offer, that judgement made the file there a new
   * logical file, replacing the version the create holds or one that replaced it save by save; and
   * the user's own moves of that new file since, each starting where the last ended and none judged
   * never taken in, lead from that path to the offered one. Returns the version the read named.
   */
  #offeredWhereRehomedMovedOn(sent: SentOperation, hash: ContentHash): VersionRef | null {
    if (sent.kind !== "reconcile-offer" || !sent.fromQueuedOperation) return null;
    if (sent.file !== null || sent.path === null) return null;
    const device = sent.device;
    const reads = this.#host.readsOf(device, hash);
    for (let i = reads.length - 1; i >= 0; i -= 1) {
      const read = reads[i];
      const ref = read?.version;
      if (read === undefined || ref === null || ref === undefined || read.at >= sent.at) continue;
      if (!this.#readCounts(device, read.path, hash, ref)) continue;
      const owner = this.canonical(ref.logical);
      for (const [member, made] of this.#rehomed) {
        if (made.device !== device || made.path === sent.path) continue;
        if (made.path !== read.path || this.canonical(made.original) !== owner) continue;
        const item = this.#queuedCreateOf(sent, ref, made.path);
        const queuedAt = item === null ? null : this.#host.createQueuedAt(device, item, made.path);
        if (queuedAt === null || made.at <= queuedAt || made.at >= sent.at) continue;
        if (!this.#host.unobservedMoveOnto(device, owner, made.path, 0, queuedAt)) continue;
        if (!this.#savedAfter(made.replaced, ref.version)) continue;
        const to = this.#host.userMovedAwayTo(device, member, made.path, made.at, sent.at);
        if (to === sent.path) return ref;
      }
    }
    return null;
  }

  /**
   * The create `#rehomedFor` accepts, at its commit: its new server file, or the conflict copy the
   * server made of it (FR-030; seed 2319), is the new logical file's, one-to-one (G3), as it is when
   * the device first reads the moved file after the restart. Only while that logical file has no
   * server file yet: a second create for it stays unexplained.
   *
   * It is asked before the rules that continue the moved file in a new server file
   * (`#continuesInNewServerFile`): the local file at the create's path already is the new logical
   * file, so it needs no second one (seed 1133). What the user saved in it after the version the
   * create carries, and before the judgement, is the moved file's version in the ledger; the device
   * queued it behind the create and sends it as the new file's edit (`#carriesToContinuation`).
   */
  #linkRehomed(sent: SentOperation, owner: LogicalFileId, revision: CommittedRevision): boolean {
    const ref = sent.provenance;
    if (ref === null || this.canonical(ref.logical) !== owner) return false;
    const member = this.#rehomedFor(sent, ref, revision.commitAt);
    if (member === null || this.fileOf(member) !== null) return false;
    this.#link(revision.file, this.canonical(member));
    this.#startedFrom.set(revision.file, { device: sent.device, owner, version: ref.version });
    return true;
  }

  /** Each file an unobserved move left (`unobservedMove`), with the file it was moved from. */
  readonly #moveCopies: [LogicalFileId, LogicalFileId][] = [];

  /**
   * Whether `later` is the logical file `of`, or a file an unobserved move left of it, at any depth
   * (`unobservedMove`). A user save there continues the moved file's work on that device, so it
   * supersedes the moved file's versions as a save in the file itself would (decisions E and F).
   */
  sameOrMoveCopyOf(later: LogicalFileId, of: LogicalFileId): boolean {
    const target = this.canonical(later);
    const seen = new Set<LogicalFileId>();
    const pending = [this.canonical(of)];
    for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
      if (current === target) return true;
      if (seen.has(current)) continue;
      seen.add(current);
      for (const [original, member] of this.#moveCopies) {
        if (this.canonical(original) === current) pending.push(this.canonical(member));
      }
    }
    return false;
  }

  /**
   * Where on this device, at a ledger time, the files an unobserved move left of this logical file
   * were, at any depth (`unobservedMove`). The moved file's bytes went there with it.
   */
  moveCopyPathsAt(logical: LogicalFileId, device: DeviceId, until: LedgerTime): VaultPath[] {
    const out: VaultPath[] = [];
    const seen = new Set<LogicalFileId>();
    const pending = [this.canonical(logical)];
    for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
      if (seen.has(current)) continue;
      seen.add(current);
      for (const [original, member] of this.#moveCopies) {
        if (this.canonical(original) !== current) continue;
        const path = this.pathOf(member, device, until);
        if (path !== null) out.push(path);
        pending.push(this.canonical(member));
      }
    }
    return out;
  }

  /**
   * FR-045 (2026-11-22): the device queued the delete of this file's server file because the user
   * moved it out of the synced set. It leaves the device as for an unobserved move, so wherever it
   * now is, and wherever the user takes it next, it is a new logical file (`unobservedMove`). With
   * `place`, the local file that left is the one there, a second local file of the logical file
   * (`#endOneMovedOut`), whether or not its own file stands anywhere.
   */
  leftSyncedSet(
    device: DeviceId,
    logical: LogicalFileId,
    at: LedgerTime,
    place: VaultPath | null = null,
  ): VersionRef | null {
    return this.unobservedMove(device, logical, at, place, place !== null);
  }

  /**
   * Paths on this device whose file holds a later version with the same bytes as this one, in
   * another logical file: the file an unobserved move left behind (`unobservedMove`). The bytes of
   * the moved version are still there.
   */
  carriedOn(device: DeviceId, version: VersionId): readonly VaultPath[] {
    const root = this.dutyRoot(version);
    const logical = this.version(version)?.logical;
    if (logical === undefined) return [];
    const out: VaultPath[] = [];
    for (const [path, ref] of this.#occupants.get(device) ?? []) {
      if (this.canonical(ref.logical) === this.canonical(logical)) continue;
      if (ref.version !== version && this.dutyRoot(ref.version) === root) out.push(path);
    }
    return out;
  }

  // A file moved, unobserved, onto the path of another file that left unobserved (owner decision
  // F2 of 2026-11-22).

  /**
   * The last file the user moved onto each path on each device, when, and what had left that path
   * last before it arrived (null when nothing the ledger knows of had).
   */
  readonly #arrivals = new Map<string, Arrival>();
  /** The last arrival at each path on each device, kept per file that arrived (seed 975). */
  readonly #arrivalsOf = new Map<string, Arrival>();
  /**
   * Each version an unobserved move left at a path that an unobserved delete or move of another
   * file emptied, folded into that other file (`foldMovedOntoVacated`), with what the device last
   * saw at that path and when it left.
   */
  readonly #movedOnto = new Map<VersionId, Vacancy>();

  #noteArrival(device: DeviceId, path: VaultPath, ref: VersionRef, at: LedgerTime): void {
    const left = this.#vacated.get(vacatedKey(device, path)) ?? null;
    const logical = this.canonical(ref.logical);
    const back = this.#cameBack(device, path, logical, left);
    const taken = this.#machineTaken.get(vacatedKey(device, path));
    const arrival = { logical, at, left, ...back, ...(taken === undefined ? {} : { taken }) };
    this.#arrivals.set(vacatedKey(device, path), arrival);
    this.#arrivalsOf.set(`${vacatedKey(device, path)}\u0000${logical}`, arrival);
  }

  /**
   * Owner decision F2 (seed 314): the file now moved onto `path` was the last file moved onto it
   * before, and the last to leave it. It came, left and is back, so what it found there the first
   * time is still what left the path before it: that vacancy is kept, with when the file first came
   * and when it first left, so a rule can ask that the device took in none of it
   * (`#firstVisitUnobserved`). Empty for any other arrival.
   */
  #cameBack(
    device: DeviceId,
    path: VaultPath,
    logical: LogicalFileId,
    left: Vacancy | null,
  ): {
    readonly left?: Vacancy | null;
    readonly first?: { readonly at: LedgerTime; readonly until: LedgerTime };
  } {
    const prior = this.#arrivals.get(vacatedKey(device, path));
    if (prior === undefined || left === null) return {};
    if (this.canonical(prior.logical) !== logical || this.canonical(left.logical) !== logical) {
      return {};
    }
    return { left: prior.left, first: prior.first ?? { at: prior.at, until: left.at } };
  }

  /**
   * For a file that came back to a path (`#cameBack`): the device never took in the move that
   * first brought it there. A device takes in a file's moves in order, so it then took in none of
   * the later ones either. True for a file that came to the path once.
   */
  #firstVisitUnobserved(
    device: DeviceId,
    logical: LogicalFileId,
    path: VaultPath,
    first: { readonly at: LedgerTime; readonly until: LedgerTime } | undefined,
  ): boolean {
    if (first === undefined) return true;
    return this.#host.unobservedMoveOnto(device, logical, path, first.at, first.until);
  }

  /**
   * Owner decision F2: the user removed file A from a path and then moved another file B, which has
   * its own server file, onto that path, and the device took in neither. At its next scan the device
   * still binds the path to A's server file and finds other bytes there. It cannot tell that from an
   * edit of A, so it sends B's bytes as an edit of A's server file, and records a missing item for
   * B's server file at B's old path (FR-045, FR-119). The version `unobservedMove` left for B at the
   * path is folded into A's logical file, so that edit traces and G3 stays one-to-one. The version
   * still replaces B's moved version with the same bytes and stays in B's family, so A's server file
   * joins B's family and an acknowledgement of the edit meets B's duty there (G2, INV-7).
   *
   * Not when the device reports A missing there and durably queued a create of B at the path after
   * the move: it took B up there as a new file (decision AA; `#createQueuedWhereMoved`).
   *
   * Only then: B's move onto the path was the last arrival there and B is still there; what left the
   * path last before B arrived was A; the device took in neither A's removal nor B's move; A is
   * nowhere on the device; and A and B each have a server file of their own or an operation the
   * device durably queued, whose commit will give them one (`#syncedOn`,
   * `#createQueuedBeforeRehomed`).
   */
  foldMovedOntoVacated(
    device: DeviceId,
    moved: LogicalFileId,
    member: VersionRef,
    at: LedgerTime,
  ): void {
    const original = this.canonical(moved);
    const placed = this.version(member.version);
    if (placed === null || !this.#syncedOn(device, original)) return;
    const path = placed.path;
    if (this.occupant(device, path)?.version !== member.version) return;
    const arrival = this.#arrivals.get(vacatedKey(device, path));
    if (arrival === undefined || arrival.left === null) return;
    if (this.canonical(arrival.logical) !== original) return;
    // Seed 255: files that came and went at the path unseen since are not what the device binds.
    const left = this.#vacatedUnobservedFrom(device, path, arrival.left, true) ?? arrival.left;
    const target = this.canonical(left.logical);
    if (target === original) {
      this.#foldAdoptedCopyOverOriginal(device, original, member, left, at);
      return;
    }
    // Seed 5001: as in `foldUnsyncedMovedOntoVacated` (seed 1193), the device reports this file and
    // another one missing at the path, and its startup scan's commit says which of them returned.
    const missing = new Set(
      this.#host.reportedMissingAt(device, path).map((logical) => this.canonical(logical)),
    );
    if (missing.size > 1 && missing.has(target)) return;
    if (missing.has(target) && this.#createQueuedWhereMoved(device, original, path, arrival.at)) {
      return;
    }
    if (!this.#syncedOn(device, target) && !this.#createQueuedBeforeRehomed(device, target)) return;
    if (this.pathOf(target, device) !== null) return;
    if (!this.#leftUnseen(device, target, path, left)) return;
    // The device never bound the path to a file that only passed through it unseen (seed 148).
    if (this.#reachedUnobserved(device, target, path)) return;
    if (!this.#host.unobservedMoveOnto(device, original, path, arrival.at)) return;
    if (!this.#firstVisitUnobserved(device, original, path, arrival.first)) return;
    // Seeds 1895, 2475: as in `foldUnsyncedMovedOntoVacated` (seed 135), a response has since told
    // the device that the file that left is elsewhere, and it binds that file there.
    const since = this.#lastDeliveryOf(device, target);
    if (since !== null && since.at > left.at && since.path !== path) return;
    this.#absorb(member.logical, target, at);
    if (this.canonical(member.logical) !== target) return;
    this.#movedOnto.set(member.version, { ...left, logical: target });
    this.#notePath(device, target, path, at);
  }

  /**
   * Seed 5031: `foldMovedOntoVacated` where the moved file is the adopted conflict copy of the very
   * file that left the path (FR-030). The ledger keeps both under one logical file, but for the device
   * they are two: it binds the path to the original's server file and the copy's path to the copy's.
   * Only when the moved version is that adopted copy (`adoptedVersionOf`), the version that left the
   * path is not, by a removal the device never took in, and the logical file is nowhere else there.
   */
  #foldAdoptedCopyOverOriginal(
    device: DeviceId,
    original: LogicalFileId,
    member: VersionRef,
    left: Vacancy,
    at: LedgerTime,
  ): void {
    const placed = this.version(member.version);
    if (placed === null || placed.replaces === null) return;
    const moved = placed.replaces;
    const adopted = this.#copyFilesOf(original).filter((file) =>
      this.adoptedVersionOf(device, file, moved, at),
    );
    if (adopted.length === 0) return;
    if (adopted.some((file) => this.adoptedVersionOf(device, file, left.version, at))) return;
    if (this.pathOf(original, device) !== null) return;
    if (!this.#leftUnseen(device, original, placed.path, left)) return;
    if (!this.#host.unobservedMoveOnto(device, original, placed.path, left.at)) return;
    this.#absorb(member.logical, original, at);
    if (this.canonical(member.logical) !== original) return;
    this.#movedOnto.set(member.version, { ...left, logical: original });
    this.#notePath(device, original, placed.path, at);
  }

  /**
   * Decision F's same-path rule for a move (2026-11-22, seed 314). The user removed file A from a
   * path and moved onto it a file B the device never took in (no server file, no queued operation),
   * and the device took in neither. For the device, a file it never knew appeared at A's path, as
   * for a save there (`#continuesVacated`): it sends B's bytes as an edit of A's server file. The
   * version `unobservedMove` left for B there is folded into A, recorded as F2's is
   * (`movedOntoFrom`). A file B the device had taken in is F2's (`foldMovedOntoVacated`).
   *
   * Only then: B's move onto the path was the last arrival there and B is still there; what left
   * the path last before B arrived was A, by a removal the device never took in; A is nowhere on
   * the device; and the device never took B in.
   */
  foldUnsyncedMovedOntoVacated(
    device: DeviceId,
    moved: LogicalFileId,
    member: VersionRef,
    at: LedgerTime,
  ): void {
    const original = this.canonical(moved);
    const placed = this.version(member.version);
    if (placed === null || this.#syncedOn(device, original)) return;
    const path = placed.path;
    if (this.occupant(device, path)?.version !== member.version) return;
    const arrival = this.#arrivals.get(vacatedKey(device, path));
    if (arrival === undefined || arrival.left === null) return;
    if (this.canonical(arrival.logical) !== original) return;
    // Seed 335: a file that came and went at the path while the device was not looking is not
    // what the device binds there. The moved file continues the file before it, as a file saved
    // at the path does (`#vacatedUnobserved`).
    const beside = this.#evictedBesideAdoptedCopy(device, path, arrival.left, at);
    const left =
      this.#vacatedUnobservedFrom(device, path, arrival.left, true) ??
      this.#vacatedUnobservedBefore(device, path, arrival.left) ??
      beside?.left ??
      null;
    if (left === null || left.logical === original) return;
    // Seed 1193: the device reports two files missing at this path, this one and another, so it
    // binds the path to both. Which of them its startup scan takes for returning is what its
    // commit says (`foldReturned`), not which of them left last.
    const missing = new Set(
      this.#host.reportedMissingAt(device, path).map((logical) => this.canonical(logical)),
    );
    if (missing.size > 1 && missing.has(left.logical)) return;
    if (!this.#host.unobservedMoveOnto(device, original, path, arrival.at)) return;
    if (!this.#firstVisitUnobserved(device, original, path, arrival.first)) return;
    // Seed 135: the server has since moved the file that left, and the device binds it there.
    const since = this.#lastDeliveryOf(device, left.logical);
    if (since !== null && since.at > left.at && since.path !== path) return;
    this.#absorb(
      member.logical,
      left.logical,
      at,
      beside !== null && beside.left === left ? { device, path: beside.copyPath } : null,
    );
    if (this.canonical(member.logical) !== left.logical) return;
    this.#movedOnto.set(member.version, left);
    this.#notePath(device, left.logical, path, at);
  }

  /**
   * Decision F2 with FR-045 (user-choices seed 779, device C): the file at `path` is the one the user moved
   * there out of the synced set, a move the device took in as a delete, so it is a new logical file
   * (`leftSyncedSet`). Before that the user had removed `left` from the path, a removal the device never
   * took in, and the device still binds the path to it. Once the rule no longer covers the path it finds
   * other bytes there, as an edit of `left`: the moved-out file continues it.
   *
   * Only while that new file has no server file and stands where that move, the last arrival there, put
   * it, and `left`, which left the path last before, is nowhere on the device.
   */
  foldMovedOutOntoVacated(
    device: DeviceId,
    left: LogicalFileId,
    path: VaultPath,
    at: LedgerTime,
  ): boolean {
    const target = this.canonical(left);
    const held = this.occupant(device, path);
    if (held === null || this.pathOf(target, device) !== null) return false;
    const member = this.canonical(held.logical);
    const made = this.#rehomed.get(member);
    if (member === target || this.fileOf(member) !== null || made === undefined) return false;
    if (made.device !== device || made.path !== path) return false;
    const arrival = this.#arrivals.get(vacatedKey(device, path));
    if (arrival === undefined || arrival.left === null || arrival.first !== undefined) return false;
    if (this.canonical(arrival.logical) !== this.canonical(made.original)) return false;
    if (this.canonical(arrival.left.logical) !== target) return false;
    if (!this.#host.movedOutTo(device, made.original, path, made.at)) return false;
    if (!this.#host.unobservedRemovalAt(device, target, path, arrival.left.at)) return false;
    const root = this.#movedVersionBehind(held.version, made.replaced);
    if (root === null) return false;
    this.#absorb(member, target, at);
    if (this.canonical(member) !== target) return false;
    this.#movedOnto.set(root, { ...arrival.left, logical: target });
    this.#notePath(device, target, path, at);
    return true;
  }

  /** The version `unobservedMove` made of `replaced`, when `version` is it or a later save of it. */
  #movedVersionBehind(version: VersionId, replaced: VersionId): VersionId | null {
    let current: VersionId | null = version;
    while (current !== null) {
      if (this.#movedVersions.get(current) === replaced) return current;
      const here: GhostVersion | null = this.version(current);
      current = here?.origin === "save" ? here.replaces : null;
    }
    return null;
  }

  /**
   * FR-030 with FR-119 (seed 418 at 90 actions, device A). The file a scripted disappearance took
   * from `path` (`#vacateEvicted`) was a logical file's own file, and the ledger still has that
   * logical file at one other path on the device: the path of its adopted conflict copy
   * (`adoptedCopy`), where a save in the copy put it once the own file was gone
   * (`#savedInAdoptedCopy`). The device binds that other path to the copy's server file and
   * `path` to the logical file's own server file, so for the device the logical file's own file
   * is nowhere, exactly as when the copy had not been saved in: the file the user moves onto
   * `path` is still that file returning (decision F2).
   *
   * Only then: the version that left `path` last is the one the harness's scripted disappearance
   * took; the device had bound `path` to the logical file (`#reachedUnobserved`); the ledger has
   * the logical file at another path on the device; the file standing there is, by the harness's
   * record of this device's acknowledged copy operation, the version that copy carried or a user
   * save that replaced it in turn (`adoptedVersionOf`); and no file of the logical file stands
   * anywhere else on the device. Returns the vacancy and the adopted copy's path, the one path
   * `#absorb` then lets the two files be held apart by.
   */
  #evictedBesideAdoptedCopy(
    device: DeviceId,
    path: VaultPath,
    left: Vacancy,
    at: LedgerTime,
  ): { readonly left: Vacancy; readonly copyPath: VaultPath } | null {
    const logical = this.canonical(left.logical);
    if (this.#evicted.get(left.version) !== left.at) return null;
    if (this.#reachedUnobserved(device, logical, path)) return null;
    const copyPath = this.pathOf(logical, device);
    if (copyPath === null || copyPath === path) return null;
    const held = this.occupant(device, copyPath);
    if (held === null || held.logical !== logical) return null;
    const adopted = this.#copyFilesOf(logical).some((copy) =>
      this.adoptedVersionOf(device, copy, held.version, at),
    );
    if (!adopted) return null;
    for (const [where, other] of this.#occupants.get(device) ?? []) {
      if (where !== copyPath && this.canonical(other.logical) === logical) return null;
    }
    return { left: { ...left, logical }, copyPath };
  }

  /**
   * The vacancy B's arrival found, when its file left unobserved and is nowhere on the device. Not
   * when that file had itself reached the path only by a move the device never took in
   * (`#reachedUnobserved`, seed 148): the device never bound the path to it, so the file moved
   * there is, to the device, a new file at a path it knows nothing of, and its create starts a new
   * server file (decision F, FR-045), as for a save there (`#leftUnobserved`).
   */
  #vacatedUnobservedBefore(device: DeviceId, path: VaultPath, left: Vacancy): Vacancy | null {
    const logical = this.canonical(left.logical);
    if (this.pathOf(logical, device) !== null) return null;
    if (!this.#leftUnseen(device, logical, path, left)) return null;
    if (this.#reachedUnobserved(device, logical, path)) return null;
    if (this.#endedByDelete(device, logical, left.at)) return null;
    return { ...left, logical };
  }

  /**
   * Whether this file has a server file of its own, or this device durably queued an operation for
   * it, such as the create of a file an earlier unobserved move left (`unobservedMove`), which is
   * sent even after the file vanishes and then gets its own server file.
   */
  #syncedOn(device: DeviceId, logical: LogicalFileId): boolean {
    if (this.fileOf(logical) !== null) return true;
    const target = this.canonical(logical);
    for (const [key, ref] of this.#queued) {
      if (key.startsWith(`${device}/`) && this.canonical(ref.logical) === target) return true;
    }
    return false;
  }

  /**
   * Seed 1938: the file is one an unobserved move left (`unobservedMove`), and the device had found
   * it at its path and durably queued it there as a create before the crash that judged the move
   * (`#rehomedFor`, seed 846). The queue item holds the moved file's version, and the create it will
   * send is this file's, so the device has taken the file in.
   */
  #createQueuedBeforeRehomed(device: DeviceId, logical: LogicalFileId): boolean {
    const made = this.#rehomed.get(this.canonical(logical));
    if (made === undefined || made.device !== device) return false;
    for (const [key, ref] of this.#queued) {
      if (!key.startsWith(`${device}/`)) continue;
      if (this.canonical(ref.logical) !== this.canonical(made.original)) continue;
      const operationId = key.slice(device.length + 1) as OperationId;
      const queuedAt = this.#host.createQueuedAt(device, operationId, made.path);
      if (queuedAt === null || queuedAt >= made.at) continue;
      if (!this.#host.unobservedMoveOnto(device, made.original, made.path, 0, queuedAt)) continue;
      if (this.#savedAfter(made.replaced, ref.version)) return true;
    }
    return false;
  }

  /**
   * Decision AA for a moved file (seed 4131): the device durably queued a create of this logical file
   * at `path` after `arrivedAt`, when the user moved it there. It took the file up there as a new file.
   */
  #createQueuedWhereMoved(
    device: DeviceId,
    logical: LogicalFileId,
    path: VaultPath,
    arrivedAt: LedgerTime,
  ): boolean {
    for (const [key, ref] of this.#queued) {
      if (!key.startsWith(`${device}/`) || this.canonical(ref.logical) !== logical) continue;
      const operationId = key.slice(device.length + 1) as OperationId;
      const queuedAt = this.#host.createQueuedAt(device, operationId, path);
      if (queuedAt !== null && queuedAt > arrivedAt) return true;
    }
    return false;
  }

  /**
   * When `version` is one an unobserved move left at a path another file left unobserved, folded
   * into that file (`foldMovedOntoVacated`): that file, the bytes the device last saw at the path
   * and when they left. Null for any other version.
   */
  movedOntoFrom(version: VersionId): Vacancy | null {
    return this.#movedOnto.get(version) ?? null;
  }

  // Server identity (G3).

  /** The logical file a server file is linked to, or null when the run never explained the file. */
  linkOf(file: FileId): LogicalFileId | null {
    const logical = this.#logicalOfFile.get(file);
    return logical === undefined ? null : this.canonical(logical);
  }

  /** The server file a logical file is linked to. */
  fileOf(logical: LogicalFileId): FileId | null {
    return this.#fileOfLogical.get(this.canonical(logical)) ?? null;
  }

  /** The link is one-to-one and immutable. A second, different link is a violation. */
  #link(file: FileId, logical: LogicalFileId): void {
    const target = this.canonical(logical);
    const known = this.linkOf(file);
    const taken = this.fileOf(target);
    if ((known !== null && known !== target) || (taken !== null && taken !== file)) {
      this.report({
        invariant: "INV-7",
        clause: "G3:conflicting-link",
        message: `server file ${file} cannot link to logical file ${target}: it is linked to ${String(known)} and that logical file is linked to ${String(taken)}`,
      });
      return;
    }
    this.#logicalOfFile.set(file, target);
    this.#fileOfLogical.set(target, file);
  }

  /** The commit of a known operation made a brand-new file holding a copy of this logical file. */
  #linkCopy(file: FileId, of: LogicalFileId): void {
    this.#linkFamily(file, of);
    this.#copyFiles.add(file);
  }

  /** A new server file that holds this logical file's work without being a conflict copy of it. */
  #linkFamily(file: FileId, of: LogicalFileId): LogicalFileId {
    const member = this.#freshLogical();
    this.#link(file, member);
    const original = this.canonical(of);
    const members = this.#copies.get(original) ?? new Set<LogicalFileId>();
    this.#copies.set(original, members.add(member));
    return member;
  }

  isConflictCopyFile(file: FileId): boolean {
    return this.#copyFiles.has(file);
  }

  /** The server files that may hold this logical file's versions: its own and its recorded copies. */
  familyOf(logical: LogicalFileId): ReadonlySet<FileId> {
    const family = new Set<FileId>();
    const seen = new Set<LogicalFileId>();
    const visit = (next: LogicalFileId): void => {
      const current = this.canonical(next);
      if (seen.has(current)) return;
      seen.add(current);
      const file = this.fileOf(current);
      if (file !== null) family.add(file);
      for (const copy of this.#copies.get(current) ?? []) visit(copy);
    };
    visit(logical);
    return family;
  }

  /**
   * Whether one device holds these two logical files at two different paths right now. `beside`
   * names the one place that does not count: the path on one device where `b` stands only as its
   * adopted conflict copy (`#evictedBesideAdoptedCopy`), which that device binds to the copy's
   * server file and not to `b`'s own.
   */
  #heldApart(
    a: LogicalFileId,
    b: LogicalFileId,
    at: LedgerTime,
    beside: { readonly device: DeviceId; readonly path: VaultPath } | null = null,
  ): boolean {
    for (const device of this.#paths.keys()) {
      const first = this.pathOf(a, device, at);
      const second = this.pathOf(b, device, at);
      if (beside !== null && beside.device === device && beside.path === second) continue;
      if (first !== null && second !== null && first !== second) return true;
    }
    return false;
  }

  /**
   * Folds a file the user created into the file the true store already holds at that path with the
   * same bytes (Table C row 3, Table K rows 2 to 4). The link of the surviving file does not change.
   * Two files one device holds at two paths are two files, whatever their bytes (R3-C6).
   */
  #absorb(
    from: LogicalFileId,
    into: LogicalFileId,
    at: LedgerTime,
    beside: { readonly device: DeviceId; readonly path: VaultPath } | null = null,
  ): void {
    const source = this.canonical(from);
    const target = this.canonical(into);
    if (source === target || this.fileOf(source) !== null) return;
    if (this.#heldApart(source, target, at, beside)) return;
    this.#absorbedInto.set(source, target);
    for (const copy of this.#copies.get(source) ?? []) {
      const copies = this.#copies.get(target) ?? new Set<LogicalFileId>();
      this.#copies.set(target, copies.add(copy));
    }
    for (const [device, byLogical] of this.#paths) {
      const history = byLogical.get(source);
      if (history === undefined) continue;
      const merged = [...(byLogical.get(target) ?? []), ...history].sort((a, b) => a.at - b.at);
      byLogical.set(target, merged);
      byLogical.delete(source);
      const path = this.pathOf(target, device, at);
      if (path !== null) {
        this.#notePath(device, target, path, at);
        this.#noteHeldByServer(device, path, at);
      }
    }
  }

  // Read provenance (G4).

  /** Which version a read at the double returned. Null when the harness cannot name those bytes. */
  readProvenance(device: DeviceId, path: VaultPath, contentHash: ContentHash): VersionRef | null {
    const ref = this.occupant(device, path);
    if (ref === null) return null;
    return this.version(ref.version)?.contentHash === contentHash ? ref : null;
  }

  /**
   * The read whose bytes an operation carries. It must have returned these bytes for the file or
   * path the operation names. Two files with identical bytes are told apart by that target.
   */
  provenanceFor(
    device: DeviceId,
    contentHash: ContentHash,
    target: {
      readonly file?: FileId | null;
      readonly path?: VaultPath | null;
      readonly queued?: OperationId | null;
      /** A conflict copy may keep bytes the vault double recorded as a torn write (INV-4). */
      readonly tornAllowed?: boolean;
    },
  ): VersionRef | null {
    const reads = this.#host.readsOf(device, contentHash);
    for (let i = reads.length - 1; i >= 0; i -= 1) {
      const read = reads[i];
      const ref = read?.version;
      if (read === undefined || ref === null || ref === undefined) continue;
      if (!this.#readCounts(device, read.path, contentHash, ref, target.tornAllowed)) continue;
      const logical = this.canonical(ref.logical);
      if (target.file !== null && target.file !== undefined) {
        if (this.linkOf(target.file) === logical) return ref;
        // A read of the copied content may stand for an operation on the copy file. Whether the
        // copy was acknowledged before the operation was sent is judged when it is sent.
        if (this.#carriesToCopy(device, target.file, ref, null)) return ref;
        // A save of the local file a new server file was started from goes to that file.
        if (this.#carriesToContinuation(device, target.file, ref)) return ref;
        if (this.#carriesInherited(device, target.file, ref)) return ref;
        if (this.#carriesBoundInReconcile(device, target.file, ref)) return ref;
        if (this.#carriesToPresent(device, target.file, ref, null)) return ref;
      } else if (target.queued !== null && target.queued !== undefined) {
        const earlier = this.#queued.get(`${device}/${target.queued}`);
        if (earlier !== undefined && this.canonical(earlier.logical) === logical) return ref;
      } else if (target.path !== null && target.path !== undefined) {
        if (read.path === target.path || this.pathOf(logical, device) === target.path) return ref;
      }
    }
    return null;
  }

  /** Bytes a machine wrote are never provenance, apart from a torn write a conflict copy keeps. */
  #readCounts(
    device: DeviceId,
    path: VaultPath,
    contentHash: ContentHash,
    ref: VersionRef,
    tornAllowed = false,
  ): boolean {
    if (this.version(ref.version)?.origin !== "machine") return true;
    return tornAllowed && this.#host.tornWriteAt(device, path, contentHash);
  }

  /** A device durably queued this operation. The queue item inherits the read's provenance. */
  queued(device: DeviceId, operationId: OperationId, ref: VersionRef | null): void {
    if (ref !== null) this.#queued.set(`${device}/${operationId}`, ref);
  }

  /**
   * `device-clone` (SP-122): the target is the same device identity as the source, with identical
   * state. Each copied queue item keeps the source's provenance, and the target's path history of
   * each file is the source's up to the clone.
   */
  clonedQueue(
    source: DeviceId,
    target: DeviceId,
    operationIds: readonly OperationId[],
    at: LedgerTime,
  ): void {
    this.#clones.set(target, { source, at, endedAt: null });
    for (const operationId of operationIds) {
      const ref = this.#queued.get(`${source}/${operationId}`);
      if (ref === undefined) continue;
      this.#queued.set(`${target}/${operationId}`, ref);
    }
    // The target never started, so it has no path history of its own yet.
    const histories = new Map<LogicalFileId, { at: LedgerTime; path: VaultPath | null }[]>();
    for (const [logical, history] of this.#paths.get(source) ?? []) {
      histories.set(
        logical,
        history.filter((entry) => entry.at <= at).map((entry) => ({ ...entry })),
      );
    }
    for (const [logical, history] of this.#paths.get(target) ?? []) {
      histories.set(logical, [...(histories.get(logical) ?? []), ...history]);
    }
    this.#paths.set(target, histories);
  }

  /** The version a queue item holds, from what the device had read when it queued the item. */
  queuedProvenance(device: DeviceId, operationId: OperationId): VersionRef | null {
    return this.#queued.get(`${device}/${operationId}`) ?? null;
  }

  /** An operation left a device. Its bytes and its target must trace to what the user did. */
  operationSent(sent: SentOperation): VersionRef | null {
    if (this.#judged.has(sent.operationId)) return sent.provenance;
    this.#judged.add(sent.operationId);
    const provenance = this.#judgeSent(sent);
    if (provenance !== null) {
      this.#pushed.add(provenance.version);
      this.#judgeExcluded(sent);
    }
    return provenance;
  }

  /**
   * FR-045: content the user saved in a folder the device's own rule excluded by then and ever since is
   * not sent, whatever the operation (`savedUnderStandingRule`). An operation refused otherwise is
   * reported for that. Content of a queued operation that a reconcile offers was queued before.
   */
  #judgeExcluded(sent: SentOperation): void {
    const hash = sent.kind === "merge" ? sent.deviceVersionHash : sent.contentHash;
    if (hash === null) return;
    const path = this.#host.savedUnderStandingRule(sent.device, hash, sent.at);
    if (path === null) return;
    this.report({
      invariant: "INV-7",
      clause: "G4:excluded-content",
      message: `operation ${sent.operationId} from device ${sent.device}: it carries ${hash}, which the user saved at ${path} under a rule of the device that excludes it and still stands (FR-045)`,
    });
  }

  #judgeSent(sent: SentOperation): VersionRef | null {
    const refuse = (clause: string, why: string): null => {
      this.report({
        invariant: "INV-7",
        clause,
        message: `operation ${sent.operationId} from device ${sent.device}: ${why}`,
      });
      return null;
    };
    const unknownFile = (file: FileId): null =>
      refuse(
        "G3:unknown-target",
        `it names server file ${file}, which no explained operation created`,
      );
    switch (sent.kind) {
      case "create":
      case "reconcile-offer":
      case "edit":
      case "conflict-copy":
      case "merge": {
        if (sent.file !== null && this.linkOf(sent.file) === null) return unknownFile(sent.file);
        const hash = sent.kind === "merge" ? sent.deviceVersionHash : sent.contentHash;
        if (hash === null) return null;
        const tornAllowed = sent.kind === "conflict-copy";
        const queued = this.queuedProvenance(sent.device, sent.operationId);
        if (queued === null && sent.file !== null) {
          for (const read of this.#host.readsOf(sent.device, hash)) {
            if (read.version !== null)
              this.#foldReturnedAfterRestart(sent, read.version, read.path);
          }
        }
        if (queued !== null && this.version(queued.version)?.contentHash !== hash) {
          return refuse(
            "G4:wire-bytes",
            `it carries ${hash}, but its queue item holds the bytes of an earlier save (FR-020)`,
          );
        }
        const ref =
          queued ??
          this.provenanceFor(sent.device, hash, {
            file: sent.file,
            path: sent.path,
            tornAllowed,
          }) ??
          this.#offeredFromQueuedMerge(sent, hash);
        if (ref !== null && this.#carriesFor(sent, ref)) return ref;
        const overWrite = this.#savedOverStartedWriteRead(sent, hash);
        if (overWrite !== null) return overWrite;
        const later = ref === null ? this.#offeredAtLaterPath(sent, hash, null) : null;
        if (later !== null) return later;
        const movedOn = ref === null ? this.#offeredWhereRehomedMovedOn(sent, hash) : null;
        if (movedOn !== null) return movedOn;
        const delivered = ref === null ? this.#offeredAtDeliveredPath(sent, hash, null) : null;
        if (delivered !== null) return delivered;
        const atCopy = this.#offeredAtCopyPath(sent, hash);
        if (atCopy !== null) return atCopy;
        const again = this.#offeredSentWorkAgain(sent, hash);
        if (again !== null) return again;
        const followed = this.#offeredWhereMissingFollowed(sent, hash);
        if (followed !== null) return followed;
        // A read returned these bytes for a different file, so the target is the lie.
        const elsewhere = this.#host
          .readsOf(sent.device, hash)
          .some(
            (read) =>
              read.version !== null &&
              this.#readCounts(sent.device, read.path, hash, read.version, tornAllowed),
          );
        if (elsewhere && sent.file !== null) {
          return refuse(
            "G3:conflicting-link",
            `its bytes ${hash} were read from another logical file than ${sent.file} is linked to`,
          );
        }
        return refuse(
          "G4:no-provenance",
          `no read at the vault double returned ${hash} for ${sent.file ?? sent.path ?? "its target"}`,
        );
      }
      case "move": {
        if (sent.file === null || sent.path === null) return null;
        const logical = this.linkOf(sent.file);
        if (logical === null) return unknownFile(sent.file);
        const by = sent.operationId;
        if (
          this.#host.userMoved(sent.device, logical, sent.path, sent.at, by, undefined, sent.file)
        )
          return null;
        if (this.#host.inheritedMoveOf(sent.device, logical, sent.path, by, sent.file)) return null;
        if (this.#movedToCopy(sent.device, sent.file, sent.path, sent.at, by)) return null;
        if (this.#movedToPresent(sent.device, sent.file, sent.path, sent.at, by)) return null;
        if (this.#movedOnAfterReturn(sent, logical, sent.path)) return null;
        return refuse("G4:no-provenance", `the user never moved this file to ${sent.path}`);
      }
      case "folder-move": {
        const by = sent.operationId;
        for (const member of sent.members) {
          const logical = this.linkOf(member.file);
          if (logical === null) return unknownFile(member.file);
          if (
            !this.#host.userMoved(
              sent.device,
              logical,
              member.toPath,
              sent.at,
              by,
              undefined,
              member.file,
            ) &&
            !this.#host.inheritedMoveOf(sent.device, logical, member.toPath, by, member.file) &&
            !this.#movedToCopy(sent.device, member.file, member.toPath, sent.at, by) &&
            !this.#movedToPresent(sent.device, member.file, member.toPath, sent.at, by)
          ) {
            return refuse(
              "G4:no-provenance",
              `the user never moved member ${member.file} to ${member.toPath}`,
            );
          }
        }
        return null;
      }
      case "delete": {
        if (sent.file === null) return null;
        const logical = this.linkOf(sent.file);
        if (logical === null) return unknownFile(sent.file);
        const followsCopy = this.#deleteFollowsCopyOf(sent.device, logical, sent.at);
        if (!followsCopy && this.#host.userAskedToDelete(sent.device, logical, sent.at))
          return null;
        if (this.#deletedToCopy(sent.device, sent.file, sent.at)) return null;
        if (this.#host.inheritedDeleteOf(sent.device, logical, sent.at)) return null;
        if (this.#host.userDeletedAdoptedCopy(sent.device, sent.file, sent.at)) return null;
        if (followsCopy && this.#host.userDeletedWrittenBack(sent.device, logical, sent.at)) {
          return null;
        }
        // Decisions AP and G (seed 1016): the clone's source had retargeted the copied delete item
        // to the conflict copy its user's delete followed.
        const inherited = this.#host.inheritedFileDeleteFrom(
          sent.device,
          sent.operationId,
          sent.file,
          sent.at,
        );
        if (inherited !== null && this.#deletedToCopy(inherited.source, sent.file, inherited.at)) {
          return null;
        }
        // FR-030 (seed 3626): or the source's user deleted the copy the source had adopted.
        if (
          inherited !== null &&
          this.#host.userDeletedAdoptedCopy(inherited.source, sent.file, inherited.at)
        ) {
          return null;
        }
        if (this.#inheritedDeleteFollowsCreate(sent.device, sent.operationId, sent.file, sent.at))
          return null;
        this.report({
          invariant: "INV-3",
          clause: "G4:unrequested-delete",
          message: `operation ${sent.operationId} from device ${sent.device} deletes ${sent.file}, and the user never asked for that (FR-045)`,
        });
        return null;
      }
      default:
        return sent.kind satisfies never;
    }
  }

  /**
   * FR-119 with decisions F and F2 (seed 5914): the file was moved unseen onto a path another file
   * had left, so the ledger folded it into that file (`foldMovedOntoVacated`), but the device never
   * looked at that path before the user moved it back to where the device last saw it. For the device
   * it never left, so the user's move of it from there is the bound file's. The moves themselves are
   * the ledger's to say (`returnedThenMovedOn`).
   */
  #movedOnAfterReturn(sent: SentOperation, logical: LogicalFileId, toPath: VaultPath): boolean {
    for (const [member, made] of this.#rehomed) {
      if (made.device !== sent.device || made.at >= sent.at) continue;
      if (this.canonical(made.original) !== logical) continue;
      const into = this.canonical(member);
      if (into === logical || into === member) continue;
      if (this.#host.returnedThenMovedOn(sent, logical, into, made, toPath)) return true;
    }
    return false;
  }

  /**
   * FR-068 (seed 627): a reconcile offer marked as coming from a queued operation may carry a queued
   * merge's merged content, which no read returned. It holds the device's own version that a merge
   * this device sent, computed by the merge double, was made from.
   */
  #offeredFromQueuedMerge(sent: SentOperation, hash: ContentHash): VersionRef | null {
    if (sent.kind !== "reconcile-offer" || !sent.fromQueuedOperation) return null;
    return this.#host.queuedMergeProvenance(sent.device, hash, sent.at);
  }

  /** The version an operation holds must belong to the file or path the operation names. */
  /**
   * FR-125, SP-331 (seed 414): a conflict copy of `sent.file` may carry a new file the user saved
   * while the device was down at the path where a pulled write of that file had started: after the
   * crash the write found content that is neither the old nor the new and preserves it as a copy.
   * Only when that file of the user's started at that path with a save on this device, has no server
   * file of its own, and the file being copied was delivered to this device for that path before
   * the crash that the save fell in.
   */
  /** The version of a read before `sent` that `#savedOverStartedWrite` accepts, if any. */
  #savedOverStartedWriteRead(sent: SentOperation, hash: ContentHash): VersionRef | null {
    if (sent.kind !== "conflict-copy") return null;
    for (const read of this.#host.readsOf(sent.device, hash)) {
      const version = read.version;
      if (version === null || read.at >= sent.at) continue;
      if (this.#savedOverStartedWrite(sent, version)) return version;
    }
    return null;
  }

  #savedOverStartedWrite(sent: SentOperation, ref: VersionRef): boolean {
    if (sent.kind !== "conflict-copy" || sent.file === null) return false;
    const target = this.linkOf(sent.file);
    const logical = this.canonical(ref.logical);
    if (target === null || logical === target) return false;
    const own = this.fileOf(logical);
    if (own !== null && !this.#copiedOverSameWrite(sent, own, ref)) return false;
    let root = this.version(ref.version);
    while (root !== null && root.replaces !== null) root = this.version(root.replaces);
    if (root === null || root.device !== sent.device) return false;
    const saved = root;
    return (
      (saved.origin === "save" &&
        this.#deliveriesOf("path", sent.device, saved.path).some(
          (d) =>
            d.at < saved.at &&
            this.linkOf(d.file) === target &&
            this.#host.downSince(sent.device, d.at, saved.at),
        )) ||
      // With a server file of its own it is a later copy over that same write (seeds 3493, 5955).
      this.#movedOverStartedWrite(sent, ref, target)
    );
  }

  /**
   * FR-125 with FR-119 (seeds 950, 30): the file found over the started write is one the user
   * moved onto that path while the device was down, a move the device never took in, so it is a new
   * file there with no server file of its own (`unobservedMove`), and the copy carries it as it
   * carries a file saved there. Only when the harness recorded that move of this very file onto
   * the path, the file being copied was delivered to this device for that path before the crash the
   * move fell in, and every version at the path since the move is the user's save or the version
   * that stands for the move: nothing a machine wrote there.
   *
   * The same for a move made while the device ran, between the read that found the path free and the
   * crash (seed 2730): the write had put nothing at the path since the delivery, and the device lost
   * its event list in that crash and never took the move in, so after the restart the file is
   * found over the started write all the same. How the moved file itself began, by a save or with a
   * server file's content, is not asked: what the copy carries is the file the user moved there.
   */
  #movedOverStartedWrite(sent: SentOperation, ref: VersionRef, target: LogicalFileId): boolean {
    let first = this.version(ref.version);
    if (first === null || first.device !== sent.device) return false;
    const path = first.path;
    let moved: GhostVersion | null = null;
    for (;;) {
      moved = first.replaces === null ? null : this.version(first.replaces);
      if (moved === null || moved.device !== sent.device) return false;
      if (moved.path !== path) break;
      if (first.origin !== "save") return false;
      first = moved;
    }
    // The first version at the path is the user's save there, or stands for the moved bytes.
    if (first.origin !== "save" && first.contentHash !== moved.contentHash) return false;
    const from = moved;
    const arrived = first.at;
    return this.#deliveriesOf("path", sent.device, path).some(
      (d) =>
        this.linkOf(d.file) === target &&
        (this.#host.movedOntoWhileDown(sent.device, from.logical, path, d.at, arrived) ||
          (this.#host.unobservedMoveOnto(sent.device, from.logical, path, d.at, arrived) &&
            this.#host.restartedBetween(sent.device, d.at, sent.at) &&
            !this.#machineWroteAt(sent.device, path, d.at, arrived))),
    );
  }

  /** Whether a machine put a file at this path on this device between the two ledger times. */
  #machineWroteAt(
    device: DeviceId,
    path: VaultPath,
    after: LedgerTime,
    before: LedgerTime,
  ): boolean {
    const stays = this.#stays.get(vacatedKey(device, path)) ?? [];
    return stays.some((s) => s.by !== "user" && s.since > after && s.since < before);
  }

  /**
   * FR-125, data-model 3.6 (seed 768): content the resumed write finds after its copy was
   * acknowledged "is handled the same way again", so the user's next save of that same local file
   * goes out as a second conflict copy of the same file. The user's file then already has a server
   * file, `own`: the first copy. That is accepted only when `own` is a conflict copy this very
   * device's conflict-copy operation on the same file `sent.file` created, carrying an earlier
   * version of the same logical file; the server's answer naming `own` reached the device before
   * this copy was sent; and the version carried now is a later save that replaced that earlier
   * version save by save, at the same path, with no machine write between. A file with an ordinary
   * server file of its own, a save in another local file, and a copy of another file stay refused.
   */
  #copiedOverSameWrite(sent: SentOperation, own: FileId, ref: VersionRef): boolean {
    if (!this.#copyFiles.has(own)) return false;
    const made = this.#host.lineOf(own)[0];
    const first = made === undefined ? null : this.#host.sentOperation(made.operationId);
    if (first === null || first.kind !== "conflict-copy" || first.device !== sent.device) {
      return false;
    }
    const copied = first.provenance;
    if (first.file !== sent.file || copied === null || copied.version === ref.version) return false;
    if (this.canonical(copied.logical) !== this.canonical(ref.logical)) return false;
    const acknowledged = this.#host
      .copiesAcknowledged(sent.device, own, sent.at)
      .some((version) => version.version === copied.version);
    if (!acknowledged || !this.#savedAfter(ref.version, copied.version)) return false;
    return this.version(ref.version)?.path === this.version(copied.version)?.path;
  }

  /**
   * Owner decision F2 for a file moved around while the device was down and back onto its bound
   * path after the restart (seed 559 at 228 actions). The restart judged the moves it missed: the
   * file became a new logical file (`unobservedMove`) and left the device, as it was then at
   * another path. The user then moved it back onto the path the device binds to its server file,
   * with the device running but not yet having read that path. The device cannot tell it from the
   * bound file edited, and sends its bytes as an edit of that server file (decision F: no rename
   * detection), so the member folds into the file it was moved from. All must hold:
   * - the operation names the server file of the original, and the bytes it carries were read at
   *   `path` (the read's path) from the member that unobserved move left of it, which is now
   *   at `path`;
   * - the original is nowhere on the device and left `path` by a user delete or move the device
   *   never took in, and the member's last arrival there came after the restart that judged it;
   * - no read on the device returned any bytes at `path` between the original leaving and the
   *   member arriving: the device never saw the path empty or held by another file;
   * - the device durably queued nothing for the member (`#syncedOn`).
   * A path the device read meanwhile, a member that arrived any other way, or a file the user
   * started there is a new file and stays unexplained.
   */
  #foldReturnedAfterRestart(sent: SentOperation, ref: VersionRef, path: VaultPath): void {
    if (sent.file === null) return;
    const owner = this.linkOf(sent.file);
    const member = this.canonical(ref.logical);
    if (owner === null || owner === member) return;
    const made = this.#rehomed.get(member);
    if (made === undefined || made.device !== sent.device) return;
    if (this.canonical(made.original) !== owner) return;
    if (this.version(ref.version)?.device !== sent.device) return;
    if (this.pathOf(member, sent.device) !== path) return;
    if (this.pathOf(owner, sent.device) !== null) return;
    if (this.#syncedOn(sent.device, member)) return;
    const left = this.#vacatedBy.get(`${vacatedKey(sent.device, path)}\u0000${owner}`);
    if (left === undefined) return;
    if (!this.#host.unobservedRemovalAt(sent.device, owner, path, left.at)) return;
    const arrival = this.#arrivals.get(vacatedKey(sent.device, path));
    if (arrival === undefined || this.canonical(arrival.logical) !== member) return;
    if (arrival.at <= made.at || arrival.at <= left.at) return;
    for (const version of this.#versions.values()) {
      if (version.device !== sent.device) continue;
      const seen = this.#host
        .readsOf(sent.device, version.contentHash)
        .some((r) => r.path === path && r.at > left.at && r.at < arrival.at);
      if (seen) return;
    }
    const held = this.occupant(sent.device, path);
    const arrived = held === null ? null : this.#firstAtPath(held, path);
    if (arrived === null) return;
    this.#absorb(member, owner, sent.at);
    if (this.canonical(member) !== owner) return;
    this.#movedOnto.set(arrived.version, { ...left, logical: owner });
    this.#notePath(sent.device, owner, path, sent.at);
  }

  #carriesFor(sent: SentOperation, ref: VersionRef): boolean {
    const logical = this.canonical(ref.logical);
    if (sent.file !== null) {
      return (
        this.linkOf(sent.file) === logical ||
        this.#carriesToCopy(sent.device, sent.file, ref, sent.at) ||
        this.#carriesToContinuation(sent.device, sent.file, ref) ||
        this.#carriesInherited(sent.device, sent.file, ref) ||
        this.#sentBoundInReconcile(sent.device, sent.file, ref) ||
        this.#carriesToPresent(sent.device, sent.file, ref, sent.at)
      );
    }
    if (sent.path === null) return false;
    if (this.pathOf(logical, sent.device) === sent.path) return true;
    if (this.#offeredWhereSaved(sent, ref)) return true;
    if (this.#offeredWhereFollowed(sent, ref, sent.path)) return true;
    if (this.#createdWhereReconcileLeftIt(sent, ref)) return true;
    if (this.#createdOverLostStore(sent, ref)) return true;
    if (this.#movedAwayAfterOwnCopy(sent, ref)) return true;
    if (this.#standsReleased(sent, ref, sent.path)) return true;
    if (this.#ownCopyReleased(sent, ref, sent.path)) return true;
    if (this.#rehomedFor(sent, ref) !== null) return true;
    if (this.#offeredQueuedCreateAgain(sent, ref)) return true;
    if (this.#createdWhereReconcileUnbound(sent, ref)) return true;
    if (this.#createdWhereUserPutIt(sent, ref)) return true;
    if (this.#createdOfReleasedFile(sent, ref)) return true;
    if (this.#createdOfSaveUnderRule(sent, ref)) return true;
    if (this.#offeredAdoptedCopyWhereItLies(sent, ref)) return true;
    // A queued operation keeps the path it was read at, even if the user renames it later (FR-020).
    const hash = this.version(ref.version)?.contentHash;
    if (hash === undefined) return false;
    if (this.#offeredAtLaterPath(sent, hash, logical) !== null) return true;
    if (this.#offeredWhereItLies(sent, ref)) return true;
    if (this.#offeredAtDeliveredPath(sent, hash, logical) !== null) return true;
    return this.#host.readsOf(sent.device, hash).some((read) => {
      if (read.path !== sent.path || read.version === null || read.at >= sent.at) return false;
      if (this.canonical(read.version.logical) !== logical) return false;
      return this.pathOf(logical, sent.device, read.at) === sent.path;
    });
  }

  /**
   * The device that durably queued this create at `path`, and when: the sender, or the device a
   * `device-clone` copied its queue from before the copy was made (decision AP). Null when neither
   * queued it there.
   */
  #createTakenUp(
    sent: SentOperation,
    path: VaultPath,
  ): { readonly device: DeviceId; readonly at: LedgerTime } | null {
    if (sent.kind !== "create" || sent.file !== null) return null;
    const own = this.#host.createQueuedAt(sent.device, sent.operationId, path);
    if (own !== null) return { device: sent.device, at: own };
    const clone = this.#clones.get(sent.device);
    if (clone === undefined) return null;
    const at = this.#host.createQueuedAt(clone.source, sent.operationId, path);
    return at !== null && at < clone.at ? { device: clone.source, at } : null;
  }

  /**
   * FR-020: a create keeps the path it was queued at. It was durably queued there holding this very
   * version, of a file the user's own save or move had brought to that path and that stood there then,
   * though the ledger has recorded the logical file elsewhere since. Either the device its queue was
   * copied from queued it (decision AP; seed 4136), or the user's move there came before the device
   * took the file's delete in and the file has been live again since, so the device wrote it at its
   * server path (decision AD; seed 4001). A file the machine put at the path, and a create for a move
   * the device took in, are not these cases. Whether a second server file may start from it is judged
   * when it commits (G5).
   */
  #createdWhereUserPutIt(sent: SentOperation, ref: VersionRef): boolean {
    if (sent.path === null) return false;
    const taken = this.#createTakenUp(sent, sent.path);
    if (taken === null || taken.at >= sent.at) return false;
    if (this.queuedProvenance(sent.device, sent.operationId)?.version !== ref.version) return false;
    if (this.#stayAt(taken.device, sent.path, taken.at)?.by !== "user") return false;
    return (
      taken.device !== sent.device ||
      this.#movedBeforeDeleteTakenIn(sent, this.canonical(ref.logical), sent.path)
    );
  }

  /**
   * Decision I for the device's own file (seed 5079): the device moved its local file to where the
   * server has the file, a selective-sync rule of the device covering that path took its binding,
   * and once the rule ended it met the file there as one it does not know. The create names the path
   * where the logical file's own server file, no copy, is live, in the revision the server made of
   * this device's own operation carrying this very version, so it makes nothing new there. Only when
   * the device was answered that operation, then moved the file there itself, under a rule covering
   * the path that ended before it durably queued the create there, with this very version, which the
   * harness still has lying there.
   */
  #createdOfReleasedFile(sent: SentOperation, ref: VersionRef): boolean {
    if (sent.kind !== "create" || sent.file !== null || sent.path === null) return false;
    const { device, path } = sent;
    const queuedAt = this.#host.createQueuedAt(device, sent.operationId, path);
    if (queuedAt === null) return false;
    const lifted = this.#host.exclusionLiftedBefore(device, path, queuedAt);
    const stay = this.#stayAt(device, path, queuedAt);
    if (lifted === null || stay === null || stay.by === "user") return false;
    if (stay.since <= lifted.began || stay.since >= lifted.ended) return false;
    if (this.queuedProvenance(device, sent.operationId)?.version !== ref.version) return false;
    if (this.occupant(device, path)?.version !== ref.version) return false;
    const file = this.fileOf(this.canonical(ref.logical));
    if (file === null || this.#copyFiles.has(file)) return false;
    const now = this.#host.lineOf(file).at(-1);
    if (now?.state !== "live" || now.path !== path) return false;
    if (now.contentHash !== sent.contentHash) return false;
    const made = this.#host.sentOperation(now.operationId);
    if (made?.device !== device || made.provenance?.version !== ref.version) return false;
    return this.#host.acknowledgedBefore(device, now.operationId, stay.since);
  }

  /**
   * FR-041 with FR-066 (user-choices seed 1246, a clone): the device itself moved the local file from where
   * the ledger has it to a path at which an acknowledgement, its own or its source's before the copy, had
   * named its very server file, and the server holds the file elsewhere since. A cold-start reconcile
   * offers the file where it lies: the version the harness last returned at that path, with the
   * bytes the device moved there, which it has not moved on.
   */
  #offeredWhereFollowed(sent: SentOperation, ref: VersionRef, path: VaultPath): boolean {
    if (sent.kind !== "reconcile-offer" || sent.contentHash === null) return false;
    if (sent.fromQueuedOperation !== true) return false;
    const { device } = sent;
    const logical = this.canonical(ref.logical);
    const file = this.fileOf(logical);
    if (file === null || this.#copyFiles.has(file)) return false;
    if (this.version(ref.version)?.contentHash !== sent.contentHash) return false;
    if (!this.#serverFileElsewhere(logical, path)) return false;
    const at = this.#host.ownMoveStands(device, path, sent.contentHash, ref.version, sent.at);
    if (at === null || this.pathOf(logical, device, at.at) !== at.from) return false;
    return this.#host.acknowledgedAt(device, file, path, at.at);
  }

  /**
   * FR-030 with FR-066 (seed 886, recovery): the device's own operation ended as a conflict copy, which it
   * was told of, and it then moved its local file to the copy's path itself. A cold-start reconcile that
   * began after that move, and ends every binding, offers the untouched bytes there. The ledger keeps the
   * logical file where the user saved it. Only an offer read at the path, of exactly the version that
   * operation carried, standing there since that move, while the copy is live there with those bytes, so
   * the offer can make nothing new. Other bytes, a copy changed or moved since, a file the user put there,
   * no answer before the move and no reconcile since it stay reported.
   */
  #offeredAdoptedCopyWhereItLies(sent: SentOperation, ref: VersionRef): boolean {
    if (sent.kind !== "reconcile-offer" || sent.file !== null || sent.path === null) return false;
    if (sent.fromQueuedOperation === true) return false;
    const { device, path } = sent;
    const began = this.#host.lastReconcileStart(device, sent.at);
    const stay = this.#stayAt(device, path, sent.at);
    if (began === null || stay === null || stay.by !== "machine" || stay.since >= began)
      return false;
    if (this.occupant(device, path)?.version !== ref.version) return false;
    const owner = this.canonical(ref.logical);
    const copy = this.fileOf(owner);
    const copies = [
      ...this.#copyFilesOf(owner),
      ...(copy !== null && this.#copyFiles.has(copy) ? [copy] : []),
    ];
    return copies.some((file) => {
      const line = this.#host.lineOf(file);
      const now = line.at(-1);
      if (now?.state !== "live" || now.path !== path || now.contentHash !== sent.contentHash)
        return false;
      const made = line[0] === undefined ? null : this.#host.sentOperation(line[0].operationId);
      return (
        made?.device === device &&
        made.provenance?.version === ref.version &&
        this.#host.acknowledgedBefore(device, made.operationId, stay.since)
      );
    });
  }

  /**
   * Decision I with FR-066 (user-choices seed 46): the user saved the file where it stood while a rule of the
   * device covered that path, and a cold-start reconcile of the device began and dropped its binding under
   * the rule. Once the rule ended the device met the user's file there as one it does not know: the
   * create it durably queued at exactly that path carries that very save, whatever the server has there.
   * A save made before the rule or after it ended, no reconcile under it, a rule still in force, a save at
   * another path and an edit naming the file are not this case.
   *
   * The same for content the device itself wrote there before the rule, untouched, while the server has that
   * file live at exactly that path with exactly those bytes when the create is sent: it can bring nothing
   * new (the reconcile began after the write).
   */
  #createdOfSaveUnderRule(sent: SentOperation, ref: VersionRef): boolean {
    if (sent.kind !== "create" || sent.file !== null || sent.path === null) return false;
    const { device, path } = sent;
    const queuedAt = this.#host.createQueuedAt(device, sent.operationId, path);
    if (queuedAt === null) return false;
    if (this.queuedProvenance(device, sent.operationId)?.version !== ref.version) return false;
    const lifted = this.#host.exclusionLiftedBefore(device, path, queuedAt);
    const saved = this.version(ref.version);
    if (lifted === null || saved === null) return false;
    if (saved.device !== device || saved.path !== path) return false;
    if (saved.origin === "applied") {
      const file = this.fileOf(saved.logical);
      const now = file === null ? undefined : this.#host.lineOf(file).at(-1);
      if (now === undefined || now.state !== "live" || now.path !== path) return false;
      if (now.contentHash !== saved.contentHash || saved.at >= lifted.began) return false;
      return this.#host.reconcileOpenDuring(device, saved.at, lifted.began, lifted.ended);
    }
    if (saved.origin !== "save" || saved.at <= lifted.began || saved.at >= lifted.ended)
      return false;
    return this.#host.reconcileOpenDuring(device, lifted.began, lifted.began, lifted.ended);
  }

  /**
   * Decision F with FR-066 (seeds 2578, 1306). The ledger has a file the user starts where a file left
   * unobserved continue the file that left, because the device still binds the path to it. A cold-start
   * reconcile removes every binding the device had and binds again from what the server tells it, so
   * when the last response since that reconcile began, and before the user's save, told the device the
   * file is at another path, it binds nothing here and sends the new file as a create.
   *
   * Only a create at the path, carrying the save that started the file there or a later one save by
   * save, with the reconcile begun after the file left. No delivery of the file since, one at this very
   * path, another device's reconcile and one begun before the file left stay reported, as does the
   * same content sent as an edit of another file.
   */
  #createdWhereReconcileUnbound(sent: SentOperation, ref: VersionRef): boolean {
    if (sent.kind !== "create" || sent.file !== null || sent.path === null) return false;
    const owner = this.canonical(ref.logical);
    const file = this.fileOf(owner);
    const from = this.version(ref.version)?.path ?? sent.path;
    const started = this.#startOfSaves(ref.version, sent.device, from);
    const left = started === null ? undefined : this.#continued.get(started.version);
    if (file === null || started === null || left === undefined) return false;
    // The user moved the new file on before the device took it up (seed 4320).
    if (from !== sent.path) {
      const takenUp = this.#takenUpAt(sent, sent.path);
      const held = this.queuedProvenance(sent.device, sent.operationId)?.version;
      if (takenUp >= sent.at || held !== ref.version) return false;
      const to = this.#host.userMovedAwayTo(sent.device, owner, from, started.at, takenUp);
      if (to !== sent.path) return false;
    }
    if (this.canonical(left.logical) !== owner) return false;
    const began = this.#host.lastReconcileStart(sent.device, started.at);
    if (began === null || began <= left.at) return false;
    let last: Delivery | undefined;
    for (const delivery of this.#deliveriesTo(sent.device)) {
      if (delivery.file !== file || delivery.at <= began || delivery.at >= started.at) continue;
      if (last === undefined || delivery.at > last.at) last = delivery;
    }
    return last !== undefined && last.path !== sent.path && last.path !== from;
  }

  /** The first of the run of user saves at `path` on this device that ends with `version`, or null. */
  #startOfSaves(version: VersionId, device: DeviceId, path: VaultPath): GhostVersion | null {
    let found = this.version(version);
    for (let steps = 0; found !== null && steps <= this.#versions.size; steps += 1) {
      if (found.origin !== "save" || found.device !== device || found.path !== path) return null;
      if (found.replaces === null) return found;
      found = this.version(found.replaces);
    }
    return null;
  }

  /**
   * The same for an edit or a conflict copy of a server file (seeds 4881, 5526, 5676): the device, or
   * the device a `device-clone` copied its queue from, sent that operation, it was explained as
   * carrying this very version, and this device had no answer to it. The offer is at a path where a
   * response had given the file the operation names to the device, or to the one it was copied from
   * or whose operation made that file, and carries its bytes. Returns the version.
   */
  #offeredSentWorkAgain(sent: SentOperation, hash: ContentHash): VersionRef | null {
    if (sent.kind !== "reconcile-offer" || !sent.fromQueuedOperation) return null;
    if (sent.file !== null || sent.path === null) return null;
    const { device, path } = sent;
    const source = this.#clones.get(device)?.source ?? null;
    for (const work of this.#host.contentSentBefore(hash, sent.at)) {
      const ref = work.provenance;
      if (ref === null || work.file === null) continue;
      const mine =
        work.device === device ||
        (work.device === source &&
          this.queuedProvenance(device, work.operationId)?.version === ref.version);
      if (!mine || this.#host.acknowledgedBefore(device, work.operationId, sent.at)) continue;
      const line = this.#host.lineOf(work.file);
      const made = this.#host.sentOperation(line[0]?.operationId ?? sent.operationId);
      const given =
        (line[0]?.path === path && (made?.device === device || made?.device === source)) ||
        [device, ...(source === null ? [] : [source])].some((to) =>
          this.#deliveriesOf("path", to, path).some((d) => d.file === work.file && d.at < sent.at),
        );
      if (given) return ref;
    }
    return null;
  }

  /**
   * FR-068 with FR-119 (seed 5431): an offer of queued work of a missing file where the pulled entries
   * took its binding (`missingFollowedTo`), whatever the user started at the old path since. Only a
   * queue item of this device, not acknowledged, holding these bytes as the user saved them there.
   */
  #offeredWhereMissingFollowed(sent: SentOperation, hash: ContentHash): VersionRef | null {
    if (sent.kind !== "reconcile-offer" || !sent.fromQueuedOperation) return null;
    if (sent.file !== null || sent.path === null) return null;
    const { device, path } = sent;
    const prefix = `${device}/`;
    for (const [key, ref] of this.#queued) {
      if (!key.startsWith(prefix)) continue;
      const version = this.version(ref.version);
      if (version === null || version.origin !== "save" || version.device !== device) continue;
      if (version.contentHash !== hash || version.at >= sent.at) continue;
      const operationId = key.slice(prefix.length) as OperationId;
      if (this.#host.acknowledgedBefore(device, operationId, sent.at)) continue;
      const owner = this.canonical(ref.logical);
      const file = this.fileOf(owner);
      if (file === null) continue;
      if (this.#host.missingFollowedTo(device, owner, file, version.path, path, sent.at))
        return ref;
    }
    return null;
  }

  /**
   * FR-068 (seed 1656): a reconcile offers the content of a queued create the device already sent,
   * where that create was sent for, whatever became of the local file since. The create's own send
   * was explained as carrying this very version, and the device never had its answer. Another path,
   * another version, a create that was not explained and one acknowledged before the offer stay
   * judged by the rules below.
   */
  #offeredQueuedCreateAgain(sent: SentOperation, ref: VersionRef): boolean {
    if (sent.kind !== "reconcile-offer" || !sent.fromQueuedOperation || sent.file !== null) {
      return false;
    }
    const prefix = `${sent.device}/`;
    for (const [key, queued] of this.#queued) {
      if (!key.startsWith(prefix) || queued.version !== ref.version) continue;
      const operationId = key.slice(prefix.length) as OperationId;
      const create = this.#host.sentOperation(operationId);
      if (create === null || create.kind !== "create" || create.device !== sent.device) continue;
      if (create.at >= sent.at || create.path !== sent.path) continue;
      if (create.provenance?.version !== ref.version) continue;
      if (create.contentHash !== sent.contentHash) continue;
      if (!this.#host.acknowledgedBefore(sent.device, operationId, sent.at)) return true;
    }
    return false;
  }

  /**
   * FR-063 and FR-066 (seed 856 at full length): a device that lost its store keeps every local
   * file and puts what the server does not hold on the server as new content, never losing the
   * latest version. The harness destroyed this device's store while the local file at the create's
   * path held a save of this logical file, and the server's file of it was then elsewhere: every
   * delivery of that server file to this device after the loss and before the create, and there is
   * at least one, names another path. So the rebuilt store binds the server file there and nothing
   * at this path (as `#rebuiltStoreBindsElsewhere`, seed 246), and the device creates the local file
   * it kept. The create must carry a save the user made at that path on this device that replaced,
   * save by save at that path, a save made there before the loss.
   *
   * Nothing wider: no store loss, a version first saved at the path after the loss, a version
   * another device or a machine wrote, no delivery of the server file since the loss, or one at the
   * create's path, all leave the create to the other rules (decision J's audit cases stay reported).
   */
  #createdOverLostStore(sent: SentOperation, ref: VersionRef): boolean {
    if (sent.kind !== "create" || sent.file !== null || sent.path === null) return false;
    const destroyed = this.#storeDestroyedAt.get(sent.device);
    if (destroyed === undefined || destroyed >= sent.at) return false;
    const file = this.fileOf(this.canonical(ref.logical));
    if (file === null) return false;
    const since = this.#deliveriesTo(sent.device).filter(
      (d) => d.file === file && d.at > destroyed && d.at < sent.at,
    );
    if (since.length === 0 || since.some((d) => d.path === sent.path)) return false;
    const seen = new Set<VersionId>();
    let current: VersionId | null = ref.version;
    while (current !== null && !seen.has(current)) {
      seen.add(current);
      const version = this.version(current);
      if (
        version === null ||
        version.origin !== "save" ||
        version.device !== sent.device ||
        version.path !== sent.path ||
        version.at >= sent.at
      ) {
        return false;
      }
      if (version.at < destroyed) return true;
      current = version.replaces;
    }
    return false;
  }

  /**
   * Owner decision J (2026-11-22, seed 818): the create that `#duplicatedByReconcile` links, judged
   * when it is sent. In the reconcile the device offered the file's content at its old path, the
   * server committed the offer there as the file's server file, and the device fetched that file at
   * the old path, so the ledger records the logical file there; the user's own file is still at the
   * path the user moved it to, and the device creates it there. Only for a create that names the
   * path where the ledger itself has that logical file's bytes on this device, when the logical file
   * has a server file and the reconcile that finished last before the create offered the file and
   * left the duplicate (`#reconcileLeftDuplicate`, the conditions `#duplicatedByReconcile` asks).
   * `ref` is the version the create carries.
   */
  #createdWhereReconcileLeftIt(sent: SentOperation, ref: VersionRef): boolean {
    if (sent.kind !== "create" || sent.file !== null || sent.path === null) return false;
    const logical = this.canonical(ref.logical);
    const file = this.fileOf(logical);
    if (file === null) return false;
    const held = this.occupant(sent.device, sent.path);
    if (held === null || this.canonical(held.logical) !== logical) return false;
    return this.#reconcileLeftDuplicate(
      sent.device,
      logical,
      file,
      sent.path,
      sent.at,
      ref.version,
    );
  }

  /**
   * Owner decision J: the device's last reconcile finished before `at` offered this logical file,
   * and in it either the user moved the file to `path` with no move queued for it since, or the
   * device was given the file's server file at another path than the one it offered the file at.
   *
   * The second half is the file a pulled change moved under the reconcile: the device offered its
   * local file at one path and fetched the server's file at another, so it keeps the file twice,
   * and the create is of the local file it offered. So the delivery must name a path other than
   * the offer's, and `carried`, the version the create carries, must be the version that offer
   * carried or a save that replaced it in turn. The file's ordinary delivery at the path it was
   * offered at duplicates nothing: a rename the user makes after the reconcile is a move, and a
   * create sent for it stays unexplained (checker audit F2, finding 1). So does a create of the
   * file the device fetched.
   *
   * A reconcile that had not read the file yet when the user moved it offers nothing of it. The
   * device finds the old path empty and fetches the server's file there, so the waiting rename
   * moved no file it holds, and the moved file is recorded as a new one (seed 686). That is
   * decision J's duplicate too (`fetchedWhereMovedFrom`).
   */
  #reconcileLeftDuplicate(
    device: DeviceId,
    owner: LogicalFileId,
    file: FileId,
    path: VaultPath,
    at: LedgerTime,
    carried: VersionId,
  ): boolean {
    const window = this.#host.reconcileBefore(device, at);
    if (window === null) return false;
    const offers = this.#host.offersInReconcile(device, owner, window);
    if (offers.length === 0) {
      return (
        this.#host.fetchedWhereMovedFrom(device, owner, file, path, window, at) ||
        this.#host.excludedWhereMovedFrom(device, owner, path, window, at)
      );
    }
    if (this.#host.unrecordedMoveInto(device, owner, path, window, at)) return true;
    const offeredAt = offers.flatMap((offer) =>
      offer.path !== null &&
      offer.provenance !== null &&
      this.#savedAfter(carried, offer.provenance.version)
        ? [offer.path]
        : [],
    );
    return this.#deliveriesTo(device).some(
      (d) =>
        d.file === file &&
        d.path !== path &&
        d.at > window.start &&
        d.at <= window.finish &&
        offeredAt.some((offered) => offered !== d.path),
    );
  }

  /**
   * FR-070 (seed 222): a reconcile offers the local files it reads, where it reads them. So an offer
   * may carry a version the user saved at the offered path on this device, though the logical file
   * is also recorded elsewhere there, as when a reconcile downloads the server file of a file the
   * user moved meanwhile (owner decision J). A version a machine wrote is no such save.
   */
  #offeredWhereSaved(sent: SentOperation, ref: VersionRef): boolean {
    if (sent.kind !== "reconcile-offer") return false;
    const version = this.version(ref.version);
    return (
      version !== null &&
      version.origin === "save" &&
      version.device === sent.device &&
      version.path === sent.path &&
      version.at < sent.at
    );
  }

  /**
   * FR-068 (2026-11-22): a cold-start reconcile offers a queued create's or edit's bytes at the path
   * after the queued moves, and discards those moves and any queued delete. So an offer may carry
   * bytes this device read for a logical file at a path that file had on this device after the read
   * and before the offer, even when the file is gone from there now.
   */
  #offeredAtLaterPath(
    sent: SentOperation,
    hash: ContentHash,
    logical: LogicalFileId | null,
  ): VersionRef | null {
    if (sent.kind !== "reconcile-offer" || sent.file !== null || sent.path === null) return null;
    const reads = this.#host.readsOf(sent.device, hash);
    for (let i = reads.length - 1; i >= 0; i -= 1) {
      const read = reads[i];
      const ref = read?.version;
      if (read === undefined || ref === null || ref === undefined || read.at >= sent.at) continue;
      if (!this.#readCounts(sent.device, read.path, hash, ref)) continue;
      const owner = this.canonical(ref.logical);
      if (logical !== null && owner !== logical) continue;
      const history = this.#paths.get(sent.device)?.get(owner) ?? [];
      const moved = history.some(
        (entry) => entry.at > read.at && entry.at < sent.at && entry.path === sent.path,
      );
      if (moved) return ref;
    }
    return null;
  }

  /**
   * FR-066 (seeds 596, 116, 36): a cold-start reconcile offers each local file where it lies. So an
   * offer may carry a version the harness itself has lying at the offered path on this device now,
   * when that logical file was recorded at that path on this device after the version came to be,
   * as by the user's own move, though the ledger has recorded the logical file elsewhere since: a
   * reconcile downloads the file's server file at its old path (owner decision J), or the user
   * saved again where the file had been. Bytes a machine wrote are never such a version, and a
   * path only a machine's own unjournaled move took the bytes to is no such path.
   */
  #offeredWhereItLies(sent: SentOperation, ref: VersionRef): boolean {
    if (sent.kind !== "reconcile-offer" || sent.file !== null || sent.path === null) return false;
    const lying = this.occupant(sent.device, sent.path);
    if (lying === null || lying.version !== ref.version) return false;
    const version = this.version(ref.version);
    if (version === null || version.origin === "machine") return false;
    const owner = this.canonical(ref.logical);
    const history = this.#paths.get(sent.device)?.get(owner) ?? [];
    if (history.some((e) => e.path === sent.path && e.at >= version.at && e.at < sent.at)) {
      return true;
    }
    // Where the device's own move of it took it, as a committed move it was told of says (seed 4886).
    const file = this.fileOf(owner);
    if (file === null) return false;
    const identities = new Set([sent.device, this.#clones.get(sent.device)?.source]);
    const given = [...identities].some(
      (device) =>
        device !== undefined &&
        this.#deliveriesOf("path", device, sent.path as VaultPath).some(
          (d) => d.file === file && d.at < sent.at,
        ),
    );
    return given && this.#host.appliedJournaledMove(sent.device, file, sent.path, version.at);
  }

  /**
   * FR-068 with FR-050, FR-041 and FR-030 (seeds 769, 126, 386): a response that names another
   * path for a file changes where the device holds it: a pulled move, an acknowledgement's current
   * path, a conflict copy's path. The device moves the local file there itself, or only its
   * binding when the local file is gone. So a reconcile offer may carry bytes this device read for
   * a logical file at a path a response delivered to this device as the path of a server file
   * linked to that logical file:
   * - an offer from a queued operation, when the delivery came after the read and the ledger has
   *   recorded that logical file at no third path on this device since the delivery (the path of
   *   the read itself may recur: a save where a file deleted unseen had been continues that file,
   *   owner decision F);
   * - any offer, when the harness itself has the read version lying at the offered path on this
   *   device now and the delivery came after that version came to be (FR-066: a local file is
   *   offered where it lies).
   * A path no response gave this device for that file, a delivery older than the read of a file
   * that does not lie there, and a file the user moved on afterwards stay reported.
   *
   * FR-030 with FR-066 (seed 446 at 233 actions): the server file a response delivered at the path
   * may also be a conflict copy the device adopted. Its conflict copy of an earlier version of that
   * same local file was acknowledged as that copy file, so the device itself moved the user's file
   * to the copy's path, and a device that then lost its store offers the file where it lies, with
   * no queue to mark the offer from. Only for a version the harness itself has lying at the offered
   * path on this device now, which is the copied version or a save that replaced it in turn
   * (`adoptedVersionOf`). The same for the copy its own cold-start offer became, once the harness saw
   * the device move the offered local file to the copy's path (FR-073; seed 886, `#adoptedOfferOf`).
   * A copy's path delivered to another device only, a path delivered for
   * another file, bytes a machine wrote there and a version lying elsewhere stay reported.
   */
  #offeredAtDeliveredPath(
    sent: SentOperation,
    hash: ContentHash,
    logical: LogicalFileId | null,
  ): VersionRef | null {
    if (sent.file !== null || sent.path === null) return null;
    const path = sent.path;
    const released = this.#createReleasedAt(sent, path);
    if (sent.kind !== "reconcile-offer" && released === null) return null;
    const deliveries = this.#deliveriesOf("path", sent.device, path).filter((d) => d.at < sent.at);
    if (deliveries.length === 0) return null;
    const lying = this.occupant(sent.device, path);
    const reads = this.#host.readsOf(sent.device, hash);
    for (let i = reads.length - 1; i >= 0; i -= 1) {
      const read = reads[i];
      const ref = read?.version;
      if (read === undefined || ref === null || ref === undefined || read.at >= sent.at) continue;
      if (!this.#readCounts(sent.device, read.path, hash, ref)) continue;
      const owner = this.canonical(ref.logical);
      if (logical !== null && owner !== logical) continue;
      const lies = lying !== null && lying.version === ref.version;
      if (released !== null) {
        if (lies && this.#adoptedCopyStoodThrough(sent, path, ref, deliveries, released))
          return ref;
        continue;
      }
      if (!lies && !sent.fromQueuedOperation) continue;
      const since = lies ? (this.version(ref.version)?.at ?? read.at) : read.at;
      const history = this.#paths.get(sent.device)?.get(owner) ?? [];
      const given = deliveries.some(
        (d) =>
          d.at > since &&
          (this.linkOf(d.file) === owner ||
            (lies && this.adoptedVersionOf(sent.device, d.file, ref.version, sent.at)) ||
            (lies && this.adoptedOfferOf(sent.device, d.file, ref, sent.at)) ||
            (lies && this.#deliveredToCloneLinked(d.file, owner))) &&
          (lies ||
            !history.some(
              (entry) =>
                entry.at > d.at &&
                entry.path !== null &&
                entry.path !== path &&
                entry.path !== read.path,
            )),
      );
      if (given) return ref;
    }
    return null;
  }

  /**
   * Decision I with FR-030 (seed 26 at 253 actions): the rule that ended over the path
   * of a create not from a queued operation, when a selective-sync rule of the sending device
   * covered that path and the schedule ended it before the device took the create up, and no rule
   * of that device covers the path then (`exclusionLiftedBefore`). Null for anything else.
   */
  #createReleasedAt(
    sent: SentOperation,
    path: VaultPath,
  ): { readonly began: LedgerTime; readonly ended: LedgerTime } | null {
    if (sent.kind !== "create" || sent.fromQueuedOperation) return null;
    return this.#host.exclusionLiftedBefore(sent.device, path, this.#takenUpAt(sent, path));
  }

  /**
   * Decision I with FR-030 (seed 26 at 253 actions): the device adopted its conflict
   * copy, so it moved the user's file to the copy's path itself, and a response delivered that
   * path to it for the copy file. A rule then excluded the folder and ended, and the device
   * recorded the local file it found there as the user's own new file: a create, not an offer.
   * That create carries the adopted copy only when the version lies at the path on this device
   * now, is the copied version or a save that replaced it in turn (`adoptedVersionOf`), no machine
   * wrote it, and the local file stood at the path since before the rule ended. A copy path
   * delivered only to another device, bytes a machine wrote and a version lying elsewhere stay
   * reported.
   */
  #adoptedCopyStoodThrough(
    sent: SentOperation,
    path: VaultPath,
    ref: VersionRef,
    deliveries: readonly Delivery[],
    released: { readonly ended: LedgerTime },
  ): boolean {
    const version = this.version(ref.version);
    if (version === null || version.origin === "machine") return false;
    const stay = this.#stayAt(sent.device, path, this.#takenUpAt(sent, path));
    if (stay === null || stay.since > released.ended) return false;
    return deliveries.some(
      (d) => d.at > version.at && this.adoptedVersionOf(sent.device, d.file, ref.version, sent.at),
    );
  }

  /**
   * Decision AW (seed 466 at 70 actions): a clone's inherited copy of a file is its own logical
   * file, linked to the source's version by duty. So the server file a response delivered at the
   * path counts as the lying version's own when it is linked to the logical file the clone's copy
   * shares its duty root with (`cloneLinked`). Equal bytes without the clone record link nothing.
   */
  #deliveredToCloneLinked(file: FileId, owner: LogicalFileId): boolean {
    const linked = this.linkOf(file);
    return linked !== null && this.cloneLinked(linked, owner);
  }

  /**
   * FR-030 with FR-068: a device sends later edits of copied content to the copy file, and a
   * cold-start reconcile offers a queued edit's bytes where that file is. So an offer from a queued
   * operation may carry bytes this device read for logical file L at a path where a conflict copy
   * of L's content was committed before the offer: a copy file linked to L itself (a create
   * answered `conflict-copy`), or one whose copied version the read version is or replaced in turn
   * on this device (`adoptedVersionOf`).
   */
  #offeredAtCopyPath(sent: SentOperation, hash: ContentHash): VersionRef | null {
    if (sent.kind !== "reconcile-offer" || !sent.fromQueuedOperation) return null;
    if (sent.file !== null || sent.path === null) return null;
    const path = sent.path;
    const copies = [...this.#copyFiles].filter((file) =>
      this.#host.lineOf(file).some((r) => r.path === path && r.commitAt < sent.at),
    );
    if (copies.length === 0) return null;
    const reads = this.#host.readsOf(sent.device, hash);
    for (let i = reads.length - 1; i >= 0; i -= 1) {
      const read = reads[i];
      const ref = read?.version;
      if (read === undefined || ref === null || ref === undefined || read.at >= sent.at) continue;
      if (!this.#readCounts(sent.device, read.path, hash, ref)) continue;
      const owner = this.canonical(ref.logical);
      const carried = copies.some(
        (file) =>
          this.linkOf(file) === owner ||
          this.adoptedVersionOf(sent.device, file, ref.version, sent.at),
      );
      if (carried) return this.#queuedForCopyWith(sent, hash, copies) ?? ref;
    }
    return null;
  }

  /**
   * FR-068 (seed 2048): two queue items of the device may hold the same bytes, saved in two local
   * files. The one it had sent as an operation on one of these copy files is the one the reconcile
   * offers at the copy's path, so the offer carries the version that item holds.
   */
  #queuedForCopyWith(
    sent: SentOperation,
    hash: ContentHash,
    copies: readonly FileId[],
  ): VersionRef | null {
    const prefix = `${sent.device}/`;
    for (const [key, ref] of this.#queued) {
      if (!key.startsWith(prefix) || this.version(ref.version)?.contentHash !== hash) continue;
      const operationId = key.slice(prefix.length) as OperationId;
      if (this.#host.acknowledgedBefore(sent.device, operationId, sent.at)) continue;
      const file = this.#host.sentOperation(operationId)?.file ?? null;
      if (file !== null && copies.includes(file)) return ref;
    }
    return null;
  }

  /**
   * FR-030 (2026-11-22): a move queued behind a conflict copy follows the copy. So a move of copy
   * file G to a path traces to the user when G is a recorded conflict copy of logical file L, this
   * device's conflict copy of a version of L was acknowledged as G before the move was sent, and
   * the user moved L to that path on this device. That user move is used by operation `by` as any
   * move is (`userMoved`).
   *
   * FR-073 (seed 4976): the same for the copy a cold-start offer of L made, when the harness saw the
   * device move L's local file to the copy's path (`offeredCopiesAdopted`) and the user moved it on
   * after that.
   *
   * The same through a continued file (seed 1649): the user's moves of the copied local file since
   * the device took it up are those of the copy's original's logical file (`#copiedContinuation`).
   */
  #movedToCopy(
    device: DeviceId,
    file: FileId,
    toPath: VaultPath,
    at: LedgerTime,
    by: OperationId,
  ): boolean {
    if (!this.#copyFiles.has(file)) return false;
    const member = this.linkOf(file);
    if (member === null) return false;
    const copied = this.#host.copiesAcknowledged(device, file, at).some((copied) => {
      const logical = this.canonical(copied.logical);
      if (!this.#isCopyOf(logical, member)) return false;
      if (
        this.#host.userMoved(device, logical, toPath, at, by, undefined, file) ||
        this.#host.inheritedMoveOf(device, logical, toPath, by)
      )
        return true;
      const continued = this.#copiedContinuation(device, file, copied);
      return (
        continued !== null &&
        this.#host.userMoved(device, continued, toPath, at, by, undefined, file)
      );
    });
    if (copied) return true;
    return this.#host.offeredCopiesAdopted(device, file, at).some((adopted) => {
      const logical = this.canonical(adopted.copied.logical);
      return (
        this.#isCopyOf(logical, member) &&
        this.#host.userMoved(device, logical, toPath, at, by, adopted.at, file)
      );
    });
  }

  /**
   * Seed 1649: copy file `file` is a copy of server file O that a local file of the copied version's
   * logical file went on as (`#linkContinuation`), and the copied version was saved in that local
   * file after the one O started from (`#carriesToContinuation`). The ledger records what the user
   * did in that local file since under O's logical file (`userMovesContinueAs`, the local file's
   * later saves), which is returned; null for any other copy.
   */
  #copiedContinuation(device: DeviceId, file: FileId, copied: VersionRef): LogicalFileId | null {
    const original = this.#host.lineOf(file)[0]?.conflictCopyOf ?? null;
    if (original === null || !this.#carriesToContinuation(device, original, copied)) return null;
    const continued = this.linkOf(original);
    return continued === null ? null : this.canonical(continued);
  }

  /**
   * FR-143 with Table K (seed 1797): the server answered this device's create `already-present`, so
   * the device binds the local file it created to the server file the answer names, which another
   * device's work or the server's own disk check began. A move the user made of that local file is
   * then the named server file's: when the answer reached the device before the move was sent and
   * the create carried a version of the logical file the user moved to that path.
   */
  #movedToPresent(
    device: DeviceId,
    file: FileId,
    toPath: VaultPath,
    at: LedgerTime,
    by: OperationId,
  ): boolean {
    return this.#host
      .createsFoundPresent(device, file, at)
      .some((ref) =>
        this.#host.userMoved(device, this.canonical(ref.logical), toPath, at, by, undefined, file),
      );
  }

  /**
   * The same for what the user saved in that local file (seed 4697): a rollback removed the server file
   * this device's create had made, the server's disk check found its bytes and began a new file that
   * joined its family (`#linkDiskFinding`), and the create, sent again, was answered `already-present`
   * naming that file. The saves the user made in the created local file after the version the create
   * carried, save by save, are then that file's edits, once the answer reached the device.
   */
  #carriesToPresent(
    device: DeviceId,
    file: FileId,
    ref: VersionRef,
    before: LedgerTime | null,
  ): boolean {
    const logical = this.canonical(ref.logical);
    if (this.#copyFiles.has(file) || !this.familyOf(logical).has(file)) return false;
    return this.#host
      .createsFoundPresent(device, file, before ?? Number.POSITIVE_INFINITY)
      .some(
        (created) =>
          this.canonical(created.logical) === logical &&
          this.#savedAfter(ref.version, created.version),
      );
  }

  /**
   * FR-030 (2026-11-22, owner decision G): a delete the user recorded after the copied operation
   * follows the copy. So a delete of copy file G traces to the user when G is a recorded conflict
   * copy of logical file L, this device's conflict copy of a version of L was acknowledged as G
   * before the delete was sent, and an unused delete of L by the user on this device was recorded
   * after that version and before that acknowledgement, so the device had it queued behind the
   * copied operation, and removed the copied content (`#deletedCopied`): L may have a second local
   * file on this device, and a delete of that one follows no copy. A delete the device never took
   * in asks for nothing (owner decision F).
   */
  #deletedToCopy(device: DeviceId, file: FileId, at: LedgerTime): boolean {
    return this.copiedTo(device, file, at).some((copied) => {
      // The ask may be the user's removal of an adopted copy: a copy of a copy (seed 129). It must
      // have removed the copied content (`#deletedCopied`): a delete of the logical file's other
      // local file on this device, the original's, names the original's server file, not the copy.
      const behind = (ask: LedgerTime): boolean =>
        this.queuedBehindCopy(device, file, copied, ask) &&
        (this.#deletedCopied(device, ask, copied) || this.#deletedSentTo(device, ask, file));
      if (this.#host.userAskedToDelete(device, copied.logical, at, behind)) return true;
      // The local file went on as a new server file's before the user deleted it.
      return this.#continuedBeforeCopy(device, file, copied).some((continued) =>
        this.#host.userAskedToDelete(device, continued, at, behind),
      );
    });
  }

  /**
   * Decisions AP and G (seed 3036): the copied queue of a `device-clone` held a create and, behind it,
   * the delete of that queued create. The clone's create ended as conflict copy `file`, so the delete
   * follows it there, as the source's would have. It traces to the user's delete on the source.
   */
  #inheritedDeleteFollowsCreate(
    device: DeviceId,
    operationId: OperationId,
    file: FileId,
    at: LedgerTime,
  ): boolean {
    const from = this.inheritedCreateCopy(device, operationId, file, at);
    return (
      from !== null && this.#host.userAskedToDelete(from.source, from.logical, from.at, from.behind)
    );
  }

  /**
   * What `#inheritedDeleteFollowsCreate` asks, with nothing used up: the clone's source and the copy
   * time, the logical file of the content the copy holds, and whether a user delete on the source
   * made at a given time removed that content: it came after the version was saved, and the version
   * at the path it emptied is the copied one or replaced it write by write there. Null when the
   * delete was not copied as one of a queued create, or that create is not what made `file`.
   */
  inheritedCreateCopy(
    device: DeviceId,
    operationId: OperationId,
    file: FileId,
    at: LedgerTime,
  ): {
    readonly source: DeviceId;
    readonly at: LedgerTime;
    readonly logical: LogicalFileId;
    readonly behind: (askAt: LedgerTime) => boolean;
  } | null {
    const inherited = this.#host.inheritedCreateDeleteFrom(device, operationId, at);
    if (inherited === null) return null;
    const { source } = inherited;
    if (this.#host.lineOf(file)[0]?.operationId !== inherited.create) return null;
    const copied = this.copiedTo(device, file, at)[0];
    if (copied === undefined) return null;
    return {
      source,
      at: inherited.at,
      logical: copied.logical,
      behind: (askAt) =>
        copied.at < askAt &&
        this.#host.deletedVersionAt(source, askAt) !== null &&
        this.#deletedCopied(source, askAt, copied),
    };
  }

  /**
   * FR-030 through a continued file (seed 738 at full length). A device's local file went on as
   * a new server file G (`#linkContinuation`), and saves the user had made in it before G was
   * committed, which the device held queued behind G's create, went to G as its edits
   * (`#carriesToContinuation`). One of them was answered with a conflict copy H of G. The saves
   * and the delete queued behind it follow H, as behind any conflict copy (owner decision G), but
   * the ledger keeps those saves under the old logical file and records what the user did to the
   * local file after G's commit under G's logical file.
   *
   * The logical files G of that kind for copy file `file` and the version `copied` it carried: G
   * was started from `copied`'s logical file on this device, `copied` is a save this device made
   * in that local file after the version G started from, and `file` is a recorded conflict copy of
   * G's logical file. Empty for any other copy.
   */
  #continuedBeforeCopy(device: DeviceId, file: FileId, copied: GhostVersion): LogicalFileId[] {
    const member = this.linkOf(file);
    const out: LogicalFileId[] = [];
    if (member === null) return out;
    for (const [started, from] of this.#startedFrom) {
      const continued = this.linkOf(started);
      if (continued === null || continued === this.canonical(copied.logical)) continue;
      if (!this.#carriesToContinuation(device, started, copied)) continue;
      if (this.#isCopyOf(continued, member) && from.device === device) out.push(continued);
    }
    return out;
  }

  /**
   * Whether a user delete or move out recorded against `asked` may follow copy file `file`, which
   * this device's conflict copy of `copied` was acknowledged as: `asked` is `copied`'s logical
   * file, or the logical file that local file went on as before the copy (`#continuedBeforeCopy`),
   * and the user's delete at `askAt` removed the copied content (`#deletedCopied`). A delete of
   * another local file of that logical file, such as the original's beside an adopted copy,
   * follows no copy.
   */
  copyAskConcerns(
    device: DeviceId,
    file: FileId,
    copied: GhostVersion,
    asked: LogicalFileId,
    askAt: LedgerTime,
  ): boolean {
    const logical = this.canonical(asked);
    if (logical === this.canonical(copied.logical)) {
      return this.#deletedCopied(device, askAt, copied) || this.#deletedSentTo(device, askAt, file);
    }
    if (this.#host.deletedVersionAt(device, askAt) === null) return false;
    return (
      this.#continuedBeforeCopy(device, file, copied).includes(logical) &&
      this.#deletedCopied(device, askAt, copied)
    );
  }

  /**
   * Owner decision G: the user's next unused delete of logical file L on this device was queued
   * behind a conflict copy of L acknowledged before `at`, so it deletes the copy, never L's own
   * server file, which holds the other device's version.
   */
  #deleteFollowsCopyOf(device: DeviceId, logical: LogicalFileId, at: LedgerTime): boolean {
    const ask = this.#host.nextDeleteAskAt(device, logical, at);
    return ask !== null && this.deleteAskFollowsCopy(device, logical, ask, at);
  }

  /**
   * Whether a user delete of logical file L on this device, recorded at `askAt`, was queued behind
   * a conflict copy of a version of L that was acknowledged before `before` (owner decision G).
   */
  deleteAskFollowsCopy(
    device: DeviceId,
    logical: LogicalFileId,
    askAt: LedgerTime,
    before: LedgerTime,
  ): boolean {
    const original = this.canonical(logical);
    for (const file of this.#copyFilesOf(original)) {
      const copied = this.copiedTo(device, file, before);
      const behind = (v: GhostVersion): boolean =>
        this.canonical(v.logical) === original &&
        this.queuedBehindCopy(device, file, v, askAt) &&
        this.#deletedCopied(device, askAt, v);
      if (copied.some(behind)) return true;
    }
    return false;
  }

  /**
   * Owner decision G (seed 793): a user delete follows a conflict copy only when it deleted the
   * copied content: the version at the path it emptied is the copied one, or replaced it write by
   * write in that local file. A logical file may have two local files on a device, the original
   * and an adopted copy. A delete of the original's local file, made while a copy of the copy's
   * later save was still unacknowledged, was never queued behind that copy: it deletes the file it
   * names. A delete whose version the ledger does not know is decided as before.
   */
  #deletedCopied(device: DeviceId, askAt: LedgerTime, copied: GhostVersion): boolean {
    const deleted = this.#host.deletedVersionAt(device, askAt);
    return deleted === null || this.#continuesLocally(deleted, copied.version);
  }

  /**
   * Whether `version` is `ancestor`, or replaced it write by write in its local file. A file the user
   * moved, unseen, onto the path another file left continues the bytes the device last saw there
   * (decision F2; seed 3701), so the walk goes on there too, as `#savedAfter` does.
   */
  #continuesLocally(version: VersionId, ancestor: VersionId): boolean {
    const seen = new Set<VersionId>();
    const open: VersionId[] = [version];
    for (let current = open.pop(); current !== undefined; current = open.pop()) {
      if (seen.has(current)) continue;
      if (current === ancestor) return true;
      seen.add(current);
      const before =
        this.version(current)?.replaces ?? this.#continued.get(current)?.version ?? null;
      const over = this.#movedOnto.get(current)?.version ?? null;
      for (const next of [before, over]) if (next !== null) open.push(next);
    }
    return false;
  }

  /**
   * Owner decision G (seed 61; checker audit A1 finding 2, A2 finding 3): a user delete removed the
   * copy's own local file when the version at the path it emptied, or one it replaced save by save
   * in that local file, is one this device sent as an edit of copy file `file` and had
   * acknowledged. The device sends the adopted copy's later saves to the copy, so the local file
   * that carried them is the copy's, whatever logical file the ledger first named it. A delete of
   * the original's local file, none of whose saves reached the copy, still follows no copy.
   */
  #deletedSentTo(device: DeviceId, askAt: LedgerTime, file: FileId): boolean {
    const deleted = this.#host.deletedVersionAt(device, askAt);
    if (deleted === null) return false;
    const sent = new Set(this.#host.editsAcknowledged(device, file).map((v) => v.version));
    if (sent.size === 0) return false;
    const seen = new Set<VersionId>();
    let current: VersionId | null = deleted;
    while (current !== null && !seen.has(current)) {
      if (sent.has(current)) return true;
      seen.add(current);
      current = this.version(current)?.replaces ?? this.#continued.get(current)?.version ?? null;
    }
    return false;
  }

  /**
   * Whether a user delete recorded at `askAt` was queued behind the operation that carried
   * `copied` to copy file `file`: it came after that version was saved and before the copy was
   * acknowledged. A delete the user makes once the copy is acknowledged is decided on its own.
   */
  queuedBehindCopy(
    device: DeviceId,
    file: FileId,
    copied: GhostVersion,
    askAt: LedgerTime,
  ): boolean {
    if (copied.at >= askAt) return false;
    return !this.copiedTo(device, file, askAt).some((v) => v.version === copied.version);
  }

  /**
   * The versions this device's conflict copies carried that were acknowledged as copy file `file`
   * before `at`, each of a logical file `file` is a recorded copy of (FR-030). Torn bytes a copy
   * kept (FR-125) are no copied user operation: the device retargets nothing to them.
   */
  copiedTo(device: DeviceId, file: FileId, at: LedgerTime): readonly GhostVersion[] {
    if (!this.#copyFiles.has(file)) return [];
    const member = this.linkOf(file);
    if (member === null) return [];
    const out: GhostVersion[] = [];
    for (const copied of this.#host.copiesAcknowledged(device, file, at)) {
      const logical = this.canonical(copied.logical);
      const version = this.version(copied.version);
      if (version !== null && version.origin !== "machine" && this.#isCopyOf(logical, member)) {
        out.push(version);
      }
    }
    return out;
  }

  /**
   * FR-030: once this device's conflict copy of a version of logical file `logical` was
   * acknowledged as copy file `file` before `at`, the device's local file is that copy, while the
   * ledger keeps it under `logical`. Torn bytes a copy kept are no adopted file (`copiedTo`).
   */
  adoptedCopy(device: DeviceId, logical: LogicalFileId, file: FileId, at: LedgerTime): boolean {
    const original = this.canonical(logical);
    return this.copiedTo(device, file, at).some((v) => this.canonical(v.logical) === original);
  }

  /**
   * FR-030: whether `version` is the adopted copy of copy file `file` on this device at `at`: this
   * device's copy of a version of a logical file was acknowledged as `file` before `at`, and
   * `version` is that copied version or a later save that replaced it in turn. For a clone whose
   * copied queue held the conflict copy, the copied version is the source's, so the walk goes on
   * from the clone's inherited version to the source's own (decision AW; seed 2786).
   */
  adoptedVersionOf(device: DeviceId, file: FileId, version: VersionId, at: LedgerTime): boolean {
    const copies = this.copiedTo(device, file, at);
    if (copies.some((copied) => this.#savedAfter(version, copied.version))) return true;
    const source = copies.length === 0 ? null : this.#inheritedBehind(device, version);
    return source !== null && copies.some((copied) => this.#savedAfter(source, copied.version));
  }

  /**
   * FR-073 (seed 886): `adoptedVersionOf` for the copy this device's own cold-start offer became and
   * that it adopted (`offeredCopiesAdopted`): `ref` is the offered version or a later save of it.
   */
  adoptedOfferOf(device: DeviceId, file: FileId, ref: VersionRef, at: LedgerTime): boolean {
    const member = this.linkOf(file);
    const logical = this.canonical(ref.logical);
    if (!this.#copyFiles.has(file) || member === null || !this.#isCopyOf(logical, member)) {
      return false;
    }
    return this.#host
      .offeredCopiesAdopted(device, file, at)
      .some(
        ({ copied }) =>
          this.canonical(copied.logical) === logical &&
          this.#savedAfter(ref.version, copied.version),
      );
  }

  /** The source's version a clone's save was made on, save by save (decision AW), or null. */
  #inheritedBehind(device: DeviceId, version: VersionId): VersionId | null {
    let current: VersionId | null = version;
    while (current !== null) {
      const source = this.#inherited.get(current);
      const here = this.version(current);
      if (here?.device !== device) return null;
      if (source !== undefined) return source;
      current = here.origin === "save" ? here.replaces : null;
    }
    return null;
  }

  /**
   * FR-030: after a conflict copy, a device sends later edits of the copied content to the copy
   * file. So an operation on copy file G may carry a version of logical file L only when G is a
   * recorded conflict copy of L, this device's conflict copy of version P of L was acknowledged as
   * G before the operation was sent, and the carried version is P or a later save on this device
   * that replaced P in turn. Any other version of L, another device's save, or a file that is not
   * L's copy, is still a conflicting link.
   *
   * FR-073 (seed 726 at full length): the same once this device adopted the copy its own cold-start
   * offer of P made, when the harness saw the device move P's local file to the copy's path
   * (`offeredCopiesAdopted`). An offer answered with a copy that the device did not adopt carries
   * nothing: the file at its path is then the server's.
   *
   * Decisions AP and AW (seed 2216): a `device-clone` target sends the conflict copy its copied
   * queue holds and is told of its copy file. Its local file started as the harness's copy of a
   * version the source held (`inheritedFrom`), one that replaced P save by save on the source, so it
   * is that copy file's content as the source's own would be.
   */
  #carriesToCopy(
    device: DeviceId,
    file: FileId,
    ref: VersionRef,
    before: LedgerTime | null,
  ): boolean {
    if (!this.#copyFiles.has(file)) return false;
    const logical = this.canonical(ref.logical);
    const member = this.linkOf(file);
    if (member === null) return false;
    if (this.#isCopyOf(logical, member)) {
      const copies = [
        ...this.#host.copiesAcknowledged(device, file, before),
        ...this.#host.offeredCopiesAdopted(device, file, before).map((a) => a.copied),
      ];
      const carries = copies.some(
        (copied) =>
          this.canonical(copied.logical) === logical &&
          this.#savedAfter(ref.version, copied.version),
      );
      if (carries) return true;
      // Seed 1649: a save the user made in the copied local file once it went on as the copy's
      // original is recorded under that file's logical file (`#copiedContinuation`).
      const continued = this.#host
        .copiesAcknowledged(device, file, before)
        .some(
          (copied) =>
            this.#copiedContinuation(device, file, copied) === logical &&
            this.#savedAfter(ref.version, copied.version),
        );
      if (continued) return true;
    }
    const source = this.#inheritedSource(ref.version);
    if (source === null || !this.#isCopyOf(source.logical, member)) return false;
    return this.#host
      .copiesAcknowledged(device, file, before)
      .some(
        (copied) =>
          this.canonical(copied.logical) === source.logical &&
          this.#savedAfter(source.version, copied.version),
      );
  }

  /**
   * Decisions AP and AW (seeds 3596, 5266): a clone sends an operation on the server file of the very
   * logical file its source held where the harness copied the source's version into the clone's
   * vault. Its local file is that copy, or a save the user made in it since, so it is that file's
   * content as the source's own would be. Not once the clone's local file has a server file of its
   * own (seed 486), nor for a file the clone did not inherit or bytes a machine wrote over it.
   */
  #carriesInherited(device: DeviceId, file: FileId, ref: VersionRef): boolean {
    const clone = this.#clones.get(device);
    if (clone === undefined || clone.endedAt !== null) return false;
    const own = this.fileOf(this.canonical(ref.logical));
    if (own !== null && own !== file) return false;
    const source = this.#inheritedSource(ref.version);
    return source !== null && this.linkOf(file) === this.canonical(source.logical);
  }

  /**
   * FR-066 (user-choices seed 303, device B): the file a move judged never taken in, or one out of the
   * synced set, made a new logical file where it stands (`#rehomed`) is, for the device, the moved file
   * again once a cold-start reconcile, which drops every binding, met its untouched bytes at the very path
   * and with the very bytes of the moved file's own server file: it binds them by matching bytes. So a
   * later save of that local file is an edit of that server file. All from the harness: a finished
   * reconcile of the device that began after the new logical file came to be, the device's own hash of
   * the path in it, and the server's current revision of the file when it began and still at that look.
   */
  #carriesBoundInReconcile(device: DeviceId, file: FileId, ref: VersionRef): boolean {
    const owner = this.linkOf(file);
    const made = this.#rehomed.get(this.canonical(ref.logical));
    if (owner === null || made === undefined || made.device !== device) return false;
    if (this.canonical(made.original) !== this.canonical(owner)) return false;
    const { path } = made;
    for (const look of this.#host.hashedInReconcile(device, path, made.at)) {
      if (look.contentHash === null) continue;
      const line = this.#host.lineOf(file).filter((r) => r.commitAt < look.at);
      const current = line.at(-1);
      if (current?.state !== "live" || current.path !== path) continue;
      if (current.contentHash !== look.contentHash || current.commitAt >= look.began) continue;
      let version = this.version(ref.version);
      while (version !== null && version.at >= look.at) {
        version = version.replaces === null ? null : this.version(version.replaces);
      }
      if (version === null || version.contentHash !== look.contentHash) continue;
      if (version.path === path && this.#savedAfter(ref.version, version.version)) return true;
    }
    return false;
  }

  /** `#carriesBoundInReconcile` for an operation sent: the file's revisions are the local file's from then on. */
  #sentBoundInReconcile(device: DeviceId, file: FileId, ref: VersionRef): boolean {
    if (!this.#carriesBoundInReconcile(device, file, ref)) return false;
    const owner = this.linkOf(file);
    if (owner === null) return false;
    const member = this.canonical(ref.logical);
    const family = this.#copies.get(member) ?? new Set<LogicalFileId>();
    this.#copies.set(member, family.add(this.canonical(owner)));
    return true;
  }

  /**
   * Decision AW: the source's version a clone's version comes from: the harness's copy of it, or a
   * later user save in that copied file. Null for a version with no such copy behind it.
   */
  #inheritedSource(version: VersionId): VersionRef | null {
    let current: VersionId | null = version;
    while (current !== null) {
      const source = this.#inherited.get(current);
      const from = source === undefined ? null : this.version(source);
      if (from !== null) return { logical: this.canonical(from.logical), version: from.version };
      const here: GhostVersion | null = this.version(current);
      if (here === null || here.origin !== "save") return null;
      current = here.replaces;
    }
    return null;
  }

  /**
   * The server files of `logical`'s recorded copies, and of the conflict copies of those copies in
   * turn (`#isCopyOf`): a delete queued behind any of them follows that copy (owner decision G).
   */
  #copyFilesOf(logical: LogicalFileId): FileId[] {
    const out: FileId[] = [];
    const seen = new Set<LogicalFileId>();
    const visit = (next: LogicalFileId, direct: boolean): void => {
      for (const copy of this.#copies.get(this.canonical(next)) ?? []) {
        const member = this.canonical(copy);
        const file = this.fileOf(member);
        if (file === null || seen.has(member)) continue;
        seen.add(member);
        if (direct || this.#copyFiles.has(file)) out.push(file);
        if (this.#copyFiles.has(file)) visit(member, false);
      }
    };
    visit(logical, true);
    return out;
  }

  /**
   * Whether `member` is a recorded conflict copy of `logical`, or a copy of such a copy (seed 129).
   * FR-030 holds each time: a device whose content was copied to G, and whose next operation on G
   * was copied again to H, holds H, and its later saves of that content go to H. The ledger keeps
   * all those saves under the first file's logical file.
   *
   * The same through a continued file (seed 738 at full length): a local file of `logical` went
   * on as a new server file G (`#linkContinuation`), and a save the user had made in it before G
   * was committed, sent to G as its edit (`#carriesToContinuation`), was answered with a conflict
   * copy H of G. The ledger keeps that save, and those queued behind it, under `logical`, so H
   * counts as a copy of `logical` too. Every rule that asks this also asks which version this
   * device's own acknowledged copy carried, so only saves of that local file get through.
   */
  #isCopyOf(logical: LogicalFileId, member: LogicalFileId): boolean {
    const seen = new Set<LogicalFileId>();
    const visit = (next: LogicalFileId): boolean => {
      const current = this.canonical(next);
      if (seen.has(current)) return false;
      seen.add(current);
      for (const copy of this.#copies.get(current) ?? []) {
        if (this.canonical(copy) === member) return true;
        const file = this.fileOf(copy);
        if (file === null) continue;
        // A copy of a copy, or of the server file this file's local file went on as (seed 738).
        const from = this.#startedFrom.get(file);
        const continued = from !== undefined && this.canonical(from.owner) === current;
        if ((this.#copyFiles.has(file) || continued) && visit(copy)) return true;
      }
      return false;
    };
    return visit(logical);
  }

  /**
   * Whether `version` is `ancestor`, or replaced it save by save. A version only ever replaces an
   * earlier one on its own device, so the walk stays on one device and ends. The walk stops at the
   * first version the user did not save: once a machine wrote other bytes over the copied content,
   * such as F's current content taken at F's path (Table O), a save after it edits those bytes, not
   * the copied content.
   */
  #savedAfter(version: VersionId, ancestor: VersionId): boolean {
    let current: VersionId | null = version;
    while (current !== null) {
      if (current === ancestor) return true;
      // Decision F2 (seed 351): the version an unobserved move left at a path another file left
      // unobserved stands for the user's move, whatever wrote the moved bytes, and continues the
      // bytes the device last saw at that path (`foldMovedOntoVacated`), so the walk goes on there.
      const vacancy: VersionId | null = this.#movedOnto.get(current)?.version ?? null;
      if (vacancy !== null && vacancy !== current && this.#savedAfter(vacancy, ancestor))
        return true;
      const here = this.version(current);
      if (here?.origin !== "save") return false;
      // A file started where an unobserved delete emptied the path continues the file that left
      // (`#continuesVacated`, `foldIntoVacated`): the device sends it as an edit of what it saw.
      current = here.replaces ?? this.#continued.get(current)?.version ?? null;
    }
    return false;
  }

  /** `#savedAfter`: whether `version` is `ancestor`, or replaced it save by save. */
  savedAfter(version: VersionId, ancestor: VersionId): boolean {
    return this.#savedAfter(version, ancestor);
  }

  /**
   * Whether `version` is, or replaced save by save, a version this device's machine wrote as the
   * delivered content of `logical` after ledger time `after`. The walk stops at the first version
   * the user did not save.
   */
  continuesWritten(version: VersionId, logical: LogicalFileId, after: LedgerTime): boolean {
    const key = this.canonical(logical);
    const seen = new Set<VersionId>();
    let current: VersionId | null = version;
    while (current !== null && !seen.has(current)) {
      seen.add(current);
      const here = this.version(current);
      if (here === null || this.canonical(here.logical) !== key) return false;
      if (here.origin === "applied") return here.at > after;
      if (here.origin !== "save") return false;
      current = here.replaces;
    }
    return false;
  }

  // Explaining revisions (G5).

  /**
   * The harness itself is about to commit this operation while setting up a scenario. The mark
   * covers that one commit only, so a machine cannot reuse the operation ID later.
   */
  seedOperation(operationId: OperationId): void {
    this.#seedOperations.add(operationId);
  }

  isSeedOperation(operationId: OperationId): boolean {
    return this.#seedOperations.has(operationId);
  }

  /** The recorded origin of a revision. Null means nothing explains it. */
  explanationOf(revision: RevisionId): RevisionExplanation | null {
    return this.#explained.get(revision) ?? null;
  }

  /** The revisions that really hold this version. */
  realizedBy(version: VersionId): ReadonlySet<RevisionId> {
    return this.#realized.get(version) ?? new Set();
  }

  /**
   * The revisions that hold this version or a version standing in for it: one with the same duty
   * root, so the same bytes of the same save, such as the version a reconcile reads where an
   * unobserved move took the file (seed 646). A stand-in with other bytes has another root.
   */
  realizedByRoot(version: VersionId): ReadonlySet<RevisionId> {
    const root = this.dutyRoot(version);
    const out = new Set<RevisionId>();
    for (const [held, revisions] of this.#realized) {
      if (held !== version && this.dutyRoot(held) !== root) continue;
      for (const revision of revisions) out.add(revision);
    }
    return out;
  }

  #realize(version: VersionId, revision: RevisionId): void {
    const revisions = this.#realized.get(version) ?? new Set<RevisionId>();
    this.#realized.set(version, revisions.add(revision));
  }

  commitObserved(commit: CommitRecord): void {
    const seeded = this.#seedOperations.delete(commit.operationId);
    for (const revision of commit.revisions) {
      const outcome = seeded
        ? this.#explainSeed(revision, commit.at)
        : this.#explain(commit, revision);
      if (typeof outcome === "string" && !isExplanation(outcome)) {
        this.report({
          invariant: "INV-2",
          clause: "G5:unexplained-revision",
          message: `revision ${revision.revisionId} of file ${revision.file} at sequence ${commit.seq} is unexplained: ${outcome}`,
        });
      } else {
        this.#explained.set(revision.revisionId, outcome as RevisionExplanation);
        this.#noteRevisionHeld(revision, commit.at);
      }
    }
  }

  #explain(commit: CommitRecord, revision: CommittedRevision): RevisionExplanation | string {
    switch (revision.origin) {
      case "web":
      case "api":
        return this.#host.serverOriginExplains(revision, commit.at)
          ? this.#linkServerFile(revision, "server-origin")
          : `no ${revision.origin} change the harness issued has this file, content and base at ${revision.path}`;
      case "server-disk":
        return this.#host.diskFindingExplains(revision, commit.at) ||
          this.#host.ownerExplains(revision, commit.at)
          ? this.#linkDiskFinding(revision, commit.at)
          : `the harness recorded no new disk change of ${revision.path} holding these bytes`;
      case "restore":
        return this.#host.ownerExplains(revision, commit.at)
          ? this.#linkServerFile(revision, "owner-action")
          : "no owner restore was issued by the harness";
      case "device":
        return this.#explainDevice(commit, revision);
    }
  }

  #explainSeed(revision: CommittedRevision, at: LedgerTime): RevisionExplanation {
    if (this.linkOf(revision.file) === null) {
      const seeded = this.#unlinkedSeedAt(revision.path, revision.contentHash);
      const logical = seeded?.logical ?? this.#freshLogical();
      this.#link(revision.file, logical);
      this.#foldSeedsAt(revision.path, logical, at);
    }
    return "seed";
  }

  /** Every device seeded with this path started from the one file the seed commit made. */
  #foldSeedsAt(path: VaultPath, logical: LogicalFileId, at: LedgerTime): void {
    for (const occupants of this.#occupants.values()) {
      const ref = occupants.get(path);
      if (ref === undefined || this.version(ref.version)?.origin !== "seed") continue;
      if (this.fileOf(ref.logical) === null) this.#absorb(ref.logical, logical, at);
    }
  }

  #linkServerFile(
    revision: CommittedRevision,
    explanation: RevisionExplanation,
  ): RevisionExplanation {
    if (this.linkOf(revision.file) !== null) return explanation;
    const original = revision.lineBefore.length === 0 ? revision.conflictCopyOf : null;
    const of = original === null || original === undefined ? null : this.linkOf(original);
    if (of === null) this.#link(revision.file, this.#freshLogical());
    else this.#linkCopy(revision.file, of);
    return explanation;
  }

  /**
   * A disk-check commit of a plain file a rollback left behind, holding the removed file's latest
   * bytes at its path, continues that file: the new server file joins the removed file's family, as
   * a save continues a vacated file under decision F (`foldIntoVacated`), so whoever held the removed
   * bytes finds them on the server again (INV-2). Any other disk finding is a new file of its own.
   */
  #linkDiskFinding(revision: CommittedRevision, at: LedgerTime): RevisionExplanation {
    const removed =
      this.linkOf(revision.file) === null ? this.#host.diskChangeContinues(revision, at) : null;
    const of = removed === null ? null : this.linkOf(removed);
    if (of !== null) this.#linkFamily(revision.file, of);
    return this.#linkServerFile(revision, "disk-finding");
  }

  #explainDevice(commit: CommitRecord, revision: CommittedRevision): RevisionExplanation | string {
    const sent = this.#host.sentOperation(commit.operationId);
    if (sent === null) {
      return this.#host.ownerExplains(revision, commit.at)
        ? "owner-action"
        : "no device sent the operation this commit names";
    }
    const brandNew = revision.lineBefore.length === 0 && this.linkOf(revision.file) === null;
    switch (sent.kind) {
      case "create":
      case "reconcile-offer":
        return this.#explainNewFile(commit, revision, sent, brandNew);
      case "conflict-copy": {
        if (!brandNew) return "a conflict copy must be a brand-new file";
        return this.#explainNewFile(commit, revision, sent, brandNew);
      }
      case "edit":
        return this.#explainEdit(revision, sent);
      case "merge":
        return this.#explainMerge(revision, sent);
      case "move":
      case "folder-move":
        return this.#explainMove(revision, sent);
      case "delete":
        if (revision.file !== sent.file) return "the delete names another file";
        return revision.state === "deleted"
          ? "device-operation"
          : "a delete operation committed a live revision";
      default:
        return sent.kind satisfies never;
    }
  }

  #explainNewFile(
    commit: CommitRecord,
    revision: CommittedRevision,
    sent: SentOperation,
    brandNew: boolean,
  ): RevisionExplanation | string {
    if (!brandNew) {
      return `operation ${sent.operationId} may only create a file, and ${revision.file} already exists`;
    }
    if (revision.contentHash !== sent.contentHash) {
      return `its bytes are not the ${String(sent.contentHash)} the operation carried`;
    }
    const isCopy = commit.kind === "conflict-copy";
    if (!isCopy && sent.path !== null && revision.path !== sent.path) {
      return `it is at ${revision.path}, not the ${sent.path} the operation named`;
    }
    const ref = sent.provenance;
    // FR-125 (seed 414): a copy of a new file the user saved over a started write is that file.
    const usersOwn = isCopy && ref !== null && this.#savedOverStartedWrite(sent, ref);
    const owner =
      sent.file !== null && !usersOwn
        ? this.linkOf(sent.file)
        : ref === null
          ? null
          : this.canonical(ref.logical);
    if (owner === null) return "its operation has no provenance";
    if (this.fileOf(owner) === null) this.#link(revision.file, owner);
    else if (this.#linkRehomed(sent, owner, revision)) {
      // Linked by `#linkRehomed`.
    } else if (isCopy) this.#linkCopy(revision.file, owner);
    else if (this.#continuesInNewServerFile(sent, owner, revision, commit.at)) {
      // Linked by `#continuesInNewServerFile`.
    }
    // A device that lost its state offers the file where the user keeps it (Table K row 7). When
    // the file's own server file is at another path by then, the device binds the offered path to
    // the new file, so its later saves there are that file's (seed 196). The offer is judged where
    // the user kept the file when the device sent it: a move the user made after that and before
    // the server committed the offer does not make the offer another file's (seed 32).
    else if (
      sent.kind === "reconcile-offer" &&
      (this.pathOf(owner, sent.device) === revision.path ||
        this.pathOf(owner, sent.device, sent.at) === revision.path)
    ) {
      // With the file's own server file live at this very path the device holds the file as that
      // one, so the new file only joins the family.
      if (this.#serverFileElsewhere(owner, revision.path) || this.#deletedOnServer(owner)) {
        this.#linkContinuation(sent, owner, revision, commit.at);
      } else this.#linkFamily(revision.file, owner);
    }
    // The same when the user's own save lies at the offered path beside a second local file of
    // the logical file (`#offeredBesideSecondFile`), but never with the server file live there.
    else if (
      this.#offeredBesideSecondFile(sent, owner, revision) &&
      this.#serverFileElsewhere(owner, revision.path)
    ) {
      this.#linkContinuation(sent, owner, revision, commit.at);
    }
    // Decision J for the device's own copy (user-choices seed 736): see `#offeredOwnCopyWhereItLies`.
    else if (
      this.#offeredOwnCopyWhereItLies(sent, owner, revision) &&
      this.#serverFileElsewhere(owner, revision.path)
    ) {
      this.#linkContinuation(sent, owner, revision, commit.at);
    }
    // FR-074: a kept file whose server file is deleted, such as a held item, is a new local file
    // once its content changes, so its create starts a new file where the user keeps it (SP-135).
    // Unchanged content would bring the deleted file back, which nothing explains (review P7-m4).
    // A file the user deleted after the device sent the create and before the server committed
    // it is judged where the user kept it at the send (seed 708): the delete does not make the
    // create another file's. A file the user moved away in that time stays unexplained here, unless
    // the device never took the move in (seed 2208): the create is what it had queued at the path.
    // A move out of the synced set then is the user's delete of the file (seed 5383).
    else if (
      sent.kind === "create" &&
      (this.pathOf(owner, sent.device) === revision.path ||
        this.#movedUnseenFrom(sent, owner, revision.path, commit.at) !== null ||
        this.#movedOnBeforeSent(sent, owner, revision, commit.at) ||
        this.#movedOnSinceSent(sent, owner, revision, commit.at) ||
        this.#movedOutWhereSent(sent, owner, revision.path, commit.at) ||
        this.#deletedWhereSent(sent, owner, revision.path, commit.at) ||
        this.#deletedWhereRead(sent, owner, revision.path) !== null) &&
      this.#deletedOnServer(owner) &&
      this.#lastLiveHash(owner) !== sent.contentHash
    ) {
      // The device binds the path to the new file, so the file the user keeps there goes on as
      // that file: its later saves, moves and deletes there are the new file's (seed 432).
      this.#linkContinuation(sent, owner, revision, commit.at);
    } else return `its logical file already has server file ${String(this.fileOf(owner))}`;
    if (isCopy) this.#copyFiles.add(revision.file);
    if (ref !== null) this.#realize(ref.version, revision.revisionId);
    return isCopy ? "conflict-copy" : "device-operation";
  }

  /**
   * Decision J with FR-030 (user-choices seed 736): the device wrote a conflict copy at the path, and the
   * server has since moved the copy's file. A cold-start reconcile, which began after that write and ends
   * every binding, met the untouched bytes at the old path as a file it does not know and offered them
   * there. The ledger keeps the logical file where the copy was made of, so its path says nothing of it.
   * Only an offer read there, of exactly the version the device's own write still has standing there, of
   * a copy file, in the revision that made the copy at that very path. A file the user put there or
   * saved over, one written after the reconcile began, and a file that is no copy stay reported.
   */
  #offeredOwnCopyWhereItLies(
    sent: SentOperation,
    owner: LogicalFileId,
    revision: CommittedRevision,
  ): boolean {
    if (sent.kind !== "reconcile-offer" || sent.file !== null) return false;
    if (sent.fromQueuedOperation === true) return false;
    const { device } = sent;
    const { path } = revision;
    const ref = sent.provenance;
    const file = this.fileOf(owner);
    if (ref === null || this.canonical(ref.logical) !== owner) return false;
    if (file === null || !this.#copyFiles.has(file)) return false;
    const made = this.#host.lineOf(file)[0];
    if (made?.path !== path || made.contentHash !== sent.contentHash) return false;
    if (this.version(ref.version)?.origin !== "applied") return false;
    if (this.occupant(device, path)?.version !== ref.version) return false;
    const began = this.#host.lastReconcileStart(device, sent.at);
    const stay = this.#stayAt(device, path, sent.at);
    return began !== null && stay !== null && stay.by !== "user" && stay.since < began;
  }

  /**
   * FR-074 (seed 708): the ledger had the logical file at `path` on the sending device when the
   * create was sent, and the one thing that happened to where it is on that device since is that
   * it left the vault from that path, after the send, by a delete of the user's that the harness
   * recorded on that device before the commit and the device took in. A file the user moved first,
   * and one that left with no user delete, are not this case.
   */
  #deletedWhereSent(
    sent: SentOperation,
    owner: LogicalFileId,
    path: VaultPath,
    committedAt: LedgerTime,
  ): boolean {
    const history = this.#paths.get(sent.device)?.get(owner) ?? [];
    const arrived = history.findLastIndex((entry) => entry.path === path && entry.at <= sent.at);
    // Saves at the path repeat it; nothing else may follow but the one removal, which is last.
    const since = history.slice(arrived + 1).filter((entry) => entry.path !== path);
    const removal = since[0];
    if (arrived < 0 || since.length !== 1 || removal === undefined || removal.path !== null) {
      return false;
    }
    if (removal.at <= sent.at || history.at(-1) !== removal) return false;
    return this.#host.userDeletedBetween(sent.device, owner, sent.at, committedAt);
  }

  /**
   * `#deletedWhereSent` for a delete made before the send (seed 474): the user moved the file onto
   * `path`, the device read exactly the carried version there, and the user's delete of the file at that
   * path, which the device took in, came after that read and is the last thing that happened to where
   * the file is. The device then durably queued the create at `path` holding that version, and a delete
   * of the file behind it before it sent the create. A delete the device never queued behind the create
   * and a version it did not read there are not this case. Returns when the device read it, or null.
   */
  #deletedWhereRead(sent: SentOperation, owner: LogicalFileId, path: VaultPath): LedgerTime | null {
    const { device } = sent;
    const ref = sent.provenance;
    if (ref === null || this.canonical(ref.logical) !== owner) return null;
    const queuedAt = this.#host.createQueuedAt(device, sent.operationId, path);
    if (queuedAt === null || queuedAt >= sent.at) return null;
    if (this.queuedProvenance(device, sent.operationId)?.version !== ref.version) return null;
    const history = this.#paths.get(device)?.get(owner) ?? [];
    const removal = history.at(-1);
    const before = history.at(-2);
    if (removal === undefined || removal.path !== null || removal.at >= queuedAt) return null;
    if (before === undefined || before.path !== path) return null;
    return this.#host.deletedAfterRead(device, owner, path, ref.version, queuedAt, sent.at);
  }

  /**
   * `#deletedWhereSent` for a move out of the synced set, which is the user's delete of the file
   * (FR-045, decision H; seed 5383): the device durably queued this create at `path`, holding the
   * carried version, while the ledger had the logical file there, and sent it while it still was.
   * The one thing that happened to where the file is on that device between the send and the commit
   * is the user's own move of it from there out of the synced set, which the device took in. The
   * device queues that move as the new file's delete (`#moveOutFollows`). A move that stays in the
   * synced set, one made before the send, and one the device never took in are not this case.
   */
  #movedOutWhereSent(
    sent: SentOperation,
    owner: LogicalFileId,
    path: VaultPath,
    committedAt: LedgerTime,
  ): boolean {
    const { device } = sent;
    if (sent.kind !== "create" || sent.provenance === null) return false;
    const queuedAt = this.#host.createQueuedAt(device, sent.operationId, path);
    if (queuedAt === null || this.pathOf(owner, device, queuedAt) !== path) return false;
    if (this.queuedProvenance(device, sent.operationId)?.version !== sent.provenance.version) {
      return false;
    }
    const to = this.#host.userMovedOutTo(device, owner, path, queuedAt, committedAt);
    if (to === null) return false;
    const history = this.#paths.get(device)?.get(owner) ?? [];
    const arrived = history.findLastIndex((entry) => entry.path === path && entry.at <= sent.at);
    const left = history.slice(arrived + 1).find((entry) => entry.path !== path);
    return arrived >= 0 && left !== undefined && left.at > sent.at && left.path === to;
  }

  /**
   * FR-020 with FR-074 (seed 2208): the device had durably queued this create at `path`, holding the
   * carried version, while the ledger had the logical file there on it, and before the server
   * committed the create the user moved the file away while the device was down, in a move it never
   * took in. So the create is the local file's as it was queued, and the file it was moved to is a
   * new one (`unobservedMove`). When that move was made, or null.
   */
  #movedUnseenFrom(
    sent: SentOperation,
    owner: LogicalFileId,
    path: VaultPath,
    committedAt: LedgerTime,
  ): LedgerTime | null {
    const { device } = sent;
    if (sent.kind !== "create" || sent.provenance === null) return null;
    const queuedAt = this.#host.createQueuedAt(device, sent.operationId, path);
    if (queuedAt === null || this.pathOf(owner, device, queuedAt) !== path) return null;
    if (this.queuedProvenance(device, sent.operationId)?.version !== sent.provenance.version) {
      return null;
    }
    return this.#host.unobservedMoveFromAt(device, owner, path, queuedAt, committedAt);
  }

  /**
   * FR-074 with FR-020 (seed 1639): the device durably queued this create at the new file's path,
   * holding the carried version, while the ledger had the logical file there on it; then, before
   * the device sent the create, the user moved the file on, a move the device took in and queues
   * behind the create. The create carries the path it was queued at, so it is the local file as it
   * was queued, and the file the user's own moves took on from that path continues as the new file
   * (`#keptFor`). Told from the harness's records alone: when the create was queued, where the
   * ledger had the file then, and the user's moves after it. A move made before the create was
   * queued, one made after the create was sent (it stays reported, seed 2208), one the device never
   * took in (`#movedUnseenFrom`), and a file no user move took on stay unexplained here.
   */
  #movedOnBeforeSent(
    sent: SentOperation,
    owner: LogicalFileId,
    revision: CommittedRevision,
    committedAt: LedgerTime,
  ): boolean {
    const { device } = sent;
    if (sent.kind !== "create" || sent.provenance === null) return false;
    const path = revision.path;
    const queuedAt = this.#host.createQueuedAt(device, sent.operationId, path);
    if (queuedAt === null || this.pathOf(owner, device, queuedAt) !== path) return false;
    if (this.queuedProvenance(device, sent.operationId)?.version !== sent.provenance.version) {
      return false;
    }
    if (this.#host.userMovedAwayTo(device, owner, path, queuedAt, sent.at) === null) return false;
    const kept = this.#keptFor(sent, owner, revision, committedAt);
    return kept !== null && kept.movedAfter !== null;
  }

  /**
   * `#movedOnBeforeSent` for a move the user made after the device sent the create and before the
   * server committed it (user-choices seed 0): the ledger had the file at the create's path when the
   * device sent it, the user's own moves since lead to where it is, and the device has durably queued a
   * move of it to exactly there since: it recorded the move against the queued create. A move the
   * device queued nothing for stays reported.
   */
  #movedOnSinceSent(
    sent: SentOperation,
    owner: LogicalFileId,
    revision: CommittedRevision,
    committedAt: LedgerTime,
  ): boolean {
    const { device } = sent;
    if (sent.kind !== "create" || sent.provenance === null) return false;
    const path = revision.path;
    if (this.#host.createQueuedAt(device, sent.operationId, path) === null) return false;
    if (this.pathOf(owner, device, sent.at) !== path) return false;
    if (this.#host.userMovedAwayTo(device, owner, path, sent.at, committedAt) === null)
      return false;
    const kept = this.#keptFor(sent, owner, revision, committedAt);
    if (kept === null || kept.movedAfter === null) return false;
    return this.#host.moveQueuedTo(device, owner, kept.path, sent.at);
  }

  /** The logical file's own server file is live at another path than `path`. */
  #serverFileElsewhere(logical: LogicalFileId, path: VaultPath): boolean {
    const file = this.fileOf(logical);
    const last = file === null ? undefined : this.#host.lineOf(file).at(-1);
    return last !== undefined && last.state === "live" && last.path !== path;
  }

  /**
   * The one decision that a brand-new server file continues the work of a logical file that already
   * has a server file. Each rule below names a case the spec or an owner decision allows; they are
   * tried in this order and the first that holds decides:
   * - `#offerContinuesDeleted`: a reconcile offer at the user's path while the file's own server
   *   file is deleted (Table K row 7, seed 836);
   * - `#offeredWhereQueuedMovesTookIt`: a reconcile offer of queued work at the path the queued
   *   moves took the file to (FR-068);
   * - `#offeredWhereSavedAfterMove`: the same, for work the user saved after the move (FR-068);
   * - `#offeredQueuedWorkOfDeletedFile`: a reconcile offer of queued work of a file the user then
   *   deleted on that device (FR-068, owner decision P);
   * - `#movedAsRemoteDeleteArrived`: a create of the file's unchanged bytes where the user moved it
   *   while a remote delete of its server file was on its way (decision AD);
   * - `#continuesRolledBackFile`: a create or offer after a rollback removed the file whole (FR-085);
   * - `#createdAfterOwnCopy`: a create where the user moved the file after the device sent a
   *   conflict copy that carried it as the user's own file (FR-125, decision AT);
   * - `#duplicatedByReconcile`: a create after a reconcile that duplicated the file (decision J);
   * - `#offeredQueuedWorkMovedInReconcile`: a reconcile offer of queued work at the path the user
   *   moved the file from while that reconcile ran (FR-068, decision J);
   * - `#offeredQueuedWorkOfMovedFile`: a reconcile offer of queued work at the path the user moved
   *   the file from in a move the device never queued (FR-068, decisions P, AB and J);
   * - `#keptThroughLostStore`: a create of the local file the device kept through a store loss,
   *   once its rebuilt store bound the file's server file at another path (FR-063, FR-066);
   * - `#movedBackIntoSyncedSet`: a create where the user moved the file out of a folder the device
   *   excludes (FR-045, decisions H and M);
   * - `#keptThroughExclusion`: a create of the local file that stood in a folder the device
   *   excluded when the folder was included again (data-model 3.5, decision I);
   * - `#savedWhileDownAfterOwnMove`: a create of the user's save in the file the device itself
   *   moved to the path before it crashed, made while it was down (decision BD, seed 13);
   * - `#savedFirstSinceUnseenDelete`: a create of the first save at a path since the user's delete
   *   there that the device never took in, with no write of the file's content in between
   *   (decision BD, seed 431);
   * - `#movedOntoNeverHeld`: the same for a file the user moved onto the path unobserved, after the
   *   device's conflict copy took its own file from there (FR-125, decision BD, seed 1895);
   * - `#offeredPathTakenInReconcile`: a create of the save the user made over a file a reconcile
   *   offered, whose path the same reconcile was told another file holds (FR-068, FR-073, seed 2570);
   * - `#savedSinceDeliveredDelete`: a create of the save at a path the file left unseen, after the
   *   delete of its server file reached the device (FR-074, seed 1390);
   * - `#createdWhereReconcileUnbound`: a create of the file the user started where the file left
   *   unobserved, once the device's reconcile bound that file elsewhere (seeds 2578, 1306).
   * - `#offersSentWorkAgain`: a reconcile offer of an operation sent before and never answered (seed
   *   4881, FR-068);
   * - `#savedOverDisappeared`: a create of the save at a path the harness made the file disappear
   *   from, once the device reported it missing there (decision AA, seeds 5009, 5280).
   * The link is made the same way for all of them (`#linkContinuation`).
   */
  #continuesInNewServerFile(
    sent: SentOperation,
    owner: LogicalFileId,
    revision: CommittedRevision,
    at: LedgerTime,
  ): boolean {
    const continues =
      this.#offerContinuesDeleted(sent, owner, revision) ||
      this.#offeredWhereQueuedMovesTookIt(sent, owner) ||
      this.#offeredWhereSavedAfterMove(sent, owner) ||
      this.#offeredQueuedWorkOfDeletedFile(sent, owner, at) ||
      this.#movedAsRemoteDeleteArrived(sent, owner, revision) ||
      this.#continuesRolledBackFile(sent, owner) ||
      this.#createdAfterOwnCopy(sent, owner) ||
      this.#duplicatedByReconcile(sent, owner, revision) ||
      this.#keptThroughLostStore(sent, owner, revision) ||
      this.#offeredQueuedWorkMovedInReconcile(sent, owner) ||
      this.#offeredQueuedWorkOfMovedFile(sent, owner) ||
      this.#movedBackIntoSyncedSet(sent, owner, revision) ||
      this.#keptThroughExclusion(sent, owner, revision) ||
      this.#savedWhileDownAfterOwnMove(sent, owner, revision) ||
      this.#savedFirstSinceUnseenDelete(sent, owner, revision) ||
      this.#movedOntoNeverHeld(sent, owner, revision) ||
      this.#offeredPathTakenInReconcile(sent, owner, revision) ||
      this.#savedSinceDeliveredDelete(sent, owner, revision) ||
      this.#savedOverDisappeared(sent, owner, revision) ||
      this.#offersSentWorkAgain(sent, owner) ||
      (sent.provenance !== null && this.#createdWhereReconcileUnbound(sent, sent.provenance));
    if (!continues) return false;
    this.#linkContinuation(sent, owner, revision, at);
    return true;
  }

  /**
   * The first save of the run of saves a create carries: the create names no file, is sent at the
   * path of the new server file, and carries a save of the logical file at that path or a later
   * save over it, each replacing the one before. Null for any other create.
   */
  #firstSaveCarried(
    sent: SentOperation,
    owner: LogicalFileId,
    revision: CommittedRevision,
  ): GhostVersion | null {
    if (sent.kind !== "create" || sent.file !== null || sent.path !== revision.path) return null;
    let found = sent.provenance === null ? null : this.version(sent.provenance.version);
    for (let steps = 0; found !== null && steps <= this.#versions.size; steps += 1) {
      if (
        found.device !== sent.device ||
        found.path !== revision.path ||
        found.origin !== "save" ||
        this.canonical(found.logical) !== owner
      ) {
        return null;
      }
      const before = found.replaces === null ? null : this.version(found.replaces);
      if (before === null || before.path !== found.path || before.origin !== "save") return found;
      found = before;
    }
    return null;
  }

  /**
   * Owner decision BD (2026-11-29; seed 13 at 153 actions, device C). The device answered a create
   * with a conflict copy and moved the user's local file to the copy's path, then crashed in that
   * step. While it was down the user saved the file at the copy's path, a save the ledger assigns
   * to the same logical file, the one standing there. The restarted device finds other bytes at the
   * move's target and sends a create for the unknown file at that path, so the server commits a
   * second file for the logical file. The device keeps its behaviour (bytes found where it did not
   * leave them are a new file, decisions B and AA); the new server file continues the logical file.
   *
   * Only when the harness shows all of these: the device's own local move of the logical file to
   * the path (`localMoves`; the stay at the path began with it, by a machine, not the user and not
   * a pulled move); a crash of that device after the move and before any restart; the first save
   * the create carries, over the file that move put there, made while the device was down; and the
   * create sent at the path. A save made after the device restarted, one with no crash between the
   * move and the save, a create at another path, and a save made before the move are not this case.
   *
   * Seed 1981 at full length: the device's own move may be the one a pulled move asked for. Then only
   * when the device durably committed nothing between that move and the crash: it crashed before it
   * could record the file at its new path, so it cannot know the bytes it finds there as that file.
   * A pulled move the device had recorded leaves a file it knows, and its create stays reported.
   */
  #savedWhileDownAfterOwnMove(
    sent: SentOperation,
    owner: LogicalFileId,
    revision: CommittedRevision,
  ): boolean {
    const first = this.#firstSaveCarried(sent, owner, revision);
    if (first === null || first.replaces === null) return false;
    const was = this.version(first.replaces);
    if (was === null || this.canonical(was.logical) !== owner) return false;
    const stay = this.#stayAt(sent.device, revision.path, first.at);
    if (stay === null || stay.by === "user" || stay.since >= first.at) return false;
    if (stay.by === "pulled" && this.#host.committedSinceUntilCrash(sent.device, stay.since)) {
      return false;
    }
    return (
      this.#host.ownMoveOnto(sent.device, revision.path, stay.since) &&
      this.#host.downSince(sent.device, stay.since, first.at)
    );
  }

  /**
   * Owner decision BD (2026-11-29; seed 431 at 92 actions, device C). The user deleted the logical
   * file's file at the path while the device was down, a delete it never took in, and the file's
   * server file was revived by another device's edit, so the device's binding is live but never
   * held: no content of that server file was written into its vault since. The user then saved a
   * new file at the same path while it was down, which the ledger takes to continue the file the
   * delete removed. After the restart the device sends a create, because a binding never held
   * leaves a local file there that "is not this file": a second server file. The device keeps its
   * behaviour; the new server file continues the logical file.
   *
   * Only when the harness shows all of these: the first save the create carries is the first
   * version of any kind at the path since the delete, and the ledger has it continue the logical
   * file the delete removed; that delete was the user's own, which the device never took in; a
   * response delivered to the device, after the delete and before the save, the delete of the
   * logical file's server file and then an entry that revived it (so its binding is live again);
   * the record of the device's vault writes (`GhostLedger.recordLocalWrite`, kept as versions of
   * origin `applied` or `machine`) holds no write between the delete and the save of the logical
   * file or of any revision of its server file; and the create is sent at the path. A write of that
   * file's content after the delete, a create at another path, and a delete the device took in and
   * sent are not this case.
   */
  #savedFirstSinceUnseenDelete(
    sent: SentOperation,
    owner: LogicalFileId,
    revision: CommittedRevision,
  ): boolean {
    const first = this.#firstSaveCarried(sent, owner, revision);
    if (first === null || first.replaces !== null) return false;
    const left = this.#continued.get(first.version);
    if (left === undefined || this.canonical(left.logical) !== owner || left.at >= first.at) {
      return false;
    }
    const device = sent.device;
    // The user's own delete, or move (seed 4749), off the path, which the device never took in.
    if (
      !this.#host.userDeleteNeverTakenIn(device, revision.path, left.version) &&
      !this.#host.movedOffUnseen(device, owner, revision.path, left.at, first.at)
    ) {
      return false;
    }
    const file = this.fileOf(owner);
    if (file === null || !this.#host.deliveredDeleteThenRevival(device, file, left.at, first.at)) {
      return false;
    }
    const own = new Set(this.#host.lineOf(file).map((r) => r.contentHash));
    for (const version of this.#versions.values()) {
      if (version.device !== device || version.at <= left.at || version.at >= first.at) continue;
      if (version.path === revision.path) return false;
      if (version.origin !== "applied" && version.origin !== "machine") continue;
      if (this.canonical(version.logical) === owner || own.has(version.contentHash)) return false;
    }
    return true;
  }

  /**
   * FR-074 judged when the device took the create up (seed 1390, device C). The user took the logical
   * file's file from a path in a move or delete the device never took in, so the ledger has a later
   * save there continue it (decision F). But the delete of its server file had reached the device
   * before that save, which ends what the device bound at the path, so the save is a new local file
   * and the device queues a create for it. Another device or the owner may revive the deleted file
   * before the server commits that create, which makes the create no other file's.
   *
   * Only when all hold: the first save the create carries is the first version at the path since the
   * file left it, and continues the logical file; it left there unseen (`#leftUnseen`); the last
   * entry of its server file a response delivered to the device between the leaving and that save is
   * its delete; the device durably queued the create at that path; and no write of the logical
   * file's or its server file's content into the device's vault is recorded between the leaving and
   * the queuing. A save made before the delete was delivered, one made after a revival was, and
   * a file the device wrote since stay reported.
   */
  #savedSinceDeliveredDelete(
    sent: SentOperation,
    owner: LogicalFileId,
    revision: CommittedRevision,
  ): boolean {
    const first = this.#firstSaveCarried(sent, owner, revision);
    if (first === null || first.replaces !== null) return false;
    const left = this.#continued.get(first.version);
    if (left === undefined || this.canonical(left.logical) !== owner || left.at >= first.at) {
      return false;
    }
    const { device } = sent;
    const { path } = revision;
    const file = this.fileOf(owner);
    const queuedAt = this.#host.createQueuedAt(device, sent.operationId, path);
    if (file === null || queuedAt === null || queuedAt <= first.at) return false;
    if (!this.#leftUnseen(device, owner, path, left)) return false;
    if (
      !this.#host.deleteDeliveredLast(device, file, left.at, first.at) &&
      !this.#host.boundElsewhere(device, owner, file, path, left.at, first.at)
    ) {
      return false;
    }
    return !this.#wroteContentOf(device, owner, file, left.at, queuedAt);
  }

  /**
   * Decision AA (FR-119; seeds 5009, 5280). The harness made the file's local file disappear from a
   * path with no vault event, the restarted device durably reported it missing there, and the user
   * then saved a file at the path while the device ran. The ledger, which is told of no leaving, has
   * that save replace the version that stood there, but for the device content at a missing file's
   * path is a new file, a create. Only when all hold: the create names no file, was durably queued at
   * the new server file's path and is sent there; and a save it carries, or one that the carried
   * version replaced in turn there, replaced the very version the harness made disappear, with the
   * device's report in between and the device not down (`disappearedAndReported`). A save with no
   * such report, one made while the device was down, and a file the device wrote back first stay
   * reported.
   */
  #savedOverDisappeared(
    sent: SentOperation,
    owner: LogicalFileId,
    revision: CommittedRevision,
  ): boolean {
    if (sent.kind !== "create" || sent.file !== null || sent.path !== revision.path) return false;
    const { device } = sent;
    const { path } = revision;
    if (this.#host.createQueuedAt(device, sent.operationId, path) === null) return false;
    let saved = sent.provenance === null ? null : this.version(sent.provenance.version);
    while (saved !== null && saved.replaces !== null) {
      if (saved.device !== device || saved.path !== path || saved.origin !== "save") return false;
      const before = this.version(saved.replaces);
      if (before === null || this.canonical(before.logical) !== owner) return false;
      if (
        before.device === device &&
        before.path === path &&
        this.#host.disappearedAndReported(device, owner, path, before.at, saved.at)
      ) {
        return true;
      }
      saved = before;
    }
    return false;
  }

  /**
   * FR-068 with FR-125 (seed 4881): the offer `#offeredSentWorkAgain` accepts, of this logical file, at
   * its commit, when what the device had sent was a conflict copy of the user's own file found over
   * another file's started write (`#savedOverStartedWrite`). An edit offered again stays reported.
   */
  #offersSentWorkAgain(sent: SentOperation, owner: LogicalFileId): boolean {
    if (sent.contentHash === null) return false;
    const ref = this.#offeredSentWorkAgain(sent, sent.contentHash);
    if (ref === null || ref.version !== sent.provenance?.version) return false;
    if (this.canonical(ref.logical) !== owner) return false;
    return this.#host
      .contentSentBefore(sent.contentHash, sent.at)
      .some(
        (work) =>
          work.kind === "conflict-copy" &&
          work.device === sent.device &&
          work.provenance?.version === ref.version &&
          work.file !== null &&
          this.linkOf(work.file) !== owner,
      );
  }

  /** The device's vault writes between these times hold the logical file or content of `file`. */
  #wroteContentOf(
    device: DeviceId,
    owner: LogicalFileId,
    file: FileId,
    after: LedgerTime,
    before: LedgerTime,
  ): boolean {
    const own = new Set(this.#host.lineOf(file).map((r) => r.contentHash));
    for (const version of this.#versions.values()) {
      if (version.device !== device || version.at <= after || version.at >= before) continue;
      if (version.origin !== "applied" && version.origin !== "machine") continue;
      // The version an unobserved user move left at a path is no write of the device's, nor is the
      // one that stands for the moved file where the move took it (`unobservedMove`, seed 3251).
      if (this.#movedOnto.has(version.version)) continue;
      const rehomed = this.#rehomed.get(version.logical);
      if (rehomed?.device === device && rehomed.at === version.at) continue;
      if (this.canonical(version.logical) === owner || own.has(version.contentHash)) return true;
    }
    return false;
  }

  /**
   * FR-068 and FR-073 with decision J (seed 2570, device B). A cold-start reconcile offered the
   * user's local file at a path and the server committed it there as server file F. While that
   * reconcile ran the user saved the file again and F left the path on the server, where another
   * file came to be live: a later offer of the same reconcile at that path was answered with a
   * conflict copy of that other file. So F is not at the path any more, the device ends its binding
   * there, and after the reconcile it sends what the user saved as a new file. Nothing is lost: F
   * keeps what was offered, and the user's file goes on as the new server file.
   *
   * Only when all hold: the create names no file, is sent at the path of the new server file and
   * carries a version of this logical file that replaced, save by save on this device, the version
   * the offer of F carried, with other bytes; that offer was sent at this very path in the reconcile
   * of this device that finished last before the create was queued; F is not live at the path; the
   * acknowledgement this device received in that reconcile, after F's offer was sent, for another
   * offer of its own at the path is a conflict copy of a file other than F; and the ledger has the
   * user's file standing at the path on this device. The offered bytes again, an offer at another
   * path, no such answer, and F still at the path stay reported.
   */
  #offeredPathTakenInReconcile(
    sent: SentOperation,
    owner: LogicalFileId,
    revision: CommittedRevision,
  ): boolean {
    if (sent.kind !== "create" || sent.file !== null || sent.path !== revision.path) return false;
    const { device, path } = sent;
    const ref = sent.provenance;
    const file = this.fileOf(owner);
    if (path === null || ref === null || file === null) return false;
    if (this.canonical(ref.logical) !== owner) return false;
    const line = this.#host.lineOf(file);
    const made = line[0];
    const last = line.at(-1);
    if (made === undefined || last === undefined) return false;
    if (last.state === "live" && last.path === path) return false;
    const first = this.#host.sentOperation(made.operationId);
    if (first === null || first.kind !== "reconcile-offer" || first.device !== device) return false;
    if (first.file !== null || first.path !== path || made.path !== path) return false;
    const offered = first.provenance;
    if (offered === null || first.contentHash === sent.contentHash) return false;
    if (!this.#savedAfter(ref.version, offered.version)) return false;
    const window = this.#host.reconcileBefore(device, this.#takenUpAt(sent, path));
    if (window === null || first.at < window.start || first.at > window.finish) return false;
    if (!this.#host.offerAnsweredCopyOfOtherAt(device, path, first.at, window.finish, file)) {
      return false;
    }
    return this.occupant(device, path)?.logical === owner;
  }

  /**
   * Owner decision BD for a file the user moved to the path (FR-125, FR-119; seed 1895, device A).
   * The device found the user's file over a write of server file F it had started, sent that file as
   * a conflict copy of F, and has not held F since: no content of F was written into its vault. The
   * user then took that file from the path and, while the device was down, moved another one there,
   * which the device found at its restart and reported as no longer missing (`foldReturned`). A
   * binding never held leaves a local file there that "is not this file", so the device sends a
   * create. The device keeps its behaviour; the new server file continues the logical file.
   *
   * Only when all hold: the create names no file, is sent at the path of the new server file and
   * was durably queued there; the version it carries is the one the user's unobserved move put at
   * the path, folded into this logical file by that return, or a save that replaced it there; the
   * server committed this device's conflict copy of F, the logical file's own server file, sent
   * before that arrival; and the record of the device's vault writes holds no write of the logical
   * file or of any revision of F from that send to the queuing of the create. A device that wrote
   * F's content since holds F, and its create stays reported.
   */
  #movedOntoNeverHeld(
    sent: SentOperation,
    owner: LogicalFileId,
    revision: CommittedRevision,
  ): boolean {
    if (sent.kind !== "create" || sent.file !== null || sent.path !== revision.path) return false;
    const { device, path } = sent;
    const queuedAt = this.#host.createQueuedAt(device, sent.operationId, revision.path);
    const file = this.fileOf(owner);
    if (queuedAt === null || file === null || sent.provenance === null) return false;
    let arrived = this.version(sent.provenance.version);
    while (arrived !== null && !this.#movedOnto.has(arrived.version)) {
      if (arrived.device !== device || arrived.path !== path || arrived.origin !== "save")
        return false;
      arrived = arrived.replaces === null ? null : this.version(arrived.replaces);
    }
    if (arrived === null || arrived.device !== device || arrived.path !== path) return false;
    const left = this.#movedOnto.get(arrived.version);
    if (left === undefined || this.canonical(left.logical) !== owner) return false;
    const came = arrived.at;
    let copiedAt: LedgerTime | null = null;
    for (const copy of this.#copyFiles) {
      const made = this.#host.lineOf(copy)[0];
      const op = made === undefined ? null : this.#host.sentOperation(made.operationId);
      if (op === null || op.kind !== "conflict-copy" || op.device !== device) continue;
      if (op.file !== file || op.at >= came) continue;
      if (copiedAt === null || op.at > copiedAt) copiedAt = op.at;
    }
    return copiedAt !== null && !this.#wroteContentOf(device, owner, file, copiedAt, queuedAt);
  }

  /**
   * FR-045 (2026-11-22) with owner decisions H and M (seeds 446, 128): a file in a folder the
   * device's rule excludes is outside its synced set, though it still holds a server file's
   * content there: a pulled move took it in (decision H), or the rule began over it (decision M).
   * "A file moved back into the synced set is a new file with fresh history: the device sends a
   * create for it, which makes a new server file." So a create continues the logical file in a new
   * server file when it names the path where the device keeps that file and the user moved the
   * file there from a path a rule of the device in force then covered to a path none covered. A
   * move inside the synced set, inside or into an excluded folder, and one after the rule ended
   * explain nothing.
   */
  #movedBackIntoSyncedSet(
    sent: SentOperation,
    owner: LogicalFileId,
    revision: CommittedRevision,
  ): boolean {
    if (sent.kind !== "create" || sent.file !== null || sent.path !== revision.path) return false;
    const takenUp = this.#takenUpAt(sent, revision.path);
    if (this.pathOf(owner, sent.device, takenUp) !== revision.path) return false;
    return this.#host.movedBackIntoSyncedSet(sent.device, owner, revision.path, takenUp);
  }

  /**
   * Owner decision I (2026-11-23) with data-model 3.5, "Releasing an `excluded` record" (seed 738
   * at 71 actions, seed 68): when the rules include a folder again, "a local file at the path is
   * never overwritten. It is recorded as the user's own new file." The device fetches the server
   * file the record named by its ID, and when that file is at another path by then, the create of
   * the local file makes a second server file for the same logical file: the local copy a pulled
   * move took into the folder (decision H; seed 738), or the file the user moved onto the path of
   * a file deleted there under the rule (seed 68). No content is lost, and the user's file goes on
   * where it stands.
   *
   * Only when all hold, each from the harness's own records and the true store: the operation is a
   * create naming no file, and the version it carries is this logical file's; the logical file's
   * own server file is live at another path; a selective-sync rule of the sending device covered
   * the create's path, the schedule ended it, and no rule of that device covered the path when
   * the device took the create up (`#takenUpAt`), after that end; the carried version is the one
   * the ledger has at that path on that device then (its own record of the queue item, made from
   * the read of the vault double there, or the file standing there now); and the local file
   * standing there then had stood there since before the rule ended, put there by the user (a
   * save, a move) or by a move the journal shows and a response delivered to that device. One
   * ended rule explains one such create per logical file and device. A file the device wrote there
   * itself counts once the user saved over its own delivered content (`#savedOverApplied`).
   *
   * Still reported: a create at a path no rule of the sender covered, or one a rule still covers; a
   * rule of another device; a file that came to the path after the rule ended, or that a machine
   * put there with nothing on the wire behind it; a file whose server file is live at that very
   * path or deleted; and a second create for the same file after one release.
   */
  #keptThroughExclusion(
    sent: SentOperation,
    owner: LogicalFileId,
    revision: CommittedRevision,
  ): boolean {
    if (sent.path !== revision.path) return false;
    const ref = sent.provenance;
    if (ref === null || this.canonical(ref.logical) !== owner) return false;
    return this.#standsReleased(sent, ref, revision.path);
  }

  /**
   * Decision I, judged when the create is sent and again when it commits (`#keptThroughExclusion`
   * states the conditions). The device fetches the server file the record named at the path the
   * server has it at now, before or after it sends the create, so when the create is sent the
   * ledger may already have the logical file there and not at the create's path: the create keeps
   * the provenance of the local file that stood through the exclusion.
   *
   * FR-068 (seed 2266): a cold-start reconcile may offer such a create before the device sends it.
   * An offer marked as coming from a queued operation stands for the create this device had queued
   * at the same path with the same version and not had acknowledged (`#queuedCreateOf`). What
   * may have stood there is the same for both; for a file the device wrote, see `#savedOverApplied`.
   */
  #standsReleased(sent: SentOperation, ref: VersionRef, path: VaultPath): boolean {
    if (sent.file !== null) return false;
    const device = sent.device;
    const create =
      sent.kind === "create" ? sent.operationId : this.#queuedCreateOf(sent, ref, path);
    if (create === null) return false;
    const owner = this.canonical(ref.logical);
    const takenUp = this.#host.createQueuedAt(device, create, path) ?? sent.at;
    const lifted = this.#host.exclusionLiftedBefore(device, path, takenUp);
    if (lifted === null) return false;
    if (
      !this.#serverFileElsewhere(owner, path) &&
      !this.#leftBehindThenDeleted(device, owner, ref, path, lifted.began, takenUp)
    ) {
      return false;
    }
    const key = `${device}\u0000${lifted.ended}\u0000${owner}`;
    const taken = this.#createdAfterRelease.get(key);
    if (taken !== undefined) return taken === sent.operationId;
    const queuedThere =
      takenUp < sent.at && this.queuedProvenance(device, create)?.version === ref.version;
    if (!queuedThere && this.occupant(device, path)?.version !== ref.version) return false;
    const stay = this.#stayAt(device, path, queuedThere ? takenUp : Number.POSITIVE_INFINITY);
    if (stay === null || stay.since > lifted.ended) return false;
    if (stay.by === "machine" && !this.#savedOverApplied(device, path, owner, ref, stay, lifted)) {
      return false;
    }
    this.#createdAfterRelease.set(key, sent.operationId);
    return true;
  }

  /**
   * Owner ruling of 2026-12-01 (user-choices seed 1102): the carried version is the user's save at `path` under
   * the rule, and a response told the device under the rule, before it took the create up, that the server
   * has the file at another path: it left the user's work where it lies and followed the file there. The file
   * was deleted there since.
   */
  #leftBehindThenDeleted(
    device: DeviceId,
    owner: LogicalFileId,
    ref: VersionRef,
    path: VaultPath,
    began: LedgerTime,
    takenUp: LedgerTime,
  ): boolean {
    const saved = this.version(ref.version);
    if (saved === null || saved.origin !== "save" || saved.at <= began) return false;
    if (saved.device !== device || saved.path !== path) return false;
    const file = this.fileOf(owner);
    if (file === null || !this.#deletedOnServer(owner)) return false;
    return this.#deliveriesTo(device).some(
      (d) => d.file === file && d.path !== path && d.at > began && d.at < takenUp,
    );
  }

  /**
   * Decision I with FR-030 and FR-066 (seed 2978, device B). The device's own create or edit was
   * answered as a conflict copy, and the device moved its local file to the copy's path, so the
   * ledger keeps the logical file at the path the user saved it at. A cold-start reconcile that began
   * after that move and was open while a rule of the device covered the copy's path dropped the
   * binding and offered nothing from the folder. Once the rule ends the device meets the untouched
   * file there as one it does not know and sends it as a create.
   *
   * Only when all hold: the create is at the path of a live copy file linked to this logical file,
   * whose current revision is there and holds these bytes; this device sent the operation that made
   * the copy, carrying this very version, and had its answer before the stay at the path began, by
   * its own move and before the rule began; and one such create per ended rule. Another path, another
   * version, a copy changed, moved or deleted since, a rule still in force, a reconcile that did not
   * run under the rule, and a second create stay reported. A save the user made over the adopted copy,
   * which the same reconcile offered, stands for the copied version (`#offeredFromCopy`).
   * So does a save that replaced the copied version save by save before the device moved the file,
   * which that very move carried to the copy's path, where the device then lost its store under the
   * rule and the copy is unchanged on the server (seed 3636): the old rule took the moved file to hold
   * the copied version unless a reconcile offered a later one from the queue, and a lost store has none.
   */
  #ownCopyReleased(sent: SentOperation, ref: VersionRef, path: VaultPath): boolean {
    if (sent.kind !== "create" || sent.file !== null) return false;
    const { device } = sent;
    const owner = this.canonical(ref.logical);
    // The logical file's own server file, or, where an offer made the copy beside it, that copy (seed 886).
    const own = this.fileOf(owner);
    const file = [own, ...this.#copyFilesOf(owner)].find((candidate) => {
      const last = candidate === null ? undefined : this.#host.lineOf(candidate).at(-1);
      return last?.state === "live" && last.path === path;
    });
    if (file === undefined || file === null || !this.#copyFiles.has(file)) return false;
    const line = this.#host.lineOf(file);
    const made = line[0];
    const now = line.at(-1);
    if (made === undefined || now === undefined) return false;
    const copied = this.#host.sentOperation(made.operationId);
    if (copied?.device !== device || copied.provenance == null) return false;
    const takenUp = this.#host.createQueuedAt(device, sent.operationId, path) ?? sent.at;
    const same = copied.provenance.version === ref.version;
    if (same && now.contentHash !== sent.contentHash) return false;
    const offered =
      !same && this.#offeredFromCopy(sent, ref, copied.provenance.version, path, takenUp);
    const lifted = this.#host.exclusionLiftedBefore(device, path, takenUp);
    if (lifted === null) return false;
    const stay = this.#stayAt(device, path, takenUp);
    if (stay === null || stay.by !== "machine") return false;
    // User-choices seed 836: or the device lost its store under the rule since, and with it the copy.
    const lost = this.#storeDestroyedAt.get(device);
    const lostUnder = lost !== undefined && lost > stay.since && lost < lifted.ended;
    if (!same && !offered) {
      // Seed 3636: the user had saved again before the copy was answered, and the device queued that
      // save behind the create. Its own move took the local file, holding that save, to the copy's
      // path. It then lost its store under the rule, and the queued save with it, so no reconcile
      // offered it: the file is met after the rule as it was moved there.
      const carried = this.version(ref.version);
      if (carried === null || carried.device !== device || carried.at >= stay.since) return false;
      if (lost === undefined || lost <= lifted.began || !lostUnder) return false;
      if (now.contentHash !== this.version(copied.provenance.version)?.contentHash) return false;
      if (!this.#savedAfter(ref.version, copied.provenance.version)) return false;
      if (!this.#host.ownMoveCarried(device, path, stay.since, carried.contentHash)) return false;
    }
    if (stay.since >= lifted.began && !lostUnder) return false;
    if (!this.#host.acknowledgedBefore(device, made.operationId, stay.since)) return false;
    if (!this.#host.reconcileOpenDuring(device, stay.since, lifted.began, lifted.ended))
      return false;
    const key = `${device} ${lifted.ended} ${owner}`;
    const taken = this.#createdAfterRelease.get(key);
    if (taken !== undefined) return taken === sent.operationId;
    this.#createdAfterRelease.set(key, sent.operationId);
    return true;
  }

  /**
   * For `#ownCopyReleased` (seed 4483): the user saved over the adopted copy before the rule began, and
   * the same reconcile offered that queued work and forgot it. The create carries a save that replaced
   * the copied version save by save, and the device's last reconcile before it took the file up sent
   * this very version as an offer of queued work at this path and had its answer by then.
   */
  #offeredFromCopy(
    sent: SentOperation,
    ref: VersionRef,
    copied: VersionId,
    path: VaultPath,
    takenUp: LedgerTime,
  ): boolean {
    if (!this.#savedAfter(ref.version, copied)) return false;
    const window = this.#host.reconcileBefore(sent.device, takenUp);
    if (window === null) return false;
    return this.#host
      .offersInReconcile(sent.device, ref.logical, window)
      .some(
        (offer) =>
          offer.fromQueuedOperation === true &&
          offer.path === path &&
          offer.provenance?.version === ref.version &&
          this.#host.acknowledgedBefore(sent.device, offer.operationId, takenUp),
      );
  }

  /** The create queued at `path` with `ref` that this offer of queued work carries, or null. */
  #queuedCreateOf(sent: SentOperation, ref: VersionRef, path: VaultPath): OperationId | null {
    if (sent.kind !== "reconcile-offer" || !sent.fromQueuedOperation) return null;
    const prefix = `${sent.device}/`;
    for (const [key, held] of this.#queued) {
      if (!key.startsWith(prefix) || held.version !== ref.version) continue;
      const operationId = key.slice(prefix.length) as OperationId;
      const queuedAt = this.#host.createQueuedAt(sent.device, operationId, path);
      if (queuedAt === null || queuedAt >= sent.at) continue;
      if (this.#host.acknowledgedBefore(sent.device, operationId, sent.at)) continue;
      return operationId;
    }
    return null;
  }

  /**
   * `#standsReleased` where the device itself wrote the file there. The stay began with a write of
   * the logical file's own delivered content (origin `applied`), and either
   * - the carried version is the user's save over it, or a later one save by save at that path, made
   *   before the rule ended (seed 2592 at 229 actions); or
   * - the carried version is that written content, untouched, and a cold-start reconcile that began
   *   after the write was open while the rule covered the path: it dropped the device's binding and
   *   offered nothing from the folder, so the device knows the file no more (seed 1150). The write
   *   came before the rule began (decision M; seed 2266): a device writes nothing under its rule.
   * Or the stay began with the device's own move of the user's local file onto the path, and the carried
   * version is the user's save over it there, or a later one save by save, made before the rule ended
   * (seed 2662).
   * A write with nothing on the wire behind it, the delivered bytes with no such reconcile, and a
   * save made after the rule ended stay reported, unless the rule ended and the save was made in that same
   * reconcile, which the device was in all the while (user-choices seed 8): it met the file only after.
   */
  #savedOverApplied(
    device: DeviceId,
    path: VaultPath,
    owner: LogicalFileId,
    ref: VersionRef,
    stay: Stay,
    lifted: { readonly began: LedgerTime; readonly ended: LedgerTime },
  ): boolean {
    let current = this.version(ref.version);
    if (current === null) return false;
    const late = current.at >= lifted.ended;
    if (
      (current.origin === "applied" || late) &&
      (stay.since >= lifted.began ||
        !this.#host.reconcileOpenDuring(device, stay.since, lifted.began, lifted.ended))
    ) {
      return false;
    }
    if (late && !this.#host.reconcileOpenThrough(device, lifted.ended, current.at)) return false;
    // The local file went on as a new server file's logical file (`#standsFor`): what stands for the
    // user's save there is that save (user-choices seed 766).
    let own = owner;
    let savedHere = false;
    while (current !== null && current.origin === "save") {
      if (current.device !== device) return false;
      if (current.path !== path) {
        // FR-030, FR-050 rule 3 (seed 2662): the stay began with the device's own move of the user's local
        // file onto the path, under the rule (in the seed, to the path of the conflict copy the user's save
        // had become), and the user saved over it there before the rule ended. The file was the user's all
        // along; the device only renamed it. Untouched since the move, it stays reported.
        return (
          savedHere &&
          current.at < stay.since &&
          this.canonical(current.logical) === own &&
          this.#host.ownMoveOnto(device, path, stay.since)
        );
      }
      savedHere = true;
      if (this.canonical(current.logical) !== own) return false;
      const stoodFor = this.#standsFor.get(current.version);
      current = current.replaces === null ? null : this.version(current.replaces);
      if (stoodFor !== undefined && current?.version === stoodFor) {
        own = this.canonical(current.logical);
      }
    }
    return (
      current !== null &&
      current.origin === "applied" &&
      current.at === stay.since &&
      current.path === path &&
      this.canonical(current.logical) === own
    );
  }

  /** The one create accepted per ended rule, device and logical file (`#keptThroughExclusion`). */
  readonly #createdAfterRelease = new Map<string, OperationId>();

  /**
   * Links a new server file that continues a logical file's work: what follows once a create or an
   * offer is accepted under one of the rules above. One principle for all of them: the new server
   * file was started from the user's own local file on the sending device, so that local file
   * continues as the new server file from then on. The device binds it to the new file and sends
   * the user's later saves and moves of it as that file's. So on that device the local file
   * becomes a new logical file in the family, as for an unobserved move (`unobservedMove`): a
   * version of the same bytes replaces the one it holds, sharing its duty root, and links
   * one-to-one to the new server file.
   *
   * Where that local file is (`#keptFor`): at the new file's path, when the sending device still
   * keeps the logical file there; or where the user's own moves took it from that path (seeds 402,
   * 763), which the device recorded against the queued create or the offered file. When neither
   * holds, the user's file stays what it was and the new server file only joins the family
   * (`#linkFamily`).
   */
  #linkContinuation(
    sent: SentOperation,
    owner: LogicalFileId,
    revision: CommittedRevision,
    at: LedgerTime,
  ): void {
    const device = sent.device;
    if (this.#heldAsFirstOffer(sent, owner, revision)) {
      this.#linkFamily(revision.file, owner);
      return;
    }
    const kept = this.#keptFor(sent, owner, revision, at);
    const held = kept === null ? null : this.occupant(device, kept.path);
    const was = held === null ? null : this.version(held.version);
    if (kept === null || was === null) {
      const member = this.#linkFamily(revision.file, owner);
      const deleted =
        kept === null &&
        (this.#deleteFollows(sent, owner, revision, at, member) ||
          this.#deleteFollowsSecondCommit(sent, owner, revision, at, member));
      const movedOut =
        kept !== null || deleted ? null : this.#moveOutFollows(sent, owner, revision, at, member);
      // What the user saved in that local file before deleting it was queued behind the create or
      // the offer, so the device sends it as the new file's edit (seed 708).
      // So is what the user saved there before moving it out of the synced set, or before a move
      // the device never took in.
      const left = movedOut ?? this.#movedUnseenFrom(sent, owner, revision.path, at);
      // A create a `device-clone` inherited (decision AP; seed 3246): its source's later saves follow it.
      const taken = this.#createTakenUp(sent, revision.path);
      const inherited = taken !== null && taken.device !== device;
      if ((deleted || left !== null || inherited) && sent.provenance !== null) {
        const started = { device, owner, version: sent.provenance.version };
        this.#startedFrom.set(revision.file, left === null ? started : { ...started, until: left });
      } else if (kept === null && this.#movedOnThenDeleted(sent, owner, revision, at, member)) {
        this.#waitsForMoves.set(member, revision.file);
      }
      return;
    }
    const path = kept.path;
    const member = this.#freshLogical();
    const ref = this.#freshVersion(member, {
      device,
      at,
      path,
      contentHash: was.contentHash,
      origin: was.origin,
      replaces: was.version,
    });
    if (this.pathOf(owner, device) === path) {
      this.#notePath(device, owner, this.#otherPathOf(device, owner, path), at);
    }
    this.#place(device, path, ref, at);
    this.#standsFor.set(ref.version, was.version);
    const members = this.#copies.get(owner) ?? new Set<LogicalFileId>();
    this.#copies.set(owner, members.add(member));
    this.#moveCopies.push([owner, member]);
    this.#link(revision.file, member);
    const movedAfter = kept.movedAfter ?? kept.backAfter ?? null;
    if (movedAfter !== null) {
      this.#host.userMovesContinueAs(device, owner, revision.path, movedAfter, member);
    }
    if (sent.provenance !== null) {
      this.#startedFrom.set(revision.file, { device, owner, version: sent.provenance.version });
    }
  }

  /**
   * FR-068 under owner decision J (seed 578 at 235 actions): one cold-start reconcile offered the
   * user's local file twice. The first offer carried its newest save and the server committed it
   * as server file F1, the logical file's own. The second carried an older save a queue item
   * still held, and the server committed it as a second server file once F1 was at another path.
   * The device bound the local file to F1, the file made from what it holds: it sends the user's
   * later saves there as F1's edits, follows F1's moves with it, and fetches the second file as a
   * file of its own. So the local file stays F1's, and the second file only joins the family.
   *
   * Only when all hold: this operation is a reconcile offer; the logical file's own server file
   * is live and was itself created by a reconcile offer this device sent, both offers inside one
   * reconcile; that first offer carried a later save of the same local file than this one does,
   * one that replaced it save by save; and the ledger still has the logical file at this offer's
   * path on that device, so the user moved nothing. An own server file from before the reconcile
   * or from another device, the older save offered first, and a file the user moved are linked as
   * before.
   */
  #heldAsFirstOffer(
    sent: SentOperation,
    owner: LogicalFileId,
    revision: CommittedRevision,
  ): boolean {
    const carried = sent.provenance;
    if (sent.kind !== "reconcile-offer" || carried === null) return false;
    if (this.pathOf(owner, sent.device) !== revision.path) return false;
    const own = this.fileOf(owner);
    const line = own === null ? [] : this.#host.lineOf(own);
    const made = line[0];
    if (made === undefined || line.at(-1)?.state !== "live") return false;
    const first = this.#host.sentOperation(made.operationId);
    if (first === null || first.kind !== "reconcile-offer" || first.device !== sent.device) {
      return false;
    }
    const offered = first.provenance;
    if (offered === null || this.canonical(offered.logical) !== owner) return false;
    if (offered.version === carried.version) return false;
    if (!this.#host.inOneReconcile(sent.device, first.at, sent.at)) return false;
    return this.#savedAfter(offered.version, carried.version);
  }

  /**
   * Decision AS (2026-11-25, seed 708): the user deleted the local file a new server file was
   * started from after the device took it up for the create or the offer (`#takenUpAt`) and before
   * the server committed it. The device recorded that delete against the queued create or the
   * offered file, so it is a delete of the new server file, as a move then is the new file's
   * (decision AL). All must hold: the ledger had the logical file at the new file's path on the
   * sending device when the device took it up; since it arrived there nothing happened to it on
   * that device but that one removal, and after it the machine's own writes of the old server
   * file's delivered content at other paths; and the user's own delete at that path is what removed it
   * (`userDeleteContinuesAs`). A delete made before the device took the file up stays the old
   * file's (decision P: the offer wins), as does a delete of another local file at the path, a
   * file the user moved on first, and a delete the device never took in.
   */
  #deleteFollows(
    sent: SentOperation,
    owner: LogicalFileId,
    revision: CommittedRevision,
    at: LedgerTime,
    member: LogicalFileId,
  ): boolean {
    const device = sent.device;
    const path = revision.path;
    const history = this.#paths.get(device)?.get(owner) ?? [];
    const arrived = history.findLastIndex((entry) => entry.path === path && entry.at <= at);
    const since = history.slice(arrived + 1);
    const removal = since[0];
    if (arrived < 0 || removal === undefined || removal.path !== null) return false;
    // Seed 2570: after the delete the device may write the old server file elsewhere, such as where
    // the owner's restore put it. That is no change to the local file the user deleted.
    const elsewhere = since
      .slice(1)
      .every((entry) => this.#writtenElsewhere(device, owner, path, entry));
    if (!elsewhere) return false;
    // Seed 474: or it had read the file there, and queued the delete behind the create.
    const takenUp = this.#deletedWhereRead(sent, owner, path) ?? this.#takenUpAt(sent, path);
    if (removal.at <= takenUp || this.pathOf(owner, device, takenUp) !== path) return false;
    return this.#host.userDeleteContinuesAs(device, owner, path, takenUp, at, member);
  }

  /**
   * Decision AS where a rollback made the server commit one operation twice (FR-085; seed 3127). The
   * first commit made a server file G1, and the ledger had the sending device's local file go on as
   * G1's logical file (`#linkContinuation`). A rollback removed G1 whole before any answer reached the
   * device, so the device sent the same operation again, and this commit made a second file from it.
   * The device took the local file up once, for both commits; the user's delete of it after the first
   * commit names G1's logical file, which `#deleteFollows` does not look at: it judges the logical
   * file the operation named when it was sent, and reads the ledger's own renaming at the first commit
   * as a removal the user did not make.
   *
   * So the same test is made on G1's logical file from the first commit on: it began at this path
   * when G1 was committed, in place of the version the operation carried; since it last arrived there
   * nothing happened to it on that device but one removal, and after it the machine's own writes
   * elsewhere; and the user's own delete at that path is what removed it (`userDeleteContinuesAs`).
   * A first file that still stands, one another operation made, an answer that reached the device (it
   * bound G1 then), and a delete made before the first commit stay as they were.
   */
  #deleteFollowsSecondCommit(
    sent: SentOperation,
    owner: LogicalFileId,
    revision: CommittedRevision,
    at: LedgerTime,
    member: LogicalFileId,
  ): boolean {
    const device = sent.device;
    const path = revision.path;
    if (sent.provenance === null) return false;
    if (this.#host.acknowledgedBefore(device, sent.operationId, at)) return false;
    for (const [first, started] of this.#startedFrom) {
      if (first === revision.file || started.device !== device) continue;
      if (started.version !== sent.provenance.version || started.until !== undefined) continue;
      if (this.canonical(started.owner) !== owner) continue;
      if (!this.#host.rolledBackWholeBy(first, sent.operationId)) continue;
      const continued = this.linkOf(first);
      if (continued === null || continued === owner) continue;
      const history = this.#paths.get(device)?.get(continued) ?? [];
      const began = history[0];
      const arrived = history.findLastIndex((entry) => entry.path === path && entry.at <= at);
      const since = history.slice(arrived + 1);
      const removal = since[0];
      if (began === undefined || began.path !== path || arrived < 0) continue;
      if (removal === undefined || removal.path !== null) continue;
      if (!since.slice(1).every((entry) => this.#writtenElsewhere(device, continued, path, entry)))
        continue;
      return this.#host.userDeleteContinuesAs(device, continued, path, began.at, at, member);
    }
    return false;
  }

  /**
   * Decisions AL and AS together (seeds 3056, 5760, 5783): after the device took the local file up for
   * the create or the offer, and before the server committed it, the user moved it on and then
   * deleted it there. The device recorded the moves and the delete against the queued create or the
   * offered file, so they are the new file's. Since the file arrived at the new file's path nothing
   * happened to it on that device but exactly those moves and that delete, and after them the
   * machine's own writes of the old server file's delivered content elsewhere.
   *
   * That alone does not make them the new file's: the ledger waits until the device durably queues
   * the last of those moves for that local file (`continuationTakenIn`). Where the device queues no
   * such move, the moves and the delete stay the old file's.
   */
  #movedOnThenDeleted(
    sent: SentOperation,
    owner: LogicalFileId,
    revision: CommittedRevision,
    at: LedgerTime,
    member: LogicalFileId,
  ): boolean {
    const device = sent.device;
    const path = revision.path;
    const history = this.#paths.get(device)?.get(owner) ?? [];
    const arrived = history.findLastIndex((entry) => entry.path === path && entry.at <= at);
    const takenUp = this.#takenUpAt(sent, path);
    if (sent.provenance === null || arrived < 0) return false;
    if (this.pathOf(owner, device, takenUp) !== path) return false;
    // A save the user made there notes the path the file already has.
    const since = history
      .slice(arrived + 1)
      .filter((entry, index, all) => entry.path === null || entry.path !== all[index - 1]?.path);
    if (since[0] === undefined || since[0].at <= takenUp) return false;
    const moved = this.#host.userMovedThenDeleted(device, owner, path, takenUp, at, member);
    if (moved === null || since[moved.length]?.path !== null) return false;
    if (!moved.every((to, index) => since[index]?.path === to)) return false;
    return since
      .slice(moved.length + 1)
      .every((entry) => this.#writtenElsewhere(device, owner, path, entry));
  }

  /** The new server files whose moves and delete `#movedOnThenDeleted` waits for, by logical file. */
  readonly #waitsForMoves = new Map<LogicalFileId, FileId>();

  /** Whether `#movedOnThenDeleted` accepted the moves and the delete of this new file. */
  continuationWaits(member: LogicalFileId): boolean {
    return this.#waitsForMoves.has(member);
  }

  /**
   * The device durably queued the moves of a local file `#movedOnThenDeleted` waited for. What the
   * user saved there before deleting it was queued behind the create or the offer, so the device
   * sends it as the new file's edit, as under `#deleteFollows`.
   */
  continuationTakenIn(member: LogicalFileId, owner: LogicalFileId): void {
    const file = this.#waitsForMoves.get(member);
    const made = file === undefined ? undefined : this.#host.lineOf(file)[0];
    if (file === undefined || made === undefined) return;
    this.#waitsForMoves.delete(member);
    const sent = this.#host.sentOperation(made.operationId);
    if (sent === null || sent.provenance === null) return;
    const { device, provenance } = sent;
    this.#startedFrom.set(file, { device, owner, version: provenance.version });
  }

  /**
   * `#deleteFollows` for a move out of the synced set, which is the user's delete of the file
   * (FR-045; seed 1310): the ledger had the logical file at the new file's path on the sending
   * device when the device took it up, and the user's first move of it from there since, before the
   * server committed the new file, left the synced set (`userMoveOutContinuesAs`).
   */
  #moveOutFollows(
    sent: SentOperation,
    owner: LogicalFileId,
    revision: CommittedRevision,
    at: LedgerTime,
    member: LogicalFileId,
  ): LedgerTime | null {
    const device = sent.device;
    const path = revision.path;
    const takenUp = this.#takenUpAt(sent, path);
    if (this.pathOf(owner, device, takenUp) !== path) return null;
    return this.#host.userMoveOutContinuesAs(device, owner, path, takenUp, at, member);
  }

  /**
   * Whether a later record of where `owner` is on this device is the machine's own write of its
   * delivered content at a path other than `path`: no user action and no other file is in it.
   */
  #writtenElsewhere(
    device: DeviceId,
    owner: LogicalFileId,
    path: VaultPath,
    entry: { readonly at: LedgerTime; readonly path: VaultPath | null },
  ): boolean {
    if (entry.path === null || entry.path === path) return false;
    for (const version of this.#versions.values()) {
      if (version.at !== entry.at || version.device !== device) continue;
      if (this.canonical(version.logical) !== owner || version.path !== entry.path) continue;
      return version.origin === "applied";
    }
    return false;
  }

  /** Each version `#linkContinuation` put in place of one a local file held, with that one. */
  readonly #standsFor = new Map<VersionId, VersionId>();

  /**
   * The version this one stands for: `#linkContinuation` put `version` in place of it when the
   * local file holding it became a new server file's logical file. Both are the same bytes in the
   * same local file, so what the user did to make the earlier one is what made this one. Null for
   * any other version.
   */
  standsFor(version: VersionId): VersionId | null {
    return this.#standsFor.get(version) ?? null;
  }

  /**
   * The new server files `#linkContinuation` linked to the sending device's local file, each with
   * the version of the old logical file its create or offer carried.
   */
  readonly #startedFrom = new Map<
    FileId,
    {
      readonly device: DeviceId;
      readonly owner: LogicalFileId;
      readonly version: VersionId;
      /**
       * When the user moved that local file out of the synced set (`#moveOutFollows`), or away in a
       * move the device never took in (`#movedUnseenFrom`).
       */
      readonly until?: LedgerTime;
    }
  >();

  /**
   * Where the sending device keeps the local file an accepted new server file was started from.
   * - At the new file's path, when the ledger has the logical file there on that device.
   * - Else where the user moved it on to. All must hold: the ledger had the logical file at the
   *   new file's path on that device; since it last arrived there it never left the vault; the
   *   user's own moves on that device, each starting where the last ended and none already judged
   *   never taken in, lead from that path to where the ledger has the logical file now; and the
   *   file still lay at the new file's path when the device took it up for this operation: when
   *   it durably queued the create at that path, or sent the reconcile offer (`#takenUpAt`). So the
   *   user moved it only after the device had read it there as the new file, and the device
   *   recorded the move against the queued create or the offered file. The file also lay there
   *   then when the ledger's latest path for the logical file at that time is another one only
   *   because a machine wrote the logical file's bytes elsewhere, as the device does at a
   *   conflict copy's path (decision AT, seed 950 at full length): that is so when the user made
   *   no move of the file from the new file's path between its arrival there and the taking up.
   *   A file at the new file's path that the user moved away and back after the device took it up
   *   is followed the same way (seed 3101): `backAfter` is then when the device took it up, and
   *   `movedAfter` stays null, so the rules that ask whether the file was moved on see no change.
   *   The logical file is where those moves lead also when the ledger's latest path for it is
   *   another one only because the machine wrote the old server file's delivered content elsewhere
   *   since (seed 2662), while the file the moves lead to still stands there as this logical file's.
   * - Else nowhere (null). A file the user moved on before that was moved while the device still
   *   held it as the old server file's, whether that file is live, deleted or rolled back since
   *   (seed 347): the device took the move as the old file's, and it stays the old file's. A file
   *   the user deleted, or one another file has replaced, is not followed.
   */
  #keptFor(
    sent: SentOperation,
    owner: LogicalFileId,
    revision: CommittedRevision,
    at: LedgerTime,
  ): {
    readonly path: VaultPath;
    readonly movedAfter: LedgerTime | null;
    /** Seed 3101: the file lies at the new file's path again after moves made since this time. */
    readonly backAfter?: LedgerTime | null;
  } | null {
    const device = sent.device;
    const path = revision.path;
    if (this.occupant(device, path)?.logical === owner) {
      // Seed 3101: the file lies at the path again, but after the device took it up there the user
      // moved it away and back. The device recorded those moves against the queued create or the
      // offered file as it does a move that ends elsewhere, so they follow the new file too.
      const since = this.#takenUpAt(sent, path);
      const back =
        this.pathOf(owner, device, since) === path &&
        this.#host.userMovedOnFrom(device, owner, path, since) === path;
      return { path, movedAfter: null, backAfter: back ? since : null };
    }
    const history = this.#paths.get(device)?.get(owner) ?? [];
    const arrived = history.findLastIndex((entry) => entry.path === path && entry.at <= at);
    if (arrived < 0 || history.slice(arrived).some((entry) => entry.path === null)) return null;
    const takenUp = this.#takenUpAt(sent, path);
    const after = (history[arrived] as { at: LedgerTime }).at;
    if (
      this.pathOf(owner, device, takenUp) !== path &&
      this.#host.userMovedAwayTo(device, owner, path, after, takenUp) !== null
    ) {
      return null;
    }
    const to = this.#host.userMovedOnFrom(device, owner, path, after);
    if (to === null || to === path) return null;
    if (this.pathOf(owner, device) !== to) {
      // Seed 2662: the ledger's latest path for the logical file is another one only because the
      // machine wrote the old server file's delivered content elsewhere since the user's last move
      // (FR-050 rule 3 leaves the user's file where it lies). That is no move of the user's file.
      const reached = history.findLastIndex((entry) => entry.path === to);
      const since = reached < 0 ? [] : history.slice(reached + 1);
      if (since.length === 0) return null;
      if (!since.every((entry) => this.#writtenElsewhere(device, owner, to, entry))) return null;
    }
    return this.occupant(device, to)?.logical === owner ? { path: to, movedAfter: after } : null;
  }

  /**
   * When the device took the local file up for a create or an offer: when it durably queued the
   * create at that path, as the ledger recorded it, or else when it sent the operation.
   */
  #takenUpAt(sent: SentOperation, path: VaultPath): LedgerTime {
    if (sent.kind !== "create") return sent.at;
    return this.#host.createQueuedAt(sent.device, sent.operationId, path) ?? sent.at;
  }

  /**
   * What follows `#linkContinuation` for saves: an operation on a new server file G that was
   * linked to the sending device's local file may carry a version of the old logical file only when
   * this device saved it in that same local file after the version G's create or offer carried:
   * it replaced that version save by save. The device queued such a save behind the create, or
   * recorded it before G was committed, and sends it as G's edit. The version G started from
   * itself, any earlier version, another device's save, and a version of another file stay a
   * conflicting link. The same holds when the user deleted that local file before G was committed
   * and the delete follows G (decision AS, `#deleteFollows`; seed 708): the saves made in it
   * before the delete are G's.
   */
  #carriesToContinuation(device: DeviceId, file: FileId, ref: VersionRef): boolean {
    const started = this.#startedFrom.get(file);
    if (started === undefined || started.device !== device) return false;
    if (this.canonical(ref.logical) !== this.canonical(started.owner)) return false;
    const version = this.version(ref.version);
    if (ref.version === started.version || version === null) return false;
    const clone = this.#clones.get(device);
    const inherited = clone?.source === version.device && version.at < clone.at;
    if (version.device !== device && !inherited) return false;
    if (started.until !== undefined && version.at >= started.until) return false;
    return this.#savedAfter(ref.version, started.version);
  }

  /**
   * Table K row 7 with the server file deleted (seed 836): a reconcile offer of a queued edit or
   * create the server committed as a new server file at the path where the user keeps the logical
   * file on the offering device, while that logical file's own server file is deleted. The device
   * binds the path to the new file and sends the user's next saves there as its edits. So on that
   * device the user's file continues as a new logical file in its family, linked to the new server
   * file, exactly as when the device never took in a move (`unobservedMove`): a version of the same
   * bytes replaces the one at the path, so the new file's acknowledgements meet its duty (G2).
   * Only on the offering device; any other device still holds the original logical file.
   */
  #offerContinuesDeleted(
    sent: SentOperation,
    owner: LogicalFileId,
    revision: CommittedRevision,
  ): boolean {
    if (sent.kind !== "reconcile-offer" || sent.file !== null) return false;
    if (!this.#deletedOnServer(owner)) return false;
    return (
      this.pathOf(owner, sent.device) === revision.path ||
      this.#offeredBesideSecondFile(sent, owner, revision) ||
      this.#offeredAtDeletedAdoptedCopy(sent, owner, revision)
    );
  }

  /**
   * The same at the adopted conflict copy's path (FR-030 with FR-068; seed 851 at 134 actions).
   * The device's create was answered `conflict-copy`, so its local file is that copy, and it sent
   * the user's later save as the copy's edit. Another device deleted the copy; a cold-start
   * reconcile then offers the queued edit's bytes where the copy was, and nothing being live there
   * the server commits a new file. Only when the offer comes from a queued operation and carries
   * this logical file's version; the logical file's own server file is that deleted copy, last at
   * the new file's path; and this device adopted it with the carried version (as `adoptedVersionOf`
   * asks: its copy of a version of this logical file was acknowledged as that file, and the carried
   * version is that version or replaced it in turn). A copy path this device never adopted stays
   * reported.
   */
  #offeredAtDeletedAdoptedCopy(
    sent: SentOperation,
    owner: LogicalFileId,
    revision: CommittedRevision,
  ): boolean {
    if (!sent.fromQueuedOperation) return false;
    const ref = sent.provenance;
    if (ref === null || this.canonical(ref.logical) !== owner) return false;
    const copy = this.fileOf(owner);
    if (copy === null || !this.#copyFiles.has(copy)) return false;
    const last = this.#host.lineOf(copy).at(-1);
    if (last === undefined || last.state !== "deleted" || last.path !== revision.path) return false;
    // The copy is the logical file's own server file, so it is no copy "of" that file
    // (`adoptedVersionOf` asks `#isCopyOf`); the acknowledged copy itself is asked instead.
    return this.#host
      .copiesAcknowledged(sent.device, copy, sent.at)
      .some(
        (copied) =>
          this.canonical(copied.logical) === owner &&
          this.version(copied.version)?.origin !== "machine" &&
          this.#savedAfter(ref.version, copied.version),
      );
  }

  /**
   * Table K row 7 while the logical file stands at two local paths on the offering device (seed 946
   * at 81 actions; seeds 686, 971). The user moved the file and saved it at the new path, and the
   * device then wrote the server file's current bytes back at the old path (owner decision J: "a
   * file the user moves while a reconcile runs may end as two files"). The ledger has the logical
   * file where the device applied it, yet the reconcile offers the user's file where it lies, and
   * the server commits the offer as a new file when nothing is live there. The device binds that
   * path to the new file, so the user's file continues as it.
   *
   * Only when the harness itself has, lying at the new file's path on the offering device, exactly
   * the version the offer carries; that version is the user's own save of this logical file on
   * that device; and the user saved it at that very path, or the user's own move brought the file
   * there. So the content and the path are the user's, not the machine's: bytes the device wrote
   * there, the user's file where only the device's own move took it, a version lying at another
   * path, and a path where another file's version stands explain nothing.
   *
   * Seed 1436: the second local file may hold content the device applied from a response, such as
   * the conflict copy its offer made, which a reconcile downloaded beside the user's own file. When
   * the user's own move brought that file to the offered path, the offer is of the user's file there
   * as well. Applied content the device itself put there stays the machine's.
   *
   * FR-030 with FR-066 (seed 2656): the second local file may also be the user's own save the device
   * adopted as its conflict copy and moved to the copy's path itself, once that copy is no longer
   * live there on the server (`#adoptedCopyLeft`). A copy live at the path, one this device did not
   * adopt with that save, and a path no response gave the device for the copy are not this case.
   *
   * Decision AW with G3 (seed 1536): the version may also be one the harness seeded at that very
   * path, which is the user's work whoever put it there (FR-071). A `device-clone` target starts
   * with its source's file at the path the cloned store binds it to, and is seeded with the
   * source's other file at the path the server has since moved this file onto unseen by the
   * source; seeding by path links that second file to this one too. The clone's offer from the path
   * where the harness put this file's version is of the user's file there. A version the device
   * itself wrote at the path is still the machine's.
   */
  #offeredBesideSecondFile(
    sent: SentOperation,
    owner: LogicalFileId,
    revision: CommittedRevision,
  ): boolean {
    if (sent.kind !== "reconcile-offer" || sent.file !== null) return false;
    const ref = sent.provenance;
    if (ref === null || this.canonical(ref.logical) !== owner) return false;
    const lying = this.occupant(sent.device, revision.path);
    if (lying === null || lying.version !== ref.version) return false;
    const version = this.version(ref.version);
    if (version === null || version.device !== sent.device) return false;
    if (version.origin !== "save" && version.origin !== "applied" && version.origin !== "seed") {
      return false;
    }
    const own = version.origin === "save" || version.origin === "seed";
    if (own && version.path === revision.path) return true;
    if (this.#stayAt(sent.device, revision.path, Number.POSITIVE_INFINITY)?.by === "user") {
      return true;
    }
    return (
      version.origin === "save" &&
      this.#deliveriesOf("path", sent.device, revision.path).some((d) =>
        this.#adoptedCopyLeft(sent.device, d.file, ref.version, revision.path, sent.at),
      )
    );
  }

  /**
   * FR-068: a cold-start reconcile offers a queued create's or edit's bytes at the path the queued
   * moves took the file to, and Table K row 7 commits them as a new file when nothing is live
   * there, so the offer starts a new server file for that work beside the file's own one.
   */
  #offeredWhereQueuedMovesTookIt(sent: SentOperation, owner: LogicalFileId): boolean {
    if (sent.kind !== "reconcile-offer" || !sent.fromQueuedOperation) return false;
    if (sent.contentHash === null) return false;
    const ref = this.#offeredAtLaterPath(sent, sent.contentHash, owner);
    return ref !== null && this.canonical(ref.logical) === owner;
  }

  /**
   * FR-068 (seed 62 at 43 actions): the user moved the file on this device, saved it at the new path,
   * and the device queued that save; a cold-start reconcile then offers the queued save's bytes at
   * that path, even after the user deleted the file there (queued deletes are discarded), and Table
   * K row 7 commits them as a new file beside the file's own one. Only when the offer is marked as
   * coming from a queued operation, a queue item on this device holds a version of this logical
   * file with exactly these bytes saved at the offered path before the offer, and the file had
   * reached that path on this device from another path before that save.
   */
  #offeredWhereSavedAfterMove(sent: SentOperation, owner: LogicalFileId): boolean {
    if (sent.kind !== "reconcile-offer" || !sent.fromQueuedOperation || sent.file !== null) {
      return false;
    }
    const path = sent.path;
    if (path === null || sent.contentHash === null) return false;
    const history = this.#paths.get(sent.device)?.get(owner) ?? [];
    for (const [key, ref] of this.#queued) {
      if (!key.startsWith(`${sent.device}/`) || this.canonical(ref.logical) !== owner) continue;
      const version = this.version(ref.version);
      if (version === null || version.path !== path || version.at >= sent.at) continue;
      if (version.contentHash !== sent.contentHash) continue;
      const arrived = history.findIndex((e) => e.path === path && e.at <= version.at);
      if (history.slice(0, Math.max(arrived, 0)).some((e) => e.path !== null && e.path !== path)) {
        return true;
      }
    }
    return false;
  }

  /**
   * FR-068 as the owner confirmed it (decision P, 2026-11-23, "keep it safe"; seeds 996, 899): the
   * device had queued work for the file, the user then deleted the file on that device, and a
   * cold-start reconcile discarded the delete unsent and offered the queued content. Table K row 7
   * commits the offer as a new file when nothing is live at the path, beside the file's own server
   * file. The queued content is kept and the delete does not win. Only when all hold: the offer is
   * marked as coming from a queued operation; a queue item of this device, not acknowledged before
   * the offer was sent, holds a version of this logical file that the user saved on this device
   * with exactly the offered bytes; and the user deleted this logical file on this device, the
   * device taking the delete in, after that save and before the offer was committed. The offered
   * path is judged where the offer is sent (G4). A file deleted with nothing queued, other bytes,
   * or queued work already acknowledged stays unexplained.
   *
   * Decision AB (2026-11-23, seed 680): the same holds for a delete the user made while the device
   * was down, which the device never took in. The device restarts with the queued work and no
   * file, its reconcile offers the queued content, and the delete does not win. Every other
   * condition is unchanged. A delete the device never took in while it was running, with no crash
   * after it, is not this case.
   *
   * Decision AB as the orchestrator extended it (2026-11-27; seed 709): the same holds for a delete
   * a crash discarded before the device took it in, when the restarted device durably reported the
   * file missing at the path the user deleted it from (FR-119, FR-136). It too restarts with the
   * queued work and no file. A device that does not report the file missing is not this case.
   *
   * Decisions P and AC together (seed 303 at 218 actions): the same holds for a delete the user
   * made at a path a selective-sync rule of the device covered then. The device sends no delete
   * for it and keeps the file's queued work (FR-045, decision AC), and once the folder is included
   * again its reconcile offers the queued content. Every other condition is unchanged. A rule of
   * another device, a rule covering another folder and a rule that had ended before the delete are
   * not this case.
   */
  #offeredQueuedWorkOfDeletedFile(
    sent: SentOperation,
    owner: LogicalFileId,
    committedAt: LedgerTime,
  ): boolean {
    if (sent.kind !== "reconcile-offer" || !sent.fromQueuedOperation || sent.file !== null) {
      return false;
    }
    if (sent.path === null || sent.contentHash === null) return false;
    const prefix = `${sent.device}/`;
    for (const [key, ref] of this.#queued) {
      if (!key.startsWith(prefix) || this.canonical(ref.logical) !== owner) continue;
      const version = this.version(ref.version);
      if (version === null || version.origin !== "save" || version.device !== sent.device) continue;
      if (version.contentHash !== sent.contentHash || version.at >= sent.at) continue;
      const operationId = key.slice(prefix.length) as OperationId;
      if (this.#host.acknowledgedBefore(sent.device, operationId, sent.at)) continue;
      if (this.#host.userDeletedBetween(sent.device, owner, version.at, committedAt)) return true;
      if (this.#host.userDeletedWhileDownBetween(sent.device, owner, version.at, committedAt)) {
        return true;
      }
      if (this.#host.userDeleteLostToCrashBetween(sent.device, owner, version.at, committedAt)) {
        return true;
      }
      if (this.#host.userDeletedUnderRuleBetween(sent.device, owner, version.at, committedAt)) {
        return true;
      }
    }
    return false;
  }

  /**
   * FR-068 under decisions P, AB and J (seeds 1071, 1101, 1593, 1795, 1802, 2000, 2148, 2279, 2382):
   * the device had queued a save of the file made at a path, the user then moved the file away from
   * that path in a move the device queued no move for, and a cold-start reconcile offered the queued
   * content at that path. The queued content is kept, as it is when the user deleted the file
   * (`#offeredQueuedWorkOfDeletedFile`): Table K row 7 commits it as a new file when nothing is live
   * there, beside the file's own one, and the user's file goes on where the user moved it. Only when
   * all hold: the offer is marked as coming from a queued operation and names no file; a queue item
   * of this device, not acknowledged before the offer was sent, holds a version of this logical file
   * that the user saved on this device at the offered path with exactly the offered bytes, or that
   * the device had sent as an operation on its adopted conflict copy, offered where a response gave
   * it that copy (`#sentToCopyGivenAt`, FR-030; seeds 1890, 2048), or offered where a pulled move
   * took the missing file's binding (`missingFollowedTo`, FR-119; seed 1512); and the harness recorded the
   * user's own move of the file from where it was saved on this device, after that save
   * and before the offer was sent, as one the device never queued as a move
   * (`userMovedQueuedWorkAway`). One queue item explains one such file (G9). A move the device
   * queued takes its queued work along, so an offer at the old path is not this case; neither are
   * other bytes, work saved at another path, and work already acknowledged.
   *
   * Seed 2513: the user may have saved the version at another path and brought the file to the
   * offered path by their own move before the device queued the work there, as
   * `#offeredQueuedWorkMovedInReconcile` accepts for a create (`#broughtBeforeWorkQueued`). The
   * device read and queued the work at the offered path, so that is where FR-068 offers it. The
   * move the device never queued is then the one from the offered path, made after the device
   * queued the work. Work queued where only a machine's move took the file, work queued before
   * the file came to the offered path, and a later move the device queued stay reported.
   */
  #offeredQueuedWorkOfMovedFile(sent: SentOperation, owner: LogicalFileId): boolean {
    if (sent.kind !== "reconcile-offer" || !sent.fromQueuedOperation || sent.file !== null) {
      return false;
    }
    const { device, path, contentHash } = sent;
    if (path === null || contentHash === null) return false;
    // The file's own server file did not begin at this path as an offer of this device: work put on
    // the server there once is not put there again for a move the user made afterwards.
    const own = this.fileOf(owner);
    const made = own === null ? undefined : this.#host.lineOf(own)[0];
    const first = made === undefined ? null : this.#host.sentOperation(made.operationId);
    const offeredHere =
      first?.kind === "reconcile-offer" && first.device === device && made?.path === path
        ? first
        : null;
    const prefix = `${device}/`;
    for (const [key, ref] of this.#queued) {
      if (!key.startsWith(prefix) || this.canonical(ref.logical) !== owner) continue;
      if (this.#offeredAfterMove.has(key)) continue;
      const version = this.version(ref.version);
      if (version === null || version.origin !== "save" || version.device !== device) continue;
      if (version.contentHash !== contentHash || version.at >= sent.at) continue;
      // Work the user saved after that offer, over what it carried, is not there yet (seed 4896).
      const earlier = offeredHere?.provenance ?? null;
      if (
        offeredHere !== null &&
        (earlier === null ||
          version.at <= offeredHere.at ||
          version.contentHash === offeredHere.contentHash ||
          !this.#savedAfter(ref.version, earlier.version))
      ) {
        continue;
      }
      const operationId = key.slice(prefix.length) as OperationId;
      const from = version.path;
      const atCopy = from !== path && this.#sentToCopyGivenAt(device, operationId, ref, path, sent);
      const brought =
        from !== path && !atCopy
          ? this.#broughtBeforeWorkQueued(device, operationId, owner, path)
          : null;
      if (
        from !== path &&
        !atCopy &&
        brought === null &&
        !(own !== null && this.#host.missingFollowedTo(device, owner, own, from, path, sent.at))
      ) {
        continue;
      }
      if (this.#host.acknowledgedBefore(device, operationId, sent.at)) continue;
      // The device itself had moved the adopted copy to the copy's path (seed 4103).
      const left = [from, ...(atCopy ? [path] : [])];
      const movedAway =
        left.some((p) =>
          this.#host.userMovedQueuedWorkAway(device, owner, p, version.at, sent.at),
        ) ||
        (brought !== null &&
          this.#host.userMovedQueuedWorkAway(device, owner, path, brought, sent.at));
      if (!movedAway) continue;
      this.#offeredAfterMove.add(key);
      return true;
    }
    return false;
  }

  /**
   * When the device durably queued this operation's content, if the ledger had the logical file at
   * `path` on that device then and the user's own move or save had put the file there. Null for
   * work queued elsewhere, and where a machine's move took the file to the path.
   */
  #broughtBeforeWorkQueued(
    device: DeviceId,
    operationId: OperationId,
    owner: LogicalFileId,
    path: VaultPath,
  ): LedgerTime | null {
    const queued = this.#host.workQueuedAt(device, operationId);
    if (queued === null || this.pathOf(owner, device, queued) !== path) return null;
    return this.#stayAt(device, path, queued)?.by === "user" ? queued : null;
  }

  /**
   * Decision AD (2026-11-23, seeds 402, 416): a user move racing a remote delete. Another device,
   * the web or the API deleted the file's server file, and the user of this device moved the local
   * file before that delete reached it. The move can no longer be applied to the deleted file, so
   * the device keeps the user's file where the user put it, as a new file: a create at the move's
   * target with the file's unchanged bytes. The user's file is kept; the delete does not take it.
   * Only when all hold: the operation is a create naming no file; its bytes trace to this logical
   * file (G4 provenance); the file's own server file is deleted and its last live content is
   * exactly these bytes (changed content is FR-074's own rule in `#explainNewFile`); the user of
   * this device moved this file to the create's path before the create was sent, in a move the
   * device took in; the server never had the file at that path after that move, so the move was
   * not applied to the file before it was deleted; and that user never deleted the file on this
   * device before the create. A create of bytes the user never had at that path, a create where no
   * move took the file, a file this device's own user deleted, and a file deleted where an old
   * move of that user had long put it on the server (checker audit A1 finding 3) stay unexplained:
   * the last brings back a file another user deleted.
   */
  #movedAsRemoteDeleteArrived(
    sent: SentOperation,
    owner: LogicalFileId,
    revision: CommittedRevision,
  ): boolean {
    if (sent.kind !== "create" || sent.file !== null || sent.provenance === null) return false;
    if (this.canonical(sent.provenance.logical) !== owner) return false;
    if (this.#host.userDeletedBetween(sent.device, owner, -1, sent.at)) return false;
    if (!this.#deletedOnServer(owner)) {
      return this.#movedBeforeDeleteTakenIn(sent, owner, revision.path);
    }
    if (this.#lastLiveHash(owner) !== sent.contentHash) return false;
    // The move raced the delete: no commit put the file at that path after the user moved it there.
    const file = this.fileOf(owner);
    const there =
      file === null
        ? undefined
        : this.#host.lineOf(file).findLast((r) => r.state === "live" && r.path === revision.path);
    return this.#host.userMoved(
      sent.device,
      owner,
      revision.path,
      sent.at,
      undefined,
      there?.commitAt ?? Number.NEGATIVE_INFINITY,
    );
  }

  /**
   * Decision AD once the deleted file is live again (seed 2502 at 51 actions): the owner restored it
   * before the device reached the delete, so the device had the user's move, then took in the delete
   * and kept the file as a new one, and only then took in the restore. The delete is judged as it
   * stood then: the file's last live content before it is exactly the create's bytes, the user's move
   * to the create's path came before this device durably took that delete's entry in (INV-6's record)
   * and the create after, and no commit has put the file at that path since. A move made once the
   * device had taken the delete in stays unexplained.
   */
  #movedBeforeDeleteTakenIn(sent: SentOperation, owner: LogicalFileId, path: VaultPath): boolean {
    const file = this.fileOf(owner);
    const line = file === null ? [] : this.#host.lineOf(file);
    return line.some((deleted, index) => {
      if (deleted.state !== "deleted" || line[index + 1]?.state !== "live") return false;
      const had = line[index - 1]?.contentHash;
      if (had === undefined) return false;
      if (had !== sent.contentHash && !this.#savedThereOver(sent, owner, path, had)) return false;
      const takenIn = this.#host.entryTakenInAt(sent.device, deleted.seq, sent.at);
      if (takenIn === null || takenIn < deleted.commitAt) return false;
      if (line.slice(index + 1).some((r) => r.state === "live" && r.path === path)) {
        return false;
      }
      const there = line.slice(0, index).findLast((r) => r.path === path);
      return this.#host.userMoved(
        sent.device,
        owner,
        path,
        takenIn,
        undefined,
        there?.commitAt ?? Number.NEGATIVE_INFINITY,
      );
    });
  }

  /**
   * FR-074 (seed 4001): the version `sent` carries is the user's save of this logical file at `path` on
   * the sending device, the first or a later one of saves made there one over the other, the first of
   * them over a version of the file with these bytes.
   */
  #savedThereOver(
    sent: SentOperation,
    owner: LogicalFileId,
    path: VaultPath,
    had: ContentHash,
  ): boolean {
    const carried = sent.provenance ?? this.queuedProvenance(sent.device, sent.operationId);
    let found = carried === null ? null : this.version(carried.version);
    const seen = new Set<VersionId>();
    while (found !== null && !seen.has(found.version)) {
      seen.add(found.version);
      if (found.device !== sent.device || this.canonical(found.logical) !== owner) return false;
      if (seen.size > 1 && found.contentHash === had) return true;
      if (found.origin !== "save" || found.path !== path) return false;
      found = found.replaces === null ? null : this.version(found.replaces);
    }
    return false;
  }

  /**
   * FR-085: a rollback that removed the logical file's server file whole leaves the device's copy
   * as the only one, and a reconcile offer or create of it starts a new server file for that work.
   */
  #continuesRolledBackFile(sent: SentOperation, owner: LogicalFileId): boolean {
    if (sent.kind !== "create" && sent.kind !== "reconcile-offer") return false;
    const file = this.fileOf(owner);
    return file !== null && this.#host.rolledBackWhole(file);
  }

  /**
   * Decision AT (2026-11-25; seed 950 at 180 actions): a conflict copy that preserves content found
   * over a started write (FR-125) carried the user's own file, so the copy's server file is that
   * logical file's (`#savedOverStartedWrite`). After the copy was sent the user moved the local
   * file away. On acknowledgement the device wrote the copy's bytes afresh at the copy's path and
   * sent a create for the user's file where the user moved it, so the server holds the bytes
   * twice. The duplicate is accepted: no content is lost, and the user's file continues where the
   * user put it. Only when all hold: the operation is a create naming no file; the version it
   * carries belongs to a logical file whose server file began as this device's own conflict copy
   * of another file, carrying that version or one this version replaced save by save; that copy
   * was acknowledged to this device before the create was sent; the harness recorded the user's
   * own moves taking that local file, after the copy was sent and before the create, from where
   * the copied version was saved to the create's path, none judged never taken in (in seed 950 the
   * move took the file into a folder the device excluded, and the create followed once the folder
   * was included again); and the harness itself has the carried version lying at the create's
   * path on this device. The create is judged where the file lay when the device durably queued
   * it at its path (`#takenUpAt`; seed 950 at full length, where the user moved the file on,
   * saved it again and deleted it between the queuing and the send): the moves counted are those
   * made before the queuing, and the ledger's own record of that queue item, made from the read
   * of the vault double at that path, holding exactly the carried version stands for the version
   * lying there then. What the user did to the file afterwards follows to the new file as under
   * decisions AD, AL and AS (`#keptFor`). A file moved on before the device queued the create, a
   * create sent at another path than it was queued at, and one queued with another version stay
   * reported. One copy explains one such create (G9). With no user move, a second create of the same bytes stays
   * unexplained, as does a create carrying another file's version, one at a path the user did not
   * move the file to, and one before the copy was acknowledged.
   *
   * The same when the user moved the file away while the copy was still only queued (FR-125; seed
   * 2469): the device takes the rename for no move of the file its write was for, and durably queues
   * the create at the path the move took the file to, behind the copy. Then the moves counted are
   * those made after the device queued the copy and before it queued the create, and neither the
   * copy's send nor its acknowledgement need come first. The create must be that queue item, holding
   * exactly the carried version.
   */
  #movedAwayAfterOwnCopy(sent: SentOperation, ref: VersionRef): boolean {
    if (sent.kind !== "create" || sent.file !== null || sent.path === null) return false;
    const device = sent.device;
    const logical = this.canonical(ref.logical);
    const copy = this.fileOf(logical);
    if (copy === null || !this.#copyFiles.has(copy)) return false;
    const taken = this.#createdAfterCopy.get(copy);
    if (taken !== undefined) return taken === sent.operationId;
    const made = this.#host.lineOf(copy)[0];
    const first = made === undefined ? null : this.#host.sentOperation(made.operationId);
    if (first === null || first.kind !== "conflict-copy" || first.device !== device) return false;
    const copied = first.provenance;
    if (copied === null || first.file === null || first.at >= sent.at) return false;
    if (this.canonical(copied.logical) !== logical || this.linkOf(first.file) === logical) {
      return false;
    }
    if (!this.#savedAfter(ref.version, copied.version)) return false;
    const acknowledged = this.#host
      .copiesAcknowledged(device, copy, sent.at)
      .some((version) => version.version === copied.version);
    const from = this.version(copied.version)?.path;
    if (from === undefined || from === sent.path) return false;
    const takenUp = this.#takenUpAt(sent, sent.path);
    const queuedThere =
      takenUp < sent.at && this.queuedProvenance(device, sent.operationId)?.version === ref.version;
    const waiting = this.#host.copyQueuedAt(device, first.operationId);
    const whileQueued = queuedThere && waiting !== null && waiting < takenUp;
    if (!acknowledged && !whileQueued) return false;
    const since = whileQueued ? waiting : first.at;
    const to = this.#host.userMovedAwayTo(device, logical, from, since, takenUp);
    if (to !== sent.path) return false;
    if (!queuedThere && this.occupant(device, to)?.version !== ref.version) return false;
    this.#createdAfterCopy.set(copy, sent.operationId);
    return true;
  }

  /**
   * Decision AT at the commit: the create `#movedAwayAfterOwnCopy` accepts, judged as it was sent.
   * A create whose path already matched when it was sent is judged here for the first time.
   */
  #createdAfterOwnCopy(sent: SentOperation, owner: LogicalFileId): boolean {
    if (sent.kind !== "create" || sent.provenance === null) return false;
    if (this.canonical(sent.provenance.logical) !== owner) return false;
    return this.#movedAwayAfterOwnCopy(sent, sent.provenance);
  }

  /**
   * Owner decision J (2026-11-22, "accept the duplicate"): a cold-start reconcile may leave two
   * files for one the user moved, or that a pulled change moved under it, while the reconcile ran.
   * The device offered the file's content in the reconcile, the file ended at a path the device
   * never recorded (the user moved it there unrecorded, or the device fetched the server's file at
   * another path), and after the reconcile the device sends the bytes there as a create. As for an
   * unobserved move (`unobservedMove`), the file at the create's path becomes a new logical file in
   * the old one's family, sharing its duty root, and links one-to-one to the create's server file.
   * Only when all hold: the create carries bytes that trace to that file at that path; the device
   * offered that file in the reconcile that finished last before the create; and in that reconcile
   * either the user moved the file to that path with no move queued for it since, or the device was
   * given the file's server file at another path than the one it offered the file at, and the
   * create carries the offered version or a save that replaced it in turn
   * (`#reconcileLeftDuplicate`). Anything else stays unexplained.
   */
  #duplicatedByReconcile(
    sent: SentOperation,
    owner: LogicalFileId,
    revision: CommittedRevision,
  ): boolean {
    if (sent.kind !== "create" || sent.provenance === null) return false;
    if (this.canonical(sent.provenance.logical) !== owner) return false;
    const file = this.fileOf(owner);
    if (file === null || file === revision.file) return false;
    const path = revision.path;
    const carried = sent.provenance.version;
    if (
      this.#reconcileLeftDuplicate(sent.device, owner, file, path, sent.at, carried) &&
      this.occupant(sent.device, path)?.logical === owner
    ) {
      return true;
    }
    // Judged as the create was taken up (seed 3246): the device, or the one its queue was copied
    // from, durably queued it at the path, holding the carried version, while the file stood there,
    // and the user has deleted or moved it since.
    const taken = this.#createTakenUp(sent, path);
    return (
      taken !== null &&
      this.pathOf(owner, taken.device, taken.at) === path &&
      this.queuedProvenance(sent.device, sent.operationId)?.version === carried &&
      this.#reconcileLeftDuplicate(taken.device, owner, file, path, taken.at, carried)
    );
  }

  /**
   * FR-063 and FR-066 at the commit: the create `#createdOverLostStore` accepts, judged as it was
   * sent, of the logical file whose server file the device was given at another path.
   */
  #keptThroughLostStore(
    sent: SentOperation,
    owner: LogicalFileId,
    revision: CommittedRevision,
  ): boolean {
    if (sent.kind !== "create" || sent.provenance === null || sent.path !== revision.path) {
      return false;
    }
    if (this.canonical(sent.provenance.logical) !== owner) return false;
    const file = this.fileOf(owner);
    if (file === null || file === revision.file) return false;
    return this.#createdOverLostStore(sent, sent.provenance);
  }

  /**
   * FR-068 under owner decision J (2026-11-22; seed 507 at 27 actions): "A file the user moves
   * while a reconcile runs may end as two files with the same content; nothing is lost." The
   * device held a queued create or edit of the file at a path when a cold-start reconcile began,
   * so that work was frozen as an offer at that path. The user then moved the file. The scan
   * offered the local file where it lay, which the server committed as the logical file's server
   * file, and the frozen offer went out at the old path with the same bytes, which Table K row 7
   * commits as a second file. Only when all hold: the offer is marked as coming from a queued
   * operation and names no file; a queue item of this device, not acknowledged before the offer
   * was sent, holds a version of this logical file that the user saved on this device at the
   * offered path, or brought there by their own move before the device queued its create at that path
   * (`#broughtBeforeQueued`; seed 516), with exactly the offered bytes; the logical file's server file began as a
   * reconcile offer of this same device, naming no file, with those same bytes and that file's
   * provenance, at another path; and the harness recorded the user's own moves taking the file
   * from the offered path to that other path inside the reconcile open at that first offer, before
   * it, with the same reconcile still open at this one (`userMovedInOpenReconcile`). One queue
   * item explains one such file (G9).
   *
   * Seed 391 (decision of 2026-11-25 under the owner's delegation): the user may also have saved
   * the file again after moving it, so the scan's offer carried the later bytes and the frozen
   * offer carries the older ones. Those are a version the user really saved on this device, and
   * nothing is lost. So the first offer's bytes need not be the offered ones when the version it
   * carried replaced, save by save on this device, the version the queue item holds
   * (`#savedAfter`); the queue item must still hold exactly the offered bytes, saved at the
   * offered path before the first offer. The user's moves are followed to the path the first
   * offer was sent at, which is where the server put the first file unless it answered that offer
   * `conflict-copy`, as it did in seed 391. A repeated offer at the same path stays FR-073's matter;
   * the same two offers with no user move in the reconcile, a move before the reconcile began or
   * after the first offer, another device's offer and other bytes stay unexplained.
   */
  #offeredQueuedWorkMovedInReconcile(sent: SentOperation, owner: LogicalFileId): boolean {
    if (sent.kind !== "reconcile-offer" || !sent.fromQueuedOperation || sent.file !== null) {
      return false;
    }
    const path = sent.path;
    const hash = sent.contentHash;
    const file = this.fileOf(owner);
    if (path === null || hash === null || file === null) return false;
    const began = this.#host.lineOf(file)[0];
    if (began === undefined || began.state !== "live") return false;
    const first = this.#host.sentOperation(began.operationId);
    if (first === null || first.kind !== "reconcile-offer" || first.device !== sent.device) {
      return false;
    }
    if (first.file !== null || first.provenance === null) return false;
    if (first.path === null || first.path === path || began.path === path) return false;
    if (first.contentHash !== began.contentHash) return false;
    if (this.canonical(first.provenance.logical) !== owner) return false;
    const device = sent.device;
    if (!this.#host.userMovedInOpenReconcile(device, owner, path, first.path, first.at, sent.at)) {
      return false;
    }
    const prefix = `${device}/`;
    for (const [key, ref] of this.#queued) {
      if (!key.startsWith(prefix) || this.canonical(ref.logical) !== owner) continue;
      if (this.#offeredAfterMove.has(key)) continue;
      const version = this.version(ref.version);
      if (version === null || version.origin !== "save" || version.device !== device) continue;
      if (version.contentHash !== hash || version.at >= first.at) continue;
      const operationId = key.slice(prefix.length) as OperationId;
      if (version.path !== path && !this.#broughtBeforeQueued(device, operationId, owner, path)) {
        continue;
      }
      // The first offer carried these bytes, or a later save of the same local file (seed 391).
      const later =
        first.provenance.version !== ref.version &&
        this.version(first.provenance.version)?.device === device &&
        this.#savedAfter(first.provenance.version, ref.version);
      if (began.contentHash !== hash && !later) continue;
      if (this.#host.acknowledgedBefore(device, operationId, sent.at)) continue;
      this.#offeredAfterMove.add(key);
      return true;
    }
    return false;
  }

  /**
   * Seed 516, device B: the user saved the file elsewhere and moved it to `path` before the device
   * took the save up, so the device durably queued its create at `path`, where the file then stood by
   * the user's own move.
   */
  #broughtBeforeQueued(
    device: DeviceId,
    operationId: OperationId,
    owner: LogicalFileId,
    path: VaultPath,
  ): boolean {
    const queued = this.#host.createQueuedAt(device, operationId, path);
    if (queued === null || this.pathOf(owner, device, queued) !== path) return false;
    return this.#stayAt(device, path, queued)?.by === "user";
  }

  /**
   * FR-030 with FR-068 (seeds 1890, 2048): the device sent this queue item, holding `ref`, as an
   * operation on a conflict copy it had adopted (`adoptedVersionOf`), a response gave the device
   * that copy at `path` before `offer` was sent, and the copy is not live there any more. So the
   * reconcile offers the item's bytes at `path`, where nothing of the copy stands.
   */
  #sentToCopyGivenAt(
    device: DeviceId,
    operationId: OperationId,
    ref: VersionRef,
    path: VaultPath,
    offer: SentOperation,
  ): boolean {
    const file = this.#host.sentOperation(operationId)?.file ?? null;
    if (file === null) return false;
    return this.#adoptedCopyLeft(device, file, ref.version, path, offer.at);
  }

  /**
   * Copy file `file`, adopted by this device with `version` or an earlier save of that local file
   * (`adoptedVersionOf`), was given to the device at `path` by a response before `before`, and the
   * copy is not live at `path` on the server.
   */
  #adoptedCopyLeft(
    device: DeviceId,
    file: FileId,
    version: VersionId,
    path: VaultPath,
    before: LedgerTime,
  ): boolean {
    if (!this.#copyFiles.has(file)) return false;
    if (
      !this.adoptedVersionOf(device, file, version, before) &&
      !this.#ownCopyAdopted(device, file, version, before)
    ) {
      return false;
    }
    const last = this.#host.lineOf(file).at(-1);
    if (last === undefined || (last.state === "live" && last.path === path)) return false;
    return this.#deliveriesOf("path", device, path).some((d) => d.file === file && d.at < before);
  }

  /**
   * Seeds 3428, 4103: the copy is the logical file's own server file, as when its create was answered
   * `conflict-copy`, so it is no copy "of" that file and `adoptedVersionOf` does not know it. The
   * device was told its own save of the logical file had become that file, and `version` is that
   * save or replaced it in turn.
   */
  #ownCopyAdopted(device: DeviceId, file: FileId, version: VersionId, before: LedgerTime): boolean {
    const held = this.version(version);
    if (held === null || this.linkOf(file) !== this.canonical(held.logical)) return false;
    return this.#host
      .copiesAcknowledged(device, file, before)
      .some(
        (copied) =>
          this.version(copied.version)?.origin !== "machine" &&
          this.#savedAfter(version, copied.version),
      );
  }

  /** Another path on this device whose file is this logical file, or null. */
  #otherPathOf(device: DeviceId, logical: LogicalFileId, not: VaultPath): VaultPath | null {
    for (const [path, ref] of this.#occupants.get(device) ?? []) {
      if (path !== not && this.canonical(ref.logical) === logical) return path;
    }
    return null;
  }

  /** The content of the logical file's last live server revision, or null. */
  #lastLiveHash(logical: LogicalFileId): ContentHash | null {
    const file = this.fileOf(logical);
    if (file === null) return null;
    const live = this.#host.lineOf(file).filter((revision) => revision.state === "live");
    return live.at(-1)?.contentHash ?? null;
  }

  /** The logical file's server file exists and its latest revision is a delete. */
  #deletedOnServer(logical: LogicalFileId): boolean {
    const file = this.fileOf(logical);
    return file !== null && this.#host.lineOf(file).at(-1)?.state === "deleted";
  }

  #explainEdit(revision: CommittedRevision, sent: SentOperation): RevisionExplanation | string {
    if (revision.file !== sent.file) return `the edit names ${String(sent.file)}, not this file`;
    if (revision.contentHash !== sent.contentHash) return "its bytes are not the edit's bytes";
    const before = revision.lineBefore.at(-1);
    if (before?.state === "live" && before.path !== revision.path) return "an edit moved the file";
    const ref = sent.provenance;
    if (ref === null) return "its operation has no provenance";
    this.#realize(ref.version, revision.revisionId);
    return "device-operation";
  }

  #explainMerge(revision: CommittedRevision, sent: SentOperation): RevisionExplanation | string {
    if (revision.file !== sent.file) return `the merge names ${String(sent.file)}, not this file`;
    const expected = revision.role === "device-version" ? sent.deviceVersionHash : sent.contentHash;
    if (revision.contentHash !== expected) return "its bytes are not the merge's bytes";
    const ref = sent.provenance;
    if (ref === null) return "its operation has no provenance";
    if (revision.role === "device-version") this.#realize(ref.version, revision.revisionId);
    return revision.role === "device-version" ? "device-operation" : "merge";
  }

  #explainMove(revision: CommittedRevision, sent: SentOperation): RevisionExplanation | string {
    const target =
      sent.kind === "move"
        ? sent.file === revision.file
          ? sent.path
          : null
        : (sent.members.find((member) => member.file === revision.file)?.toPath ?? null);
    if (target === null) return "the move does not name this file";
    if (revision.state === "deleted") return "device-operation";
    const before = revision.lineBefore.at(-1);
    if (before !== undefined && before.contentHash !== revision.contentHash) {
      return "a move changed the file's bytes";
    }
    return revision.path === target
      ? "device-operation"
      : `it is at ${revision.path}, not the ${target} the move named`;
  }

  // Acknowledgements and deliveries.

  /** A result naming existing content can fold a new file into the live file at its own path. */
  acknowledgementObserved(ack: Acknowledgement): void {
    const sent = this.#host.sentOperation(ack.operationId);
    const ref = sent?.provenance ?? null;
    const named = this.#host.revision(ack.revision);
    if (sent === null || sent === undefined || ref === null || named === null) return;
    // Only a result the true store can stand behind says where a version is held (R3-C1).
    if (ack.binding === null) return;
    const logical = this.canonical(ref.logical);
    if (!this.familyOf(logical).has(named.file) && this.#foldsInto(sent, named)) {
      const live = this.#host.liveRevisionAt(sent.path as VaultPath) as CommittedRevision;
      this.#absorb(logical, this.linkOf(live.file) as LogicalFileId, ack.at);
    }
    const held = this.version(ref.version)?.contentHash === named.contentHash;
    if (this.familyOf(logical).has(named.file) && held && named.contentHash === ack.queuedHash) {
      this.#realize(ref.version, named.revisionId);
    }
  }

  /**
   * A file with no server file of its own folds in only when the true store has a live file at the
   * operation's own path, and the named revision is that file's, or a recorded conflict copy of it.
   */
  #foldsInto(sent: SentOperation, named: CommittedRevision): boolean {
    if (sent.kind !== "create" && sent.kind !== "reconcile-offer") return false;
    if (sent.path === null || named.contentHash !== sent.contentHash) return false;
    const ref = sent.provenance;
    if (ref === null || this.fileOf(ref.logical) !== null) return false;
    const live = this.#host.liveRevisionAt(sent.path);
    if (live === null) return false;
    const liveLogical = this.linkOf(live.file);
    return liveLogical !== null && this.familyOf(liveLogical).has(named.file);
  }

  /** A response told this device a file's state. It counts only if the true store agrees. */
  delivered(
    device: DeviceId,
    file: FileId,
    revisionId: RevisionId,
    path: VaultPath,
    at: LedgerTime,
  ): void {
    const revision = this.#host.revision(revisionId);
    if (revision === null || revision.file !== file || revision.path !== path) return;
    const { contentHash } = revision;
    this.#noteDelivery({ at, device, file, path, contentHash });
    // A device binds a local file that already holds the server's bytes, and sends nothing.
    const held = this.occupant(device, path);
    const linked = this.linkOf(file);
    if (held === null || linked === null || this.fileOf(held.logical) !== null) return;
    const live = this.#host.liveRevisionAt(path);
    if (live?.revisionId !== revisionId) return;
    // FR-045, FR-074 (seed 3004): the device queued this file as a new one, behind its own delete of
    // the delivered file, so it binds no path to the file it is about to delete.
    if (this.#host.createQueuedBehindDelete(device, linked, held.version, path)) return;
    if (this.version(held.version)?.contentHash === contentHash) {
      this.#absorb(held.logical, linked, at);
      this.#noteHeldByServer(device, path, at);
      this.#noteBoundByBytes(held, revision, at);
    }
  }

  /**
   * 2026-11-22 (seed 896): a version whose bytes a reconcile binds, by matching bytes, to a server
   * file whose current revision holds exactly them is discharged, sent or not. An operation that
   * carried it can add nothing the server does not already hold as that file's current revision.
   */
  #noteBoundByBytes(held: VersionRef, revision: CommittedRevision, at: LedgerTime): void {
    if (this.#matchedCurrent.has(held.version)) return;
    if (this.canonical(held.logical) !== this.linkOf(revision.file)) return;
    const line = this.#host.lineOf(revision.file);
    const current = line[line.length - 1];
    if (current?.revisionId !== revision.revisionId || current.state !== "live") return;
    this.#matchedCurrent.set(held.version, at);
    this.#realize(held.version, current.revisionId);
  }

  // A version the server already holds (R3-M8).

  /**
   * The true store holds the bytes of the version at this path as its file's current revision while
   * the device still holds them, so nothing remains to push: typing and then undoing a change, or a
   * local file bound by matching bytes (FR-066). The version is then as safe as an acknowledged one.
   */
  #noteHeldByServer(device: DeviceId, path: VaultPath, at: LedgerTime): void {
    const held = this.occupant(device, path);
    if (held === null) return;
    const file = this.fileOf(held.logical);
    const version = this.version(held.version);
    if (file === null || version === null) return;
    const line = this.#host.lineOf(file);
    const current = line[line.length - 1];
    if (current?.state !== "live" || current.contentHash !== version.contentHash) return;
    if (this.#matchedCurrent.has(version.version) || this.#pushed.has(version.version)) return;
    this.#matchedCurrent.set(version.version, at);
    this.#realize(version.version, current.revisionId);
  }

  /** Every device holding this file sees the revision that was just committed. */
  #noteRevisionHeld(revision: CommittedRevision, at: LedgerTime): void {
    const logical = this.linkOf(revision.file);
    if (logical === null) return;
    for (const [device, occupants] of this.#occupants) {
      for (const [path, ref] of occupants) {
        if (this.canonical(ref.logical) === logical) this.#noteHeldByServer(device, path, at);
      }
    }
  }

  /** When the true store first held this version, or a save repeating it, as its file's current. */
  heldByServerAt(version: VersionId): LedgerTime | null {
    const root = this.dutyRoot(version);
    let found: LedgerTime | null = null;
    for (const [held, at] of this.#matchedCurrent) {
      if (this.dutyRoot(held) === root && (found === null || at < found)) found = at;
    }
    return found;
  }

  /**
   * The server moved the file at `from` to `to`, in an entry delivered to this device. The moved file
   * must be the one the ledger has at `from`, so a different file cannot borrow the move.
   */
  deliveredMove(device: DeviceId, from: VaultPath, to: VaultPath): boolean {
    const held = this.occupant(device, from);
    return held !== null && this.#journalMoved(device, held.logical, from, to);
  }

  #journalMoved(device: DeviceId, logical: LogicalFileId, from: VaultPath, to: VaultPath): boolean {
    return this.#deliveriesOf("path", device, to).some(
      (d) =>
        this.linkOf(d.file) === logical &&
        this.#host.lineOf(d.file).some((revision) => revision.path === from),
    );
  }

  /** The deliveries to this device of this path, or of these bytes, in the order they came. */
  #deliveriesOf(by: "path" | "content", device: DeviceId, value: string): readonly Delivery[] {
    return this.#deliveriesBy.get(`${by}\u0000${device}\u0000${value}`) ?? [];
  }

  /** Every delivery to this device, grouped by path; within one path, in the order they came. */
  #deliveriesTo(device: DeviceId): readonly Delivery[] {
    const prefix = `path ${device} `;
    const out: Delivery[] = [];
    for (const [name, list] of this.#deliveriesBy) if (name.startsWith(prefix)) out.push(...list);
    return out;
  }

  /** The last delivery of these bytes for this path to this device before `at`, if any. */
  #lastDelivery(
    device: DeviceId,
    path: VaultPath,
    contentHash: ContentHash,
    at: LedgerTime,
  ): Delivery | undefined {
    const own = this.#lastDeliveryTo(device, path, contentHash, at);
    if (own !== undefined) return own;
    // Decision AP: a clone's state is its source's at the copy, so what the server delivered to the
    // source before then is delivered to the clone, until the clone's store is destroyed.
    const clone = this.#clones.get(device);
    if (clone === undefined || (clone.endedAt !== null && clone.endedAt <= at)) return undefined;
    return this.#lastDeliveryTo(clone.source, path, contentHash, Math.min(at, clone.at));
  }

  #lastDeliveryTo(
    device: DeviceId,
    path: VaultPath,
    contentHash: ContentHash,
    at: LedgerTime,
  ): Delivery | undefined {
    const list = this.#deliveriesBy.get(`both\u0000${device}\u0000${path}\u0000${contentHash}`);
    for (let index = (list?.length ?? 0) - 1; index >= 0; index -= 1) {
      const delivery = (list as Delivery[])[index] as Delivery;
      if (delivery.at < at) return delivery;
    }
    return undefined;
  }

  /** The `device-clone` targets, with their sources and copy times (decision AP). */
  readonly #clones = new Map<
    DeviceId,
    { source: DeviceId; at: LedgerTime; endedAt: LedgerTime | null }
  >();

  /** A device's store was destroyed: what its `device-clone` source had delivered no longer counts. */
  storeDestroyed(device: DeviceId, at: LedgerTime): void {
    const clone = this.#clones.get(device);
    if (clone !== undefined && clone.endedAt === null) clone.endedAt = at;
    this.#storeDestroyedAt.set(device, at);
  }

  #noteDelivery(delivery: Delivery): void {
    const { device, path, contentHash } = delivery;
    for (const name of [
      `path\u0000${device}\u0000${path}`,
      `content\u0000${device}\u0000${contentHash}`,
      `both\u0000${device}\u0000${path}\u0000${contentHash}`,
    ]) {
      const list = this.#deliveriesBy.get(name);
      if (list === undefined) this.#deliveriesBy.set(name, [delivery]);
      else list.push(delivery);
    }
  }

  /** The next version of this file's own line, for a device whose save changed nothing. */
  dutyRoot(version: VersionId): VersionId {
    let current = version;
    for (;;) {
      // Decision AW: a clone's inherited copy is the source's version, so it owes the same duty.
      const inherited = this.#inherited.get(current);
      if (inherited !== undefined) {
        current = inherited;
        continue;
      }
      const here = this.version(current);
      const replaced = here?.replaces === null ? null : this.version(here?.replaces as VersionId);
      if (here === null || replaced === null || replaced.contentHash !== here.contentHash) {
        return current;
      }
      current = replaced.version;
    }
  }
}

const EXPLANATIONS: readonly string[] = [
  "seed",
  "device-operation",
  "merge",
  "conflict-copy",
  "owner-action",
  "server-origin",
  "disk-finding",
];

/** What left a path on a device: the file, when, and the bytes the device last saw there. */
interface Vacancy {
  readonly logical: LogicalFileId;
  readonly at: LedgerTime;
  readonly contentHash: ContentHash;
  /** The version the device last saw at the path. */
  readonly version: VersionId;
}

/** A file the user moved onto a path on a device: when, and what had left the path last before. */
interface Arrival {
  readonly logical: LogicalFileId;
  readonly at: LedgerTime;
  readonly left: Vacancy | null;
  /** Set when the file had come to the path before, left it and came back (`#cameBack`). */
  readonly first?: { readonly at: LedgerTime; readonly until: LedgerTime };
  /** The file a machine's removal took from the path, when that gave it back an earlier vacancy. */
  readonly taken?: Vacancy;
}

/** One stay of a local file at a path on a device (`#stays`). */
interface Stay {
  readonly since: LedgerTime;
  readonly by: "user" | "pulled" | "machine";
  readonly until: LedgerTime | null;
}

function vacatedKey(device: DeviceId, path: VaultPath): string {
  return `${device}\u0000${path}`;
}

function isExplanation(value: string): boolean {
  return EXPLANATIONS.includes(value);
}
