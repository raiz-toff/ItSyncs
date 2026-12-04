/**
 * The ghost ledger: the kernel's independent record of what really happened in a run
 * (simulation-kernel section 5, research R-18).
 *
 * The kernel writes to it from outside the machines: the workload records user actions, the network
 * records what crossed the wire, the doubles record what was durably committed, and the schedule
 * records every fault and scripted cause. A machine never writes here, so nothing a machine says
 * about itself can create an exemption.
 *
 * The ledger shares no code with the cores. It imports types only, and it keeps its own list of the
 * acknowledging outcomes rather than reading Table O through a helper a core also uses.
 */
import type {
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
  QueueKind,
  QueueTarget,
  RejectionCode,
  RevisionId,
  RevisionOrigin,
  RevisionRole,
  RevisionState,
  Seq,
  VaultPath,
} from "@obsidockd/protocol";
import { duplicateUpload } from "./duplicate-upload.js";
import { GhostIdentity, type LogicalFileId, type VersionId, type VersionRef } from "./identity.js";

export type { GhostVersion, LogicalFileId, VersionId, VersionRef } from "./identity.js";

/** The smallest gap a server start adds to the next sequence (data-model N5). */
const MINIMUM_RESTART_GAP = 1n << 32n;

/** The largest gap a server start can add to the next sequence (data-model N5). */
const MAXIMUM_RESTART_GAP = 1n << 33n;

/** A position in the ledger's own total order. Every record takes the next value. */
export type LedgerTime = number;

/** The wire's operations, plus the reconcile offer that travels in its own request. */
export type LedgerOperationKind = OperationKind | "reconcile-offer";

/** Table O's acknowledging class, written out here so the ledger does not depend on the cores. */
export const ACKNOWLEDGING_OUTCOMES: readonly Outcome[] = [
  "committed",
  "already-present",
  "merged",
  "conflict-copy",
  "revived",
  "matched-history",
];

export function isAcknowledgingOutcome(outcome: Outcome): boolean {
  return ACKNOWLEDGING_OUTCOMES.includes(outcome);
}

// User actions

export interface UserSave extends VersionRef {
  readonly at: LedgerTime;
  readonly device: DeviceId;
  readonly path: VaultPath;
  readonly contentHash: ContentHash;
  /** The content the user started from. Null when the save is unrelated to earlier content. */
  readonly derivedFromHash: ContentHash | null;
  /** What the vault double held at the path just before the save. Null when the path was empty. */
  readonly priorLocalHash: ContentHash | null;
}

export interface UserDelete {
  readonly at: LedgerTime;
  readonly device: DeviceId;
  readonly path: VaultPath;
  /** The logical file at the path when the user deleted it, or null when none was known. */
  readonly logical: LogicalFileId | null;
  /** What the vault double held at the path when the user deleted it. */
  readonly localHash: ContentHash | null;
  /** The version at the path when the user deleted it. Absent or null when none was known. */
  readonly version?: VersionId | null;
}

export interface UserMove {
  readonly at: LedgerTime;
  readonly device: DeviceId;
  readonly fromPath: VaultPath;
  readonly toPath: VaultPath;
  /** The logical file the user moved, or null when none was known at that path. */
  readonly logical: LogicalFileId | null;
  /** The workload's own knowledge that the target is outside the vault's synced set. */
  readonly leavesSyncedSet: boolean;
  /**
   * For a move out of the synced set, what the vault double held at the target once the file
   * arrived there, so the delete it becomes can be traced to that content (FR-045). Otherwise null.
   */
  readonly localHash?: ContentHash | null;
}

/** The simulated user's explicit `remove-local-copy` choice on a held item (FR-134). */
export interface RemoveLocalCopyChoice {
  readonly at: LedgerTime;
  readonly device: DeviceId;
  readonly path: VaultPath;
  readonly contentHash: ContentHash;
}

export interface DownloadAgainChoice {
  readonly at: LedgerTime;
  readonly device: DeviceId;
  readonly file: FileId;
}

/** A web, API or owner delete, with the revision the simulated owner saw when issuing it. */
export interface ServerOriginDelete {
  readonly at: LedgerTime;
  readonly origin: RevisionOrigin;
  readonly file: FileId;
  readonly observedRevision: RevisionId;
}

export interface OwnerAccept {
  readonly at: LedgerTime;
  readonly holdId: HoldId;
  /** The operation ID the accepted delete was committed under. */
  readonly operationId: OperationId;
  readonly observedRevision: RevisionId;
}

/** An owner decision the harness itself issued (G7). A machine never writes one. */
export interface OwnerActionRecord {
  readonly at: LedgerTime;
  readonly action: string;
  /** The hold, file, finding or undo point the action names. */
  readonly target: string | null;
  /**
   * For `use-disk-version` naming a finding by its ID: the path of that finding when the harness
   * issued the action, as the owner sees it listed.
   */
  readonly findingPath?: VaultPath;
}

/** A web, API or disk-watcher change the harness itself issued (G5). */
export interface ServerOriginChangeRecord {
  readonly at: LedgerTime;
  readonly origin: "disk-watcher" | "web" | "api";
  readonly action: string;
  readonly path: VaultPath;
  /** The revision the initiator last read (FR-038). */
  readonly base: RevisionId | null;
  /** The bytes a create or edit carries, as the workload stated them when it issued the change. */
  readonly contentHash: ContentHash | null;
  /** Where a move takes the file. */
  readonly toPath: VaultPath | null;
  /** The live file at `path` when the workload issued the change. */
  readonly file: FileId | null;
}

// What crossed the wire

/** The first send of an operation. A retry of the same operation ID adds no record. */
export interface SentOperation {
  readonly at: LedgerTime;
  readonly device: DeviceId;
  readonly operationId: OperationId;
  readonly kind: LedgerOperationKind;
  readonly file: FileId | null;
  readonly path: VaultPath | null;
  readonly base: RevisionId | null;
  readonly contentHash: ContentHash | null;
  /** For a merge, the device's own version. The merged content is `contentHash`. */
  readonly deviceVersionHash: ContentHash | null;
  /** For a folder move, each member's file and target. */
  readonly members: readonly { readonly file: FileId; readonly toPath: VaultPath }[];
  /** The read this operation's bytes trace to (G4). Null when they trace to none. */
  readonly provenance: VersionRef | null;
  /** Whether a reconcile offer says its content came from a queued operation (Table K row 4). */
  readonly fromQueuedOperation: boolean;
}

/**
 * Why a result may name this revision (G9, R3-C1): this operation committed it, it was the file's
 * current revision when the result arrived, or it is the old revision Table K row 4 allows.
 */
export type AcknowledgementBinding = "this-operation" | "current-revision" | "matched-history";

/** A push result as the device received it. It is not yet known to be a valid acknowledgement. */
export interface Acknowledgement {
  readonly at: LedgerTime;
  readonly device: DeviceId;
  readonly operationId: OperationId;
  readonly outcome: Outcome;
  /** The epoch the result carried. */
  readonly epoch: EpochId;
  /** The epoch the device held, or the epoch its cold-start reconcile began under. */
  readonly heldEpoch: EpochId;
  readonly revision: RevisionId;
  readonly queuedHash: ContentHash;
  /** The content of the revision the result named. */
  readonly revisionHash: ContentHash;
  /** The device's own version in a merge, which the `merged` outcome also makes durable. */
  readonly deviceVersionHash: ContentHash | null;
  /** Why the named revision can stand for this operation's content. Null when nothing allows it. */
  readonly binding: AcknowledgementBinding | null;
}

/** The operation kinds whose decision tables have a row for each path outcome (R3-M1). */
const PATH_OUTCOME_KINDS: Readonly<
  Record<"path-collision" | "path-rejected", readonly LedgerOperationKind[]>
> = {
  // Table C row 2, Table V row 6, Table B row 5.
  "path-collision": ["create", "move", "folder-move"],
  // Table C rows 1 and 1a, Table V row 2, Table B row 2, Table K rows 1 and 1a.
  "path-rejected": ["create", "move", "folder-move", "reconcile-offer"],
};

/** All four conditions of the spec's definition of an acknowledgement (FR-040). */
/**
 * FR-030, owner decision C: the operation's content ended as a conflict copy: the device's own
 * conflict-copy operation, or its create or edit that the server answered `conflict-copy`.
 */
function endedAsCopy(sent: SentOperation, ack: Acknowledgement): boolean {
  if (sent.kind === "conflict-copy") return true;
  return (sent.kind === "create" || sent.kind === "edit") && ack.outcome === "conflict-copy";
}

export function isValidAcknowledgement(ack: Acknowledgement): boolean {
  return (
    isAcknowledgingOutcome(ack.outcome) &&
    ack.epoch === ack.heldEpoch &&
    ack.revisionHash === ack.queuedHash
  );
}

export interface ServerDecision {
  readonly at: LedgerTime;
  readonly generation: number;
  /** The device whose operation was decided. Null for a server-origin operation. */
  readonly device: DeviceId | null;
  readonly operationId: OperationId;
  readonly kind: LedgerOperationKind;
  readonly outcome: Outcome;
  readonly file: FileId | null;
  readonly path: VaultPath | null;
  readonly contentHash: ContentHash | null;
  readonly base: RevisionId | null;
  readonly epoch: EpochId;
  readonly holdId: HoldId | null;
  readonly revisions: readonly RevisionId[];
}

// What the store durably committed

export interface CommittedRevisionInput {
  readonly revisionId: RevisionId;
  readonly file: FileId;
  readonly ordinal: number;
  readonly contentHash: ContentHash;
  readonly path: VaultPath;
  readonly state: RevisionState;
  readonly origin: RevisionOrigin;
  readonly role: RevisionRole;
  /** The file this one was made a conflict copy of, as the commit states it. Only ever checked. */
  readonly conflictCopyOf?: FileId | null;
}

export interface CommittedRevision extends CommittedRevisionInput {
  readonly commitAt: LedgerTime;
  readonly epoch: EpochId;
  readonly seq: Seq;
  readonly entryKind: JournalEntryKind;
  readonly operationId: OperationId;
  /** The file's line of revisions in this history just before this revision was committed. */
  readonly lineBefore: readonly CommittedRevision[];
}

export interface CommitRecord {
  readonly at: LedgerTime;
  readonly generation: number;
  readonly epoch: EpochId;
  readonly seq: Seq;
  readonly check: HistoryCheck;
  readonly kind: JournalEntryKind;
  readonly operationId: OperationId;
  readonly revisions: readonly CommittedRevision[];
  /** Every path this commit adds a pending plain-file change for. */
  readonly plainChangePaths: readonly VaultPath[];
}

export interface RollbackHolder {
  readonly device: DeviceId;
  /** The local file holding the hash at the moment of the rollback, or null if none did. */
  readonly path: VaultPath | null;
  readonly inQueue: boolean;
}

export interface RemovedHash {
  readonly contentHash: ContentHash;
  readonly holders: readonly RollbackHolder[];
}

export interface RollbackRecord {
  readonly at: LedgerTime;
  readonly removedRevisions: readonly RevisionId[];
  readonly removedHashes: readonly RemovedHash[];
  readonly removedUndoPoints: readonly string[];
}

// Device lifecycle

export interface DeliveredEntry {
  readonly at: LedgerTime;
  readonly device: DeviceId;
  readonly epoch: EpochId;
  readonly seq: Seq;
  readonly kind: JournalEntryKind;
  readonly file: FileId | null;
  readonly revision: RevisionId | null;
  readonly path: VaultPath | null;
}

export interface AppliedEntry {
  readonly at: LedgerTime;
  readonly device: DeviceId;
  readonly epoch: EpochId;
  readonly seq: Seq;
}

export interface DeviceCrash {
  readonly at: LedgerTime;
  readonly device: DeviceId;
  /** The versions whose recording had not committed when this crash discarded them. */
  readonly discardedVersions: readonly VersionId[];
}

export interface DeviceEvent {
  readonly at: LedgerTime;
  readonly device: DeviceId;
}

/** A `device-commit` that durably recorded an edit's content in the queue. */
export interface EditRecorded {
  readonly at: LedgerTime;
  readonly device: DeviceId;
  readonly operationId: OperationId;
  readonly contentHash: ContentHash;
  /** The version the queue item holds, from what the device had read when it queued it. */
  readonly version: VersionRef | null;
  /** The path a create names, for a create. Absent or null for an edit. */
  readonly createdAt?: VaultPath | null;
}

/** A file in a device's vault at one moment, read from the double. */
export interface LocalFileFact {
  readonly path: VaultPath;
  readonly contentHash: ContentHash;
}

/** What `device-state-loss` found on the doubles at the moment it destroyed the store. */
export interface StoreDestroyed {
  readonly at: LedgerTime;
  readonly device: DeviceId;
  readonly localFiles: readonly LocalFileFact[];
  readonly storeHashes: readonly ContentHash[];
  readonly serverDurableHashes: readonly ContentHash[];
}

/** A `vault-read` at the double returned these bytes. The duty to keep them begins here (INV-7). */
export interface VaultRead {
  readonly at: LedgerTime;
  readonly device: DeviceId;
  readonly path: VaultPath;
  readonly contentHash: ContentHash;
  /** Which version these bytes are (G4). Null when the harness cannot name them. */
  readonly version: VersionRef | null;
}

/** These bytes reached the durable layer of a device's store, seen at the double. */
export interface ContentStaged {
  readonly at: LedgerTime;
  readonly device: DeviceId;
  readonly contentHash: ContentHash;
  /** The versions whose bytes these are, from the reads that had returned them (G4). */
  readonly versions: readonly VersionRef[];
}

/** The vault double saw a file leave one path and land at a recorded target. */
export interface LocalMove {
  readonly at: LedgerTime;
  readonly device: DeviceId;
  readonly fromPath: VaultPath;
  readonly toPath: VaultPath;
  readonly contentHash: ContentHash;
  /** For the last leg of a group move, the path the file started from before its temporary path. */
  readonly originalPath?: VaultPath;
}

/** The server's answer to a held-content confirmation, as the device received it (FR-138). */
export interface HeldConfirmation {
  readonly at: LedgerTime;
  readonly device: DeviceId;
  readonly contentHash: ContentHash;
  readonly epoch: EpochId;
  readonly answer: "held" | "not-held";
  /** Server time until which the pinned retention window must keep the bytes readable. */
  readonly pinnedUntilMs: number;
}

// Exemption causes

interface CauseBase {
  /** Also the cause's identity, because no two records share a ledger time. */
  readonly at: LedgerTime;
  readonly device: DeviceId;
}

export interface OutcomeCause extends CauseBase {
  readonly kind: "path-outcome" | "not-representable";
  readonly operationId: OperationId;
  readonly path: VaultPath | null;
  readonly file: FileId | null;
  readonly contentHash: ContentHash | null;
}

export interface ScriptedBlockCause extends CauseBase {
  readonly kind: "local-obstacle" | "content-verification-failure";
  readonly path: VaultPath;
  readonly file: FileId | null;
}

export interface HeldLocalCause extends CauseBase {
  readonly kind: "held-local";
  readonly operationId: OperationId;
  readonly path: VaultPath;
  readonly file: FileId | null;
  readonly contentHash: ContentHash;
  readonly epoch: EpochId;
}

export interface DeleteHeldCause extends CauseBase {
  readonly kind: "delete-held";
  readonly operationId: OperationId;
  readonly path: VaultPath | null;
  readonly file: FileId;
  readonly holdId: HoldId;
}

export interface DisappearanceCause extends CauseBase {
  readonly kind: "scripted-disappearance";
  readonly path: VaultPath;
  readonly file: FileId;
}

export interface CapabilityCause extends CauseBase {
  readonly kind: "device-capability";
  readonly itemKind: "quarantine";
  readonly path: VaultPath;
  readonly file: FileId | null;
}

/**
 * One revision is larger than the device's scripted file limit, so the device may hold it only as a
 * placeholder. The cause names that revision, its content and size and the limit, so it explains a
 * placeholder only while that revision is the file's current one (G9). The harness ends it when the
 * file gets another current revision or the limit changes.
 */
export interface FileLimitCause extends CauseBase {
  readonly kind: "file-limit";
  readonly path: VaultPath;
  readonly file: FileId;
  readonly revisionId: RevisionId;
  readonly contentHash: ContentHash;
  readonly size: number;
  readonly limit: number;
}

export interface SelectiveSyncCause extends CauseBase {
  readonly kind: "selective-sync";
  /** An exact path, or a folder when it ends in `/`. */
  readonly pathRule: string;
}

export type ExemptionCause =
  | OutcomeCause
  | ScriptedBlockCause
  | HeldLocalCause
  | DeleteHeldCause
  | DisappearanceCause
  | CapabilityCause
  | FileLimitCause
  | SelectiveSyncCause;

/** True when a selective-sync rule covers the path. `a/` does not cover `ab/x.md`. */
export function pathRuleCovers(rule: string, path: VaultPath): boolean {
  return rule.endsWith("/") ? path.startsWith(rule) : path === rule;
}

// Server disk

export type DiskState =
  | { readonly kind: "file"; readonly contentHash: ContentHash }
  | { readonly kind: "absent" }
  | { readonly kind: "unreadable" };

/** A change the schedule made to the server's plain-file disk, outside the server's own writes. */
export interface DiskMutation {
  readonly at: LedgerTime;
  readonly path: VaultPath;
  readonly disk: DiskState;
  /**
   * A plain file a rollback left on disk holding, at the same path, the bytes of the latest revision
   * the rollback removed from a server file: that file, which a disk-check commit of it continues.
   */
  readonly continues?: FileId;
}

/** The server's own plain-file layer wrote or removed this path. */
export interface PlainWrite {
  readonly at: LedgerTime;
  readonly path: VaultPath;
}

/** A plain-file change the schedule scripted to fail. */
export interface PlainFailure {
  readonly at: LedgerTime;
  readonly path: VaultPath;
  readonly seq: Seq;
}

// Oracles and other independent observations

export interface DivergedVersion {
  readonly at: LedgerTime;
  readonly device: DeviceId;
  /** The version that diverged (G2). Null when its operation had no provenance. */
  readonly version: VersionRef | null;
  readonly contentHash: ContentHash;
  readonly cause: "stale" | "conflict" | "cold-start";
}

export interface UndoPointRecord {
  readonly at: LedgerTime;
  readonly undoPoint: string;
  readonly neededRevisions: readonly RevisionId[];
}

export interface UndoPointDeletion {
  readonly at: LedgerTime;
  readonly undoPoint: string;
}

export interface HoldResolution {
  readonly at: LedgerTime;
  readonly holdId: HoldId;
}

/** The independent oracle's judgement of a merge output (INV-4). */
export interface MergeVerdict {
  readonly at: LedgerTime;
  readonly revision: RevisionId;
  readonly verdict: "valid" | "invalid" | "opaque";
}

/** The server content a device's merge was computed against, seen at the merge double. */
export interface MergeInput {
  readonly at: LedgerTime;
  readonly operationId: OperationId;
  readonly serverHash: ContentHash;
  /** The device content the merge double was really given. */
  readonly deviceHash: ContentHash;
}

export interface PartialTransfer {
  readonly at: LedgerTime;
  readonly contentHash: ContentHash;
}

/** What the store held about one revision when the retention double removed its content. */
export interface RetainedRevisionFact {
  readonly revisionId: RevisionId;
  readonly file: FileId;
  readonly path: VaultPath;
  readonly belowFloor: boolean;
  readonly current: boolean;
  readonly conflictCopy: boolean;
  readonly heldDelete: boolean;
  readonly pinned: boolean;
  readonly undoPoint: boolean;
}

/** The retention double removed this content. Only the kernel's wiring of that double writes this. */
export interface RetentionRemoval {
  readonly at: LedgerTime;
  readonly contentHash: ContentHash;
  /** Every retained revision that named the content at that moment. */
  readonly revisions: readonly RetainedRevisionFact[];
  /** Whether every one of those revisions was removable, judged by the ledger alone (G6). */
  readonly lawful: boolean;
}

/**
 * The store compacted this entry out of the journal while retention ran. Only the kernel's wiring
 * of the retention double writes this.
 */
export interface JournalCompaction {
  readonly at: LedgerTime;
  readonly seq: Seq;
  readonly operationId: OperationId;
  /** Whether FR-012 allowed it, judged by the ledger alone when the entry went. */
  readonly lawful: boolean;
}

/** The retention floor the harness set, which no machine can move. */
export interface RetentionFloorRecord {
  readonly at: LedgerTime;
  readonly floor: Seq;
}

/** A pin on content, in force for the retention window it was taken in and the next one. */
export interface PinRecord {
  readonly at: LedgerTime;
  readonly contentHash: ContentHash;
  /** How many harness-issued retention windows had ended when the pin was taken. */
  readonly window: number;
}

/** The server durably entered or left a sync hold. A null reason means it left. */
export interface SyncHoldChange {
  readonly at: LedgerTime;
  readonly reason: string | null;
}

export interface TornWrite {
  readonly at: LedgerTime;
  readonly device: DeviceId;
  readonly path: VaultPath;
  readonly contentHash: ContentHash;
}

export type PlainValue =
  | null
  | boolean
  | number
  | bigint
  | string
  | readonly PlainValue[]
  | { readonly [key: string]: PlainValue };

/** One device's server-side record, split into the parts a rejection may and may not change. */
export interface DeviceRecordView {
  readonly device: DeviceId;
  /** Lineage, last counter and last request digest. */
  readonly nonce: PlainValue;
  /** Last declared cursor and when it advanced. */
  readonly cursor: PlainValue;
  /** Every other field, apart from `contact`. */
  readonly other: PlainValue;
  /** `lastContactAt` and `lastRejection`, the only fields a rejection may change (data-model 2.9). */
  readonly contact: PlainValue;
}

export interface ServerRecordsView {
  readonly journal: PlainValue;
  readonly revisions: PlainValue;
  readonly operations: PlainValue;
  readonly deviceRecords: readonly DeviceRecordView[];
}

/** A request-level rejection, with the server's records read just before and just after it. */
export interface RejectionRecord {
  readonly at: LedgerTime;
  readonly device: DeviceId;
  readonly code: RejectionCode;
  readonly before: ServerRecordsView;
  readonly after: ServerRecordsView;
}

interface EpochRecord {
  readonly at: LedgerTime;
  readonly epoch: EpochId;
}

interface MutableLog {
  epochs: EpochRecord[];
  saves: UserSave[];
  deletes: UserDelete[];
  moves: UserMove[];
  removeChoices: RemoveLocalCopyChoice[];
  downloadChoices: DownloadAgainChoice[];
  serverOriginDeletes: ServerOriginDelete[];
  ownerAccepts: OwnerAccept[];
  ownerActions: OwnerActionRecord[];
  serverOriginChanges: ServerOriginChangeRecord[];
  retentionFloors: RetentionFloorRecord[];
  retentionWindows: { readonly at: LedgerTime }[];
  pins: PinRecord[];
  holdResolutions: HoldResolution[];
  sent: SentOperation[];
  acknowledgements: Acknowledgement[];
  decisions: ServerDecision[];
  commits: CommitRecord[];
  rollbacks: RollbackRecord[];
  delivered: DeliveredEntry[];
  applied: AppliedEntry[];
  crashes: DeviceCrash[];
  restarts: DeviceEvent[];
  editsRecorded: EditRecorded[];
  reconcileStarts: DeviceEvent[];
  reconcileFinishes: DeviceEvent[];
  /** An open reconcile began again under a new cold-start id: its unanswered offers are gone. */
  reconcileRestarts: DeviceEvent[];
  storesDestroyed: StoreDestroyed[];
  vaultReads: VaultRead[];
  contentStaged: ContentStaged[];
  localMoves: LocalMove[];
  retentionRemovals: RetentionRemoval[];
  compactions: JournalCompaction[];
  syncHolds: SyncHoldChange[];
  serverStarts: { readonly at: LedgerTime }[];
  confirmations: HeldConfirmation[];
  causes: ExemptionCause[];
  diskMutations: DiskMutation[];
  /** Each time the harness read the plain-file disk for the server (its `disk-check` effect). */
  diskChecks: { readonly at: LedgerTime }[];
  plainWrites: PlainWrite[];
  plainFailures: PlainFailure[];
  diverged: DivergedVersion[];
  undoPoints: UndoPointRecord[];
  undoPointDeletions: UndoPointDeletion[];
  mergeVerdicts: MergeVerdict[];
  mergeInputs: MergeInput[];
  partialTransfers: PartialTransfer[];
  tornWrites: TornWrite[];
  rejections: RejectionRecord[];
}

/** Every record, in the order it was written. */
export type LedgerLog = { readonly [K in keyof MutableLog]: readonly MutableLog[K][number][] };

type Input<T> = Omit<T, "at">;

export class GhostLedger {
  #clock: LedgerTime = 0;
  #generation = 0;
  /** Each ended cause, by when it was recorded, with the ledger time the schedule ended it at. */
  readonly #ended = new Map<LedgerTime, LedgerTime>();
  readonly #lines = new Map<FileId, CommittedRevision[]>();
  /** The files whose current revision is live, by its path, for `liveRevisionAt` (`#setLine`). */
  readonly #liveAt = new Map<VaultPath, Set<FileId>>();
  /** Each file's place in `#lines`, which lists its files in the order each was first set. */
  readonly #lineOrder = new Map<FileId, number>();
  readonly #revisions = new Map<RevisionId, CommittedRevision>();
  readonly #sentById = new Map<OperationId, SentOperation>();
  /** The highest sequence the ledger can explain, with the time it was issued (G8). */
  #legalHead = 0n;
  #legalHeadAt: LedgerTime = 0;
  /** Server starts a restored copy already carries the gaps of (`#startsCarriedBy`). */
  #carriedStarts = 0;
  /** Each head a rollback restored, and when, so a later copy at that head is placed in time. */
  readonly #restoredHeads: {
    readonly head: bigint;
    readonly at: LedgerTime;
    readonly carried: number;
  }[] = [];
  /** The evidence that has already explained a revision. Each piece explains one (G9). */
  readonly #spentChanges = new Set<LedgerTime>();
  readonly #spentDiskChanges = new Set<LedgerTime>();
  /** Each owner decision used up for a file, with the revision it explained (G7, G9). */
  readonly #spentOwnerActions = new Map<string, RevisionId>();
  /** The owner action each owner-explained revision took. */
  readonly #explainedByAction = new Map<RevisionId, OwnerActionRecord>();
  readonly #spentDeleteAsks = new Set<LedgerTime>();
  /** The workload's change each web or API revision carried out. */
  readonly #boundChanges = new Map<RevisionId, ServerOriginChangeRecord>();
  /** The base each restore revision was decided from, read from the ledger's own line (FR-126). */
  readonly #boundRestores = new Map<RevisionId, RevisionId | null>();
  /** Who each user file and each save is. Written only from what the ledger itself observes. */
  readonly identity: GhostIdentity = new GhostIdentity(this);
  readonly #log: MutableLog = {
    epochs: [],
    saves: [],
    deletes: [],
    moves: [],
    removeChoices: [],
    downloadChoices: [],
    serverOriginDeletes: [],
    ownerAccepts: [],
    ownerActions: [],
    serverOriginChanges: [],
    retentionFloors: [],
    retentionWindows: [],
    pins: [],
    holdResolutions: [],
    sent: [],
    acknowledgements: [],
    decisions: [],
    commits: [],
    rollbacks: [],
    delivered: [],
    applied: [],
    crashes: [],
    restarts: [],
    editsRecorded: [],
    reconcileStarts: [],
    reconcileFinishes: [],
    reconcileRestarts: [],
    storesDestroyed: [],
    vaultReads: [],
    contentStaged: [],
    localMoves: [],
    retentionRemovals: [],
    compactions: [],
    syncHolds: [],
    serverStarts: [],
    confirmations: [],
    causes: [],
    diskMutations: [],
    diskChecks: [],
    plainWrites: [],
    plainFailures: [],
    diverged: [],
    undoPoints: [],
    undoPointDeletions: [],
    mergeVerdicts: [],
    mergeInputs: [],
    partialTransfers: [],
    tornWrites: [],
    rejections: [],
  };

  get log(): LedgerLog {
    return this.#log;
  }

  /** The number of rollbacks so far. Records in different generations belong to different histories. */
  get generation(): number {
    return this.#generation;
  }

  /** Takes the next ledger time, for a double that stamps its own true-state events. */
  stamp(): LedgerTime {
    this.#clock += 1;
    return this.#clock;
  }

  /** When each device's durable state named a missing file as chosen to be downloaded again. */
  readonly #downloadsTaken: {
    readonly device: DeviceId;
    readonly file: FileId;
    readonly from: LedgerTime;
    until: LedgerTime | null;
  }[] = [];

  #add<T extends { readonly at: LedgerTime }>(list: T[], record: Input<T>): T {
    const stamped = Object.freeze({ ...record, at: this.stamp() }) as unknown as T;
    list.push(stamped);
    return stamped;
  }

  // User actions

  recordEpoch(epoch: EpochId): void {
    this.#add(this.#log.epochs, { epoch });
  }

  /** The user saved. The file and the version are assigned here, at the source (G1). */
  recordUserSave(save: Omit<Input<UserSave>, keyof VersionRef>): UserSave {
    this.#startsLocalFileUnderRule(save.device, save.path);
    const ref = this.identity.userSaved(save.device, save.path, save.contentHash, this.stamp());
    return this.#add(this.#log.saves, { ...save, ...ref });
  }

  recordUserDelete(action: Omit<Input<UserDelete>, "logical">): UserDelete {
    const underRule = this.#ruleCovers(action.device, action.path);
    const leftAt = this.stamp();
    const ref = this.identity.removed(action.device, action.path, leftAt);
    const recorded = this.#add(this.#log.deletes, {
      ...action,
      logical: ref?.logical ?? null,
      version: ref?.version ?? null,
    });
    this.#deleteLeftAt.set(recorded.at, leftAt);
    if (underRule) this.#deletedUnderRule.add(recorded.at);
    return recorded;
  }

  recordUserMove(action: Omit<Input<UserMove>, "logical">): UserMove {
    const backIn =
      this.#ruleCovers(action.device, action.fromPath) &&
      !this.#ruleCovers(action.device, action.toPath);
    const underRule = action.leavesSyncedSet && this.#ruleCovers(action.device, action.fromPath);
    const leftAt = this.stamp();
    const fromExcluded = this.#ruleCovers(action.device, action.fromPath);
    const ref = this.identity.moved(action.device, action.fromPath, action.toPath, leftAt);
    const recorded = this.#add(this.#log.moves, { ...action, logical: ref?.logical ?? null });
    if (ref !== null && !fromExcluded) this.#movedVersions.set(recorded.at, ref.version);
    if (ref !== null) this.#takenByMove.set(recorded.at, ref.version);
    if (backIn) this.#movedBackIn.add(recorded.at);
    if (underRule) this.#movedUnderOwnRule.add(recorded.at);
    this.#moveLeftAt.set(recorded.at, leftAt);
    return recorded;
  }

  /**
   * The version each user move took along, by the move's record time. A move from a path a rule of
   * the device excluded then has none: that file was outside the synced set already, and a rename
   * of it there asks for no delete (FR-045, decision BE; seed 1270).
   */
  readonly #movedVersions = new Map<LedgerTime, VersionId>();

  /** The same for every user move, wherever it began: which bytes it took, not what it asks for. */
  readonly #takenByMove = new Map<LedgerTime, VersionId>();

  /**
   * Each user move's record time, with the time the identity recorded the leaving of its source
   * path at (`identity.moved`, the vacancy's `at`).
   */
  readonly #moveLeftAt = new Map<LedgerTime, LedgerTime>();

  /**
   * Owner decision BE: the user moves, by ledger time, from a path the device's rule excluded then
   * to one outside the device's synced set. Such a rename records nothing on the device (FR-045).
   */
  readonly #movedUnderOwnRule = new Set<LedgerTime>();

  /** The user moves, by ledger time, from a path the device's rule excluded then to one it did not. */
  readonly #movedBackIn = new Set<LedgerTime>();

  /**
   * FR-045 (2026-11-22) with owner decisions H and M (seeds 446, 128): whether the user moved this
   * logical file to `toPath` on this device, before `before`, from a path a rule of the device in
   * force then covered to a path none covered: back into the device's synced set.
   */
  movedBackIntoSyncedSet(
    device: DeviceId,
    logical: LogicalFileId,
    toPath: VaultPath,
    before: LedgerTime,
  ): boolean {
    return this.#log.moves.some(
      (move) =>
        move.device === device &&
        move.toPath === toPath &&
        move.at < before &&
        this.#movedBackIn.has(move.at) &&
        move.logical !== null &&
        this.identity.canonical(move.logical) === this.identity.canonical(logical),
    );
  }

  /** A starting file the harness put in a device's vault. */
  recordSeedFile(seed: {
    readonly device: DeviceId;
    readonly path: VaultPath;
    readonly contentHash: ContentHash;
  }): VersionRef {
    const ref = this.identity.seeded(
      seed.device,
      seed.path,
      seed.contentHash,
      this.stamp(),
      this.#clonedFileHolding(seed),
      this.#takeInherited(seed),
    );
    // A file only this vault holds is the user's work, whoever put it there (FR-071, R3-C7).
    if (
      this.liveRevisionAt(seed.path)?.contentHash !== seed.contentHash &&
      !this.#clonedStoreHolds(seed)
    ) {
      this.#add(this.#log.saves, {
        ...seed,
        ...ref,
        derivedFromHash: null,
        priorLocalHash: null,
      });
    }
    return ref;
  }

  /** The bindings each `device-clone` copied onto its target, with the source's store. */
  readonly #clonedBindings = new Map<
    DeviceId,
    readonly {
      readonly file: FileId;
      readonly path: VaultPath;
      readonly baseHash: ContentHash | null;
    }[]
  >();

  /**
   * `device-clone` copied a device's durable store onto `device` (2026-11-22, seed 676). Recorded
   * before the copied vault's files are seeded, so `recordSeedFile` can tell synced files apart.
   */
  recordClonedStore(
    device: DeviceId,
    bindings: Iterable<{
      readonly fileId: FileId;
      readonly path: VaultPath;
      readonly baseHash: ContentHash | null;
    }>,
  ): void {
    const copied = [...bindings].map((b) => ({
      file: b.fileId,
      path: b.path,
      baseHash: b.baseHash,
    }));
    this.#clonedBindings.set(device, copied);
  }

  /**
   * `device-clone` copied `source`'s queue onto `target`, which is the same device identity with
   * identical state (SP-122). Each copied queue item holds what the source had read when it queued
   * it, and the files it names were where the source last saw them (G4).
   */
  recordClonedQueue(
    source: DeviceId,
    target: DeviceId,
    queue: Iterable<{
      readonly operationId: OperationId;
      readonly kind?: QueueKind;
      readonly target?: QueueTarget;
    }>,
  ): void {
    const at = this.stamp();
    const items = [...queue];
    this.#clonedFrom.set(target, { source, at });
    this.#noteInheritedFiles(source, target);
    this.identity.clonedQueue(
      source,
      target,
      items.map((item) => item.operationId),
      at,
    );
    this.#noteInheritedMoves(source, target, items);
    this.#noteInheritedDeletes(source, target, items);
  }

  /**
   * Decision AW: what the source's vault held, path by path, when `device-clone` copied it onto
   * each target. Each entry is used by one seeded file of the target.
   */
  readonly #inheritedFiles = new Map<DeviceId, Map<VaultPath, VersionRef>>();

  #noteInheritedFiles(source: DeviceId, target: DeviceId): void {
    const held = new Map<VaultPath, VersionRef>();
    for (const { path, ref } of this.identity.occupantsOf(source)) held.set(path, ref);
    this.#inheritedFiles.set(target, held);
  }

  /**
   * Decision AW (2026-11-26, seeds 256 and 226): a cloned device starts as an exact copy of its
   * source, so a file the harness puts in the clone's vault at the copy, with the bytes the
   * source's file at that path had at that moment, is the source's version of the same logical
   * file. The clone record and the byte comparison are the harness's own. A path the source held
   * nothing at, other bytes there, or a second seeded file at the path inherits nothing.
   */
  #takeInherited(seed: {
    readonly device: DeviceId;
    readonly path: VaultPath;
    readonly contentHash: ContentHash;
  }): VersionRef | null {
    const held = this.#inheritedFiles.get(seed.device);
    const ref = held?.get(seed.path);
    if (held === undefined || ref === undefined) return null;
    held.delete(seed.path);
    return this.identity.version(ref.version)?.contentHash === seed.contentHash ? ref : null;
  }

  /**
   * Decision AW: the source device's save a clone's inherited version is the copy of, when the
   * user's save on the source is on record. One acknowledgement or one realization on the server
   * discharges the duty for both devices.
   *
   * Seed 976: the version the source held at the copy may be a stand-in rather than a save, such
   * as the new version an unobserved move left at its new path, which replaces the user's save with
   * the same bytes and owes its duty. Its save is then the source's own save at its duty root
   * (`dutyRoot`): an identity link, never a comparison of bytes.
   */
  inheritedSave(version: UserSave): UserSave | null {
    const from = this.identity.inheritedFrom(version.version);
    if (from === null) return null;
    const own = this.#log.saves.find((save) => save.version === from);
    if (own !== undefined) return own;
    const source = this.identity.version(from)?.device;
    const root = this.identity.dutyRoot(from);
    return this.#log.saves.find((save) => save.version === root && save.device === source) ?? null;
  }

  /**
   * Decision AW: the versions that are the same version of the same file as this one by a
   * `device-clone` copy: the source's version this one was inherited from, and the clones' copies
   * inherited from this one. Each may lie in another logical file's family, because the clone's
   * local file is linked to a server file on its own (G3).
   */
  sameByClone(version: VersionId): readonly VersionRef[] {
    const { identity } = this;
    const from = identity.inheritedFrom(version);
    const linked = [...(from === null ? [] : [from]), ...identity.inheritedCopiesOf(version)];
    return linked.flatMap((id) => {
      const found = identity.version(id);
      return found === null ? [] : [{ logical: found.logical, version: found.version }];
    });
  }

  /** The files whose delete each `device-clone` target inherited in its source's queue (decision AP). */
  readonly #inheritedDeletes = new Map<DeviceId, LogicalFileId[]>();
  /** The file each copied delete item named in the queue, with the item's operation. */
  readonly #inheritedFileDeletes = new Map<DeviceId, Map<OperationId, FileId>>();
  /** The queued create each copied delete item named in the queue, with the item's operation. */
  readonly #inheritedCreateDeletes = new Map<DeviceId, Map<OperationId, OperationId>>();
  /** When a clone's store was destroyed, which ends its inherited deletes. */
  readonly #inheritedDeletesEnded = new Map<DeviceId, LedgerTime>();

  #noteInheritedDeletes(
    source: DeviceId,
    target: DeviceId,
    items: readonly {
      readonly operationId: OperationId;
      readonly kind?: QueueKind;
      readonly target?: QueueTarget;
    }[],
  ): void {
    const logicals: LogicalFileId[] = [];
    const files = new Map<OperationId, FileId>();
    const creates = new Map<OperationId, OperationId>();
    for (const item of items) {
      if (item.kind !== "delete" || item.target === undefined) continue;
      const ref = item.target;
      if (ref.kind === "file") files.set(item.operationId, ref.file);
      if (ref.kind === "queued") creates.set(item.operationId, ref.operationId);
      const logical =
        ref.kind === "file"
          ? this.identity.linkOf(ref.file)
          : ref.kind === "queued"
            ? (this.identity.queuedProvenance(source, ref.operationId)?.logical ?? null)
            : null;
      if (logical !== null) logicals.push(logical);
    }
    this.#inheritedDeletes.set(target, logicals);
    this.#inheritedFileDeletes.set(target, files);
    this.#inheritedCreateDeletes.set(target, creates);
    this.#inheritedDeletesEnded.delete(target);
  }

  /**
   * Decision AP: whether a delete of `logical` sent by `device` is one it inherited in the queue its
   * `device-clone` source had, where the user deleted that file on the source before the copy. The
   * source's user delete is used up, as it is when the source itself sends the delete.
   */
  inheritedDeleteOf(device: DeviceId, logical: LogicalFileId, at: LedgerTime): boolean {
    const from = this.inheritedDeleteFrom(device, logical, at);
    return from !== null && this.userAskedToDelete(from.source, logical, from.at);
  }

  /**
   * The source and copy time when `device` is a `device-clone` target whose inherited queue held
   * a delete of `logical`, so the user's delete behind it was made on the source before `at`.
   */
  inheritedDeleteFrom(
    device: DeviceId,
    logical: LogicalFileId | null,
    sentAt: LedgerTime,
  ): { readonly source: DeviceId; readonly at: LedgerTime } | null {
    const copied = this.#clonedFrom.get(device);
    if (copied === undefined || logical === null) return null;
    const ended = this.#inheritedDeletesEnded.get(device);
    if (ended !== undefined && ended <= sentAt) return null;
    const key = this.identity.canonical(logical);
    const inherited = this.#inheritedDeletes
      .get(device)
      ?.some((l) => this.identity.canonical(l) === key);
    return inherited === true ? copied : null;
  }

  /**
   * Decisions AP and G (seed 1016): the source and copy time when `device` is a `device-clone`
   * target and the delete it sent as `operationId` is an item of the copied queue that named this
   * very file there. The source had retargeted it to a conflict copy its user's delete followed,
   * so the delete traces to that user delete as if the source had sent it at the copy. Null for an
   * item that named another file or was not in the queue, and once the clone's store was destroyed.
   */
  inheritedFileDeleteFrom(
    device: DeviceId,
    operationId: OperationId,
    file: FileId,
    sentAt: LedgerTime,
  ): { readonly source: DeviceId; readonly at: LedgerTime } | null {
    const copied = this.#clonedFrom.get(device);
    if (copied === undefined) return null;
    const ended = this.#inheritedDeletesEnded.get(device);
    if (ended !== undefined && ended <= sentAt) return null;
    return this.#inheritedFileDeletes.get(device)?.get(operationId) === file ? copied : null;
  }

  /** `inheritedFileDeleteFrom` for an item that named a queued create there, with that create. */
  inheritedCreateDeleteFrom(
    device: DeviceId,
    operationId: OperationId,
    sentAt: LedgerTime,
  ): { readonly source: DeviceId; readonly at: LedgerTime; readonly create: OperationId } | null {
    const copied = this.#clonedFrom.get(device);
    const create = this.#inheritedCreateDeletes.get(device)?.get(operationId);
    if (copied === undefined || create === undefined) return null;
    const ended = this.#inheritedDeletesEnded.get(device);
    if (ended !== undefined && ended <= sentAt) return null;
    return { ...copied, create };
  }

  /**
   * The moves each `device-clone` target inherited in its source's queue (decision AP): the
   * logical file and the path each copied `move` or `folder-move` item puts it at. Only these
   * items stand for the user's move on the source; a store the clone loses ends them.
   */
  readonly #inheritedMoves = new Map<
    DeviceId,
    { readonly logical: LogicalFileId; readonly toPath: VaultPath }[]
  >();

  #noteInheritedMoves(
    source: DeviceId,
    target: DeviceId,
    items: readonly { readonly kind?: QueueKind; readonly target?: QueueTarget }[],
  ): void {
    const moves: { logical: LogicalFileId; toPath: VaultPath }[] = [];
    for (const item of items) {
      if (item.kind !== "move" && item.kind !== "folder-move") continue;
      if (item.target?.kind !== "members") continue;
      for (const member of item.target.members) {
        const logical =
          member.target.kind === "file"
            ? this.identity.linkOf(member.target.file)
            : (this.identity.queuedProvenance(source, member.target.operationId)?.logical ?? null);
        if (logical !== null) moves.push({ logical, toPath: member.toPath });
      }
    }
    this.#inheritedMoves.set(target, moves);
  }

  /**
   * Decision AP: whether a move of `logical` to `toPath` sent by `device` is one it inherited in
   * the queue its `device-clone` source had, where the user's move of that file to that path was
   * made on the source before the copy. A move the clone queued itself is not this.
   */
  inheritedMoveOf(
    device: DeviceId,
    logical: LogicalFileId,
    toPath: VaultPath,
    by: OperationId | null = null,
    file: FileId | null = null,
  ): boolean {
    const copied = this.#clonedFrom.get(device);
    if (copied === undefined) return false;
    const key = this.identity.canonical(logical);
    const inherited = this.#inheritedMoves
      .get(device)
      ?.some((m) => m.toPath === toPath && this.identity.cloneLinked(m.logical, key));
    if (inherited !== true) return false;
    const { source, at } = copied;
    return this.userMoved(source, logical, toPath, at, by, Number.NEGATIVE_INFINITY, file);
  }

  /**
   * Each `device-clone` target, with its source and when it was copied. The target's store holds
   * what the source had read and staged by then, so those reads count as the target's (G4).
   */
  readonly #clonedFrom = new Map<
    DeviceId,
    { readonly source: DeviceId; readonly at: LedgerTime }
  >();

  /**
   * Seed 4036: the delete entries a `device-clone` copy's source had been delivered before the copy.
   * The copy holds the source's store as it was then (SP-122), with the page's entries applied so far
   * and any intent they left open: in seed 4036 the removal of a file whose delete the source had
   * pulled, not yet started, which the copy carried out on its own copy of the vault. Such an entry
   * reached the copy as it reached the source. None once the copy's store was destroyed, when it
   * holds nothing of the source's any more, and none delivered to the source after the copy.
   */
  deletesInherited(device: DeviceId, before: LedgerTime): readonly DeliveredEntry[] {
    const copied = this.#clonedFrom.get(device);
    if (copied === undefined || copied.at >= before) return [];
    const ended = this.#inheritedDeletesEnded.get(device);
    if (ended !== undefined && ended <= before) return [];
    return this.#log.delivered.filter(
      (e) => e.device === copied.source && e.kind === "delete" && e.at < copied.at,
    );
  }

  /**
   * Whether `clone` is a `device-clone` copy of `source` made after `at`: the same device identity
   * (SP-122), so what the source had by then the clone holds too, and an acknowledgement either
   * half receives is the identity's.
   */
  cloneHolds(clone: DeviceId, source: DeviceId, at: LedgerTime): boolean {
    const copied = this.#clonedFrom.get(clone);
    return copied !== undefined && copied.source === source && copied.at > at;
  }

  /**
   * A cloned vault's file is no new work of the user when the cloned store's binding at its path
   * holds those bytes, or a revision in the line of that binding's file has them: the source device
   * had synced them, and the clone holds the same synced state (2026-11-22, seed 676).
   */
  #clonedStoreHolds(seed: {
    readonly device: DeviceId;
    readonly path: VaultPath;
    readonly contentHash: ContentHash;
  }): boolean {
    const binding = this.#clonedBindings.get(seed.device)?.find((b) => b.path === seed.path);
    if (binding === undefined) return false;
    if (binding.baseHash === seed.contentHash) return true;
    return this.lineOf(binding.file).some((revision) => revision.contentHash === seed.contentHash);
  }

  /**
   * The file the cloned store binds at a seeded path, when it holds those bytes: the clone's vault
   * file is that file, even when the server has since moved or deleted it (seed 826).
   */
  #clonedFileHolding(seed: {
    readonly device: DeviceId;
    readonly path: VaultPath;
    readonly contentHash: ContentHash;
  }): FileId | null {
    if (!this.#clonedStoreHolds(seed)) return null;
    return this.#clonedBindings.get(seed.device)?.find((b) => b.path === seed.path)?.file ?? null;
  }

  /**
   * Checker audit E, finding 1: the content the store `device-clone` copied onto `device` binds
   * to this file at this path, as the harness read it from the copied store when it made the copy.
   * Null when the copied store binds no such file there.
   */
  clonedBindingBase(device: DeviceId, file: FileId, path: VaultPath): ContentHash | null {
    const binding = this.#clonedBindings
      .get(device)
      ?.find((b) => b.file === file && b.path === path);
    return binding?.baseHash ?? null;
  }

  /** The harness issued an owner decision. Nothing else counts as one (G7). */
  recordOwnerAction(action: Input<OwnerActionRecord>): OwnerActionRecord {
    return this.#add(this.#log.ownerActions, action);
  }

  /** The harness issued a web, API or disk-watcher change. */
  recordServerOriginChange(
    change: Omit<Input<ServerOriginChangeRecord>, "file">,
  ): ServerOriginChangeRecord {
    const file = this.liveRevisionAt(change.path)?.file ?? null;
    return this.#add(this.#log.serverOriginChanges, { ...change, file });
  }

  /** The retention floor the harness set. */
  recordRetentionFloor(floor: Seq): void {
    this.#add(this.#log.retentionFloors, { floor });
  }

  /** Content pinned from retention. Only windows the harness ran can bring a pin to its end. */
  recordPin(contentHash: ContentHash): void {
    this.#add(this.#log.pins, { contentHash, window: this.#log.retentionWindows.length });
  }

  /** The harness ran one retention maintenance pass, ending one retention window. */
  recordRetentionWindow(): void {
    this.#add(this.#log.retentionWindows, {});
  }

  #pinned(contentHash: ContentHash): boolean {
    const windows = this.#log.retentionWindows.length;
    return this.#log.pins.some(
      (pin) => pin.contentHash === contentHash && windows <= pin.window + 1,
    );
  }

  recordRemoveLocalCopyChoice(choice: Input<RemoveLocalCopyChoice>): RemoveLocalCopyChoice {
    return this.#add(this.#log.removeChoices, choice);
  }

  /** The device's durable state names these missing files as chosen to be downloaded again. */
  noteDownloadsTaken(device: DeviceId, files: readonly FileId[]): void {
    const open = this.#downloadsTaken.filter((t) => t.device === device && t.until === null);
    for (const taken of open) {
      if (!files.includes(taken.file)) taken.until = this.stamp();
    }
    for (const file of files) {
      if (open.some((t) => t.file === file)) continue;
      this.#downloadsTaken.push({ device, file, from: this.stamp(), until: null });
    }
  }

  /**
   * The choice was lost: the device crashed after it, and at no point between had the device's durable
   * state taken it. It is a click the device had no time to act on (the item stands, and the user is
   * still offered the choice); one it took, and any choice no crash followed, is owed.
   */
  #downloadLost(choice: DownloadAgainChoice): boolean {
    const crash = this.#log.crashes.find((c) => c.device === choice.device && c.at > choice.at);
    if (crash === undefined) return false;
    return !this.#downloadTaken(choice, crash.at);
  }

  /** Whether the device's durable state named the file as chosen at some time since the choice. */
  #downloadTaken(choice: DownloadAgainChoice, before: LedgerTime): boolean {
    return this.#downloadsTaken.some(
      (t) =>
        t.device === choice.device &&
        t.file === choice.file &&
        t.from < before &&
        (t.until === null || t.until > choice.at),
    );
  }

  /**
   * Decision H: a file the server moved into a folder this device's rule excludes is not written there,
   * so the choice waits while a standing rule covers the server's path of the file, and asks for nothing
   * when one did at the choice and the device did not take it. Only a file whose line an earlier revision
   * had at a path the rule does not cover: of any other, the missing item is at a path the rule covers
   * itself, and the choice is owed as before.
   */
  #downloadRuledOut(choice: DownloadAgainChoice): boolean {
    const ruled = (at: LedgerTime): boolean => {
      const line = this.lineOf(choice.file).filter((r) => r.commitAt < at);
      const last = line.at(-1);
      return (
        last !== undefined &&
        this.#log.causes.some(
          (cause) =>
            cause.kind === "selective-sync" &&
            cause.device === choice.device &&
            pathRuleCovers(cause.pathRule, last.path) &&
            line.some((r) => !pathRuleCovers(cause.pathRule, r.path)) &&
            cause.at < at &&
            (this.#ended.get(cause.at) ?? Number.POSITIVE_INFINITY) >= at,
        )
      );
    };
    if (ruled(Number.POSITIVE_INFINITY)) return true;
    return ruled(choice.at) && !this.#downloadTaken(choice, Number.POSITIVE_INFINITY);
  }

  /**
   * FR-045 (user-choices seed 411): the server has the file at a path a standing rule of the device
   * covers, and another logical file's local file stands there, the user's own: the device never writes
   * over it and never records it, so the choice waits while it stands there.
   */
  #downloadBehindOther(choice: DownloadAgainChoice): boolean {
    const last = this.lineOf(choice.file).at(-1);
    const own = this.identity.linkOf(choice.file);
    if (last === undefined || last.state !== "live" || own === null) return false;
    const there = this.identity.occupant(choice.device, last.path);
    if (there === null) return false;
    if (this.identity.canonical(there.logical) === this.identity.canonical(own)) return false;
    return this.#log.causes.some(
      (cause) =>
        cause.kind === "selective-sync" &&
        cause.device === choice.device &&
        pathRuleCovers(cause.pathRule, last.path) &&
        !this.#ended.has(cause.at),
    );
  }

  /**
   * FR-044 with rule 2a (user-choices seeds 80, 1469): the server has the file at a path where the local
   * file of another file stands, and the server's refusal of this device's own operation on that other
   * file at exactly that path is in force: the device writes nothing over it, so the choice waits while
   * it stands there.
   */
  #downloadBehindRefused(choice: DownloadAgainChoice): boolean {
    const { identity } = this;
    const last = this.lineOf(choice.file).at(-1);
    if (last === undefined || last.state !== "live") return false;
    const there = identity.occupant(choice.device, last.path);
    if (there === null) return false;
    return this.#log.causes.some((cause) => {
      if (cause.kind !== "path-outcome" || cause.device !== choice.device) return false;
      if (cause.path !== last.path || cause.file === null || cause.file === choice.file)
        return false;
      const refused = identity.linkOf(cause.file);
      return (
        refused !== null &&
        identity.canonical(refused) === identity.canonical(there.logical) &&
        this.causeInForce(cause)
      );
    });
  }

  recordDownloadAgainChoice(choice: Input<DownloadAgainChoice>): void {
    this.#add(this.#log.downloadChoices, choice);
  }

  recordServerOriginDelete(action: Input<ServerOriginDelete>): ServerOriginDelete {
    return this.#add(this.#log.serverOriginDeletes, action);
  }

  recordOwnerAccept(action: Input<OwnerAccept>): OwnerAccept {
    return this.#add(this.#log.ownerAccepts, action);
  }

  /** A hold ends only by an owner decision the harness issued (G7). */
  recordHoldResolved(holdId: HoldId): void {
    const issued = this.#log.ownerActions.some(
      (a) => a.target === holdId && (a.action === "accept-hold" || a.action === "restore-hold"),
    );
    if (issued) {
      this.#add(this.#log.holdResolutions, { holdId });
      return;
    }
    this.identity.report({
      invariant: "INV-2",
      clause: "G7:unissued-owner-action",
      message: `hold ${holdId} was resolved, but the harness issued no owner decision for it`,
    });
  }

  // The wire

  recordOperationSent(
    operation: Omit<
      Input<SentOperation>,
      "deviceVersionHash" | "members" | "provenance" | "fromQueuedOperation"
    > &
      Partial<Pick<SentOperation, "deviceVersionHash" | "members" | "fromQueuedOperation">>,
  ): SentOperation {
    const earlier = this.#sentById.get(operation.operationId);
    if (earlier !== undefined) return earlier;
    const draft: SentOperation = {
      deviceVersionHash: null,
      members: [],
      fromQueuedOperation: false,
      ...operation,
      provenance: null,
      at: this.stamp(),
    };
    const record = Object.freeze({ ...draft, provenance: this.identity.operationSent(draft) });
    this.#log.sent.push(record);
    this.#sentById.set(record.operationId, record);
    return record;
  }

  recordAcknowledgement(ack: Omit<Input<Acknowledgement>, "binding">): Acknowledgement {
    const binding = this.#bindingOf(ack);
    const record = this.#add(this.#log.acknowledgements, { ...ack, binding });
    this.identity.acknowledgementObserved(record);
    return record;
  }

  /** Judged from the ledger's own line of revisions, at the moment the result arrived (R3-C1). */
  #bindingOf(ack: Omit<Input<Acknowledgement>, "binding">): AcknowledgementBinding | null {
    const named = this.#revisions.get(ack.revision);
    if (named === undefined) return null;
    const line = this.#lines.get(named.file) ?? [];
    if (!line.includes(named)) return null;
    if (named.operationId === ack.operationId) return "this-operation";
    if (line[line.length - 1] === named) return "current-revision";
    const sent = this.#sentById.get(ack.operationId);
    const fromHistory =
      ack.outcome === "matched-history" &&
      sent?.kind === "reconcile-offer" &&
      !sent.fromQueuedOperation;
    return fromHistory ? "matched-history" : null;
  }

  /** A response really told this device the state of a file. */
  recordDelivery(delivery: {
    readonly device: DeviceId;
    readonly file: FileId;
    readonly revision: RevisionId;
    readonly path: VaultPath;
    /** Set when a download answer named this revision as the file's current one. */
    readonly current?: true;
  }): void {
    const named = delivery.current === true ? this.revision(delivery.revision) : null;
    if (named !== null && named.file === delivery.file && named.state === "deleted") {
      const { device, file, revision } = delivery;
      this.#deletesAnswered.push({ device, file, revision, path: named.path, at: this.stamp() });
    }
    this.identity.delivered(
      delivery.device,
      delivery.file,
      delivery.revision,
      delivery.path,
      this.stamp(),
    );
  }

  /** Each committed delete a download answer named to a device as a file's current revision. */
  readonly #deletesAnswered: {
    readonly at: LedgerTime;
    readonly device: DeviceId;
    readonly file: FileId;
    readonly revision: RevisionId;
    readonly path: VaultPath;
  }[] = [];

  /**
   * INV-3 (seeds 3520, 5398): the committed deletes this device was told of by an answer to a download
   * of a file's current content, before the page that holds their entry. The wire contract answers
   * such a download with the deleted revision, and the device applies the delete. Only those no later
   * entry of the file that is no delete reached the device after, before `before`.
   */
  deletesAnswered(
    device: DeviceId,
    before: LedgerTime,
  ): readonly {
    readonly at: LedgerTime;
    readonly file: FileId;
    readonly revision: RevisionId;
    readonly path: VaultPath;
  }[] {
    return this.#deletesAnswered.filter(
      (answer) =>
        answer.device === device &&
        answer.at < before &&
        !this.#log.delivered.some(
          (e) =>
            e.device === device &&
            e.file === answer.file &&
            e.kind !== "delete" &&
            e.at > answer.at &&
            e.at < before,
        ),
    );
  }

  /**
   * Records a decision observed for an operation. The causes INV-1 accepts from an outcome are
   * derived here, so an exemption can only come from a decision that was actually made.
   */
  recordServerDecision(decision: Omit<ServerDecision, "at" | "generation">): ServerDecision {
    const record = this.#add(this.#log.decisions, {
      ...decision,
      generation: this.#generation,
    });
    if (record.device !== null) this.#deriveCause(record, record.device);
    return record;
  }

  #deriveCause(decision: ServerDecision, device: DeviceId): void {
    const { operationId, path, file, contentHash, outcome, epoch, holdId } = decision;
    if (outcome === "path-collision" || outcome === "path-rejected") {
      // What the wire carried decides this, because the record's own kind is the machine's word.
      const sent = this.#sentById.get(operationId);
      const kind = sent?.kind ?? decision.kind;
      if (!PATH_OUTCOME_KINDS[outcome].includes(kind)) return;
      // The server's record of a refused move names neither the file nor its target, so the files
      // the refusal leaves where the user put them are read from the wire too: a move's file at its
      // target, or each member of a folder move at its own target (FR-033, FR-044).
      const refused =
        sent?.kind === "folder-move"
          ? sent.members.map((member) => ({ file: member.file, path: member.toPath }))
          : [{ file: file ?? sent?.file ?? null, path: path ?? sent?.path ?? null }];
      for (const named of refused) {
        this.#addCause<OutcomeCause>({
          kind: "path-outcome",
          device,
          operationId,
          path: named.path,
          file: named.file,
          contentHash,
        });
      }
    } else if (outcome === "not-representable") {
      this.#addCause<OutcomeCause>({
        kind: "not-representable",
        device,
        operationId,
        path,
        file,
        contentHash,
      });
    } else if (outcome === "held-local" && path !== null && contentHash !== null) {
      this.#addCause<HeldLocalCause>({
        kind: "held-local",
        device,
        operationId,
        path,
        file,
        contentHash,
        epoch,
      });
    } else if (outcome === "delete-held" && file !== null && holdId !== null) {
      this.#addCause<DeleteHeldCause>({
        kind: "delete-held",
        device,
        operationId,
        path,
        file,
        holdId,
      });
    }
  }

  #addCause<T extends ExemptionCause>(cause: Omit<T, "at">): T {
    return this.#add(this.#log.causes as unknown as T[], cause as Input<T>);
  }

  recordRejection(rejection: Input<RejectionRecord>): RejectionRecord {
    return this.#add(this.#log.rejections, rejection);
  }

  // The store

  recordCommit(commit: {
    readonly epoch: EpochId;
    readonly seq: Seq;
    readonly check: HistoryCheck;
    readonly kind: JournalEntryKind;
    readonly operationId: OperationId;
    readonly revisions: readonly CommittedRevisionInput[];
    readonly plainChangePaths: readonly VaultPath[];
  }): CommitRecord {
    const at = this.stamp();
    this.#judgeSequence(commit.seq, commit.operationId, at);
    const revisions = commit.revisions.map((revision) => {
      const line = this.#lines.get(revision.file) ?? [];
      const committed: CommittedRevision = Object.freeze({
        ...revision,
        commitAt: at,
        epoch: commit.epoch,
        seq: commit.seq,
        entryKind: commit.kind,
        operationId: commit.operationId,
        lineBefore: Object.freeze([...line]),
      });
      this.#setLine(revision.file, [...line, committed]);
      this.#revisions.set(committed.revisionId, committed);
      return committed;
    });
    const record: CommitRecord = Object.freeze({
      ...commit,
      at,
      generation: this.#generation,
      revisions: Object.freeze(revisions),
      plainChangePaths: Object.freeze([...commit.plainChangePaths]),
    });
    this.#log.commits.push(record);
    this.identity.commitObserved(record);
    this.#followMovedThenDeleted();
    this.#judgeDuplicateUploads(record);
    return record;
  }

  /** G5: one version of one local file is uploaded as a new file once (`duplicateUpload`). */
  #judgeDuplicateUploads(commit: CommitRecord): void {
    for (const revision of commit.revisions) {
      const held = duplicateUpload(
        {
          log: this.#log,
          sentOperation: (operationId) => this.sentOperation(operationId),
          revision: (revisionId) => this.revision(revisionId),
          lineOf: (file) => this.lineOf(file),
          stoodThrough: (device, path, since, until) =>
            this.identity.stoodThrough(device, path, since, until),
          excludedBetween: (device, path, since, until) =>
            this.#log.causes.some(
              (cause) =>
                cause.kind === "selective-sync" &&
                cause.device === device &&
                pathRuleCovers(cause.pathRule, path) &&
                cause.at < until &&
                (this.#ended.get(cause.at) ?? until) > since,
            ),
          savedAt: (version) => this.identity.version(version)?.at ?? null,
          validAcknowledgement: isValidAcknowledgement,
        },
        commit,
        revision,
      );
      if (held === null) continue;
      this.identity.report({
        invariant: "INV-2",
        clause: "G5:duplicate-upload",
        message: `operation ${commit.operationId} made new file ${revision.file} of a local file at ${held.path} whose same version this device was told is on live file ${held.file}`,
      });
    }
  }

  /**
   * A sequence may rise by one, plus at most the largest restart gap for each server start since the
   * last sequence the ledger could explain. A seed is the harness's own starting point. An
   * unexplained jump is reported and never becomes the head the exhaustion proof starts from (G8).
   */
  #judgeSequence(seq: Seq, operationId: OperationId, at: LedgerTime): void {
    if (this.identity.isSeedOperation(operationId)) {
      if (seq >= this.#legalHead) {
        this.#legalHead = seq;
        this.#legalHeadAt = at;
        this.#carriedStarts = 0;
      }
      return;
    }
    const starts =
      this.#log.serverStarts.filter((start) => start.at > this.#legalHeadAt).length +
      this.#carriedStarts;
    const limit = this.#legalHead + 1n + BigInt(starts) * MAXIMUM_RESTART_GAP;
    if (seq > limit) {
      this.identity.report({
        invariant: "INV-6",
        clause: "G8:sequence-jump",
        message: `sequence ${seq} was assigned, but the highest the ledger can explain is ${limit}`,
      });
      return;
    }
    if (seq >= this.#legalHead) {
      this.#legalHead = seq;
      this.#legalHeadAt = at;
      this.#carriedStarts = 0;
    }
  }

  /** Records a rollback at the moment it happens, with who still holds each removed hash. */
  recordRollback(rollback: Input<RollbackRecord>): RollbackRecord {
    const removed = new Set(rollback.removedRevisions);
    let head = 0n;
    for (const [file, line] of this.#lines) {
      const kept = line.filter((revision) => !removed.has(revision.revisionId));
      this.#setLine(file, kept);
      for (const revision of kept) if (revision.seq > head) head = revision.seq;
    }
    this.#carriedStarts = this.#startsCarriedBy(head);
    this.#restoredHeads.push({ head, at: this.#clock, carried: this.#carriedStarts });
    this.#legalHead = head;
    this.#legalHeadAt = this.#clock;
    this.#generation += 1;
    return this.#add(this.#log.rollbacks, rollback);
  }

  /**
   * The server starts whose restart gaps a copy of the store at `head` already holds: those after
   * the head last became `head`, by its commit or by an earlier rollback to it, and before the next
   * commit. The copy is the store as it stood while `head` was the head, so its next sequence
   * includes each such start's gap (data-model N5), and a restored server's next start adds one
   * more (seeds 647 and 427, G8). A copy an earlier rollback put back at `head` already held the
   * starts that rollback carried, and a later copy of it at the same head holds them too (seeds
   * 2007, 2867, 2747). Starts in the history the rollback removed, after that next commit, are not
   * carried.
   */
  #startsCarriedBy(head: bigint): number {
    let headAt: LedgerTime | null = null;
    for (const line of this.#lines.values()) {
      for (const revision of line) {
        if (revision.seq === head && (headAt === null || revision.commitAt > headAt)) {
          headAt = revision.commitAt;
        }
      }
    }
    let from = headAt ?? this.#log.serverStarts[0]?.at ?? 0;
    let carried = 0;
    for (const restored of this.#restoredHeads) {
      if (restored.head === head && restored.at > from) ({ at: from, carried } = restored);
    }
    const next = this.#log.commits.find((commit) => commit.at > from)?.at ?? null;
    const since = this.#log.serverStarts.filter(
      (start) => start.at > from && (next === null || start.at < next),
    );
    return carried + since.length;
  }

  // Device lifecycle

  recordEntryDelivered(entry: Input<DeliveredEntry>): void {
    this.#add(this.#log.delivered, entry);
  }

  recordEntryApplied(entry: Input<AppliedEntry>): void {
    this.#add(this.#log.applied, entry);
  }

  /**
   * A crash discards every version whose recording had not committed. A recording made in a store
   * that `device-state-loss` has since destroyed is gone with that store (decision R, 2026-11-23,
   * seeds 826, 986), so only a recording since the last such loss keeps a version.
   */
  recordDeviceCrash(crash: { readonly device: DeviceId }): void {
    const discardedVersions = this.versions(crash.device)
      .filter((save) => !this.#recordedSince(save))
      .map((save) => save.version);
    this.#add(this.#log.crashes, { device: crash.device, discardedVersions });
  }

  #recordedSince(save: UserSave): boolean {
    const root = this.identity.dutyRoot(save.version);
    const destroyed = this.#log.storesDestroyed.findLast((event) => event.device === save.device);
    const since = Math.max(save.at, destroyed?.at ?? 0);
    return this.#log.editsRecorded.some(
      (edit) =>
        edit.device === save.device &&
        edit.at > since &&
        edit.version !== null &&
        this.identity.dutyRoot(edit.version.version) === root,
    );
  }

  recordDeviceRestart(device: DeviceId): void {
    this.#add(this.#log.restarts, { device });
  }

  /**
   * A queue item reached the device's durable store. It holds the version the device had read for
   * this target, which the item's own fields cannot change (G4).
   */
  recordEditRecorded(edit: {
    readonly device: DeviceId;
    readonly operationId: OperationId;
    readonly contentHash: ContentHash;
    readonly target: {
      readonly file?: FileId | null;
      readonly path?: VaultPath | null;
      readonly queued?: OperationId | null;
    };
  }): void {
    const version =
      this.identity.provenanceFor(edit.device, edit.contentHash, edit.target) ??
      this.#judgeOccupiedDeleteCheck(edit.device, edit.contentHash, edit.target) ??
      this.#judgeFoundAfterInterruptedDelete(edit.device, edit.contentHash, edit.target) ??
      this.#judgeFoundAfterLostMove(edit.device, edit.contentHash, edit.target) ??
      this.#judgeArrivedDuringScan(edit.device, edit.contentHash, edit.target) ??
      this.#judgeMovedOutOnto(edit.device, edit.contentHash, edit.target);
    this.identity.queued(edit.device, edit.operationId, version);
    const create = edit.target.queued ?? null;
    if (create !== null) {
      const key = `${edit.device}/${create}`;
      this.#queuedOver.set(key, [...(this.#queuedOver.get(key) ?? []), edit.contentHash]);
    }
    this.#add(this.#log.editsRecorded, {
      device: edit.device,
      operationId: edit.operationId,
      contentHash: edit.contentHash,
      version,
      createdAt:
        (edit.target.file ?? null) === null && (edit.target.queued ?? null) === null
          ? (edit.target.path ?? null)
          : null,
    });
  }

  recordReconcileStarted(device: DeviceId): void {
    this.#add(this.#log.reconcileStarts, { device });
  }

  recordReconcileFinished(device: DeviceId): void {
    this.#add(this.#log.reconcileFinishes, { device });
  }

  /**
   * An open reconcile began again from its first step (decision R, 2026-11-23): the device dropped
   * the offers it had sent and not yet had answered, which no queue item records.
   */
  recordReconcileRestarted(device: DeviceId): void {
    this.#add(this.#log.reconcileRestarts, { device });
  }

  recordStoreDestroyed(event: Input<StoreDestroyed>): StoreDestroyed {
    const recorded = this.#add(this.#log.storesDestroyed, event);
    this.#absentCreates.delete(event.device);
    this.#absentCreateMissing.delete(event.device);
    this.#missingItems.delete(event.device);
    this.#inheritedMoves.delete(event.device);
    this.identity.storeDestroyed(event.device, recorded.at);
    // The judgement of a delete reads this after the fact, so it is ended, not removed.
    this.#inheritedDeletesEnded.set(event.device, recorded.at);
    this.#noteOccupantsAtDestruction(recorded);
    return recorded;
  }

  /** For each store destruction, the logical file the ledger had at each local file's path then. */
  readonly #occupantsAtDestruction = new Map<StoreDestroyed, Map<VaultPath, LogicalFileId>>();

  #noteOccupantsAtDestruction(event: StoreDestroyed): void {
    const occupants = new Map<VaultPath, LogicalFileId>();
    for (const file of event.localFiles) {
      const there = this.identity.occupant(event.device, file.path);
      if (there !== null) occupants.set(file.path, there.logical);
    }
    this.#occupantsAtDestruction.set(event, occupants);
  }

  /**
   * The logical file the ledger had at this path on the device when its store was destroyed, or
   * null when there was none or the path held no local file then.
   */
  occupantWhenDestroyed(event: StoreDestroyed, path: VaultPath): LogicalFileId | null {
    const logical = this.#occupantsAtDestruction.get(event)?.get(path);
    return logical === undefined ? null : this.identity.canonical(logical);
  }

  /** A read at the double returned these bytes, and the ledger names which version they are. */
  recordVaultRead(read: Omit<Input<VaultRead>, "version">): VaultRead {
    const version = this.identity.readProvenance(read.device, read.path, read.contentHash);
    return this.#add(this.#log.vaultReads, { ...read, version });
  }

  /** Staged bytes inherit the provenance of every read that had returned them. */
  recordContentStaged(staged: Omit<Input<ContentStaged>, "versions">): void {
    const versions = this.readsOf(staged.device, staged.contentHash)
      .map((read) => read.version)
      .filter((version) => version !== null);
    this.#add(this.#log.contentStaged, { ...staged, versions });
  }

  recordLocalMove(move: Input<LocalMove>): void {
    const stamped = this.#add(this.#log.localMoves, move);
    const origin = stamped.originalPath ?? stamped.fromPath;
    const left = this.identity.coverBefore(stamped.device, stamped.fromPath);
    const covers = this.identity.coverBefore(stamped.device, stamped.toPath);
    const ref = this.identity.moved(
      stamped.device,
      stamped.fromPath,
      stamped.toPath,
      stamped.at,
      origin,
    );
    const taken = ref === null ? null : { ...ref, at: stamped.at };
    this.identity.machineTook(stamped.device, stamped.fromPath, left, taken);
    this.identity.machinePlaced(stamped.device, stamped.toPath, covers);
    this.#noteMovedUnderRule(stamped.device, stamped.fromPath, stamped.toPath);
  }

  /**
   * Owner decision H (2026-11-22; seed 81): the version each device's own move took into a folder
   * its selective-sync rule excludes, by path. The move is how the device applies a pulled move of
   * a held file there: the local file is moved, its syncing ends and the local copy stays.
   */
  readonly #movedUnderRule = new Map<string, VersionId>();

  #ruleCovers(device: DeviceId, path: VaultPath): boolean {
    return this.#log.causes.some(
      (cause) =>
        cause.kind === "selective-sync" &&
        cause.device === device &&
        pathRuleCovers(cause.pathRule, path) &&
        this.causeInForce(cause),
    );
  }

  #noteMovedUnderRule(device: DeviceId, from: VaultPath, to: VaultPath): void {
    this.#movedUnderRule.delete(`${device} ${from}`);
    const moved = this.identity.occupant(device, to);
    // Only a move the server's journal shows and a response delivered to this device: a pulled move.
    const pulled = moved !== null && this.identity.pathOf(moved.logical, device) === to;
    // FR-042 (user-choices seed 750): with content of the file still queued the device keeps it bound, then
    // and once that content is acknowledged, so the file there stays the server's.
    const taken =
      pulled &&
      !this.#ruleCovers(device, from) &&
      this.#ruleCovers(device, to) &&
      !this.#contentStillQueued(device, moved);
    if (taken) this.#movedUnderRule.set(`${device} ${to}`, moved.version);
    else this.#movedUnderRule.delete(`${device} ${to}`);
  }

  /**
   * The device durably queued content of this version's logical file, no cold-start reconcile of it
   * began since, and neither that item nor a later one of the file has been acknowledged.
   */
  #contentStillQueued(device: DeviceId, held: VersionRef): boolean {
    const target = this.identity.canonical(held.logical);
    const now = this.stamp();
    // FR-030 (seed 2338): what is queued of a conflict copy this device adopted is the copy's, unless
    // `held` is that copy's own local file.
    const adopted = (file: FileId, version: VersionId): boolean =>
      this.identity.adoptedVersionOf(device, file, version, now);
    const copies = [...this.identity.familyOf(held.logical)].filter(
      (file) => !adopted(file, held.version),
    );
    const items = this.#log.editsRecorded.filter(({ device: by, version }) => {
      if (by !== device || version === null) return false;
      if (this.identity.canonical(version.logical) !== target) return false;
      return !copies.some((file) => adopted(file, version.version));
    });
    const last = items.at(-1);
    if (last === undefined || this.acknowledgedBefore(device, last.operationId, now)) return false;
    return !this.#log.reconcileStarts.some((e) => e.device === device && e.at > last.at);
  }

  /**
   * Owner decisions H and I (seed 81): a held file the device's own move took into a folder its
   * rule excludes has left the synced set under that rule. It stays the server file's until the
   * user saves it there while the rule stands: from that save on it is a local file of the user's
   * own, a new logical file in the server file's family, as for a file the user moved out of the
   * synced set (`leftSyncedSet`, FR-045). When the folder is included again the device sends it as
   * a create, never as an edit of the server file, which it fetches (decision I).
   *
   * Only when the file at the path is still the version the device's move brought there, and a
   * rule of the device covering the path is in force at the save. A save made before the move, a
   * save after the rule ended, or a file that reached the folder any other way starts nothing.
   * Nothing is started either while the device holds queued content of the file (FR-042, decision
   * H): it keeps the file bound where its move took it until that is decided, so the file there is
   * still the server file's (seed 1109).
   */
  #startsLocalFileUnderRule(device: DeviceId, path: VaultPath): void {
    const key = `${device} ${path}`;
    const taken = this.#movedUnderRule.get(key);
    if (taken === undefined) return;
    this.#movedUnderRule.delete(key);
    const held = this.identity.occupant(device, path);
    if (held === null || held.version !== taken || !this.#ruleCovers(device, path)) return;
    if (this.#contentStillQueued(device, held)) return;
    if (this.#takenBackOut(device, held.logical)) return;
    this.identity.leftSyncedSet(device, held.logical, this.stamp());
  }

  /**
   * Decision H (user-choices seed 498): the last entry of the file this device durably took in (INV-6's
   * record) has it live at a path no rule of the device covers. The device has bound its own copy again,
   * to move it there, and reports it while another file keeps the path: a save in it is that file's.
   */
  #takenBackOut(device: DeviceId, logical: LogicalFileId): boolean {
    const file = this.identity.fileOf(logical);
    if (file === null) return false;
    const last = this.lineOf(file).findLast(
      (r) => this.entryTakenInAt(device, r.seq, Number.POSITIVE_INFINITY) !== null,
    );
    return last?.state === "live" && !this.#ruleCovers(device, last.path);
  }

  /** A machine wrote these bytes to a path in the vault double. */
  recordLocalWrite(write: {
    readonly device: DeviceId;
    readonly path: VaultPath;
    readonly contentHash: ContentHash;
  }): VersionRef {
    const covers = this.identity.coverBefore(write.device, write.path);
    const at = this.stamp();
    const ref = this.identity.locallyWritten(write.device, write.path, write.contentHash, at);
    this.identity.machinePlaced(write.device, write.path, covers);
    this.#localWrites.push({ ...write, at, logical: ref.logical });
    return ref;
  }

  /** Each write a machine made in a vault double, with the logical file the ledger gave it. */
  readonly #localWrites: {
    readonly at: LedgerTime;
    readonly device: DeviceId;
    readonly path: VaultPath;
    readonly contentHash: ContentHash;
    readonly logical: LogicalFileId;
  }[] = [];

  /**
   * Each download answer handed to a device: the revision the request named on the wire, or the one
   * the answer named for a file's current content; null for a request that named only a hash.
   */
  readonly #downloads: {
    readonly at: LedgerTime;
    readonly device: DeviceId;
    readonly revision: RevisionId | null;
    readonly contentHash: ContentHash;
  }[] = [];

  recordDownload(download: {
    readonly device: DeviceId;
    readonly revision: RevisionId | null;
    readonly contentHash: ContentHash;
  }): void {
    this.#downloads.push({ ...download, at: this.stamp() });
  }

  /**
   * INV-3 (seed 2488): two server files can have the same bytes at the same path, one after the
   * other, so the ledger may give a write of one of them to the other. The wire tells which file the
   * write was for. Whether the local file a machine took away was written for `file`: the device's
   * last write at that path, with nothing of the user's put there since, came after a download
   * answer for a revision of `file` with those bytes at that path, and before the removal the device
   * had been answered no download of those bytes for any other file or by hash alone.
   */
  writtenForFile(
    device: DeviceId,
    removal: {
      readonly at: LedgerTime;
      readonly path: VaultPath;
      readonly contentHash: ContentHash;
      readonly logical: LogicalFileId | null;
    },
    file: FileId,
  ): boolean {
    const { logical } = removal;
    if (logical === null || this.identity.fileOf(logical) === null) return false;
    const write = this.#localWrites.findLast(
      (w) => w.device === device && w.path === removal.path && w.at < removal.at,
    );
    if (write === undefined || write.contentHash !== removal.contentHash) return false;
    if (this.identity.canonical(write.logical) !== this.identity.canonical(logical)) return false;
    const since = (e: { readonly device: DeviceId; readonly at: LedgerTime }): boolean =>
      e.device === device && e.at > write.at && e.at < removal.at;
    if (this.#log.saves.some((s) => since(s) && s.path === removal.path)) return false;
    if (this.#log.moves.some((m) => since(m) && m.toPath === removal.path)) return false;
    const answers = this.#downloads.filter(
      (d) => d.device === device && d.at < removal.at && d.contentHash === removal.contentHash,
    );
    const ofFile = (revision: RevisionId | null): boolean =>
      revision !== null && this.revision(revision)?.file === file;
    return (
      answers.every((d) => ofFile(d.revision)) &&
      answers.some(
        (d) =>
          d.at < write.at &&
          d.revision !== null &&
          this.revision(d.revision)?.path === removal.path,
      )
    );
  }

  /**
   * INV-3, FR-067 (SP-128; seed 986, device D): a cold-start reconcile binds a local file whose bytes
   * are the manifest's at the same path to that server file, with no transfer, whichever server
   * file it was of before. The user's file had been deleted on the server and the same bytes
   * offered again there by another device as a new file; D bound its own copy to the new file, and
   * removed it when that file's delete arrived. Whether the local file taken away was bound so to
   * `file`: in the last reconcile the device finished before the removal, a hash check at exactly
   * that path found the removed bytes, the file's head through that reconcile was a live revision of
   * those bytes at that path, committed before the check, and nothing was put at the path since the
   * reconcile began: no user save, no user move onto it, no write of the device's.
   */
  boundByHashFor(
    device: DeviceId,
    removal: {
      readonly at: LedgerTime;
      readonly path: VaultPath;
      readonly contentHash: ContentHash;
    },
    file: FileId,
  ): boolean {
    const window = this.reconcileBefore(device, removal.at);
    if (window === null) return false;
    const { path, contentHash } = removal;
    const check = (this.#hashChecks.get(`${device} ${path}`) ?? []).find(
      (c) => c.at > window.start && c.at < window.finish && c.contentHash === contentHash,
    );
    if (check === undefined) return false;
    const live = this.lineOf(file).some(
      (r, index, line) =>
        r.state === "live" &&
        r.path === path &&
        r.contentHash === contentHash &&
        r.commitAt < check.at &&
        (line[index + 1]?.commitAt ?? Number.POSITIVE_INFINITY) > window.start,
    );
    if (!live) return false;
    const since = (e: { readonly device: DeviceId | null; readonly at: LedgerTime }): boolean =>
      e.device === device && e.at > window.start && e.at < removal.at;
    return (
      !this.#log.saves.some((s) => since(s) && s.path === path) &&
      !this.#log.moves.some((m) => since(m) && m.toPath === path) &&
      !this.#localWrites.some((w) => since(w) && w.path === path)
    );
  }

  /**
   * `boundByHashFor` for a local file that left `path` by a user action (seed 4956), maybe while the
   * reconcile that had bound it was still open: the last reconcile begun before it left, which the
   * device has finished since or before, had checked it there before it left.
   */
  boundByHashBeforeLeaving(
    device: DeviceId,
    left: { readonly at: LedgerTime; readonly path: VaultPath; readonly contentHash: ContentHash },
    file: FileId,
  ): boolean {
    const { path, contentHash } = left;
    const start = this.lastReconcileStart(device, left.at);
    if (start === null) return false;
    if (!this.#log.reconcileFinishes.some((f) => f.device === device && f.at > start)) return false;
    const check = (this.#hashChecks.get(`${device} ${path}`) ?? []).find(
      (c) => c.at > start && c.at < left.at && c.contentHash === contentHash,
    );
    if (check === undefined) return false;
    const head = this.lineOf(file).findLast((r) => r.commitAt < check.at);
    if (head === undefined || head.state !== "live" || head.path !== path) return false;
    if (head.contentHash !== contentHash) return false;
    const since = (e: { readonly device: DeviceId | null; readonly at: LedgerTime }): boolean =>
      e.device === device && e.at > start && e.at < left.at;
    return (
      !this.#log.saves.some((s) => since(s) && s.path === path) &&
      !this.#log.moves.some((m) => since(m) && m.toPath === path) &&
      !this.#localWrites.some((w) => since(w) && w.path === path)
    );
  }

  /** A machine took a file out of the vault double. */
  recordLocalRemoval(device: DeviceId, path: VaultPath): VersionRef | null {
    const left = this.identity.coverBefore(device, path);
    const at = this.stamp();
    const ref = this.identity.removed(device, path, at);
    this.identity.machineTook(device, path, left, ref === null ? null : { ...ref, at });
    if (ref !== null) this.#machineRemovals.push({ at, device, path, logical: ref.logical });
    return ref;
  }

  /** Each local file a machine took out of a vault double: when, where, and whose it was. */
  readonly #machineRemovals: {
    readonly at: LedgerTime;
    readonly device: DeviceId;
    readonly path: VaultPath;
    readonly logical: LogicalFileId;
  }[] = [];

  /** When a transaction that reached a device's durable store last ended a file's binding there. */
  readonly #bindingsEnded = new Map<string, LedgerTime>();

  /**
   * A transaction that reached the device's durable store removed its binding of `file` or made
   * it a tombstone. The harness holds that store, so what reached it before a crash is the
   * harness's own record of what the crash kept.
   */
  noteBindingEnded(device: DeviceId, file: FileId): void {
    this.#bindingsEnded.set(`${device}\u0000${file}`, this.stamp());
  }

  /**
   * Decision AU of 2026-11-26 (FR-119, decision F2 extended; seed 483). The device removed a bound
   * file's local file while applying a pulled delete of its server file and crashed before the
   * commit that ends the binding was durable. While it was down the user saved a new file at that
   * path. After the restart the device still binds the path to the deleted file, finds bytes
   * there and takes them for that file returning, as it does for a file the user deleted and saved
   * again while it was down, so it records them as an edit of the bound file. The new file then
   * continues the bound file, judged now, at the commit of that edit.
   *
   * Only when all hold, each from the harness's own records: the queue item is an edit of a server
   * file whose logical file the ledger cannot trace its bytes to; a machine on this device took
   * that logical file's local file out of the vault double, when the last journal entry of that
   * server file delivered to this device was a delete the true store holds as a delete revision; no
   * transaction that reached the device's durable store since ended that binding, and the store
   * was not destroyed; the user's save started a file at that path after that removal, with
   * nothing else at the path in between, while the device was down: it had crashed after the
   * removal and not restarted (`downSince`); and the first read the device made at that path
   * after the restart that followed returned the bytes this item holds, of that same local file
   * (`GhostIdentity.foldStartedAfterRemoval` asks the rest). The same save after a delete the
   * device durably applied, with the device up (decisions Z, AA, AI), or after the user's own
   * delete stays a new file, and the edit a conflicting link.
   */
  #judgeFoundAfterInterruptedDelete(
    device: DeviceId,
    contentHash: ContentHash,
    target: { readonly file?: FileId | null },
  ): VersionRef | null {
    const { identity } = this;
    const file = target.file ?? null;
    const bound = file === null ? null : identity.linkOf(file);
    if (file === null || bound === null) return null;
    const removal = this.#machineRemovals.findLast(
      (r) => r.device === device && identity.canonical(r.logical) === bound,
    );
    if (removal === undefined || !this.#deleteDeliveredBefore(device, file, removal.at)) {
      return null;
    }
    const ended = this.#bindingsEnded.get(`${device}\u0000${file}`);
    if (ended !== undefined && ended > removal.at) return null;
    if (this.#log.storesDestroyed.some((e) => e.device === device && e.at > removal.at)) {
      return null;
    }
    const started = identity.startedAfterRemoval(device, bound, removal.path, removal.at);
    const moved =
      started === null
        ? identity.movedInAfterRemoval(device, bound, removal.path, removal.at)
        : null;
    const since = started?.at ?? moved?.at;
    if (since === undefined || !this.downSince(device, removal.at, since)) return null;
    const restart = this.#log.restarts.find((r) => r.device === device && r.at > since);
    if (restart === undefined) return null;
    const read = this.#log.vaultReads.find(
      (r) => r.device === device && r.path === removal.path && r.at > restart.at,
    );
    if (read === undefined || read.version === null || read.contentHash !== contentHash) {
      return null;
    }
    const carried = read.version.version;
    const now = this.stamp();
    const folded =
      started === null
        ? identity.foldMovedInAfterRemoval(device, bound, removal.path, removal.at, carried, now)
        : identity.foldStartedAfterRemoval(device, bound, removal.path, removal.at, carried, now);
    return folded ? identity.provenanceFor(device, contentHash, target) : null;
  }

  /**
   * Decision F2 for the device's own move (FR-119; seeds 5658 and 4319, decided under the owner's
   * delegation). The device moved a bound file's local file while applying a pulled move and
   * crashed before any commit that followed, so its store still binds the old path. While it was
   * down the user saved in the moved file and saved a new file at the old path. After the restart
   * nothing on the disk says which of the two the bound file is: the device takes the bytes at the
   * bound path for the bound file's edit and the file at the new path for a new one, as it does
   * when the user moved the file while it was down. The ledger judges it so, now, at the commit of
   * that edit, and the server keeps both.
   *
   * Only when all hold, each from the harness's own records: the queue item is an edit of a server
   * file whose logical file the ledger cannot trace its bytes to; a machine on this device moved
   * that logical file's local file from the old path to where it stands now; the last journal entry
   * of that server file delivered to this device before, or the entry the device last applied before
   * (`#movedByEntry`), names that path, in a revision the true store holds live there; no commit of the device reached its durable store between that move and
   * the crash that followed, no transaction ended the binding since, and the store was not
   * destroyed; the save that started the file at the old path and the last one in the moved file
   * were made by the user in the down time of that crash (`GhostIdentity.startedAfterLostMove` asks
   * the rest), or the first of them between the move and the crash, when the device read nothing at
   * the old path until the restart and what it read then is a save of the down time (seed 2453);
   * and the first read the device made at the old path after the restart that followed
   * returned the bytes this item holds, of that same local file.
   */
  #judgeFoundAfterLostMove(
    device: DeviceId,
    contentHash: ContentHash,
    target: { readonly file?: FileId | null },
  ): VersionRef | null {
    const { identity } = this;
    const file = target.file ?? null;
    const bound = file === null ? null : identity.linkOf(file);
    if (file === null || bound === null) return null;
    const to = identity.pathOf(bound, device);
    const move = this.#log.localMoves.findLast((m) => m.device === device && m.toPath === to);
    if (to === null || move === undefined || (move.originalPath ?? null) !== null) return null;
    const from = move.fromPath;
    if (!this.#movedByEntry(device, file, to, move.at)) return null;
    if (this.committedSinceUntilCrash(device, move.at)) return null;
    const ended = this.#bindingsEnded.get(`${device}\u0000${file}`);
    if (ended !== undefined && ended > move.at) return null;
    if (this.#log.storesDestroyed.some((e) => e.device === device && e.at > move.at)) return null;
    const found = identity.startedAfterLostMove(device, bound, from, to, move.at);
    if (found === null) return null;
    const { root, moved } = found;
    if (!this.downSince(device, move.at, moved.at)) return null;
    // The first restart after the move, so that both saves fell in the one down time.
    const restart = this.#log.restarts.find((r) => r.device === device && r.at > move.at);
    if (restart === undefined || restart.at < Math.max(root.at, moved.at)) return null;
    const read = this.#log.vaultReads.find(
      (r) => r.device === device && r.path === from && r.at > restart.at,
    );
    if (read === undefined || read.version === null || read.contentHash !== contentHash) {
      return null;
    }
    const carried = read.version.version;
    if (!this.downSince(device, move.at, root.at)) {
      const met = this.#log.vaultReads.some(
        (r) => r.device === device && r.path === from && r.at > move.at && r.at < restart.at,
      );
      const last = identity.version(carried);
      if (met || last === null || last.origin !== "save") return null;
      if (last.at > restart.at || !this.downSince(device, move.at, last.at)) return null;
    }
    const now = this.stamp();
    return identity.foldStartedAfterLostMove(device, bound, from, to, move.at, carried, now)
      ? identity.provenanceFor(device, contentHash, target)
      : null;
  }

  /**
   * Whether the device's own move of this server file's local file to `to` at `movedAt` carried out a
   * journal entry delivered to it, whose revision the true store holds live there: the file's last
   * entry delivered before, or the entry the device's last durable apply before was of. A response
   * brings several entries of one file, and the device carries them out in order (seed 2453).
   */
  #movedByEntry(device: DeviceId, file: FileId, to: VaultPath, movedAt: LedgerTime): boolean {
    const before = this.#log.delivered.filter(
      (entry) => entry.device === device && entry.file === file && entry.at < movedAt,
    );
    const applied = this.#log.applied.findLast((e) => e.device === device && e.at < movedAt);
    const carriedOut = before.findLast(
      (entry) => entry.epoch === applied?.epoch && entry.seq === applied?.seq,
    );
    return [before.at(-1), carriedOut].some((entry) => {
      const named = entry?.revision == null ? undefined : this.#revisions.get(entry.revision);
      return named?.file === file && named.state === "live" && named.path === to;
    });
  }

  /**
   * Whether the last journal entry of this server file delivered to this device before `before` is
   * a delete, naming a revision the true store holds as a delete of that file.
   */
  #deleteDeliveredBefore(device: DeviceId, file: FileId, before: LedgerTime): boolean {
    const last = this.#log.delivered.findLast(
      (entry) => entry.device === device && entry.file === file && entry.at < before,
    );
    if (last === undefined || last.kind !== "delete" || last.revision === null) return false;
    const revision = this.#revisions.get(last.revision);
    return revision?.file === file && revision.state === "deleted";
  }

  /** Records a removal, judged here from the ledger's own view of every copy of the content. */
  recordRetentionRemoval(removal: Omit<Input<RetentionRemoval>, "lawful">): RetentionRemoval {
    const lawful =
      removal.revisions.length > 0 &&
      removal.revisions.every((fact) => this.#mayRemove(fact, removal.contentHash));
    return this.#add(this.#log.retentionRemovals, { ...removal, lawful });
  }

  /** Records an entry compaction removed, judged here from the ledger's own commits (FR-012). */
  recordJournalCompaction(entry: Omit<Input<JournalCompaction>, "lawful">): JournalCompaction {
    const lawful = this.#mayCompact(entry.seq, entry.operationId);
    return this.#add(this.#log.compactions, { ...entry, lawful });
  }

  /**
   * Below the floor the harness set, any entry may go. At or above it, only a content-only edit,
   * and only while a later revision on its file's line in this history supersedes it. That later
   * revision carries the file's whole state, whatever kind of entry committed it.
   */
  #mayCompact(seq: Seq, operationId: OperationId): boolean {
    const floor = this.#log.retentionFloors.at(-1)?.floor;
    if (floor !== undefined && seq < floor) return true;
    const commit = this.#log.commits.findLast(
      (c) => c.seq === seq && c.operationId === operationId,
    );
    if (commit?.kind !== "edit" || commit.revisions.length !== 1) return false;
    const revision = commit.revisions[0] as CommittedRevision;
    const before = revision.lineBefore.at(-1);
    if (revision.state !== "live" || before?.state !== "live") return false;
    if (before.path !== revision.path) return false;
    const line = this.lineOf(revision.file);
    return line.includes(revision) && line.at(-1) !== revision;
  }

  /** The harness floor, the store's facts and the ledger's own records must all allow it (G6). */
  #mayRemove(fact: RetainedRevisionFact, contentHash: ContentHash): boolean {
    if (!fact.belowFloor || fact.current || fact.conflictCopy || fact.heldDelete) return false;
    if (fact.pinned || fact.undoPoint) return false;
    const revision = this.#revisions.get(fact.revisionId);
    const floor = this.#log.retentionFloors.at(-1)?.floor;
    if (revision === undefined || floor === undefined || revision.seq >= floor) return false;
    const line = this.#lines.get(revision.file) ?? [];
    const index = line.findIndex((r) => r.revisionId === revision.revisionId);
    const successor = index < 0 ? undefined : line[index + 1];
    if (successor === undefined || !this.#supersedes(successor)) return false;
    if (this.identity.isConflictCopyFile(revision.file)) return false;
    if (this.#pinned(contentHash)) return false;
    if (this.#holdsDelete(revision.file)) return false;
    return !this.#log.undoPoints.some(
      (point) =>
        point.neededRevisions.includes(revision.revisionId) &&
        !this.#log.undoPointDeletions.some((d) => d.undoPoint === point.undoPoint),
    );
  }

  /**
   * Whether this revision really replaced the one before it (G9). Its explanation must stand, a merge
   * must be one the oracle accepted, and a change must not have been made from a stale base.
   */
  #supersedes(successor: CommittedRevision): boolean {
    const explanation = this.identity.explanationOf(successor.revisionId);
    if (explanation === null) return false;
    if (explanation === "merge") {
      const verdicts = this.#log.mergeVerdicts.filter((v) => v.revision === successor.revisionId);
      if (verdicts.at(-1)?.verdict !== "valid") return false;
    }
    const sent = this.#sentById.get(successor.operationId);
    if (sent === undefined || !["edit", "merge"].includes(sent.kind)) return true;
    if (successor.lineBefore.at(-1)?.state === "deleted") return true;
    return this.overwrites(successor, sent.base) === null;
  }

  /**
   * The revision with other content that a change made from this base would overwrite, or null when
   * nothing lies between them. A base off the file's line overwrites whatever is at its end. The
   * device version a merge commits with its own output is part of that change.
   */
  overwrites(revision: CommittedRevision, base: RevisionId | null): CommittedRevision | null {
    const { lineBefore } = revision;
    const index = lineBefore.findIndex((r) => r.revisionId === base);
    if (index < 0) return lineBefore[lineBefore.length - 1] ?? null;
    const baseHash = lineBefore[index]?.contentHash;
    const later = lineBefore.slice(index + 1);
    return (
      later.find((r) => r.contentHash !== baseHash && r.operationId !== revision.operationId) ??
      null
    );
  }

  #holdsDelete(file: FileId): boolean {
    return this.#log.decisions.some(
      (decision) =>
        decision.outcome === "delete-held" &&
        decision.file === file &&
        !this.#log.holdResolutions.some((r) => r.holdId === decision.holdId),
    );
  }

  recordSyncHold(reason: string | null): void {
    this.#add(this.#log.syncHolds, { reason });
  }

  recordServerStart(): void {
    this.#add(this.#log.serverStarts, {});
  }

  recordHeldConfirmation(confirmation: Input<HeldConfirmation>): HeldConfirmation {
    if (confirmation.answer === "held") this.recordPin(confirmation.contentHash);
    return this.#add(this.#log.confirmations, confirmation);
  }

  // Scripted causes

  recordLocalObstacle(cause: {
    readonly device: DeviceId;
    readonly path: VaultPath;
    readonly file: FileId | null;
  }): ScriptedBlockCause {
    return this.#addCause<ScriptedBlockCause>({ kind: "local-obstacle", ...cause });
  }

  recordVerificationFailure(cause: {
    readonly device: DeviceId;
    readonly path: VaultPath;
    readonly file: FileId | null;
  }): ScriptedBlockCause {
    return this.#addCause<ScriptedBlockCause>({ kind: "content-verification-failure", ...cause });
  }

  recordScriptedDisappearance(cause: {
    readonly device: DeviceId;
    readonly path: VaultPath;
    readonly file: FileId;
  }): DisappearanceCause {
    return this.#addCause<DisappearanceCause>({ kind: "scripted-disappearance", ...cause });
  }

  recordDeviceCapability(cause: {
    readonly device: DeviceId;
    readonly itemKind: "quarantine";
    readonly path: VaultPath;
    readonly file: FileId | null;
  }): CapabilityCause {
    return this.#addCause<CapabilityCause>({ kind: "device-capability", ...cause });
  }

  /** One revision is over the device's scripted file limit, so it may be held as a placeholder. */
  recordFileLimit(cause: {
    readonly device: DeviceId;
    readonly path: VaultPath;
    readonly file: FileId;
    readonly revisionId: RevisionId;
    readonly contentHash: ContentHash;
    readonly size: number;
    readonly limit: number;
  }): FileLimitCause {
    return this.#addCause<FileLimitCause>({ kind: "file-limit", ...cause });
  }

  recordSelectiveSyncRule(cause: {
    readonly device: DeviceId;
    readonly pathRule: string;
  }): SelectiveSyncCause {
    return this.#addCause<SelectiveSyncCause>({ kind: "selective-sync", ...cause });
  }

  /** Ends a scripted cause, because the schedule removed the obstacle or the rule. */
  endCause(cause: ExemptionCause): void {
    if (!this.#ended.has(cause.at)) this.#ended.set(cause.at, this.#clock);
  }

  /**
   * FR-045 (user-choices seed 8): every save of these bytes on this device was made in a folder the
   * device's own rule, begun before the save, still covers at `before`; the user moved nothing away
   * from a save's path, or with a folder holding it, since; and no revision the server committed, and
   * no entry of the server's restored history, holds the bytes. The save's path then, else null.
   */
  savedUnderStandingRule(
    device: DeviceId,
    contentHash: ContentHash,
    before: LedgerTime,
  ): VaultPath | null {
    const saves = this.#log.saves.filter((s) => s.contentHash === contentHash && s.at < before);
    const last = saves.at(-1);
    if (last === undefined || saves.some((s) => s.device !== device)) return null;
    for (const { revisions } of this.#log.commits) {
      if (revisions.some((r) => r.contentHash === contentHash)) return null;
    }
    const kept = (save: UserSave): boolean =>
      this.#log.causes.some(
        (cause) =>
          cause.kind === "selective-sync" &&
          cause.device === device &&
          cause.at < save.at &&
          pathRuleCovers(cause.pathRule, save.path) &&
          (this.#ended.get(cause.at) ?? Number.POSITIVE_INFINITY) >= before,
      ) &&
      !this.#log.moves.some(
        (move) =>
          move.device === device &&
          move.at > save.at &&
          move.at < before &&
          (move.fromPath === save.path || save.path.startsWith(`${move.fromPath}/`)),
      );
    return saves.every(kept) ? last.path : null;
  }

  /**
   * Owner decision I (2026-11-23; data-model 3.5; seeds 738, 68): the selective-sync rule of this
   * device covering `path` that the schedule ended last before `before`, as the harness itself
   * recorded its beginning and its end. Null when the harness ended no such rule before then, and
   * when a rule of the device covering the path stood at `before`: recorded before it and not
   * ended by then.
   */
  exclusionLiftedBefore(
    device: DeviceId,
    path: VaultPath,
    before: LedgerTime,
  ): { readonly began: LedgerTime; readonly ended: LedgerTime } | null {
    let last: { readonly began: LedgerTime; readonly ended: LedgerTime } | null = null;
    for (const cause of this.#log.causes) {
      if (cause.kind !== "selective-sync" || cause.device !== device) continue;
      if (cause.at >= before || !pathRuleCovers(cause.pathRule, path)) continue;
      const ended = this.#ended.get(cause.at);
      if (ended === undefined || ended >= before) return null;
      if (last === null || ended > last.ended) last = { began: cause.at, ended };
    }
    return last;
  }

  /** Whether the schedule ended a rule of this device covering `path` in this stretch of time. */
  exclusionEndedIn(
    device: DeviceId,
    path: VaultPath,
    after: LedgerTime,
    before: LedgerTime,
  ): boolean {
    return this.#log.causes.some((cause) => {
      if (cause.kind !== "selective-sync" || cause.device !== device) return false;
      if (!pathRuleCovers(cause.pathRule, path)) return false;
      const ended = this.#ended.get(cause.at);
      return ended !== undefined && ended > after && ended < before;
    });
  }

  /**
   * `exclusionEndedIn` where the device can have met the end: not when another rule of it covering `path`
   * began again before `before` and the device asked no hash, read nothing and sent nothing in between.
   */
  exclusionLapsedIn(
    device: DeviceId,
    path: VaultPath,
    after: LedgerTime,
    before: LedgerTime,
  ): boolean {
    const rules = this.#log.causes.filter(
      (cause) =>
        cause.kind === "selective-sync" &&
        cause.device === device &&
        pathRuleCovers(cause.pathRule, path),
    );
    return rules.some((cause) => {
      const ended = this.#ended.get(cause.at);
      if (ended === undefined || ended <= after || ended >= before) return false;
      const again = rules.find((next) => next.at > ended && next.at < before);
      if (again === undefined) return true;
      const within = (at: LedgerTime): boolean => at > ended && at < again.at;
      return (
        this.#log.sent.some((s) => s.device === device && within(s.at)) ||
        this.#log.vaultReads.some((r) => r.device === device && within(r.at)) ||
        [...this.#hashChecks].some(
          ([key, looks]) => key.startsWith(`${device} `) && looks.some((look) => within(look.at)),
        )
      );
    });
  }

  // Server disk

  recordDiskMutation(mutation: Input<DiskMutation>): DiskMutation {
    return this.#add(this.#log.diskMutations, mutation);
  }

  /**
   * The harness read the plain-file disk for the server: the server's `disk-check` effect was
   * performed, at startup or for a disk-watcher change. What the server can have seen on disk is
   * what the harness's own changes had left there at one of these moments.
   */
  recordDiskCheck(): void {
    this.#add(this.#log.diskChecks, {});
  }

  /** The server's plain-file layer wrote or removed this path. */
  recordPlainWrite(path: VaultPath): void {
    this.#add(this.#log.plainWrites, { path });
  }

  recordPlainFailure(failure: Input<PlainFailure>): PlainFailure {
    return this.#add(this.#log.plainFailures, failure);
  }

  // Oracles and observations

  recordDivergedVersion(version: Input<DivergedVersion>): void {
    this.#add(this.#log.diverged, version);
  }

  recordUndoPointCreated(record: Input<UndoPointRecord>): void {
    this.#add(this.#log.undoPoints, record);
  }

  /**
   * The store committed an undo point. What it needs is read from the ledger's own lines, never from
   * the position the machine wrote: the state before the first revision restored after the owner's
   * latest whole-vault restore, or the state now. A restored revision committed before the undo point
   * breaks FR-127 (R3-M4).
   */
  recordUndoPointCommitted(undoPoint: string): void {
    const now = this.#clock + 1;
    const restore = this.#log.ownerActions.filter((a) => a.action === "restore-vault").at(-1);
    const early =
      restore === undefined
        ? undefined
        : this.#log.commits.find(
            (commit) =>
              commit.at > restore.at &&
              commit.generation === this.#generation &&
              commit.revisions.some(
                (revision) =>
                  revision.origin === "restore" &&
                  !this.#byEarlierFileRestore(revision, restore.at),
              ),
          );
    if (early !== undefined) {
      this.identity.report({
        invariant: "INV-2",
        clause: "FR-127:undo-point-after-restore",
        message: `undo point ${undoPoint} was committed after restored revisions at sequence ${early.seq}`,
      });
    }
    const before = early?.at ?? now;
    const neededRevisions: RevisionId[] = [];
    for (const file of this.#lines.keys()) {
      const revision = this.#revisionBefore(file, before);
      if (revision?.state === "live") neededRevisions.push(revision.revisionId);
    }
    this.recordUndoPointCreated({ undoPoint, neededRevisions: neededRevisions.sort() });
  }

  /**
   * Whether the owner's `restore-file`, issued before a whole-vault restore was asked for at
   * `askedAt`, explains this restored revision (G9): the lane served it first, and it is no
   * revision of the whole-vault restore (seed 2273).
   */
  #byEarlierFileRestore(revision: CommittedRevision, askedAt: LedgerTime): boolean {
    const action = this.#explainedByAction.get(revision.revisionId);
    return action?.action === "restore-file" && action.at < askedAt;
  }

  /** An undo point ends only by the owner's delete, which the harness must have issued (G7). */
  recordUndoPointDeleted(undoPoint: string): void {
    const issued = this.#log.ownerActions.some(
      (a) => a.action === "delete-undo-point" && a.target === undoPoint,
    );
    if (issued) {
      this.#add(this.#log.undoPointDeletions, { undoPoint });
      return;
    }
    this.identity.report({
      invariant: "INV-2",
      clause: "G7:unissued-owner-action",
      message: `undo point ${undoPoint} was removed, but the harness issued no delete of it`,
    });
  }

  recordMergeVerdict(verdict: Input<MergeVerdict>): void {
    this.#add(this.#log.mergeVerdicts, verdict);
  }

  recordMergeInput(input: Input<MergeInput>): void {
    this.#add(this.#log.mergeInputs, input);
  }

  recordPartialTransfer(contentHash: ContentHash): void {
    this.#add(this.#log.partialTransfers, { contentHash });
  }

  recordTornWrite(write: Input<TornWrite>): void {
    this.#add(this.#log.tornWrites, write);
  }

  /**
   * A torn write of a pulled write of `intended` bytes, recorded as by `recordTornWrite`. A prefix
   * left at a path where the device held no file belongs to the file being written (FR-125).
   */
  recordTornWriteOf(write: Input<TornWrite>, intended: ContentHash | null): void {
    const torn = this.#add(this.#log.tornWrites, write);
    if (intended !== null) {
      this.identity.tornWriteOf(torn.device, torn.path, torn.contentHash, intended, torn.at);
    }
  }

  // Queries

  /** The epoch in force at a ledger time, or null before the first epoch was recorded. */
  epochAt(at: LedgerTime): EpochId | null {
    let found: EpochId | null = null;
    for (const record of this.#log.epochs) {
      if (record.at > at) break;
      found = record.epoch;
    }
    return found;
  }

  sentOperation(operationId: OperationId): SentOperation | null {
    return this.#sentById.get(operationId) ?? null;
  }

  /** The latest decision recorded for an operation. */
  decisionFor(operationId: OperationId): ServerDecision | null {
    for (let i = this.#log.decisions.length - 1; i >= 0; i -= 1) {
      const decision = this.#log.decisions[i] as ServerDecision;
      if (decision.operationId === operationId) return decision;
    }
    return null;
  }

  /**
   * Seed 246: the last move this device sent for this server file before `before` names `from`,
   * and the true server answered that operation `move-stale` naming `to` before then (Table O).
   */
  staleMoveAnswered(
    device: DeviceId,
    file: FileId,
    from: VaultPath,
    to: VaultPath,
    before: LedgerTime,
  ): boolean {
    const sent = this.#log.sent.findLast(
      (s) => s.device === device && s.kind === "move" && s.file === file && s.at < before,
    );
    if (sent === undefined || sent.path !== from) return false;
    const decision = this.decisionFor(sent.operationId);
    return (
      decision !== null &&
      decision.device === device &&
      decision.outcome === "move-stale" &&
      decision.file === file &&
      decision.path === to &&
      decision.at < before
    );
  }

  /** A committed revision by ID. Revision IDs are never reused, so this outlives a rollback. */
  revision(revisionId: RevisionId): CommittedRevision | null {
    return this.#revisions.get(revisionId) ?? null;
  }

  /** A file's line of revisions in this history. */
  lineOf(file: FileId): readonly CommittedRevision[] {
    return this.#lines.get(file) ?? [];
  }

  /** The current revision of the live file at a path, read from the commits the ledger saw. */
  liveRevisionAt(path: VaultPath): CommittedRevision | null {
    // The first such file in `#lines`, as a scan of every line finds it.
    let first: FileId | null = null;
    for (const file of this.#liveAt.get(path) ?? []) {
      if (first === null || (this.#lineOrder.get(file) ?? 0) < (this.#lineOrder.get(first) ?? 0)) {
        first = file;
      }
    }
    return first === null ? null : (this.#lines.get(first)?.at(-1) ?? null);
  }

  /** Every change to a file's line goes through here, so `#liveAt` follows its current revision. */
  #setLine(file: FileId, line: CommittedRevision[]): void {
    const before = this.#lines.get(file)?.at(-1);
    if (before?.state === "live") {
      const files = this.#liveAt.get(before.path);
      files?.delete(file);
      if (files?.size === 0) this.#liveAt.delete(before.path);
    }
    if (!this.#lineOrder.has(file)) this.#lineOrder.set(file, this.#lineOrder.size);
    this.#lines.set(file, line);
    const current = line.at(-1);
    if (current?.state === "live") {
      const files = this.#liveAt.get(current.path) ?? new Set<FileId>();
      files.add(file);
      this.#liveAt.set(current.path, files);
    }
  }

  /** The file's revision just before a ledger time: its current revision when something happened. */
  #revisionBefore(file: FileId, before: LedgerTime): CommittedRevision | null {
    const line = (this.#lines.get(file) ?? []).filter((revision) => revision.commitAt < before);
    return line[line.length - 1] ?? null;
  }

  /**
   * The file a restore revision belongs to: the file itself, or the file it is a copy of. An undo's
   * conflict copy shares the `restore` entry of the revision that replaces the file (data-model 6).
   */
  #restoredFile(revision: CommittedRevision): FileId {
    const brandNew = revision.lineBefore.length === 0;
    return brandNew && (revision.entryKind === "conflict-copy" || revision.entryKind === "restore")
      ? (revision.conflictCopyOf ?? revision.file)
      : revision.file;
  }

  /** The content the file held at a whole-vault restore's position, which the action states. */
  #heldAtPosition(file: FileId, target: string | null, before: LedgerTime): ContentHash | null {
    if (target === null || !/^\d+$/.test(target)) return null;
    const position = BigInt(target);
    const line = (this.#lines.get(file) ?? []).filter(
      (revision) => revision.seq <= position && revision.commitAt < before,
    );
    return line[line.length - 1]?.contentHash ?? null;
  }

  /** The content this undo point needs for this file (FR-128). */
  #heldAtUndoPoint(file: FileId, target: string | null): ContentHash | null {
    const point = this.#log.undoPoints.find((p) => p.undoPoint === target);
    for (const id of point?.neededRevisions ?? []) {
      const revision = this.#revisions.get(id);
      if (revision?.file === file) return revision.contentHash;
    }
    return null;
  }

  /** The content this file had in the revision a `restore-file` names, held before the owner acted. */
  #heldInNamedRevision(action: OwnerActionRecord, file: FileId): ContentHash | null {
    const named = this.#revisions.get(action.target as RevisionId);
    if (named === undefined || named.file !== file || named.commitAt >= action.at) return null;
    return (this.#lines.get(file) ?? []).includes(named) ? named.contentHash : null;
  }

  /** The content an owner action brings back to this file, as the action itself names it (G9). */
  #restoredContent(action: OwnerActionRecord, file: FileId): ContentHash | null {
    switch (action.action) {
      case "restore-file":
        return this.#heldInNamedRevision(action, file);
      case "restore-vault":
        return this.#heldAtPosition(file, action.target, action.at);
      case "undo-vault-restore":
        return this.#heldAtUndoPoint(file, action.target);
      default:
        return null;
    }
  }

  /** A whole-vault restore flushes its undo point before its first restored revision (FR-127). */
  #undoPointBetween(after: LedgerTime, before: LedgerTime): boolean {
    return this.#log.undoPoints.some((point) => point.at > after && point.at < before);
  }

  /**
   * Whether this restore action names this file and the content this revision holds (G9). A copy
   * keeps content the file's own line could not take: the restored content when a newer change made
   * the restore stale (SP-319), or the file's current content an undo replaces (SP-322).
   */
  #restoreBinds(action: OwnerActionRecord, revision: CommittedRevision): boolean {
    if (revision.state !== "live") return false;
    if (
      action.action === "restore-vault" &&
      !this.#undoPointBetween(action.at, revision.commitAt)
    ) {
      return false;
    }
    const file = this.#restoredFile(revision);
    const restored = this.#restoredContent(action, file);
    if (restored === null) return false;
    if (file === revision.file) return restored === revision.contentHash;
    const current = this.#revisionBefore(file, revision.commitAt);
    if (current === null) return false;
    if (action.action === "undo-vault-restore") {
      return current.contentHash === revision.contentHash && current.contentHash !== restored;
    }
    const base = this.#revisionBefore(file, action.at);
    return (
      restored === revision.contentHash &&
      base !== null &&
      this.overwrites(this.#asSuccessorOf(current, revision), base.revisionId) !== null
    );
  }

  /** A stand-in for a revision that would follow `current` on its line, to ask what it overwrites. */
  #asSuccessorOf(current: CommittedRevision, revision: CommittedRevision): CommittedRevision {
    return { ...revision, lineBefore: [...current.lineBefore, current] };
  }

  /**
   * Whether the owner chose the disk's bytes for this path, and the harness's record of the disk at
   * that path held exactly these bytes when the owner acted (FR-139: the content recorded when the
   * finding was made). Whoever put them there counts, a restored old copy included, even if the
   * server has written the path since; a divergent file keeps them as a conflict copy, which is
   * explained at the path of the file it copies.
   */
  #diskChoiceBinds(action: OwnerActionRecord, revision: CommittedRevision): boolean {
    const path = this.#diskFindingPath(revision);
    if (path === undefined) return false;
    const chosen =
      action.action === "use-disk-version-all" ||
      (action.action === "use-disk-version" &&
        (action.target === path || action.findingPath === path));
    if (!chosen) return false;
    const latest = this.#latestDiskChange(path, action.at);
    return (
      latest?.disk.kind === "file" &&
      latest.disk.contentHash === revision.contentHash &&
      !this.#spentDiskChanges.has(latest.at)
    );
  }

  /** The path whose disk a server-disk revision carries: its own, or a copied file's latest one. */
  #diskFindingPath(revision: CommittedRevision): VaultPath | undefined {
    const copy = revision.lineBefore.length === 0 && revision.entryKind === "conflict-copy";
    const original = copy ? (revision.conflictCopyOf ?? null) : null;
    return original === null ? revision.path : this.#lines.get(original)?.at(-1)?.path;
  }

  /** Whether this action is the owner accepting the held delete of this file. */
  #acceptBinds(action: OwnerActionRecord, revision: CommittedRevision): boolean {
    if (action.action !== "accept-hold" || revision.state !== "deleted") return false;
    return this.#log.decisions.some(
      (d) => d.outcome === "delete-held" && d.holdId === action.target && d.file === revision.file,
    );
  }

  /**
   * Whether an owner decision the harness issued explains this revision. It must name this file and
   * this content, and one decision explains each file once (G7, G9).
   */
  ownerExplains(revision: CommittedRevision, at: LedgerTime): boolean {
    const binding = this.#log.ownerActions.filter((candidate) => {
      if (candidate.at >= at) return false;
      const spent = this.#spentOwnerActions.get(`${candidate.at}/${revision.file}`);
      if (spent !== undefined && !this.#restoreCommittedAgain(spent, revision)) return false;
      if (revision.origin === "restore") return this.#restoreBinds(candidate, revision);
      if (revision.origin === "server-disk") return this.#diskChoiceBinds(candidate, revision);
      return this.#acceptBinds(candidate, revision);
    });
    const action =
      this.#restoreDecidedBy(revision, binding) ??
      binding.find((candidate) => this.#undoKeepsReplaced(candidate, revision)) ??
      binding.find((candidate) => this.#undoReplacesRestored(candidate, revision) !== null) ??
      binding[0];
    if (action === undefined) return false;
    this.#spentOwnerActions.set(`${action.at}/${revision.file}`, revision.revisionId);
    this.#explainedByAction.set(revision.revisionId, action);
    if (revision.origin === "server-disk") {
      const path = this.#diskFindingPath(revision);
      const latest = path === undefined ? null : this.#latestDiskChange(path, action.at);
      if (latest !== null) this.#spentDiskChanges.add(latest.at);
    }
    if (revision.origin !== "restore" || revision.lineBefore.length === 0) return true;
    // A restore is decided through Table E with the file's revision when the owner acted as its base
    // (FR-126), so one that would overwrite a newer change explains nothing it overwrote.
    const base = this.#revisionBefore(revision.file, action.at);
    this.#boundRestores.set(revision.revisionId, base?.revisionId ?? null);
    if (base === null) return false;
    if (this.overwrites(revision, base.revisionId) === null) return true;
    if (this.#undoKeepsReplaced(action, revision)) {
      this.#undoneOverNewer.add(revision.revisionId);
      return true;
    }
    const restored = this.#undoReplacesRestored(action, revision);
    if (restored === null) return false;
    this.#undoneOverRestored.set(revision.revisionId, restored);
    return true;
  }

  /**
   * Seed 2687: a rollback removed the restore revision an owner decision explained, and the server
   * carried the same decision out again: the new revision has the removed one's operation ID, file,
   * path, state and content. The decision then explains the revision that stands. A restore whose
   * first revision still stands, and one under another operation ID, stay used up.
   */
  #restoreCommittedAgain(spent: RevisionId, revision: CommittedRevision): boolean {
    const first = this.#revisions.get(spent);
    if (first === undefined || revision.origin !== "restore") return false;
    if (!this.#log.rollbacks.some((r) => r.removedRevisions.includes(spent))) return false;
    return (
      first.operationId === revision.operationId &&
      first.file === revision.file &&
      first.path === revision.path &&
      first.state === revision.state &&
      first.contentHash === revision.contentHash
    );
  }

  /**
   * FR-128 with SP-322 (seed 510): "If a file's current content matches neither its undo-point
   * content nor its content at the restore position, the undo MUST preserve the current content as
   * a conflict copy in the same atomic step as the revision that replaces it." That holds whenever
   * the undo is applied, so too for a change committed after the owner asked for the undo and
   * before the server applied it (in seed 510 the server restarted in between and a web edit
   * committed first). Such an undo does not overwrite the newer change: it keeps it.
   *
   * Only when all hold: the action is an `undo-vault-restore`; the restore it undoes changed this
   * file, so a revision of restore origin was committed on the file's line after the harness
   * recorded the undo point the action names and before the owner asked for the undo; and the
   * commit that holds this revision also makes a brand-new file, stated as a conflict copy of
   * this file, with exactly the content of the revision this one replaced. An undo with no such
   * copy, with a copy of other content, an undo whose restore never changed the file, and every
   * `restore-file` or `restore-vault` made from a stale base stay refused (R3-C4, decision V).
   */
  #undoKeepsReplaced(action: OwnerActionRecord, revision: CommittedRevision): boolean {
    if (action.action !== "undo-vault-restore") return false;
    const replaced = revision.lineBefore.at(-1);
    if (replaced === undefined || replaced.state !== "live") return false;
    const point = this.#log.undoPoints.find((p) => p.undoPoint === action.target);
    if (point === undefined) return false;
    const changed = revision.lineBefore.some(
      (r) => r.origin === "restore" && r.commitAt > point.at && r.commitAt < action.at,
    );
    if (!changed) return false;
    const commit = this.#log.commits.findLast(
      (c) => c.at === revision.commitAt && c.operationId === revision.operationId,
    );
    return (
      commit?.revisions.some(
        (kept) =>
          kept.file !== revision.file &&
          kept.lineBefore.length === 0 &&
          kept.state === "live" &&
          kept.origin === "restore" &&
          (kept.conflictCopyOf ?? null) === revision.file &&
          kept.contentHash === replaced.contentHash,
      ) ?? false
    );
  }

  /**
   * FR-128 as written (owner decision of 2026-12-02; seed 1891): the undo keeps the current content
   * as a conflict copy only when it "matches neither its undo-point content nor its content at the
   * restore position". An owner `restore-file` that landed between two per-file steps of the undo
   * had put the file's restore-position content back; the undo's step for the file then replaced it
   * with the undo-point content and made no copy. Nothing is lost by that: the replaced revision is
   * still in the file's history, where the owner can restore it from.
   *
   * Only when all hold: the action is an `undo-vault-restore`; the whole-vault restore it undoes,
   * the last one issued before the harness recorded the undo point, changed this file to the content
   * it held at the restore's position, by a revision of restore origin committed after the undo
   * point and before the owner asked for the undo; the revision this one replaced is live and holds
   * exactly that content; every revision of the file committed since the owner asked holds that
   * content or the undo-point content this revision brings back; and the replaced revision is in
   * the ledger's history still: no rollback removed it and retention removed its content at no
   * time since it was committed. The replaced revision is returned, else null. A replaced revision
   * of any other content, one no longer in history, an undo whose restore never changed the file,
   * and every `restore-file` or `restore-vault` from a stale base stay refused.
   */
  #undoReplacesRestored(
    action: OwnerActionRecord,
    revision: CommittedRevision,
  ): CommittedRevision | null {
    if (action.action !== "undo-vault-restore") return null;
    const replaced = revision.lineBefore.at(-1);
    if (replaced === undefined || replaced.state !== "live") return null;
    const point = this.#log.undoPoints.find((p) => p.undoPoint === action.target);
    if (point === undefined) return null;
    const restore = this.#log.ownerActions.findLast(
      (a) => a.action === "restore-vault" && a.at < point.at,
    );
    if (restore === undefined) return null;
    const atPosition = this.#heldAtPosition(revision.file, restore.target, restore.at);
    if (atPosition === null || replaced.contentHash !== atPosition) return null;
    const changed = revision.lineBefore.some(
      (r) =>
        r.origin === "restore" &&
        r.commitAt > point.at &&
        r.commitAt < action.at &&
        r.contentHash === atPosition,
    );
    if (!changed) return null;
    const since = revision.lineBefore.filter((r) => r.commitAt > action.at);
    const named = since.every(
      (r) =>
        r.state === "live" &&
        (r.contentHash === atPosition || r.contentHash === revision.contentHash),
    );
    return named && this.#inHistory(replaced) ? replaced : null;
  }

  /** Whether the ledger's history still has this revision and retention has not removed its content. */
  #inHistory(revision: CommittedRevision): boolean {
    if (this.#revisions.get(revision.revisionId) === undefined) return false;
    if (this.#log.rollbacks.some((r) => r.removedRevisions.includes(revision.revisionId))) {
      return false;
    }
    return !this.#log.retentionRemovals.some(
      (r) => r.contentHash === revision.contentHash && r.at > revision.commitAt,
    );
  }

  /** The undo revisions accepted over restore-position content, with the revision each replaced. */
  readonly #undoneOverRestored = new Map<RevisionId, CommittedRevision>();

  /**
   * Whether this undo revision replaced, with no copy, its file's restore-position content, and the
   * revision it replaced is in the history still (seed 1891).
   */
  undoReplacedRestored(revision: RevisionId): boolean {
    const replaced = this.#undoneOverRestored.get(revision);
    return replaced !== undefined && this.#inHistory(replaced);
  }

  /** The undo revisions accepted over a newer change they kept as a conflict copy (seed 510). */
  readonly #undoneOverNewer = new Set<RevisionId>();

  /** Whether this undo revision replaced a newer change that its own commit kept as a copy. */
  undoKeptReplaced(revision: RevisionId): boolean {
    return this.#undoneOverNewer.has(revision);
  }

  /**
   * Seed 50: of the owner actions that name this restore's file and content, the first one whose
   * base, the file's revision when the owner issued it, makes the revision overwrite nothing. An
   * earlier restore the server answered with no revision, because the file had changed since, must
   * not take the revision of a later restore decided on a newer base. Null when none does, so the
   * first candidate is judged and reported as before.
   */
  #restoreDecidedBy(
    revision: CommittedRevision,
    candidates: readonly OwnerActionRecord[],
  ): OwnerActionRecord | null {
    if (revision.origin !== "restore" || revision.lineBefore.length === 0) return null;
    for (const candidate of candidates) {
      const base = this.#revisionBefore(revision.file, candidate.at);
      if (base !== null && this.overwrites(revision, base.revisionId) === null) return candidate;
    }
    return null;
  }

  /**
   * The base a restore revision was decided from: the file's revision when the owner issued the
   * action, as the ledger saw it. Undefined when no restore action explains this revision.
   */
  restoreBase(revision: RevisionId): RevisionId | null | undefined {
    return this.#boundRestores.get(revision);
  }

  /** Whether the workload's change names this file, this content and this target (G9). */
  #changeBinds(change: ServerOriginChangeRecord, revision: CommittedRevision): boolean {
    const brandNew = revision.lineBefore.length === 0;
    const copy = brandNew && revision.entryKind === "conflict-copy";
    const previous = revision.lineBefore[revision.lineBefore.length - 1];
    if (copy) return this.#copyBinds(change, revision);
    switch (change.action) {
      case "create":
        return (
          brandNew && revision.path === change.path && revision.contentHash === change.contentHash
        );
      case "edit":
        return (
          revision.file === change.file &&
          revision.state === "live" &&
          (revision.path === change.path ||
            this.#editFollowsMove(change, revision) ||
            this.#editRevivesElsewhere(change, revision)) &&
          revision.contentHash === change.contentHash
        );
      case "move":
        return (
          revision.file === change.file &&
          revision.state === "live" &&
          revision.path === change.toPath &&
          revision.contentHash === previous?.contentHash
        );
      case "delete":
        return revision.file === change.file && revision.state === "deleted";
      default:
        return false;
    }
  }

  /**
   * Seed 86: a web or API edit names the file by the path it had when the initiator read it, and
   * its target is that file, not the path (`server-origin.ts`). When another change moved the file
   * before the edit was decided, the edit commits where the file now is. Only when the revision is
   * on the file that was live at the stated path when the workload issued the change (the caller
   * checks `change.file`); the base the change names is a revision of this file that stood at the
   * stated path; the file's revision when the change was issued was live at the stated path; and
   * the edit left the file where its previous revision had it, so every step from the stated path
   * to this one is a revision committed after the change was issued and explained on its own.
   * An edit that lands on another file now at the stated path, and one that itself puts the file
   * at another path, stay unexplained.
   */
  #editFollowsMove(change: ServerOriginChangeRecord, revision: CommittedRevision): boolean {
    const line = revision.lineBefore;
    const previous = line[line.length - 1];
    if (previous === undefined || previous.state !== "live") return false;
    if (revision.path !== previous.path) return false;
    const base = line.findIndex((r) => r.revisionId === change.base);
    const issued = line.findLastIndex((r) => r.commitAt < change.at);
    const named = line[base];
    const issuedOn = line[issued];
    if (named === undefined || named.state !== "live") return false;
    if (issuedOn === undefined || issuedOn.state !== "live") return false;
    if (issuedOn.path !== change.path) return false;
    // User-choices seed 13: the base may be the content the stated path's revision holds, from before the
    // moves alone that brought the file there.
    return (
      named.path === change.path ||
      line
        .slice(base, issued + 1)
        .every((r, i) => r.state === "live" && (i === 0 || r.entryKind === "move"))
    );
  }

  /**
   * FR-038 with Table E row 2 (seed 5470): a delete of the file was committed after the workload
   * issued a web or API edit of it and before the edit was decided, and another file reached the
   * path in between. The edit revives its file at a conflict-copy path, because the last path is
   * held. Only when the revision is a `revival` at another path than the one the file was deleted
   * at; the file was deleted at the path the change states, after the change was issued; the base
   * the change names is a live revision of this file at that path, and the file was live there when
   * the change was issued; and another file is live at that path as the revival is committed.
   * A revival at another path while the last path is free stays unexplained.
   */
  #editRevivesElsewhere(change: ServerOriginChangeRecord, revision: CommittedRevision): boolean {
    if (revision.entryKind !== "revival" || revision.path === change.path) return false;
    const line = revision.lineBefore;
    const deleted = line[line.length - 1];
    if (deleted === undefined || deleted.state !== "deleted") return false;
    if (deleted.path !== change.path || deleted.commitAt < change.at) return false;
    const base = line.find((r) => r.revisionId === change.base);
    if (base === undefined || base.state !== "live" || base.path !== change.path) return false;
    const issuedOn = line.findLast((r) => r.commitAt < change.at);
    if (issuedOn === undefined || issuedOn.state !== "live" || issuedOn.path !== change.path) {
      return false;
    }
    const there = this.liveRevisionAt(change.path);
    return there !== null && there.file !== revision.file;
  }

  /** A change that went stale keeps its bytes as a brand-new conflict copy (FR-038, R3-M7). */
  #copyBinds(change: ServerOriginChangeRecord, revision: CommittedRevision): boolean {
    if (change.file === null) return this.#copyOfLaterCreateBinds(change, revision);
    if (change.contentHash !== revision.contentHash) return false;
    if (revision.conflictCopyOf !== change.file || revision.path === change.path) return false;
    // A create at an occupied path is decided by Table C row 4.
    if (change.action === "create") return true;
    if (change.action !== "edit") return false;
    const line = this.#lines.get(change.file) ?? [];
    const baseAt = line.findIndex((r) => r.revisionId === change.base);
    if (baseAt < 0) return false;
    const base = line[baseAt] as CommittedRevision;
    // FR-006 (seed 496): a revival or restore of a file counts as content-changing whatever bytes
    // it holds, so an edit whose base is the file's delete revision is stale once the file is live
    // again, and one whose base is live is stale once the file was deleted after it.
    return line
      .slice(baseAt + 1)
      .some(
        (r) =>
          r.contentHash !== base.contentHash || r.state !== base.state || r.entryKind === "merge",
      );
  }

  /**
   * Table C row 4 for a web or API create issued while its path was empty: a device's file reached
   * the path first, so the create keeps its bytes as a brand-new conflict copy of the file live at
   * the path now. The copy must hold the create's bytes, at another path.
   */
  #copyOfLaterCreateBinds(change: ServerOriginChangeRecord, revision: CommittedRevision): boolean {
    if (change.action !== "create" || change.contentHash !== revision.contentHash) return false;
    const original = revision.conflictCopyOf;
    if (original === null || original === undefined || revision.path === change.path) return false;
    const current = (this.#lines.get(original) ?? []).at(-1);
    return current?.state === "live" && current.path === change.path;
  }

  /**
   * Whether the web or API change the workload issued explains this revision. Each change explains
   * one revision, and a change made from a stale base explains nothing it overwrote (G9).
   */
  serverOriginExplains(revision: CommittedRevision, at: LedgerTime): boolean {
    const change = this.#log.serverOriginChanges.find(
      (candidate) =>
        candidate.origin === revision.origin &&
        candidate.at < at &&
        !this.#spentChanges.has(candidate.at) &&
        this.#changeBinds(candidate, revision),
    );
    if (change === undefined) return this.ownerExplains(revision, at);
    this.#spentChanges.add(change.at);
    this.#boundChanges.set(revision.revisionId, change);
    if (change.action !== "edit" || revision.lineBefore.length === 0) return true;
    return this.overwrites(revision, change.base) === null;
  }

  /** The change the workload issued that this web or API revision carried out. */
  changeBehind(revision: RevisionId): ServerOriginChangeRecord | null {
    return this.#boundChanges.get(revision) ?? null;
  }

  #latestDiskChange(path: VaultPath, before: LedgerTime): DiskMutation | null {
    const changes = this.#log.diskMutations.filter((m) => m.path === path && m.at < before);
    return changes[changes.length - 1] ?? null;
  }

  #lastPlainWrite(path: VaultPath): LedgerTime {
    const writes = this.#log.plainWrites.filter((write) => write.path === path);
    return writes[writes.length - 1]?.at ?? 0;
  }

  /**
   * The harness's disk change at this path that a disk-check revision holding these bytes carries:
   * the latest change there, or an earlier one that a disk check read before the harness changed
   * the path again (seeds 898, 915: two changes in quick succession, and the server commits what
   * its check read between them). The earlier one counts only when the harness itself read the
   * disk for the server (`recordDiskCheck`) after that change and before the next change at the
   * path, so the check saw exactly those bytes there. It is the newest change holding the bytes,
   * and nothing counts once this change or a later one at the path has explained a revision: the
   * server has then taken a later state of the disk, and older bytes are a stale copy.
   */
  #diskChangeBehind(
    path: VaultPath,
    contentHash: ContentHash,
    before: LedgerTime,
  ): DiskMutation | null {
    const changes = this.#log.diskMutations.filter((m) => m.path === path && m.at < before);
    for (let i = changes.length - 1; i >= 0; i -= 1) {
      const change = changes[i] as DiskMutation;
      if (this.#spentDiskChanges.has(change.at)) return null;
      if (change.disk.kind !== "file" || change.disk.contentHash !== contentHash) continue;
      const next = changes[i + 1];
      if (next === undefined) return change;
      const read = this.#log.diskChecks.some((c) => c.at > change.at && c.at < next.at);
      return read ? change : null;
    }
    return null;
  }

  /**
   * Whether a change the harness made to the disk at this path explains this revision: the latest
   * one, or the one a disk check read before the next (`#diskChangeBehind`). It is used once, and it
   * must be newer than anything the server wrote there. Old bytes still on disk after a newer commit
   * are a stale copy, so at most a conflict copy can carry them (SP-227, R3-C2).
   */
  diskFindingExplains(revision: CommittedRevision, at: LedgerTime): boolean {
    const path = this.#diskFindingPath(revision);
    if (path === undefined) return false;
    const change = this.#diskChangeBehind(path, revision.contentHash, at);
    const previous = revision.lineBefore[revision.lineBefore.length - 1];
    if (
      change === null ||
      change.at < this.#lastPlainWrite(path) ||
      (previous !== undefined && change.at < previous.commitAt)
    ) {
      return (
        this.#diskChangeBeforeDeleteApplied(revision, at) ||
        this.#diskChangeBeforeMoveApplied(revision, at) ||
        this.#staleDiskChangeBeforeMoveApplied(revision, at) ||
        this.#diskChangeReportedBeforeMove(revision, at)
      );
    }
    this.#spentDiskChanges.add(change.at);
    return true;
  }

  /**
   * FR-038 with FR-028, Table E (seed 2019): the harness changed a file's plain copy on disk, and a delete of
   * that file was committed before the server's disk check read the change. The base of the change is
   * "the last revision written to that path", which the delete is not, so the change is an edit that
   * did not see the delete, and the server commits it as the file's revival. Only when all hold, from
   * the harness's own records and the true store: the revision is a live `revival` of the file at its
   * path; its previous revision is that delete, and the one before was live at this path and was
   * committed before the harness changed the disk; the harness's change there (`#diskChangeBehind`)
   * holds exactly these bytes and is unspent; the server performed no plain-file step at the path
   * since the change; and the harness read the disk for the server after the change and before this
   * commit. A change older than the live revision, one the delete's own step removed, other bytes,
   * and a change no disk check read stay unexplained.
   */
  #diskChangeBeforeDeleteApplied(revision: CommittedRevision, at: LedgerTime): boolean {
    if (revision.state !== "live" || revision.entryKind !== "revival") return false;
    const deleted = revision.lineBefore.at(-1);
    const live = revision.lineBefore.at(-2);
    if (deleted?.state !== "deleted" || live?.state !== "live") return false;
    if (live.path !== revision.path || deleted.path !== revision.path) return false;
    const change = this.#diskChangeBehind(revision.path, revision.contentHash, at);
    if (change === null || change.at >= deleted.commitAt || change.at <= live.commitAt)
      return false;
    if (change.at < this.#lastPlainWrite(revision.path)) return false;
    if (!this.#log.diskChecks.some((c) => c.at > change.at && c.at < at)) return false;
    this.#spentDiskChanges.add(change.at);
    return true;
  }

  /**
   * FR-038 with FR-027 and FR-137 (seed 451): a committed move whose plain-file change is still
   * pending leaves the file on disk at its old path. A change the harness makes to the disk there
   * is then a change of that file's plain copy, and its base is "the last revision written to
   * that path", which is that file's. So the disk check commits it as a server-disk revision of
   * the moved file, where the journal has the file now (in seed 451 the server went down right
   * after the move was flushed, the harness wrote the old path, and the restart's disk check
   * committed the bytes on the moved file).
   *
   * Only when all hold, from the harness's own records and the true store: the revision is a live
   * server-disk revision of an existing file and leaves it where its previous revision had it;
   * the file's line was live at another path before, and since it left that path it only moved,
   * with its content unchanged; the server's plain-file layer wrote that old path while the file
   * was there, and performed no step at the old path or the new one since the file left (the
   * move is not applied); no file is live at the old path now; the harness changed the disk at the
   * old path to exactly these bytes after the file's previous revision was committed, that change
   * is unspent and is the one a disk check would read (`#diskChangeBehind`); and the harness read
   * the disk for the server after that change and before this commit. A move already applied,
   * a disk change older than the move, other bytes, an edit of the file since it left, and a
   * change no disk check read stay unexplained.
   */
  #diskChangeBeforeMoveApplied(revision: CommittedRevision, at: LedgerTime): boolean {
    if (revision.state !== "live" || revision.entryKind !== "server-disk") return false;
    const line = revision.lineBefore;
    const previous = line[line.length - 1];
    if (previous === undefined || previous.state !== "live" || previous.path !== revision.path) {
      return false;
    }
    const last = line.findLastIndex((r) => r.path !== revision.path);
    const old = line[last];
    const moved = line[last + 1];
    if (old === undefined || moved === undefined || old.state !== "live") return false;
    const since = line.slice(last + 1);
    if (since.some((r) => r.state !== "live" || r.contentHash !== old.contentHash)) return false;
    let first = last;
    while (first > 0 && line[first - 1]?.path === old.path && line[first - 1]?.state === "live") {
      first -= 1;
    }
    const written = this.#lastPlainWrite(old.path);
    if (written <= (line[first] as CommittedRevision).commitAt || written >= moved.commitAt) {
      return false;
    }
    if (this.#lastPlainWrite(revision.path) >= moved.commitAt) return false;
    if (this.liveRevisionAt(old.path) !== null) return false;
    const change = this.#diskChangeBehind(old.path, revision.contentHash, at);
    if (change === null || change.at < previous.commitAt) return false;
    if (!this.#log.diskChecks.some((c) => c.at > change.at && c.at < at)) return false;
    this.#spentDiskChanges.add(change.at);
    return true;
  }

  /**
   * FR-038 with FR-027 and Table E (seed 832): as `#diskChangeBeforeMoveApplied`, but the file's content
   * changed after it left the old path. The disk change's base, the last revision written there, is
   * older than that, so the change is a stale edit of the file and its bytes end as its conflict copy.
   *
   * Only when all hold, from the harness's own records and the true store: the revision is a brand-new
   * server-disk conflict copy of the file; the file is live, its line was live at another path before,
   * and its content is another since it left; the server's plain-file layer wrote that old path while
   * the file was there, and performed no step at the old path or the new one since, so what stands at
   * the old path is this file's plain copy, whoever has the path by now; the harness changed the disk
   * there to exactly these bytes after the file left, that change is unspent (`#diskChangeBehind`); and
   * a disk check read it. An applied move, a file with the content it left with, a change older than
   * the move, other bytes, an unread change, a copy of another file and a second copy stay unexplained.
   */
  #staleDiskChangeBeforeMoveApplied(revision: CommittedRevision, at: LedgerTime): boolean {
    if (revision.state !== "live" || revision.entryKind !== "conflict-copy") return false;
    if (revision.lineBefore.length > 0) return false;
    const line = this.lineOf(revision.conflictCopyOf ?? revision.file);
    const current = line.at(-1);
    if (current?.state !== "live" || current.file === revision.file) return false;
    const last = line.findLastIndex((r) => r.path !== current.path);
    const old = line[last];
    const moved = line[last + 1];
    if (old === undefined || moved === undefined || old.state !== "live") return false;
    if (line.slice(last + 1).some((r) => r.state !== "live")) return false;
    if (current.contentHash === old.contentHash) return false;
    let first = last;
    while (first > 0 && line[first - 1]?.path === old.path && line[first - 1]?.state === "live") {
      first -= 1;
    }
    const written = this.#lastPlainWrite(old.path);
    if (written <= (line[first] as CommittedRevision).commitAt || written >= moved.commitAt) {
      return false;
    }
    if (this.#lastPlainWrite(current.path) >= moved.commitAt) return false;
    const change = this.#diskChangeBehind(old.path, revision.contentHash, at);
    if (change === null || change.at < moved.commitAt) return false;
    if (!this.#log.diskChecks.some((c) => c.at > change.at && c.at < at)) return false;
    this.#spentDiskChanges.add(change.at);
    return true;
  }

  /**
   * FR-038 with FR-027 (seed 3054): the harness changed a file's plain copy on disk and told the
   * server so through its disk watcher, naming that file, and a move of the file was committed before
   * the server committed what it read. The change was made to the file's own plain copy while the
   * file was there, so it is the file's, wherever the journal has the file by then.
   *
   * Only when all hold, from the harness's own records and the true store: the revision is a live
   * server-disk revision that leaves the file where its previous revision had it; since the file left
   * its earlier path it only moved, with its content unchanged; the harness changed the disk at that
   * path to exactly these bytes while the file was live there, with no plain-file step of the server
   * there since, and that change is unspent (`#diskChangeBehind`); the harness reported a change at
   * that path, naming this file, to the disk watcher after it and before the move; and a disk check
   * read the disk after it. A change nothing reported before the move, a report of another file, other
   * bytes and a second revision stay unexplained.
   */
  #diskChangeReportedBeforeMove(revision: CommittedRevision, at: LedgerTime): boolean {
    if (revision.state !== "live" || revision.entryKind !== "server-disk") return false;
    const line = revision.lineBefore;
    const previous = line.at(-1);
    if (previous?.state !== "live" || previous.path !== revision.path) return false;
    const last = line.findLastIndex((r) => r.path !== revision.path);
    const old = line[last];
    const moved = line[last + 1];
    if (old === undefined || moved === undefined || old.state !== "live") return false;
    if (line.slice(last + 1).some((r) => r.state !== "live" || r.contentHash !== old.contentHash)) {
      return false;
    }
    const change = this.#diskChangeBehind(old.path, revision.contentHash, at);
    if (change === null || change.at <= old.commitAt || change.at >= moved.commitAt) return false;
    const stepped = this.#log.plainWrites.some(
      (write) => write.path === old.path && write.at > change.at && write.at < at,
    );
    const reported = this.#log.serverOriginChanges.some(
      (c) =>
        c.origin === "disk-watcher" &&
        c.path === old.path &&
        c.file === revision.file &&
        c.at > change.at &&
        c.at < moved.commitAt,
    );
    if (stepped || !reported) return false;
    if (!this.#log.diskChecks.some((c) => c.at > change.at && c.at < at)) return false;
    this.#spentDiskChanges.add(change.at);
    return true;
  }

  /**
   * The server file a rollback removed whose bytes, at its own path, the disk change behind this
   * disk-check revision is: a brand-new file holding exactly those bytes at exactly that path, which
   * continues the removed file, so it is folded into that file's family (`#recordDiskLeftByRollback`
   * in run.ts). Other bytes, another path or a revision of an existing file continue nothing.
   */
  diskChangeContinues(revision: CommittedRevision, at: LedgerTime): FileId | null {
    if (revision.lineBefore.length > 0 || revision.state !== "live") return null;
    const latest = this.#latestDiskChange(revision.path, at);
    if (latest?.continues === undefined || latest.disk.kind !== "file") return null;
    // The disk change was recorded with these bytes at this path only when the removed revision held
    // exactly them there, so the revision continues that file only with the same bytes.
    return latest.disk.contentHash === revision.contentHash ? latest.continues : null;
  }

  /**
   * The server file whose plain file a rollback left at this path (`DiskMutation.continues`), when
   * that is the latest disk change there, it holds exactly these bytes, and the server's plain-file
   * layer wrote nothing at the path since.
   */
  diskStillLeftByRollback(path: VaultPath, contentHash: ContentHash): FileId | null {
    const latest = this.#latestDiskChange(path, this.stamp());
    if (latest?.continues === undefined || latest.disk.kind !== "file") return null;
    if (latest.disk.contentHash !== contentHash) return null;
    return this.#lastPlainWrite(path) < latest.at ? latest.continues : null;
  }

  /**
   * The user deleted this file, or moved it out of the synced set, and no delete has used that.
   *
   * With `behindCopy` null the ask is sought for the logical file's own server file, so the user's
   * removal of an adopted conflict copy does not count: it asks for the copy's file alone
   * (`removedOtherAdoptedCopy`). Otherwise it is sought for a delete that follows a conflict copy
   * (owner decision G) and must pass `behindCopy`, given when the ask was recorded.
   */
  userAskedToDelete(
    device: DeviceId,
    logical: LogicalFileId,
    before: LedgerTime,
    behindCopy: ((askAt: LedgerTime) => boolean) | null = null,
  ): boolean {
    const concerns = (candidate: LogicalFileId | null): boolean =>
      candidate !== null && this.identity.canonical(candidate) === this.identity.canonical(logical);
    const asks = [
      ...this.#log.deletes.filter(
        (d) => d.device === device && (concerns(d.logical) || concerns(this.deleteFollowedAs(d))),
      ),
      ...this.#log.moves.filter(
        (m) => m.device === device && m.leavesSyncedSet && concerns(m.logical),
      ),
    ];
    const own = this.identity.fileOf(logical);
    // A delete or move the device never took in asks it for nothing (FR-045, owner decision F).
    const usable = asks.filter(
      (a) =>
        a.at < before &&
        !this.#spentDeleteAsks.has(a.at) &&
        !this.#unobserved.has(a.at) &&
        (behindCopy === null ? !this.removedOtherAdoptedCopy(a, own) : behindCopy(a.at)),
    );
    const ask =
      (behindCopy === null ? this.#ownAskBeforeCopies(usable, logical, before) : undefined) ??
      this.#ownAskFirst(usable, logical);
    if (ask === undefined) {
      return behindCopy !== null && this.#handBackAskBehindCopy(asks, own, before, behindCopy);
    }
    this.#spentDeleteAsks.add(ask.at);
    if (behindCopy === null) this.#ownDeleteAskSpent.set(ask.at, before);
    return true;
  }

  /** For each ask spent on a delete of the logical file's own server file: when that delete was sent. */
  readonly #ownDeleteAskSpent = new Map<LedgerTime, LedgerTime>();

  /**
   * G9 with owner decision G (seed 2910): the asks are handed out as the deletes are sent, the oldest
   * first. A logical file may have two local files on a device, and the user may delete both: the
   * first one's delete was queued behind a create that only later ended as a conflict copy, so it
   * follows the copy and is sent last, after the delete of the file's own server file took the oldest
   * ask, which is the one that follows the copy. The other ask fits that earlier delete as well: it
   * was made before that delete was sent, is unspent, was taken in by the device, removed no other
   * adopted copy and follows no copy itself. It is given to the earlier delete, and the copy's delete
   * gets its own. Every user delete still explains one sent delete, and every sent delete has one.
   */
  #handBackAskBehindCopy(
    asks: readonly (UserDelete | UserMove)[],
    own: FileId | null,
    before: LedgerTime,
    behindCopy: (askAt: LedgerTime) => boolean,
  ): boolean {
    for (const taken of asks) {
      const sentAt = this.#ownDeleteAskSpent.get(taken.at);
      if (sentAt === undefined || taken.at >= before || this.#unobserved.has(taken.at)) continue;
      if (!behindCopy(taken.at)) continue;
      const other = asks.find(
        (ask) =>
          ask.at < sentAt &&
          !this.#spentDeleteAsks.has(ask.at) &&
          !this.#unobserved.has(ask.at) &&
          !this.removedOtherAdoptedCopy(ask, own) &&
          !behindCopy(ask.at),
      );
      if (other === undefined) continue;
      this.#spentDeleteAsks.add(other.at);
      this.#ownDeleteAskSpent.set(other.at, sentAt);
      this.#ownDeleteAskSpent.delete(taken.at);
      return true;
    }
    return false;
  }

  /**
   * FR-045 with owner decision G (seeds 1379, 1842, 1921, 1002): the user's delete of the logical
   * file's own local file, while an older delete of the same logical file is still unspent because
   * it follows a conflict copy and the copy's delete was not sent yet, or never is. The older one
   * never asks for a delete of the original (`deleteAskFollowsCopy`), so it is passed over.
   *
   * The delete must not follow a copy itself nor be the removal of an adopted copy, the device must
   * have taken it in under no exclusion rule of its own, and the version it removed must be, or
   * continue save by save, one the device wrote to the vault as this logical file's delivered
   * content after every older delete passed over: a local file that came after them, which none of
   * them can have removed. Used up: each user delete explains one delete only.
   */
  userDeletedWrittenBack(device: DeviceId, logical: LogicalFileId, before: LedgerTime): boolean {
    const key = this.identity.canonical(logical);
    const own = this.identity.fileOf(logical);
    const concerns = (candidate: LogicalFileId | null): boolean =>
      candidate !== null && this.identity.canonical(candidate) === key;
    let passed: LedgerTime | null = null;
    for (const ask of this.#log.deletes) {
      if (ask.device !== device || ask.at >= before || !concerns(ask.logical)) continue;
      if (this.#spentDeleteAsks.has(ask.at) || this.#unobserved.has(ask.at)) continue;
      if (this.removedOtherAdoptedCopy(ask, own)) continue;
      if (this.identity.deleteAskFollowsCopy(device, logical, ask.at, before)) {
        passed = ask.at;
        continue;
      }
      const removed = ask.version ?? null;
      if (passed === null || removed === null || this.#deletedUnderRule.has(ask.at)) return false;
      if (!this.identity.continuesWritten(removed, logical, passed)) return false;
      this.#spentDeleteAsks.add(ask.at);
      return true;
    }
    return false;
  }

  /**
   * FR-030 (checker audit A1 finding 1, A2 finding 2): whether this user delete, or move out of
   * the synced set, removed the adopted conflict copy of a copy file other than `file` on its
   * device. The ledger keeps an adopted copy's local file under the original's logical file, so the
   * user's removal of it is recorded as that logical file's. It asks for a delete of the copy's
   * server file (`adoptedCopyDelete`), never of the original's own, which the device holds in
   * another local file the user did not touch.
   *
   * Told from the harness's own records only, as `adoptedCopyDelete` tells it: the copy was
   * acknowledged to this device before the removal, it stood at the path the user emptied, and for
   * a delete the version removed there is the copied one or a later save of it. A move out records
   * no version, so it counts only while the user had not already removed that adopted copy
   * (`#adoptedCopyGoneBefore`): one local file leaves once.
   */
  removedOtherAdoptedCopy(ask: UserDelete | UserMove, file: FileId | null): boolean {
    if (ask.logical === null) return false;
    for (const copy of this.identity.familyOf(ask.logical)) {
      if (copy === file || !this.identity.isConflictCopyFile(copy)) continue;
      if (!this.#removedAdoptedCopy(ask.device, copy, ask)) continue;
      if (!("fromPath" in ask)) return true;
      if (!this.#adoptedCopyGoneBefore(ask.device, copy, ask.at)) return true;
    }
    return false;
  }

  /**
   * Whether `ask` is the user's removal, on this device, of the adopted copy that copy file `file`
   * is there: the conditions `adoptedCopyDelete` asks of each user delete and move out.
   */
  #removedAdoptedCopy(device: DeviceId, file: FileId, ask: UserDelete | UserMove): boolean {
    if ("fromPath" in ask) {
      return (
        ask.leavesSyncedSet &&
        ask.logical !== null &&
        this.#copyStoodAt(device, file, {
          at: ask.at,
          path: ask.fromPath,
          logical: ask.logical,
        }) &&
        this.identity.adoptedCopy(device, ask.logical, file, ask.at)
      );
    }
    return (
      ask.version !== undefined &&
      ask.version !== null &&
      this.#copyStoodAt(device, file, ask) &&
      (this.identity.adoptedVersionOf(device, file, ask.version, ask.at) ||
        // FR-073 (seed 1029): so it is the copy this device's own cold-start offer became, when the
        // device moved that local file to the copy's path itself.
        (ask.logical !== null &&
          this.identity.adoptedOfferOf(
            device,
            file,
            { logical: ask.logical, version: ask.version },
            ask.at,
          )))
    );
  }

  /**
   * Whether the user had already removed the adopted copy `file` on this device before `at`: by a
   * delete of the copied version or a later save of it, wherever it lay, or by a move out of the
   * synced set from where the copy stood. Taken in by the device or not, the local file was gone.
   */
  #adoptedCopyGoneBefore(device: DeviceId, file: FileId, at: LedgerTime): boolean {
    return (
      this.#log.deletes.some(
        (d) =>
          d.device === device &&
          d.at < at &&
          d.version !== undefined &&
          d.version !== null &&
          this.identity.adoptedVersionOf(device, file, d.version, d.at),
      ) ||
      this.#log.moves.some(
        (m) => m.device === device && m.at < at && this.#removedAdoptedCopy(device, file, m),
      )
    );
  }

  /**
   * FR-030 (seed 578): the user's delete, on this device, of the adopted copy that copy file `file`
   * is there. The copy of a version of the deleted file was acknowledged as `file` before the user
   * deleted it, the user deleted it at the path `file` then had, and the version deleted is the
   * copied one or a later save of it. A delete the device never took in asks for nothing (decision
   * F). `usable` filters the deletes still unspent. Undefined when none is.
   */
  adoptedCopyDelete(
    device: DeviceId,
    file: FileId,
    before: LedgerTime,
    usable: (ask: UserDelete | UserMove) => boolean = (ask) => !this.#spentDeleteAsks.has(ask.at),
  ): UserDelete | UserMove | undefined {
    return (
      this.#log.deletes.find(
        (ask) =>
          ask.device === device &&
          ask.at < before &&
          usable(ask) &&
          !this.#unobserved.has(ask.at) &&
          this.#removedAdoptedCopy(device, file, ask),
      ) ??
      // FR-045 (seed 246): a user's move of the adopted copy out of the synced set is sent as a
      // delete of the copy's file. The move is the user's own, it leaves the synced set, and it
      // starts at the path the copy stood at; the ledger holds it under the original's logical
      // file, which the copy was adopted for. A move the device made itself is never recorded here.
      this.#log.moves.find(
        (ask) =>
          ask.device === device &&
          ask.at < before &&
          usable(ask) &&
          !this.#unobserved.has(ask.at) &&
          this.#removedAdoptedCopy(device, file, ask),
      ) ??
      [
        ...this.#log.deletes.filter((ask) => !this.#deletedUnderRule.has(ask.at)),
        ...this.#log.moves.filter((ask) => ask.leavesSyncedSet),
      ].find(
        (ask) =>
          ask.device === device &&
          ask.at < before &&
          usable(ask) &&
          !this.#unobserved.has(ask.at) &&
          this.#removedUploadedCopy(device, file, ask, before),
      )
    );
  }

  /**
   * FR-030 (seeds 2523, 1649 and 2869): whether `ask` took away the adopted copy of copy file `file`
   * where the device kept it at the user's own path, the original's, which the copy's server line
   * never had. The device keeps it there when it holds no content of the original for that path.
   * The path alone does not tell that from the original's local file, so the local file's own
   * uploads must: before the delete was sent, this device had acknowledged an edit of `file` that
   * carried the version taken away, or one it replaced save by save, itself the copied content or a
   * later save of it. So the user took away the very local file the device had been sending to
   * `file`. The copy must have had no other local file on this device then. A delete or rename made
   * under a rule excluding the path asks for nothing (FR-045).
   */
  #removedUploadedCopy(
    device: DeviceId,
    file: FileId,
    ask: UserDelete | UserMove,
    before: LedgerTime,
  ): boolean {
    const taken = "fromPath" in ask ? this.#movedVersions.get(ask.at) : ask.version;
    if (taken === undefined || taken === null) return false;
    const member = this.identity.linkOf(file);
    if (member === null || this.identity.pathOf(member, device, ask.at) !== null) return false;
    if (!this.identity.adoptedVersionOf(device, file, taken, ask.at)) return false;
    return this.editsAcknowledged(device, file, before).some(
      (edit) =>
        this.identity.savedAfter(taken, edit.version) &&
        this.identity.adoptedVersionOf(device, file, edit.version, ask.at),
    );
  }

  /**
   * INV-3 (seeds 5338, 5672): whether the local file the device removed was the adopted copy `file`,
   * which the user's own renames had taken to `removal.path` from a path the copy's server line had
   * (`#copyStoodAt`). The device had the renames queued and not committed, so the journaled delete
   * of the copy names the path the server knew.
   */
  adoptedCopyMovedTo(
    device: DeviceId,
    file: FileId,
    removal: Pick<UserDelete, "at" | "path" | "logical">,
  ): boolean {
    return this.#copyStoodAt(device, file, removal);
  }

  /**
   * FR-030 (seed 269): whether the adopted copy `file` stood, on this device, at the path the user
   * deleted. That is the copy's server path then, or the path the user's own renames of the deleted
   * file on this device took it to, starting from a path the copy had had: the device binds the
   * copy where the user put it at once, and may not have sent the move yet, or the server may have
   * refused it. A rename the device never took in moves nothing for it (owner decision F).
   */
  #copyStoodAt(
    device: DeviceId,
    file: FileId,
    ask: Pick<UserDelete, "at" | "path" | "logical">,
  ): boolean {
    if (this.#revisionBefore(file, ask.at)?.path === ask.path) return true;
    if (ask.logical === null) return false;
    const deleted = this.identity.canonical(ask.logical);
    const line = this.#lines.get(file) ?? [];
    let at: VaultPath | null = null;
    for (const move of this.#log.moves) {
      if (move.device !== device || move.at >= ask.at || move.leavesSyncedSet) continue;
      if (move.logical === null || this.identity.canonical(move.logical) !== deleted) continue;
      if (this.#unobserved.has(move.at)) continue;
      const from =
        at !== null
          ? move.fromPath === at
          : line.some((r) => r.commitAt < move.at && r.path === move.fromPath);
      if (from) at = move.toPath;
    }
    if (at === ask.path) return true;
    // Seed 1002: the server committed this device's own move of the copy to that path, and one
    // local file has stood there from before that commit to the user's delete. What the server did
    // with the copy since, the device had not applied to it.
    const left = this.#deleteLeftAt.get(ask.at);
    // Seed 5008: so it is where the device's own rename had put the adopted copy, the very path the
    // copy was committed at, and one local file stood there from that rename to the delete.
    const adoptedAt = this.#log.localMoves.find(
      (move) =>
        move.device === device &&
        move.toPath === ask.path &&
        move.at < ask.at &&
        left !== undefined &&
        line[0]?.path === ask.path &&
        line[0].commitAt < move.at &&
        this.identity.stoodThrough(device, ask.path, move.at, left),
    );
    if (adoptedAt !== undefined) return true;
    return (
      left !== undefined &&
      line.some((r) => {
        if (r.path !== ask.path || r.state !== "live" || r.commitAt >= ask.at) return false;
        const sent = this.sentOperation(r.operationId);
        if (sent === null || sent.device !== device) return false;
        if (sent.kind !== "move" && sent.kind !== "folder-move") return false;
        return this.identity.stoodThrough(device, ask.path, r.commitAt, left);
      })
    );
  }

  /**
   * FR-068: the device version behind the latest merge this device sent before `before` whose merged
   * content is `mergedHash`, when the merge double computed it. Null when there is none.
   */
  queuedMergeProvenance(
    device: DeviceId,
    mergedHash: ContentHash,
    before: LedgerTime,
  ): VersionRef | null {
    const merge = this.#log.sent
      .filter(
        (sent) =>
          sent.device === device &&
          sent.kind === "merge" &&
          sent.contentHash === mergedHash &&
          sent.at < before &&
          sent.provenance !== null &&
          this.#log.mergeInputs.some((input) => input.operationId === sent.operationId),
      )
      .at(-1);
    return merge?.provenance ?? null;
  }

  /** When this device's last cold-start reconcile before `before` began, or null. */
  lastReconcileStart(device: DeviceId, before: LedgerTime): LedgerTime | null {
    const start = this.#log.reconcileStarts.findLast(
      (event) => event.device === device && event.at < before,
    );
    return start?.at ?? null;
  }

  /** Whether a reconcile of this device that began after `after` was open between two times. */
  reconcileOpenDuring(
    device: DeviceId,
    after: LedgerTime,
    from: LedgerTime,
    until: LedgerTime,
  ): boolean {
    return this.#log.reconcileStarts.some((start) => {
      if (start.device !== device || start.at <= after || start.at >= until) return false;
      const finish = this.#log.reconcileFinishes.find(
        (f) => f.device === device && f.at > start.at,
      );
      return finish === undefined || finish.at > from;
    });
  }

  /** When this device last durably took in the entry at this sequence before `before`, or null. */
  entryTakenInAt(device: DeviceId, seq: Seq, before: LedgerTime): LedgerTime | null {
    const entry = this.#log.applied.findLast(
      (applied) => applied.device === device && applied.seq === seq && applied.at < before,
    );
    return entry?.at ?? null;
  }

  /** `adoptedCopyDelete`, used up: each user delete explains one delete only. */
  userDeletedAdoptedCopy(device: DeviceId, file: FileId, before: LedgerTime): boolean {
    const ask = this.adoptedCopyDelete(device, file, before);
    if (ask === undefined) return false;
    this.#spentDeleteAsks.add(ask.at);
    return true;
  }

  /**
   * FR-068, owner decision P (2026-11-23): whether the user deleted this logical file on this
   * device after `after` and before `before`, in a delete the device took in. Nothing is used up:
   * the reconcile discards the delete, so it explains no delete operation here.
   */
  userDeletedBetween(
    device: DeviceId,
    logical: LogicalFileId,
    after: LedgerTime,
    before: LedgerTime,
  ): boolean {
    const target = this.identity.canonical(logical);
    return this.#log.deletes.some(
      (d) =>
        d.device === device &&
        d.at > after &&
        d.at < before &&
        d.logical !== null &&
        this.identity.canonical(d.logical) === target &&
        !this.#unobserved.has(d.at),
    );
  }

  /** The hashes a device asked of `path` inside a finished cold-start reconcile that began after `after`. */
  hashedInReconcile(
    device: DeviceId,
    path: VaultPath,
    after: LedgerTime,
  ): readonly {
    readonly at: LedgerTime;
    readonly began: LedgerTime;
    readonly contentHash: ContentHash | null;
  }[] {
    const looks = this.#hashChecks.get(`${device} ${path}`) ?? [];
    return looks.flatMap((look) => {
      const start = this.#log.reconcileStarts.findLast(
        (e) => e.device === device && e.at < look.at,
      );
      if (start === undefined || start.at <= after) return [];
      const finish = this.#log.reconcileFinishes.find(
        (e) => e.device === device && e.at > start.at,
      );
      if (finish === undefined || finish.at <= look.at) return [];
      return [{ at: look.at, began: start.at, contentHash: look.contentHash }];
    });
  }

  /** The user's last move of this logical file on this device before `before` took it out to `path`, taken in. */
  movedOutTo(
    device: DeviceId,
    logical: LogicalFileId,
    path: VaultPath,
    before: LedgerTime,
  ): boolean {
    const target = this.identity.canonical(logical);
    const last = this.#log.moves.findLast(
      (m) =>
        m.device === device &&
        m.at < before &&
        m.logical !== null &&
        this.identity.canonical(m.logical) === target,
    );
    if (last === undefined || this.#unobserved.has(last.at)) return false;
    return last.leavesSyncedSet && last.toPath === path;
  }

  /**
   * An acknowledgement this device had before `before`, or its clone source had before the copy, named a
   * revision of `file` at `path` (decision AP).
   */
  acknowledgedAt(device: DeviceId, file: FileId, path: VaultPath, before: LedgerTime): boolean {
    return this.#log.acknowledgements.some((ack) => {
      if (ack.at >= before || !isValidAcknowledgement(ack)) return false;
      if (ack.device !== device && !this.cloneHolds(device, ack.device, ack.at)) return false;
      const named = this.revision(ack.revision);
      return named?.file === file && named.path === path;
    });
  }

  /**
   * The device's own last move onto `path` before `before`, of exactly these bytes, when it has moved
   * nothing from there since, and the last read there since returned `version`. Null otherwise.
   */
  ownMoveStands(
    device: DeviceId,
    path: VaultPath,
    contentHash: ContentHash,
    version: VersionId,
    before: LedgerTime,
  ): { readonly at: LedgerTime; readonly from: VaultPath } | null {
    const move = this.#log.localMoves.findLast(
      (m) => m.device === device && m.at < before && (m.toPath === path || m.fromPath === path),
    );
    if (move === undefined || move.toPath !== path || move.contentHash !== contentHash) return null;
    const read = this.#log.vaultReads.findLast(
      (r) => r.device === device && r.path === path && r.at > move.at && r.at < before,
    );
    if (read?.version?.version !== version) return null;
    return { at: move.at, from: move.fromPath };
  }

  /** The device durably queued, after `after`, a move of this logical file to `path`. */
  moveQueuedTo(
    device: DeviceId,
    logical: LogicalFileId,
    path: VaultPath,
    after: LedgerTime,
  ): boolean {
    const target = this.identity.canonical(logical);
    return this.#pathOperationsQueued.some(
      (q) =>
        q.device === device &&
        q.kind === "move" &&
        q.at > after &&
        (q.toPaths ?? []).includes(path) &&
        q.logicals.some((l) => this.identity.canonical(l) === target),
    );
  }

  /**
   * Seed 474: the device read `version` of this logical file at `path`, the user then deleted the file
   * there in a delete the device took in, and after it queued the create at `queuedAt` and before
   * `before` the device durably queued a delete of the file. Returns when it read it, or null.
   */
  deletedAfterRead(
    device: DeviceId,
    logical: LogicalFileId,
    path: VaultPath,
    version: VersionId,
    queuedAt: LedgerTime,
    before: LedgerTime,
  ): LedgerTime | null {
    const target = this.identity.canonical(logical);
    const of = (other: LogicalFileId): boolean => this.identity.canonical(other) === target;
    const deleted = this.#log.deletes.findLast(
      (d) => d.device === device && d.path === path && d.at < queuedAt,
    );
    if (deleted === undefined || deleted.logical === null || !of(deleted.logical)) return null;
    if (this.#unobserved.has(deleted.at)) return null;
    const read = this.#log.vaultReads.findLast(
      (r) => r.device === device && r.path === path && r.at < deleted.at,
    );
    if (read === undefined || read.version?.version !== version) return null;
    const queued = this.#pathOperationsQueued.some(
      (q) =>
        q.device === device &&
        q.kind === "delete" &&
        q.at > queuedAt &&
        q.at < before &&
        q.logicals.some(of),
    );
    return queued ? read.at : null;
  }

  /**
   * FR-068, decision AB (2026-11-23, seed 680): whether the user deleted this logical file on this
   * device after `after` and before `before` while the device was down, in a delete the device
   * never took in. As for `userDeletedBetween`, nothing is used up.
   */
  userDeletedWhileDownBetween(
    device: DeviceId,
    logical: LogicalFileId,
    after: LedgerTime,
    before: LedgerTime,
  ): boolean {
    const target = this.identity.canonical(logical);
    return this.#log.deletes.some(
      (d) =>
        d.device === device &&
        d.at > after &&
        d.at < before &&
        d.logical !== null &&
        this.identity.canonical(d.logical) === target &&
        this.#unobserved.has(d.at) &&
        this.downSince(device, -1, d.at),
    );
  }

  /**
   * FR-068 and FR-136, decision AB as the orchestrator extended it (2026-11-27; seed 709): whether
   * the user deleted this logical file on this device after `after` and before `before` while the
   * device was up, in a delete a crash discarded before the device took it in. Only when the
   * device's own durable store then said so: after the first restart since that crash, and before
   * `before`, it put a missing item with no hold for a server file of this logical file, at the very
   * path the user deleted it from (FR-119: a file absent at the startup scan is missing, and no
   * delete is inferred). A delete the device lost while it ran, or whose file it did not report
   * missing after the restart, is not this case. Nothing is used up.
   */
  userDeleteLostToCrashBetween(
    device: DeviceId,
    logical: LogicalFileId,
    after: LedgerTime,
    before: LedgerTime,
  ): boolean {
    const target = this.identity.canonical(logical);
    return this.#log.deletes.some((d) => {
      if (d.device !== device || d.at <= after || d.at >= before || d.logical === null)
        return false;
      if (this.identity.canonical(d.logical) !== target || !this.#unobserved.has(d.at))
        return false;
      if (this.downSince(device, -1, d.at)) return false;
      const crash = this.#log.crashes.find((c) => c.device === device && c.at > d.at);
      if (crash === undefined) return false;
      const restart = this.#log.restarts.find((r) => r.device === device && r.at > crash.at);
      if (restart === undefined) return false;
      return this.#missingItemsPut.some(
        (m) =>
          m.device === device &&
          m.at >= restart.at &&
          m.at < before &&
          m.path === d.path &&
          this.identity.canonical(m.logical) === target,
      );
    });
  }

  /**
   * FR-068, decisions P and AC together (seed 303 at 218 actions): whether the user deleted this
   * logical file on this device after `after` and before `before` at a path a selective-sync rule
   * of that device covered then, as the harness recorded the rule and the delete. The device sends
   * no delete for such a file (FR-045, decision AC) and keeps its queued work, so the delete is
   * judged never taken in though the device ran. As for `userDeletedBetween`, nothing is used up.
   */
  userDeletedUnderRuleBetween(
    device: DeviceId,
    logical: LogicalFileId,
    after: LedgerTime,
    before: LedgerTime,
  ): boolean {
    const target = this.identity.canonical(logical);
    return this.#log.deletes.some(
      (d) =>
        d.device === device &&
        d.at > after &&
        d.at < before &&
        d.logical !== null &&
        this.identity.canonical(d.logical) === target &&
        this.#deletedUnderRule.has(d.at),
    );
  }

  /**
   * Whether an acknowledging outcome reached this device for this operation before `before`. A
   * `stale` or `conflict` answer acknowledges nothing: the item stays queued to be resolved.
   */
  acknowledgedBefore(device: DeviceId, operationId: OperationId, before: LedgerTime): boolean {
    return this.#log.acknowledgements.some(
      (ack) =>
        ack.device === device &&
        ack.operationId === operationId &&
        ack.at < before &&
        ACKNOWLEDGING_OUTCOMES.includes(ack.outcome),
    );
  }

  /** The version at the path the user's delete recorded at `at` emptied, or null when unknown. */
  deletedVersionAt(device: DeviceId, at: LedgerTime): VersionId | null {
    return this.#log.deletes.find((d) => d.device === device && d.at === at)?.version ?? null;
  }

  /**
   * When the user delete or move out of the synced set that `userAskedToDelete` would use next was
   * recorded, or null when there is none. Nothing is used up (owner decision G). `behindCopy` as
   * for `userAskedToDelete`.
   */
  nextDeleteAskAt(
    device: DeviceId,
    logical: LogicalFileId,
    before: LedgerTime,
    behindCopy: ((askAt: LedgerTime) => boolean) | null = null,
  ): LedgerTime | null {
    const concerns = (candidate: LogicalFileId | null): boolean =>
      candidate !== null && this.identity.canonical(candidate) === this.identity.canonical(logical);
    const asks = [
      ...this.#log.deletes.filter(
        (d) => d.device === device && (concerns(d.logical) || concerns(this.deleteFollowedAs(d))),
      ),
      ...this.#log.moves.filter(
        (m) => m.device === device && m.leavesSyncedSet && concerns(m.logical),
      ),
    ];
    const own = this.identity.fileOf(logical);
    const usable = asks.filter(
      (a) =>
        a.at < before &&
        !this.#spentDeleteAsks.has(a.at) &&
        !this.#unobserved.has(a.at) &&
        (behindCopy === null ? !this.removedOtherAdoptedCopy(a, own) : behindCopy(a.at)),
    );
    const ask =
      (behindCopy === null ? this.#ownAskBeforeCopies(usable, logical, before) : undefined) ??
      this.#ownAskFirst(usable, logical);
    return ask?.at ?? null;
  }

  /**
   * Whether one cold-start reconcile of this device was open at both ledger times: it began before
   * the earlier one, and neither finished nor began again before the later one.
   */
  inOneReconcile(device: DeviceId, first: LedgerTime, second: LedgerTime): boolean {
    const [from, to] = first <= second ? [first, second] : [second, first];
    const mine = (events: readonly DeviceEvent[]): DeviceEvent[] =>
      events.filter((e) => e.device === device && e.at < to);
    const start = mine(this.#log.reconcileStarts).at(-1);
    if (start === undefined || start.at >= from) return false;
    return ![...mine(this.#log.reconcileFinishes), ...mine(this.#log.reconcileRestarts)].some(
      (e) => e.at > start.at,
    );
  }

  /**
   * Whether this device was inside a cold-start reconcile at both ledger times and at every time between
   * them: one began before the earlier and none finished before the later. A crash, or the reconcile
   * beginning again, ends none: the device records no vault event until one finishes.
   */
  reconcileOpenThrough(device: DeviceId, first: LedgerTime, second: LedgerTime): boolean {
    const [from, to] = first <= second ? [first, second] : [second, first];
    const start = this.#log.reconcileStarts.findLast((e) => e.device === device && e.at < from);
    if (start === undefined) return false;
    return !this.#log.reconcileFinishes.some(
      (e) => e.device === device && e.at > start.at && e.at < to,
    );
  }

  /** The device's last cold-start reconcile that began and finished before this time, or null. */
  reconcileBefore(
    device: DeviceId,
    at: LedgerTime,
  ): { readonly start: LedgerTime; readonly finish: LedgerTime } | null {
    const start = this.#log.reconcileStarts.filter((e) => e.device === device && e.at < at).at(-1);
    if (start === undefined) return null;
    const finish = this.#log.reconcileFinishes.find((e) => e.device === device && e.at > start.at);
    if (finish === undefined || finish.at >= at) return null;
    return { start: start.at, finish: finish.at };
  }

  /** Whether the device sent a reconcile offer of this logical file's bytes in that reconcile. */
  offeredInReconcile(
    device: DeviceId,
    logical: LogicalFileId,
    window: { readonly start: LedgerTime; readonly finish: LedgerTime },
  ): boolean {
    return this.offersInReconcile(device, logical, window).length > 0;
  }

  /** The reconcile offers of this logical file's bytes the device sent in that reconcile. */
  offersInReconcile(
    device: DeviceId,
    logical: LogicalFileId,
    window: { readonly start: LedgerTime; readonly finish: LedgerTime },
  ): readonly SentOperation[] {
    const target = this.identity.canonical(logical);
    const offers: SentOperation[] = [];
    for (const sent of this.#sentById.values()) {
      if (sent.device !== device || sent.kind !== "reconcile-offer" || sent.provenance === null) {
        continue;
      }
      if (sent.at < window.start || sent.at > window.finish) continue;
      if (this.identity.canonical(sent.provenance.logical) === target) offers.push(sent);
    }
    return offers;
  }

  /**
   * Whether the user moved this file to this path on this device during that reconcile, and the
   * device queued no move of the file between that move and `before` (owner decision J).
   */
  unrecordedMoveInto(
    device: DeviceId,
    logical: LogicalFileId,
    path: VaultPath,
    window: { readonly start: LedgerTime; readonly finish: LedgerTime },
    before: LedgerTime,
  ): boolean {
    return this.#unrecordedMovesInto(device, logical, path, window, before).length > 0;
  }

  /**
   * Owner decision J (seed 686, device B): whether one of those moves was made before the reconcile
   * reached the file. After the move, in that reconcile, the device was answered a download of a
   * revision of `file` at exactly the path the user moved the file from, and then wrote that content
   * there. Told from the wire and the vault double only. The user may have moved the file more than
   * once before the reconcile reached it, and the server then holds it where an earlier of those
   * moves began (seed 1658), so the path may be where any of the moves that led there began.
   */
  fetchedWhereMovedFrom(
    device: DeviceId,
    logical: LogicalFileId,
    file: FileId,
    path: VaultPath,
    window: { readonly start: LedgerTime; readonly finish: LedgerTime },
    before: LedgerTime,
  ): boolean {
    return this.#unrecordedMovesInto(device, logical, path, window, before).some((move) => {
      const inside = (e: { readonly device: DeviceId; readonly at: LedgerTime }): boolean =>
        e.device === device && e.at > move.at && e.at <= window.finish;
      const left = this.#leftOnTheWay(device, logical, move);
      return this.#downloads.some((d) => {
        if (!inside(d) || d.revision === null) return false;
        const fetched = this.revision(d.revision);
        if (fetched?.file !== file) return false;
        // Or where the server had moved it meanwhile, away from where the user put it (seed 5890).
        if (!left.has(fetched.path) && fetched.path === path) return false;
        return this.#localWrites.some(
          (w) =>
            inside(w) &&
            w.at > d.at &&
            w.path === fetched.path &&
            w.contentHash === fetched.contentHash,
        );
      });
    });
  }

  /**
   * Decisions I and J (seed 5736): the reconcile in `window` was open while a selective-sync rule of
   * the device covered where the user's move to `path` in it began, and the rule had ended before
   * that move. Such a reconcile drops the binding there and offers nothing from the folder, so the
   * waiting rename moved no file the device holds, and it records the moved file as a new one.
   */
  excludedWhereMovedFrom(
    device: DeviceId,
    logical: LogicalFileId,
    path: VaultPath,
    window: { readonly start: LedgerTime; readonly finish: LedgerTime },
    before: LedgerTime,
  ): boolean {
    return this.#unrecordedMovesInto(device, logical, path, window, before).some((move) => {
      const lifted = this.exclusionLiftedBefore(device, move.fromPath, move.at);
      return lifted !== null && lifted.began < window.start && lifted.ended >= window.start;
    });
  }

  /** Where the user's move began, and each earlier user move of the file that led there. */
  #leftOnTheWay(device: DeviceId, logical: LogicalFileId, move: UserMove): ReadonlySet<VaultPath> {
    const target = this.identity.canonical(logical);
    const left = new Set([move.fromPath]);
    let next = move;
    for (;;) {
      const at = next;
      const earlier = this.#log.moves.findLast(
        (m) =>
          m.device === device &&
          m.at < at.at &&
          m.logical !== null &&
          this.identity.canonical(m.logical) === target,
      );
      if (earlier === undefined || earlier.toPath !== at.fromPath) return left;
      left.add(earlier.fromPath);
      next = earlier;
    }
  }

  #unrecordedMovesInto(
    device: DeviceId,
    logical: LogicalFileId,
    path: VaultPath,
    window: { readonly start: LedgerTime; readonly finish: LedgerTime },
    before: LedgerTime,
  ): readonly UserMove[] {
    const target = this.identity.canonical(logical);
    const concerns = (l: LogicalFileId | null): boolean =>
      l !== null && this.identity.canonical(l) === target;
    return this.#log.moves.filter(
      (move) =>
        move.device === device &&
        move.toPath === path &&
        move.at >= window.start &&
        move.at <= window.finish &&
        concerns(move.logical) &&
        !this.#pathOperationsQueued.some(
          (q) =>
            q.device === device &&
            q.at > move.at &&
            q.at < before &&
            q.kind !== "delete" &&
            q.logicals.some(concerns),
        ),
    );
  }

  /**
   * FR-068 under owner decision J (seed 507): whether the user's own moves took this logical file
   * on this device from `from` to `to`, another path, inside the cold-start reconcile that was
   * open when the device sent an offer at `offeredAt`, before that offer, and that reconcile was
   * still the open one at `before`. Each move starts where the last ended, and none leaves the
   * synced set. Only the harness's records of the moves and of the reconcile decide this.
   */
  userMovedInOpenReconcile(
    device: DeviceId,
    logical: LogicalFileId,
    from: VaultPath,
    to: VaultPath,
    offeredAt: LedgerTime,
    before: LedgerTime,
  ): boolean {
    if (from === to || offeredAt >= before) return false;
    const mine = <T extends DeviceEvent>(events: readonly T[]): T[] =>
      events.filter((e) => e.device === device && e.at < before);
    const start = mine(this.#log.reconcileStarts).at(-1);
    if (start === undefined || start.at >= offeredAt) return false;
    if (mine(this.#log.reconcileFinishes).some((e) => e.at > start.at)) return false;
    const target = this.identity.canonical(logical);
    let where = from;
    for (const move of this.#log.moves) {
      if (move.device !== device || move.at <= start.at || move.at >= offeredAt) continue;
      if (move.logical === null || this.identity.canonical(move.logical) !== target) continue;
      if (move.fromPath !== where) continue;
      if (move.leavesSyncedSet) return false;
      where = move.toPath;
    }
    return where === to;
  }

  /**
   * FR-068 under decisions P, AB and J: whether the user moved this logical file on this device from
   * `from`, after `after` and before `before`, in a move the device durably queued no move or folder
   * move of the file for since. Only three such moves count: one out of the synced set the device
   * took in, as the user's delete (FR-045) whose queued delete a reconcile discards (P); one made
   * while the device was down, judged never taken in (AB); and one made inside the cold-start
   * reconcile that was open at `before` (J). Only the harness's records decide this, and nothing is
   * used up.
   */
  userMovedQueuedWorkAway(
    device: DeviceId,
    logical: LogicalFileId,
    from: VaultPath,
    after: LedgerTime,
    before: LedgerTime,
  ): boolean {
    const target = this.identity.canonical(logical);
    const concerns = (l: LogicalFileId | null): boolean =>
      l !== null && this.identity.canonical(l) === target;
    const opened = this.#log.reconcileStarts.findLast((e) => e.device === device && e.at < before);
    const open =
      opened !== undefined &&
      !this.#log.reconcileFinishes.some(
        (e) => e.device === device && e.at > opened.at && e.at < before,
      );
    return this.#log.moves.some((move) => {
      if (move.device !== device || move.fromPath !== from || !concerns(move.logical)) return false;
      if (move.at <= after || move.at >= before) return false;
      const queued = this.#pathOperationsQueued.some(
        (q) =>
          q.device === device &&
          q.at > move.at &&
          q.at < before &&
          q.kind !== "delete" &&
          q.logicals.some(concerns),
      );
      if (queued) return false;
      if (move.leavesSyncedSet && !this.#unobserved.has(move.at)) return true;
      if (this.#unobserved.has(move.at) && this.downSince(device, -1, move.at)) return true;
      if (this.#moveLostToCrash(move, target, before)) return true;
      return open && move.at > opened.at;
    });
  }

  /**
   * Decision AB for a move as it stands for a delete (`userDeleteLostToCrashBetween`, seed 709; seeds
   * 3254, 4582, 5019): the user moved the file while the device ran, a crash discarded the rename
   * before the device took it in, and after the first restart since, before `before`, the device
   * durably put a missing item of the file at the very path the move left. A move the device took in,
   * and one whose file it did not report missing there, is not this case.
   */
  #moveLostToCrash(move: UserMove, target: LogicalFileId, before: LedgerTime): boolean {
    const { device } = move;
    if (!this.#unobserved.has(move.at) || this.downSince(device, -1, move.at)) return false;
    const crash = this.#log.crashes.find((c) => c.device === device && c.at > move.at);
    if (crash === undefined) return false;
    const restart = this.#log.restarts.find((r) => r.device === device && r.at > crash.at);
    if (restart === undefined) return false;
    return this.#missingItemsPut.some(
      (m) =>
        m.device === device &&
        m.at >= restart.at &&
        m.at < before &&
        m.path === move.fromPath &&
        this.identity.canonical(m.logical) === target,
    );
  }

  /**
   * FR-119 (seed 2459): after the device's own move of this file to `path` a crash came before the
   * device recorded it, and the user saved over the file while the device was down. The device then
   * recorded the file missing where its binding still had it and durably queued a create of the very
   * local file at `path`, so for it that local file is a new file and the missing one is gone,
   * whatever the user does with the new file afterwards. Only when, before `before`, the harness's
   * record of the device's own move has the file brought to `path`, the device then restarted, it
   * durably put the file's missing item at that move's source or target, and it durably queued a
   * create at `path` holding a version of this logical file. Then when, and the bytes that move
   * took: what the device last had of the missing file.
   */
  recordedApartOverMissing(
    device: DeviceId,
    logical: LogicalFileId,
    path: VaultPath,
    before: LedgerTime,
  ): { readonly at: LedgerTime; readonly contentHash: ContentHash } | null {
    const target = this.identity.canonical(logical);
    const brought = this.#log.localMoves.findLast(
      (m) => m.device === device && m.toPath === path && m.at < before,
    );
    if (brought === undefined) return null;
    const queued = this.#log.editsRecorded.some(
      (edit) =>
        edit.device === device &&
        edit.createdAt === path &&
        edit.at > brought.at &&
        edit.at < before &&
        edit.version !== null &&
        this.identity.canonical(edit.version.logical) === target,
    );
    if (!queued || !this.restartedBetween(device, brought.at, before)) return null;
    const missing = this.#missingItemsPut.some(
      (put) =>
        put.device === device &&
        (put.path === path || put.path === brought.fromPath) &&
        put.at > brought.at &&
        put.at < before &&
        this.identity.canonical(put.logical) === target,
    );
    return missing ? { at: brought.at, contentHash: brought.contentHash } : null;
  }

  /** When the device durably queued this operation's content, or null when it did not. */
  copyQueuedAt(device: DeviceId, operationId: OperationId): LedgerTime | null {
    const item = this.#log.editsRecorded.find(
      (edit) => edit.device === device && edit.operationId === operationId,
    );
    return item?.at ?? null;
  }

  /**
   * FR-068 with FR-119 (seed 1512): the path the device's reconcile offers the queued content of a
   * missing file at. The user moved the file from `from`, or deleted it there (seed 5431), while the
   * device was down, in an action judged never taken in, so the device recorded it missing and kept its binding; and the last response
   * that told the device where `file` is, before the reconcile open at `before` began and after that
   * move, names `path`: the pulled move took the missing file's binding there.
   */
  missingFollowedTo(
    device: DeviceId,
    logical: LogicalFileId,
    file: FileId,
    from: VaultPath,
    path: VaultPath,
    before: LedgerTime,
  ): boolean {
    const target = this.identity.canonical(logical);
    const opened = this.#log.reconcileStarts.findLast((e) => e.device === device && e.at < before);
    if (opened === undefined) return false;
    const last = this.#log.delivered.findLast(
      (d) => d.device === device && d.file === file && d.at < opened.at,
    );
    if (last === undefined || last.path !== path) return false;
    const deleted = this.#log.deletes.some(
      (d) =>
        d.device === device &&
        d.path === from &&
        d.logical !== null &&
        this.identity.canonical(d.logical) === target &&
        d.at < last.at &&
        this.#unobserved.has(d.at) &&
        this.downSince(device, -1, d.at),
    );
    if (deleted) return true;
    return this.#log.moves.some(
      (m) =>
        m.device === device &&
        m.fromPath === from &&
        m.logical !== null &&
        this.identity.canonical(m.logical) === target &&
        m.at < last.at &&
        ((this.#unobserved.has(m.at) && this.downSince(device, -1, m.at)) ||
          this.#moveLostToCrash(m, target, opened.at)),
    );
  }

  /**
   * A rollback removed every revision of this server file from the current history: the file was
   * committed once and the server no longer has it at all (FR-085).
   */
  rolledBackWhole(file: FileId): boolean {
    if (this.lineOf(file).length > 0) return false;
    return this.#log.rollbacks.some((rollback) =>
      rollback.removedRevisions.some(
        (revisionId) => this.#revisions.get(revisionId)?.file === file,
      ),
    );
  }

  /**
   * The same, and the removed file was made by this operation's commit (seed 3127): the server
   * committed the operation, and no longer has the file that made.
   */
  rolledBackWholeBy(file: FileId, operationId: OperationId): boolean {
    if (!this.rolledBackWhole(file)) return false;
    return this.#log.commits.some(
      (commit) =>
        commit.operationId === operationId &&
        commit.revisions.some((revision) => revision.file === file && revision.ordinal === 1),
    );
  }

  /**
   * The device crashed after `after` and had not restarted by `at`: it was down then (FR-125, seed
   * 414).
   */
  downSince(device: DeviceId, after: LedgerTime, at: LedgerTime): boolean {
    const crash = this.#log.crashes.findLast((c) => c.device === device && c.at < at);
    if (crash === undefined || crash.at <= after) return false;
    return !this.#log.restarts.some((r) => r.device === device && r.at > crash.at && r.at < at);
  }

  /** Whether the harness started this device again after `after` and before `before`. */
  restartedBetween(device: DeviceId, after: LedgerTime, before: LedgerTime): boolean {
    return this.#log.restarts.some((r) => r.device === device && r.at > after && r.at < before);
  }

  /**
   * Decision BD: the user's own delete of this version at this path on this device was recorded
   * and the device never took it in (`judgeUnobserved`).
   */
  userDeleteNeverTakenIn(device: DeviceId, path: VaultPath, version: VersionId): boolean {
    return this.#log.deletes.some(
      (d) =>
        d.device === device &&
        d.path === path &&
        d.version === version &&
        this.#unobserved.has(d.at),
    );
  }

  /**
   * Decision BD: a response delivered to this device, after `after` and before `before`, the
   * delete of this server file and then an entry that revived it (kind `revival` or `restore`).
   */
  deliveredDeleteThenRevival(
    device: DeviceId,
    file: FileId,
    after: LedgerTime,
    before: LedgerTime,
  ): boolean {
    const mine = this.#log.delivered.filter(
      (d) => d.device === device && d.file === file && d.at > after && d.at < before,
    );
    const deleted = mine.findIndex((d) => d.kind === "delete");
    return (
      deleted >= 0 &&
      mine.slice(deleted + 1).some((d) => d.kind === "revival" || d.kind === "restore")
    );
  }

  /** The ledger times at which each device's durable commits were performed, none of them its own. */
  readonly #deviceCommits = new Map<DeviceId, LedgerTime[]>();

  /** A `device-commit` of this device was performed. It takes no ledger time of its own. */
  noteDeviceCommit(device: DeviceId): void {
    const times = this.#deviceCommits.get(device);
    if (times === undefined) this.#deviceCommits.set(device, [this.#clock]);
    else if (times.at(-1) !== this.#clock) times.push(this.#clock);
  }

  /**
   * Seed 1981: whether the device durably committed anything after the event recorded at `after` and
   * before its first crash since then. A device that has not crashed since has.
   */
  committedSinceUntilCrash(device: DeviceId, after: LedgerTime): boolean {
    const crash = this.#log.crashes.find((c) => c.device === device && c.at > after);
    if (crash === undefined) return true;
    return (this.#deviceCommits.get(device) ?? []).some((at) => at >= after && at < crash.at);
  }

  /** Seed 1390: the last entry of `file` delivered to this device between these times is its delete. */
  deleteDeliveredLast(
    device: DeviceId,
    file: FileId,
    after: LedgerTime,
    before: LedgerTime,
  ): boolean {
    const last = this.#log.delivered.findLast(
      (d) => d.device === device && d.file === file && d.at > after && d.at < before,
    );
    return last?.kind === "delete";
  }

  /** The explained edits and conflict copies sent before `before` with these bytes. */
  contentSentBefore(hash: ContentHash, before: LedgerTime): readonly SentOperation[] {
    return [...this.#sentById.values()].filter(
      (sent) =>
        (sent.kind === "edit" || sent.kind === "conflict-copy") &&
        sent.contentHash === hash &&
        sent.provenance !== null &&
        sent.at < before,
    );
  }

  /**
   * FR-050 (seed 4886): after `after` the harness recorded the device's own move of a local file onto
   * `path` from a path where the server had this file just before a committed move took it to `path`.
   */
  appliedJournaledMove(
    device: DeviceId,
    file: FileId,
    path: VaultPath,
    after: LedgerTime,
  ): boolean {
    const line = this.lineOf(file);
    return this.#log.localMoves.some(
      (move) =>
        move.device === device &&
        move.toPath === path &&
        move.at > after &&
        line.some((r, index) => {
          const before = line[index - 1];
          return (
            r.state === "live" &&
            r.path === path &&
            r.commitAt < move.at &&
            before?.state === "live" &&
            before.path === move.fromPath
          );
        }),
    );
  }

  /**
   * FR-119 with decision AA (seeds 3740, 3872, 4341, 5650): whether the device, between `after` and
   * `before`, came to bind `file`, of this logical file, somewhere else than at `path`, so that a
   * file the user starts at `path` is a new one for it. Any one of these, by the harness's records:
   * - the last revision of the file a response gave the device then is live at another path, the
   *   device durably took that entry, or a later one, in, and the server had the file at `path` before it;
   * - the last missing item the device durably put for the file then is at another path, which is
   *   where the last response gave it the file, or where the device's own move of it onto `path` began
   *   that a crash kept it from recording;
   * - the device durably reported missing at `path` a conflict copy it was told its own version of
   *   this logical file had become, and was not down at `before`: its local file was that copy.
   */
  boundElsewhere(
    device: DeviceId,
    logical: LogicalFileId,
    file: FileId,
    path: VaultPath,
    after: LedgerTime,
    before: LedgerTime,
  ): boolean {
    const target = this.identity.canonical(logical);
    const inside = (e: { readonly device: DeviceId; readonly at: LedgerTime }): boolean =>
      e.device === device && e.at > after && e.at < before;
    const given = this.#log.delivered.findLast(
      (d) => inside(d) && d.file === file && d.revision !== null,
    );
    if (given !== undefined && given.path !== path) {
      const line = this.lineOf(file);
      const index = line.findIndex((r) => r.revisionId === given.revision);
      const takenIn = this.entryTakenInAt(device, given.seq, before);
      // User-choices seed 23: an entry of a file the rules exclude leaves a record and raises no binding.
      // A later entry the device durably applied since then shows it applied this one: entries go in order.
      const passed = this.#log.applied.some(
        (a) => inside(a) && a.at > given.at && a.epoch === given.epoch && a.seq > given.seq,
      );
      if (
        line[index]?.state === "live" &&
        line.slice(0, index).some((r) => r.state === "live" && r.path === path) &&
        ((takenIn !== null && takenIn > given.at) || passed)
      ) {
        return true;
      }
    }
    const put = this.#missingItemsPut.findLast(
      (m) => inside(m) && this.identity.canonical(m.logical) === target,
    );
    if (put !== undefined && put.path !== path) {
      if (given?.path === put.path) return true;
      const own = this.#log.localMoves.some(
        (m) =>
          m.device === device &&
          m.fromPath === put.path &&
          m.toPath === path &&
          m.at < after &&
          !this.committedSinceUntilCrash(device, m.at),
      );
      if (own && given === undefined) return true;
    }
    if (this.downSince(device, -1, before)) return false;
    return this.#missingItemsOf.some(
      (m) =>
        inside(m) &&
        m.path === path &&
        m.file !== file &&
        this.copiesAcknowledged(device, m.file, before).some(
          (copied) => this.identity.canonical(copied.logical) === target,
        ),
    );
  }

  /**
   * Decision AA (FR-119; seeds 5009, 5280): whether the harness made this logical file's local file
   * disappear from `path` on the device between these times with no vault event, and the device
   * then durably reported it missing there, before `before`, when it was not down. What the user
   * saves there next is a new file.
   */
  disappearedAndReported(
    device: DeviceId,
    logical: LogicalFileId,
    path: VaultPath,
    after: LedgerTime,
    before: LedgerTime,
  ): boolean {
    const gone = this.disappearedAt(device, logical, path);
    if (gone === null || gone <= after || gone >= before) return false;
    // User-choices seed 875: it reported the file missing, and bound it, where the server had moved it since.
    const file = this.identity.fileOf(logical);
    if (file !== null && this.boundElsewhere(device, logical, file, path, gone, before))
      return true;
    if (this.downSince(device, -1, before)) return false;
    const target = this.identity.canonical(logical);
    return this.#missingItemsPut.some(
      (m) =>
        m.device === device &&
        m.path === path &&
        m.at > gone &&
        m.at < before &&
        this.identity.canonical(m.logical) === target,
    );
  }

  /** Decision BD: the device's own move onto `path` was recorded at this ledger time. */
  ownMoveOnto(device: DeviceId, path: VaultPath, at: LedgerTime): boolean {
    return this.#log.localMoves.some(
      (move) => move.device === device && move.toPath === path && move.at === at,
    );
  }

  /** Seed 3636: the device's own move onto `path`, recorded at this ledger time, carried these bytes. */
  ownMoveCarried(
    device: DeviceId,
    path: VaultPath,
    at: LedgerTime,
    contentHash: ContentHash,
  ): boolean {
    return this.#log.localMoves.some(
      (move) =>
        move.device === device &&
        move.toPath === path &&
        move.at === at &&
        move.contentHash === contentHash,
    );
  }

  /**
   * FR-125 (seeds 950, 30): the user moved this file onto `path` on this device after `after` and
   * before `before`, the device never took that move in, and the device had crashed after `after`
   * and not restarted when the user moved it.
   */
  movedOntoWhileDown(
    device: DeviceId,
    logical: LogicalFileId,
    path: VaultPath,
    after: LedgerTime,
    before: LedgerTime,
  ): boolean {
    const target = this.identity.canonical(logical);
    return this.#log.moves.some(
      (move) =>
        move.device === device &&
        move.toPath === path &&
        move.at > after &&
        move.at < before &&
        this.#unobserved.has(move.at) &&
        move.logical !== null &&
        this.identity.canonical(move.logical) === target &&
        this.downSince(device, after, move.at),
    );
  }

  /** Whether the vault double recorded this as a torn write at this path on this device. */
  tornWriteAt(device: DeviceId, path: VaultPath, contentHash: ContentHash): boolean {
    return this.#log.tornWrites.some(
      (write) =>
        write.device === device && write.path === path && write.contentHash === contentHash,
    );
  }

  /**
   * The user moves, by ledger time, each with the move operations it was the explanation of when
   * they were sent (`userMoved` with `by`).
   */
  readonly #movesFollowed = new Map<LedgerTime, OperationId[]>();

  /**
   * Whether the user moved this logical file to `toPath` on this device before `before`, in a move
   * the device took in. With `by`, the move or folder-move operation being judged, the user's move
   * is also used (G9): a user move explains an operation only while no other operation has carried
   * out that move or a later move of the same file by the same user on that device. An operation
   * carried a user move out when it was explained by it and the server committed, and still holds,
   * a live revision by that operation at the move's target. So a second operation sent for a move
   * the server refused, or never answered, is still explained (FR-033 sends the members again
   * under a new operation), a move sent again after the server has it is not, and neither is an
   * older rename sent after a newer one was carried out. The same operation sent again is never
   * judged twice (`recordOperationSent`). With `after`, only a move after that ledger time is used.
   *
   * A user move is of one local file. After a conflict copy took the device's local file over
   * (FR-030), a logical file may stand at two paths of the device: the adopted copy, and its own
   * file fetched again (seeds 1232, 1503, 2173). So with `file`, the server file the operation names,
   * a later move carried out is of another file, and leaves the earlier one to be sent, when no
   * operation that carried it out named `file` and the local file the earlier move was of still
   * stood at another path of the device when the user made the later one (`#stoodElsewhere`).
   */
  userMoved(
    device: DeviceId,
    logical: LogicalFileId,
    toPath: VaultPath,
    before: LedgerTime,
    by: OperationId | null = null,
    after: LedgerTime = Number.NEGATIVE_INFINITY,
    file: FileId | null = null,
  ): boolean {
    const linked = new Map<LogicalFileId, boolean>();
    const taken = (move: UserMove): boolean => {
      if (
        move.device !== device ||
        move.at >= before ||
        move.at <= after ||
        this.#unobserved.has(move.at)
      ) {
        return false;
      }
      if (move.logical === null) return false;
      let known = linked.get(move.logical);
      if (known === undefined) {
        // Decision AW (seed 516): the user's move of a file whose duty a clone shares.
        known = this.identity.cloneLinked(move.logical, logical);
        linked.set(move.logical, known);
      }
      return known;
    };
    const there = this.#log.moves.filter((move) => move.toPath === toPath && taken(move));
    if (by === null || there.length === 0) return there.length > 0;
    const carriedOut = this.#log.moves
      .filter(taken)
      .map((move) => ({ move, files: this.#carriedOutByAnother(move, by) }))
      .filter(({ files }) => files.length > 0);
    const usedUp = (move: UserMove): boolean =>
      carriedOut.some(
        (later) =>
          later.move.at === move.at ||
          (later.move.at > move.at &&
            (file === null ||
              later.files.includes(file) ||
              (!this.#stoodElsewhere(move, later.move) &&
                !this.#fetchedWhereCopyWas(move, later.move, file)))),
      );
    const explaining = there.find((move) => !usedUp(move));
    if (explaining === undefined) return false;
    const followed = this.#movesFollowed.get(explaining.at) ?? [];
    if (!followed.includes(by)) this.#movesFollowed.set(explaining.at, [...followed, by]);
    return true;
  }

  /**
   * FR-119 with decision F (seed 5914): the user's last move of `original` before `made.at` was one
   * the device never took in, to `made.path`, and the user's first action at that path after `made.at`
   * moved the file, by then `into`, back to the path it came from. The device took that move in, had
   * hashed and read nothing at `made.path` in between, and the user's next action where it came back
   * to moved it on to `toPath`, a move no other operation carried out.
   */
  returnedThenMovedOn(
    sent: SentOperation,
    original: LogicalFileId,
    into: LogicalFileId,
    made: { readonly path: VaultPath; readonly at: LedgerTime },
    toPath: VaultPath,
  ): boolean {
    const { device } = sent;
    const of = (logical: LogicalFileId | null, file: LogicalFileId): boolean =>
      logical !== null && this.identity.canonical(logical) === this.identity.canonical(file);
    const out = this.#log.moves.findLast(
      (m) => m.device === device && m.at < made.at && of(m.logical, original),
    );
    if (out === undefined || out.toPath !== made.path || !this.#unobserved.has(out.at))
      return false;
    const nextFrom = (path: VaultPath, after: LedgerTime): UserMove | null => {
      const next = [...this.#log.deletes, ...this.#log.moves]
        .filter((e) => e.device === device && e.at > after && e.at < sent.at)
        .filter((e) => ("path" in e ? e.path : e.fromPath) === path)
        .sort((a, b) => a.at - b.at)[0];
      if (next === undefined || "path" in next || !of(next.logical, into)) return null;
      return this.#unobserved.has(next.at) ? null : next;
    };
    const back = nextFrom(made.path, made.at);
    if (back === null || back.toPath !== out.fromPath) return false;
    const looked =
      (this.#hashChecks.get(`${device}\u0000${made.path}`) ?? []).some(
        (c) => c.at > out.at && c.at < back.at,
      ) ||
      this.#log.vaultReads.some(
        (r) => r.device === device && r.path === made.path && r.at > out.at && r.at < back.at,
      );
    if (looked) return false;
    const on = nextFrom(out.fromPath, back.at);
    if (on === null || on.toPath !== toPath) return false;
    if (this.#carriedOutByAnother(on, sent.operationId).length > 0) return false;
    const followed = this.#movesFollowed.get(on.at) ?? [];
    if (!followed.includes(sent.operationId)) {
      this.#movesFollowed.set(on.at, [...followed, sent.operationId]);
    }
    return true;
  }

  /**
   * The server files that operations other than `by` which this user move explained were committed
   * for, with a live revision at the move's target that the server's history still holds.
   */
  #carriedOutByAnother(move: UserMove, by: OperationId): FileId[] {
    const followed = this.#movesFollowed.get(move.at);
    if (followed === undefined) return [];
    return this.#log.commits
      .filter((commit) => commit.operationId !== by && followed.includes(commit.operationId))
      .flatMap((commit) => commit.revisions)
      .filter(
        (revision) =>
          revision.state === "live" &&
          revision.path === move.toPath &&
          (this.#lines.get(revision.file) ?? []).includes(revision),
      )
      .map((revision) => revision.file);
  }

  /**
   * Whether the local file the user's `earlier` move was of stood at another path than the one the
   * user's `later` move started at, when the user made the later one: the two moves are of two
   * local files. The file is followed from where the earlier move put it by the moves the user and
   * the device made of it and the device's writes over it, each from the moment its stay at a path
   * ended. A file that left its path any other way, or that the later move replaced, is not
   * followed, so the later move counts as of the same file.
   *
   * Owner decisions C and F (seed 1573): a file that ended with the user's delete the device never
   * took in is, for the device, still bound where the delete took it from, a missing file the
   * delete asks nothing of. So it stood at that path: a later move from another path is of another
   * local file. A delete the device took in still ends the file.
   */
  #stoodElsewhere(earlier: UserMove, later: UserMove): boolean {
    const asked = this.#moveLeftAt.get(later.at);
    const end = asked === undefined ? null : this.#followMoved(earlier, asked, true);
    return end !== null && end !== "deleted" && end.path !== later.fromPath;
  }

  /**
   * FR-030 with G9 (user-choices seed 819): the local file the user's `earlier` move was of, the
   * adopted copy `file`, ended with the user's delete at the very path the `later` move starts from,
   * and the device then wrote the file there that stood until that later move: the two moves are of
   * two local files, the copy's and the original's fetched again.
   */
  #fetchedWhereCopyWas(earlier: UserMove, later: UserMove, file: FileId): boolean {
    const { device } = later;
    const asked = this.#moveLeftAt.get(later.at);
    if (asked === undefined || !this.#movedFileDeleted(earlier, asked)) return false;
    const path = later.fromPath;
    const deleted = this.#log.deletes.findLast(
      (d) => d.device === device && d.path === path && d.at > earlier.at && d.at < later.at,
    );
    if (deleted === undefined || this.#unobserved.has(deleted.at)) return false;
    const left = this.#deleteLeftAt.get(deleted.at);
    if (left === undefined || !this.#removedAdoptedCopy(device, file, deleted)) return false;
    return this.#localWrites.some(
      (w) =>
        w.device === device &&
        w.path === path &&
        w.at > left &&
        w.at < asked &&
        this.identity.stoodThrough(device, path, w.at, asked),
    );
  }

  /** The ledger time at which each user delete, by its record time, took the file from its path. */
  readonly #deleteLeftAt = new Map<LedgerTime, LedgerTime>();

  /**
   * Whether the local file a user move was of, followed as `#stoodElsewhere` says, ended with the
   * user's own delete of it at the path it then stood at (seed 2619). Nothing of it stands on the
   * device after that.
   */
  #movedFileDeleted(move: UserMove, at: LedgerTime): boolean {
    return this.#followMoved(move, at) === "deleted";
  }

  /**
   * Where the local file a user move was of stands at ledger time `at`, followed as
   * `#stoodElsewhere` says; null when it left a path any other way, or leaves one at that time.
   */
  #placeOfMoved(move: UserMove, at: LedgerTime): VaultPath | null {
    const end = this.#followMoved(move, at);
    return end === null || end === "deleted" ? null : end.path;
  }

  /** With `unseen`, a file ended by a user delete the device never took in stands where it was. */
  #followMoved(
    move: UserMove,
    at: LedgerTime,
    unseen = false,
  ): { readonly path: VaultPath } | "deleted" | null {
    const { device } = move;
    let path = move.toPath;
    let since = this.#moveLeftAt.get(move.at);
    while (since !== undefined) {
      const stay = this.identity.stayFrom(device, path, since);
      if (stay === null) return null;
      const { until } = stay;
      if (until === null || until > at) return { path };
      if (until === at) return null;
      const from = path;
      const on =
        this.#log.moves.find(
          (m) => m.device === device && m.fromPath === from && this.#moveLeftAt.get(m.at) === until,
        ) ??
        this.#log.localMoves.find(
          (m) => m.device === device && m.fromPath === from && m.at === until,
        );
      const writtenOver = this.#localWrites.some(
        (w) => w.device === device && w.path === from && w.at === until,
      );
      if (on === undefined && !writtenOver) {
        const deleted = this.#log.deletes.find(
          (d) => d.device === device && d.path === from && this.#deleteLeftAt.get(d.at) === until,
        );
        if (deleted === undefined) return null;
        return unseen && this.#unobserved.has(deleted.at) ? { path: from } : "deleted";
      }
      path = on?.toPath ?? from;
      since = until;
    }
    return null;
  }

  /**
   * The user's own moves of this logical file on this device after `after`, starting at `from`,
   * each starting where the last ended. Null when one of them left the synced set (FR-045), or the
   * device is already judged never to have taken one in (owner decision F): then nothing follows.
   */
  #userMoveChain(
    device: DeviceId,
    logical: LogicalFileId,
    from: VaultPath,
    after: LedgerTime,
    before: LedgerTime = Number.POSITIVE_INFINITY,
  ): UserMove[] | null {
    const target = this.identity.canonical(logical);
    const chain: UserMove[] = [];
    let at = from;
    for (const move of this.#log.moves) {
      if (move.device !== device || move.at <= after || move.logical === null) continue;
      if (move.at >= before) break;
      if (this.identity.canonical(move.logical) !== target || move.fromPath !== at) continue;
      if (move.leavesSyncedSet || this.#unobserved.has(move.at)) return null;
      chain.push(move);
      at = move.toPath;
    }
    return chain;
  }

  /** When this device durably queued this operation as a create at this path (`recordEditRecorded`). */
  createQueuedAt(device: DeviceId, operationId: OperationId, path: VaultPath): LedgerTime | null {
    const queued = this.#log.editsRecorded.find(
      (edit) =>
        edit.device === device && edit.operationId === operationId && edit.createdAt === path,
    );
    return queued?.at ?? null;
  }

  /** When this device durably queued this operation's content, as a create or an edit. */
  workQueuedAt(device: DeviceId, operationId: OperationId): LedgerTime | null {
    const queued = this.#log.editsRecorded.find(
      (edit) => edit.device === device && edit.operationId === operationId,
    );
    return queued?.at ?? null;
  }

  createQueuedBehindDelete(
    device: DeviceId,
    deleted: LogicalFileId,
    version: VersionId,
    path: VaultPath,
  ): boolean {
    const key = this.identity.canonical(deleted);
    const created = this.#log.editsRecorded.find(
      (edit) =>
        edit.device === device && edit.createdAt === path && edit.version?.version === version,
    );
    if (created === undefined) return false;
    return this.#pathOperationsQueued.some(
      (queued) =>
        queued.device === device &&
        queued.kind === "delete" &&
        queued.at < created.at &&
        queued.logicals.some((l) => this.identity.canonical(l) === key),
    );
  }

  /**
   * Where the user's own moves took this logical file on this device from `from` after `after`
   * (`#userMoveChain`), or null when none did. Asked when a new server file is accepted as started
   * from the user's local file at `from` (`#linkContinuation` of the identity).
   */
  userMovedOnFrom(
    device: DeviceId,
    logical: LogicalFileId,
    from: VaultPath,
    after: LedgerTime,
  ): VaultPath | null {
    const chain = this.#userMoveChain(device, logical, from, after);
    return chain?.at(-1)?.toPath ?? null;
  }

  /**
   * Decision AT: where the user's own moves took this logical file on this device from `from`,
   * after `after` and before `before`, each starting where the last ended, or null when none did
   * or the device is already judged never to have taken one in. A move into a folder the device
   * excludes counts (seed 950): the file is where the user put it, and the device sends it from
   * there once the folder is included again.
   */
  userMovedAwayTo(
    device: DeviceId,
    logical: LogicalFileId,
    from: VaultPath,
    after: LedgerTime,
    before: LedgerTime,
  ): VaultPath | null {
    const target = this.identity.canonical(logical);
    let at: VaultPath | null = null;
    for (const move of this.#log.moves) {
      if (move.device !== device || move.at <= after || move.at >= before) continue;
      if (move.logical === null || this.identity.canonical(move.logical) !== target) continue;
      if (move.fromPath !== (at ?? from)) continue;
      if (this.#unobserved.has(move.at)) return null;
      at = move.toPath;
    }
    return at;
  }

  /**
   * A new server file was accepted as started from the user's local file at `from`, and the user
   * had moved that local file on before the server committed it. That local file is logical file
   * `member` from now on, so the moves that took it from `from` are that file's moves: the record
   * of each names `member`, and so does each move the device queued for it since. What the device
   * then sends for the new server file traces to them (`userMoved`), and whether the device took
   * them in is judged against the new file (`judgeUnobserved`).
   */
  userMovesContinueAs(
    device: DeviceId,
    logical: LogicalFileId,
    from: VaultPath,
    after: LedgerTime,
    member: LogicalFileId,
    before: LedgerTime = Number.POSITIVE_INFINITY,
  ): void {
    const chain = this.#userMoveChain(device, logical, from, after, before);
    const first = chain?.[0];
    if (chain === null || first === undefined) return;
    const owner = this.identity.canonical(logical);
    const moves = this.#log.moves;
    for (const move of chain) {
      moves[moves.indexOf(move)] = Object.freeze({ ...move, logical: member });
      this.#movesFollowedToNewFile.push({
        device,
        at: move.at,
        fromPath: move.fromPath,
        owner,
        member,
      });
    }
    const queued = this.#pathOperationsQueued;
    for (const [index, item] of queued.entries()) {
      if (item.device !== device || item.at <= first.at || item.kind === "delete") continue;
      if (!item.logicals.some((l) => this.identity.canonical(l) === owner)) continue;
      queued[index] = { ...item, logicals: [...item.logicals, member] };
    }
  }

  /** Each user move `userMovesContinueAs` followed to a new file: the file it was, and is now. */
  readonly #movesFollowedToNewFile: {
    readonly device: DeviceId;
    readonly at: LedgerTime;
    readonly fromPath: VaultPath;
    readonly owner: LogicalFileId;
    readonly member: LogicalFileId;
  }[] = [];

  /**
   * Decision AL (seed 763): the leaving of `path` the identity recorded at `at` on this device was
   * made by a user move of `owner` that `userMovesContinueAs` followed to `member`, so it is
   * `member`'s leaving. Only that very move: same device, same source path, the leaving recorded
   * for that move's record, the same two files.
   */
  moveFollowedFrom(
    device: DeviceId,
    path: VaultPath,
    at: LedgerTime,
    owner: LogicalFileId,
    member: LogicalFileId,
  ): boolean {
    const { identity } = this;
    return this.#movesFollowedToNewFile.some(
      (m) =>
        m.device === device &&
        m.fromPath === path &&
        this.#moveLeftAt.get(m.at) === at &&
        identity.canonical(m.owner) === identity.canonical(owner) &&
        identity.canonical(m.member) === identity.canonical(member),
    );
  }

  /**
   * Decision AS (2026-11-25): the user deletes, by ledger time, of a local file a new server file
   * was started from, made after the device took the file up for the create or the offer and
   * before the server committed it, each with the new server file's logical file.
   */
  readonly #deletesFollowed = new Map<LedgerTime, LogicalFileId>();

  /**
   * A new server file was accepted as started from the user's local file at `path`, and the user
   * deleted that local file after the device took it up (`after`) and before the server committed
   * the new file (`before`). The device recorded the delete against the queued create or the
   * offered file, so it asks for the delete of the new server file, whose logical file is `member`
   * (`userAskedToDelete`, the commit-time traces), and a delete item the device queues for
   * `member` takes it in (`judgeUnobserved`). Only one delete of exactly that logical file at that
   * path in that time, and never one the device is already judged not to have taken in.
   */
  userDeleteContinuesAs(
    device: DeviceId,
    logical: LogicalFileId,
    path: VaultPath,
    after: LedgerTime,
    before: LedgerTime,
    member: LogicalFileId,
  ): boolean {
    const owner = this.identity.canonical(logical);
    const asks = this.#log.deletes.filter(
      (d) =>
        d.device === device &&
        d.path === path &&
        d.at > after &&
        d.at < before &&
        d.logical !== null &&
        this.identity.canonical(d.logical) === owner,
    );
    const ask = asks[0];
    if (asks.length !== 1 || ask === undefined || this.#unobserved.has(ask.at)) return false;
    this.#deletesFollowed.set(ask.at, member);
    return true;
  }

  /** Where the move `userMoveOutContinuesAs` follows took the file, or null when there is none. */
  userMovedOutTo(
    device: DeviceId,
    logical: LogicalFileId,
    path: VaultPath,
    after: LedgerTime,
    before: LedgerTime,
  ): VaultPath | null {
    return this.#firstMoveOut(device, logical, path, after, before)?.toPath ?? null;
  }

  /** The user's first move of this logical file from `path` in that time, when it qualifies below. */
  #firstMoveOut(
    device: DeviceId,
    logical: LogicalFileId,
    path: VaultPath,
    after: LedgerTime,
    before: LedgerTime,
  ): UserMove | null {
    const owner = this.identity.canonical(logical);
    const move = this.#log.moves.find(
      (m) =>
        m.device === device &&
        m.fromPath === path &&
        m.at > after &&
        m.at < before &&
        m.logical !== null &&
        this.identity.canonical(m.logical) === owner,
    );
    if (move === undefined || !move.leavesSyncedSet) return null;
    if (this.#unobserved.has(move.at) || this.#movedUnderOwnRule.has(move.at)) return null;
    return move;
  }

  /**
   * The same for a move out of the synced set (FR-045; seed 1310): the user moved that local file
   * out of the synced set, from `path`, after the device took it up and before the server committed
   * the new file. The device records it as the new file's delete marked moved out, so the record of
   * the move names `member`. The first move of exactly that logical file from that path in that
   * time, made under no rule of the device that covered `path` (decision BE), and never one the
   * device is already judged not to have taken in. Where the user put the file it is no synced file
   * of either server file, so nothing else changes. Returns when the user made the move, else null.
   */
  userMoveOutContinuesAs(
    device: DeviceId,
    logical: LogicalFileId,
    path: VaultPath,
    after: LedgerTime,
    before: LedgerTime,
    member: LogicalFileId,
  ): LedgerTime | null {
    const owner = this.identity.canonical(logical);
    const moves = this.#log.moves;
    const move = this.#firstMoveOut(device, logical, path, after, before);
    if (move === null) return null;
    moves[moves.indexOf(move)] = Object.freeze({ ...move, logical: member });
    const queued = this.#pathOperationsQueued;
    for (const [index, item] of queued.entries()) {
      if (item.device !== device || item.at <= move.at || item.kind !== "delete") continue;
      if (!item.logicals.some((l) => this.identity.canonical(l) === owner)) continue;
      queued[index] = { ...item, logicals: [...item.logicals, member] };
    }
    return move.at;
  }

  /**
   * Decisions AL and AS together: the user's moves of a new file's local file after the device took
   * it up, and the user's delete of it where they ended (`userMovedThenDeleted`), not yet known to
   * be taken in.
   */
  readonly #movedThenDeleted: {
    readonly device: DeviceId;
    readonly owner: LogicalFileId;
    readonly member: LogicalFileId;
    readonly moves: readonly UserMove[];
    readonly ask: UserDelete;
  }[] = [];

  /**
   * The user moved this logical file's local file on from `path` on this device after `after`, each
   * move starting where the last ended, and deleted it where the last one ended, all before
   * `before`; none left the synced set and none is already judged never taken in. Only one delete of
   * the file there in that time. Returns where the moves took it. They are the moves and the delete
   * of `member` once the device's own durable queue holds the last of them for that local file
   * (`#followMovedThenDeleted`); a wait the identity does not accept is never followed.
   */
  userMovedThenDeleted(
    device: DeviceId,
    logical: LogicalFileId,
    path: VaultPath,
    after: LedgerTime,
    before: LedgerTime,
    member: LogicalFileId,
  ): readonly VaultPath[] | null {
    const owner = this.identity.canonical(logical);
    const concerns = (a: UserMove | UserDelete): boolean =>
      a.device === device &&
      a.at > after &&
      a.at < before &&
      a.logical !== null &&
      this.identity.canonical(a.logical) === owner;
    const moves: UserMove[] = [];
    for (const move of this.#log.moves) {
      if (!concerns(move) || move.fromPath !== (moves.at(-1)?.toPath ?? path)) continue;
      if (move.leavesSyncedSet || this.#unobserved.has(move.at)) return null;
      moves.push(move);
    }
    const last = moves.at(-1);
    if (last === undefined) return null;
    const asks = this.#log.deletes.filter((d) => concerns(d) && d.path === last.toPath);
    const ask = asks[0];
    if (asks.length !== 1 || ask === undefined || ask.at <= last.at) return null;
    if (this.#unobserved.has(ask.at)) return null;
    this.#movedThenDeleted.push({ device, owner, member, moves, ask });
    return moves.map((move) => move.toPath);
  }

  /**
   * Makes the moves and the delete of each wait the new file's once the device durably queued the
   * last of those moves: a move or folder-move item, queued after that move of the user's, that names
   * the local file (by the new server file, or by the create it was queued as) and the path that
   * move ended at. Not when one of them was judged never taken in meanwhile.
   */
  #followMovedThenDeleted(): void {
    for (const waits of this.#movedThenDeleted) {
      const { device, owner, member, moves, ask } = waits;
      const first = moves[0];
      const last = moves.at(-1);
      if (first === undefined || last === undefined) continue;
      if (!this.identity.continuationWaits(member)) continue;
      if ([...moves, ask].some((action) => this.#unobserved.has(action.at))) continue;
      const named = (l: LogicalFileId): boolean => {
        const key = this.identity.canonical(l);
        return key === this.identity.canonical(member) || key === this.identity.canonical(owner);
      };
      const taken = this.#pathOperationsQueued.some(
        (q) =>
          q.device === device &&
          q.at > last.at &&
          (q.kind === "move" || q.kind === "folder-move") &&
          q.toPaths?.includes(last.toPath) === true &&
          q.logicals.some(named),
      );
      if (!taken) continue;
      this.userMovesContinueAs(device, owner, first.fromPath, first.at - 1, member, ask.at);
      this.#deletesFollowed.set(ask.at, member);
      this.identity.continuationTakenIn(member, owner);
    }
  }

  /**
   * The ask a delete of `logical` uses of those usable: the oldest, but a delete the ledger followed
   * to a new server file its local file started (decision AS, `deleteFollowedAs`) is left for that
   * file's own delete while another one is there (seed 2570 at full length).
   */
  #ownAskFirst<T extends UserDelete | UserMove>(
    asks: readonly T[],
    logical: LogicalFileId,
  ): T | undefined {
    return asks.find((ask) => !this.deleteFollowedElsewhere(ask, logical)) ?? asks[0];
  }

  /**
   * FR-030 (seed 3870): the ask `#ownAskFirst` takes once those are passed over that took away the
   * local file this device had been sending to a conflict copy (`#removedUploadedCopy`): they are
   * left for the copy's own delete while the user took away another local file of this logical file
   * too. Undefined when there is no other, or the ask is found the same way without this.
   */
  #ownAskBeforeCopies<T extends UserDelete | UserMove>(
    asks: readonly T[],
    logical: LogicalFileId,
    before: LedgerTime,
  ): T | undefined {
    if (asks.length < 2) return undefined;
    const own = this.identity.fileOf(logical);
    const copies = [...this.identity.familyOf(logical)].filter(
      (file) => file !== own && this.identity.isConflictCopyFile(file),
    );
    if (copies.length === 0) return undefined;
    const others = asks.filter(
      (ask) => !copies.some((copy) => this.#removedUploadedCopy(ask.device, copy, ask, before)),
    );
    return others.length === asks.length ? undefined : this.#ownAskFirst(others, logical);
  }

  /** Whether the ledger followed this user delete to a server file other than `logical`'s. */
  deleteFollowedElsewhere(ask: UserDelete | UserMove, logical: LogicalFileId): boolean {
    const member = "fromPath" in ask ? null : this.deleteFollowedAs(ask);
    return member !== null && this.identity.canonical(member) !== this.identity.canonical(logical);
  }

  /** The new server file's logical file this user delete is also a delete of (decision AS), or null. */
  deleteFollowedAs(action: UserDelete): LogicalFileId | null {
    return this.#deletesFollowed.get(action.at) ?? null;
  }

  // User deletes and moves a device never took in (owner decision F of 2026-11-22).

  /** The files each delete, move or folder-move queue item named when the device recorded it. */
  readonly #pathOperationsQueued: {
    readonly at: LedgerTime;
    readonly device: DeviceId;
    readonly logicals: readonly LogicalFileId[];
    /** Null when the recorder did not say: then it may be a delete. */
    readonly kind: "delete" | "move" | "folder-move" | null;
    /**
     * The move target paths the device queued in a move or folder-move item (each member's), taken
     * from its durable queue item at queue time. Absent when the recorder did not say.
     */
    readonly toPaths?: readonly VaultPath[];
  }[] = [];
  /** The user deletes and moves, by ledger time, that the device never took in. */
  readonly #unobserved = new Set<LedgerTime>();
  /** How far each device's user deletes and moves have been judged. */
  readonly #unobservedJudgedUntil = new Map<DeviceId, LedgerTime>();
  /**
   * Owner decision X of 2026-11-23: the queued creates each device holds recorded absent in its
   * durable queue (`QueueItem.foundAbsent`), as the device's own commits set the mark and remove
   * the create (`noteCreateAbsent`). Nothing else clears it (decision AH of 2026-11-24).
   */
  readonly #absentCreates = new Map<DeviceId, Set<OperationId>>();
  /**
   * Decisions F, X and AH: the files whose missing item the acknowledgement of a create the device
   * held recorded absent put, with that create, until the device ends the item (`noteAbsentCreateEnded`).
   */
  readonly #absentCreateMissing = new Map<DeviceId, Map<FileId, OperationId>>();
  /**
   * Owner decision AA of 2026-11-23: the missing items with no hold each device holds in its
   * durable store, by file, with the item's path, as the device's own commits put and end them
   * (`noteMissingItem`).
   */
  readonly #missingItems = new Map<DeviceId, Map<FileId, VaultPath>>();
  /**
   * Each missing item with no hold a device's own commit put (`noteMissingItem`), with the ledger
   * time reached then and the logical file its server file was linked to. Kept when the device ends
   * the item.
   */
  readonly #missingItemsPut: {
    readonly at: LedgerTime;
    readonly device: DeviceId;
    readonly logical: LogicalFileId;
    readonly path: VaultPath;
  }[] = [];
  /** The bytes of the edits each device queued on each queued create of its own. */
  readonly #queuedOver = new Map<string, ContentHash[]>();

  /**
   * FR-045 (user-choices seed 771): a delete item naming a queued create takes in the user's delete at the
   * path the create was queued at, also when the ledger has the file deleted there as another logical file
   * by now (decision F): the device had queued an edit on that create with bytes the user saved in that
   * very file there. Null when the last thing the user did at the path is no such delete.
   */
  #deletedOverCreate(
    device: DeviceId,
    create: OperationId,
    before: LedgerTime,
  ): LogicalFileId | null {
    const path = this.#log.editsRecorded.find(
      (e) => e.device === device && e.operationId === create,
    )?.createdAt;
    if (path === undefined || path === null) return null;
    const here = (a: { readonly device: DeviceId; readonly at: LedgerTime }): boolean =>
      a.device === device && a.at < before;
    const removal = this.#log.deletes.findLast((d) => here(d) && d.path === path);
    if (removal === undefined || removal.logical === null) return null;
    const later = (a: { readonly at: LedgerTime }): boolean => a.at > removal.at;
    if (this.#log.saves.some((s) => here(s) && s.path === path && later(s))) return null;
    if (this.#log.moves.some((m) => here(m) && m.toPath === path && later(m))) return null;
    const logical = this.identity.canonical(removal.logical);
    const queued = this.#queuedOver.get(`${device}/${create}`) ?? [];
    const saved = this.#log.saves.some(
      (s) =>
        here(s) &&
        s.path === path &&
        queued.includes(s.contentHash) &&
        this.identity.canonical(s.logical) === logical,
    );
    return saved ? logical : null;
  }

  /** The user deletes, by ledger time, made at a path the device's own rule excluded then. */
  readonly #deletedUnderRule = new Set<LedgerTime>();

  /**
   * A device durably recorded a delete, move or folder-move queue item. The files it names are
   * taken from the ledger's own links and queue provenance, never from what the item claims.
   */
  recordPathOperationQueued(item: {
    readonly device: DeviceId;
    readonly files: readonly FileId[];
    readonly queued: readonly OperationId[];
    readonly kind?: "delete" | "move" | "folder-move";
    readonly toPaths?: readonly VaultPath[];
  }): void {
    const logicals: LogicalFileId[] = [];
    for (const file of item.files) {
      const logical = this.identity.linkOf(file);
      if (logical !== null) logicals.push(logical);
    }
    for (const operationId of item.queued) {
      const ref = this.identity.queuedProvenance(item.device, operationId);
      if (ref !== null) logicals.push(ref.logical);
    }
    const at = this.stamp();
    if (item.kind === "delete") {
      for (const operationId of item.queued) {
        const other = this.#deletedOverCreate(item.device, operationId, at);
        if (other !== null) logicals.push(other);
      }
    }
    logicals.push(...this.#adoptedOriginals(item.device, item.files, at));
    this.#pathOperationsQueued.push({
      at,
      device: item.device,
      logicals,
      kind: item.kind ?? null,
      ...(item.toPaths === undefined ? {} : { toPaths: item.toPaths }),
    });
    this.#followMovedThenDeleted();
    if (item.kind !== "delete") return;
    const taken = item.files.flatMap((file) => this.#endOneMovedOut(item.device, file, at));
    const rest = logicals.filter((logical) => !taken.includes(this.identity.canonical(logical)));
    this.#endLinksMovedOut(item.device, rest);
  }

  /**
   * FR-045 with FR-030 (seed 271): the same when the logical file stands in two local files on this
   * device, its own and an adopted conflict copy (`#adoptedOriginals`), and the user moved both out
   * of the synced set, as with their folder: the logical file's path names only one of them. The
   * local file that leaves is the one the delete names, where the user's move put it. Told from the
   * harness's own records: for the copy file, the user's move out from where the copy stood
   * (`#removedAdoptedCopy`), with the copied version or a later save of it at the move's target;
   * for the logical file's own server file, a move out that removed no adopted copy, with no
   * copy's version at its target. A file standing at the logical file's path is judged as before.
   * Returns the logical file so judged, if any.
   */
  #endOneMovedOut(device: DeviceId, file: FileId, at: LedgerTime): LogicalFileId[] {
    const copy = this.identity.isConflictCopyFile(file);
    const move = this.#log.moves.findLast(
      (m) =>
        m.device === device &&
        m.at < at &&
        m.leavesSyncedSet &&
        m.logical !== null &&
        !this.#unobserved.has(m.at) &&
        (copy
          ? this.#removedAdoptedCopy(device, file, m)
          : this.identity.linkOf(file) === this.identity.canonical(m.logical) &&
            !this.removedOtherAdoptedCopy(m, file)),
    );
    if (move === undefined || move.logical === null) return [];
    const logical = this.identity.canonical(move.logical);
    const place = move.toPath;
    if (this.identity.pathOf(logical, device) === place) return [];
    const there = this.identity.occupant(device, place);
    if (there === null || this.identity.canonical(there.logical) !== logical) return [];
    const holds = (named: FileId) =>
      this.identity.adoptedVersionOf(device, named, there.version, at);
    const others = [...this.identity.familyOf(logical)].some(holds);
    if (copy ? !holds(file) : others) return [];
    const left = this.identity.leftSyncedSet(device, logical, this.stamp(), place);
    return left === null ? [] : [logical];
  }

  /**
   * FR-030: once this device's conflict copy of a version of logical file L was acknowledged as
   * copy file G, the device's local file is G while the ledger keeps it under L (`adoptedCopy`).
   * So a delete, move or folder-move item naming G takes in the user's delete or move of L.
   */
  #adoptedOriginals(device: DeviceId, files: readonly FileId[], at: LedgerTime): LogicalFileId[] {
    return files.flatMap((file) =>
      this.identity.copiedTo(device, file, at).map((copied) => copied.logical),
    );
  }

  /**
   * FR-045, G3/G5 (2026-11-22): a file the user moved out of the synced set is deleted on the
   * server, and if it is moved back in it is a new file with fresh history. So once the device
   * durably queues the delete of a server file whose logical file the user last moved out of the
   * synced set on that device, that logical file leaves the device: where it now is, it becomes a
   * new logical file in its family, as for a move the device never took in (decision F). A version
   * not yet pushed keeps its duty, which the new file's acknowledgement may meet. The same holds
   * for a delete the device queued against its own queued create, whose file has no server file
   * yet or only the conflict copy its create ends as, which the delete then follows (decision G;
   * seeds 31 at 65 and 780 at 23), and when the user moved the file back in before a busy device
   * queued the delete: the device took the move back in as a new file (seed 133). A delete the device
   * queued before any move out of the synced set ends nothing.
   */
  #endLinksMovedOut(device: DeviceId, logicals: readonly LogicalFileId[]): void {
    for (const logical of logicals) {
      const key = this.identity.canonical(logical);
      const moves = this.#log.moves.filter(
        (m) =>
          m.device === device && m.logical !== null && this.identity.canonical(m.logical) === key,
      );
      if (!moves.some((m) => m.leavesSyncedSet === true)) continue;
      this.identity.leftSyncedSet(device, key, this.stamp());
    }
  }

  /**
   * The device crashed or restarted: every user delete and move it had not yet been judged on is
   * judged now. One counts as never taken in when the device durably queued no delete, move or
   * folder move of that file after it and before now. A device that crashes loses its event list
   * (FR-136), and one that is down never gets the event, so either way such a file merely vanished
   * from where the device last saw it (FR-045, FR-119). An action is judged only at the device's
   * next crash or restart, so until then it counts as taken in. The harness's own scripted folder
   * move queues its item while the device is down, so its moves count as taken in.
   *
   * A user delete is taken in only by a delete item (or one whose kind the recorder did not say),
   * never by a move or folder-move item queued after it (`#itemTakesIn`, seed 984).
   *
   * What the device cannot tell apart is then modelled as it sees it. A file moved unobserved
   * becomes a new logical file where it now is, recorded in the moved file's family, so its later
   * create is a new server file for the same work and the moved file's versions can be met there.
   * A file saved at the path an unobserved delete emptied continues the deleted file, so the device
   * may send it as an edit of the bound file.
   */
  judgeUnobserved(device: DeviceId): void {
    const now = this.stamp();
    const since = this.#unobservedJudgedUntil.get(device) ?? 0;
    this.#unobservedJudgedUntil.set(device, now);
    const queuedFor = (
      logical: LogicalFileId,
      after: LedgerTime,
      move: UserDelete | UserMove,
    ): boolean =>
      this.#pathOperationsQueued.some(
        (q) =>
          q.device === device &&
          q.at > after &&
          q.logicals.some((l) => this.identity.canonical(l) === this.identity.canonical(logical)) &&
          this.#itemTakesIn(q, move),
      );
    // Decision AS: a delete item for the new server file takes in the delete followed to it.
    const queuedAsFollowed = (action: UserDelete | UserMove): boolean => {
      const member = "fromPath" in action ? null : this.deleteFollowedAs(action);
      return (
        member !== null &&
        this.#pathOperationsQueued.some(
          (q) =>
            q.device === device &&
            q.at > action.at &&
            (q.kind === "delete" || q.kind === null) &&
            q.logicals.some((l) => this.identity.canonical(l) === this.identity.canonical(member)),
        )
      );
    };
    const actions = [...this.#log.deletes, ...this.#log.moves]
      .filter((a) => a.device === device && a.at > since && a.logical !== null)
      .filter((a) => !this.#movedInAsEdit.has(a.at))
      .sort((a, b) => a.at - b.at);
    /** Each file moved unobserved, with the path it was moved from first. */
    const moved = new Map<LogicalFileId, VaultPath>();
    /** The unobserved moves of each such file, of whichever local file of it. */
    const movesOf = new Map<LogicalFileId, UserMove[]>();
    /** Each such file the device's own offer bound at a later path it was then moved from. */
    const known = new Map<LogicalFileId, VaultPath>();
    const deleted: UserDelete[] = [];
    for (const action of actions) {
      const logical = action.logical as LogicalFileId;
      if (queuedFor(logical, action.at, action) || this.#createdAtMoveTarget(device, action))
        continue;
      if (this.#movedWithServer(device, action)) continue;
      if (queuedAsFollowed(action)) continue;
      // Seed 763: the device's own reconcile offer bound the move's target to a server file of the
      // moved file, after the move: the device took the file in where the move left it.
      if ("toPath" in action && this.#offerBoundAt(device, logical, action.toPath, action.at, true))
        continue;
      this.#unobserved.add(action.at);
      const key = this.identity.canonical(logical);
      if (!("fromPath" in action)) deleted.push(action);
      else {
        if (!moved.has(key)) moved.set(key, action.fromPath);
        movesOf.set(key, [...(movesOf.get(key) ?? []), action]);
      }
      if ("fromPath" in action && this.#offerBoundAt(device, key, action.fromPath, action.at)) {
        known.set(key, action.fromPath);
      }
    }
    const vacated: [LogicalFileId, VaultPath][] = [];
    const left: [LogicalFileId, VersionRef][] = [];
    for (const [logical, from] of moved) {
      // A file moved back to where the device last saw it has, for the device, not moved at all.
      // It only passed through the paths between, which it left as it found them (seed 2723).
      // Not when the device's own write put a file of it there and the moved one stands elsewhere
      // (seed 3576).
      const elsewhere = (movesOf.get(logical) ?? []).some((move) => {
        const place = this.#placeOfMoved(move, now);
        return place !== null && place !== from;
      });
      if (this.identity.pathOf(logical, device) === from && !elsewhere) {
        for (const move of movesOf.get(logical) ?? []) {
          if (move.toPath !== from) vacated.push([logical, move.toPath]);
        }
        continue;
      }
      // Each local file of it the user moved unobserved, where it stands now. The one at the logical
      // file's own path is judged last: until then the logical file stands at two paths (seed 2386).
      const places = new Set<VaultPath>();
      for (const move of movesOf.get(logical) ?? []) {
        const place = this.#placeOfMoved(move, now);
        if (place !== null) places.add(place);
      }
      const own = this.identity.pathOf(logical, device);
      for (const place of places) {
        if (place === own) continue;
        const member = this.identity.unobservedMove(device, logical, now, place);
        if (member !== null) left.push([logical, member]);
      }
      // Seed 2619: the moved local files were deleted by the user, so the one standing at the
      // logical file's own path is another local file of it, which nothing moved.
      const gone = (movesOf.get(logical) ?? []).every((move) => this.#movedFileDeleted(move, now));
      if ((places.size === 0 && !gone) || (own !== null && places.has(own))) {
        const member = this.identity.unobservedMove(device, logical, now);
        if (member !== null) left.push([logical, member]);
      }
      vacated.push([logical, from]);
      // Seed 2844: so did one that went on elsewhere.
      for (const move of movesOf.get(logical) ?? []) {
        if (move.toPath !== from && move.toPath !== own) vacated.push([logical, move.toPath]);
      }
      const later = known.get(logical);
      if (later !== undefined && later !== from) vacated.push([logical, later]);
    }
    for (const action of deleted) vacated.push([action.logical as LogicalFileId, action.path]);
    this.#foldEachIntoVacated(device, vacated, now);
    // Owner decision F2: a file moved onto the path another file left, both unobserved, continues
    // the file that left. Judged once every unobserved move has left the device.
    for (const [logical, member] of left) {
      this.identity.foldMovedOntoVacated(device, logical, member, now);
    }
    for (const [logical, member] of left)
      this.identity.foldUnsyncedMovedOntoVacated(device, logical, member, now);
  }

  /**
   * Owner decision F with a move made inside a cold-start reconcile (seed 411 at 186 actions, device
   * B). The user moved a file onto `path` and the device never took the move in, but its reconcile
   * found the file there, offered it at `path`, and the server committed the offer as that file's
   * server file and told the device so. From then on the device binds `path` to the file exactly
   * as if it had first seen it there, so when the file later leaves `path` unobserved, a file the
   * user starts there continues it (`foldIntoVacated`), and the device may edit or delete it as
   * the bound file.
   *
   * All of it comes from the wire and the true store: the offer was sent by this device after the
   * user's last move of the file onto `path` before `before`, and before the user's next move or
   * delete of the file on this device; it names `path` and its bytes trace to a version of this
   * very file (G4); the acknowledgement the device received for it says `committed`, is bound to
   * this operation, and names a revision of this file's own server file at `path`. An offer that
   * ended as a conflict copy, an offer at another path, an offer of another file's bytes and an
   * offer never acknowledged to the device bind nothing.
   *
   * With `exact`, the move onto `path` is the user's move recorded at `before` itself (seed 763):
   * `judgeUnobserved` asks it of the move it is judging, so the offer must follow that very move.
   */
  #offerBoundAt(
    device: DeviceId,
    logical: LogicalFileId,
    path: VaultPath,
    before: LedgerTime,
    exact = false,
  ): boolean {
    const { identity } = this;
    const target = identity.canonical(logical);
    const concerns = (l: LogicalFileId | null): boolean =>
      l !== null && identity.canonical(l) === target;
    const actions = [...this.#log.deletes, ...this.#log.moves]
      .filter((a) => a.device === device && concerns(a.logical))
      .sort((a, b) => a.at - b.at);
    const arrived = actions.findLastIndex(
      (a) => "toPath" in a && a.toPath === path && (exact ? a.at === before : a.at < before),
    );
    const arrival = actions[arrived];
    if (arrival === undefined) return false;
    const until = actions[arrived + 1]?.at ?? Number.POSITIVE_INFINITY;
    for (const sent of this.#sentById.values()) {
      if (sent.device !== device || sent.kind !== "reconcile-offer" || sent.path !== path) continue;
      if (sent.at <= arrival.at || sent.at >= until || !concerns(sent.provenance?.logical ?? null))
        continue;
      const bound = this.#log.acknowledgements.some((ack) => {
        if (ack.device !== device || ack.operationId !== sent.operationId || ack.at >= until)
          return false;
        if (ack.outcome !== "committed" || ack.binding !== "this-operation") return false;
        const revision = this.revision(ack.revision);
        return (
          revision !== null &&
          revision.path === path &&
          revision.state === "live" &&
          identity.linkOf(revision.file) === target
        );
      });
      if (bound) return true;
    }
    return false;
  }

  offerBoundWhereMovedOnto(device: DeviceId, logical: LogicalFileId, path: VaultPath): boolean {
    return this.#offerBoundAt(device, logical, path, Number.POSITIVE_INFINITY);
  }

  /**
   * FR-071 (seed 818): after `after`, this device sent a reconcile offer at `path`, and the
   * acknowledgement it received after `after` says `committed`, is bound to that operation, and
   * names a live revision at `path` of a server file other than `file`. All of it comes from the
   * wire and the true store.
   */
  offerCommittedAsOtherFileAt(
    device: DeviceId,
    path: VaultPath,
    after: LedgerTime,
    file: FileId,
  ): boolean {
    for (const sent of this.#sentById.values()) {
      if (sent.device !== device || sent.kind !== "reconcile-offer" || sent.path !== path) continue;
      if (sent.at <= after) continue;
      const committed = this.#log.acknowledgements.some((ack) => {
        if (ack.device !== device || ack.operationId !== sent.operationId || ack.at <= after)
          return false;
        if (ack.outcome !== "committed" || ack.binding !== "this-operation") return false;
        const revision = this.revision(ack.revision);
        return (
          revision !== null &&
          revision.path === path &&
          revision.state === "live" &&
          revision.file !== file
        );
      });
      if (committed) return true;
    }
    return false;
  }

  /**
   * FR-073 (seed 2570): the acknowledgement of a reconcile offer this device sent at `path`, received
   * by it between `after` and `before`, says `conflict-copy`, is bound to that operation, and names
   * a revision of a conflict copy of a server file other than `file`. From the wire and the true
   * store alone.
   */
  offerAnsweredCopyOfOtherAt(
    device: DeviceId,
    path: VaultPath,
    after: LedgerTime,
    before: LedgerTime,
    file: FileId,
  ): boolean {
    return this.#log.acknowledgements.some((ack) => {
      if (ack.device !== device || ack.at <= after || ack.at >= before) return false;
      if (ack.outcome !== "conflict-copy" || ack.binding !== "this-operation") return false;
      const sent = this.#sentById.get(ack.operationId);
      if (sent?.kind !== "reconcile-offer" || sent.path !== path) return false;
      const original = this.revision(ack.revision)?.conflictCopyOf ?? null;
      return original !== null && original !== file;
    });
  }

  /**
   * Owner decision F, same path (seed 494): each file that left a path unobserved takes in the file
   * the user started there after it (`foldIntoVacated`). One down time may hold a chain at one path:
   * X is moved away, Y is saved there and deleted, Z is saved there. Z continues Y and, through Y,
   * X, whichever of the two leavings is judged first, so a fold that found the file at the path
   * started after another file is tried again once that other file has taken it in. Each round folds
   * at least one more file or ends.
   */
  #foldEachIntoVacated(
    device: DeviceId,
    vacated: readonly (readonly [LogicalFileId, VaultPath])[],
    now: LedgerTime,
  ): void {
    let waiting = vacated;
    while (waiting.length > 0) {
      const refused = waiting.filter(
        ([logical, path]) =>
          !this.identity.foldIntoVacated(device, logical, path, now) &&
          !this.identity.foldIntoVacatedBefore(device, logical, path, now),
      );
      if (refused.length === waiting.length) return;
      waiting = refused;
    }
  }

  /**
   * Seed 984 (crash-heavy, device C): whether queue item `q`, durably queued after the user's
   * `action` on its file, takes that action in. A move or folder-move item never takes in a user
   * delete: a delete event only ever queues a delete, so a move item queued after the delete is the
   * device recording a move the user made before it, from an event that waited in its list
   * (FR-136). The user moved a queued create's file, deleted it and saved a new file at that path;
   * the device recorded the move and crashed before it handled the delete event, so its startup
   * scan took the new file for the bound one saved again (FR-130), exactly as when it queued
   * nothing at all. `#judgeOccupiedDeleteCheck` reads a move item the same way on a running
   * device. A delete item, and an item of unknown kind, take a delete in as before; a user move is
   * judged by `#itemTakesInMove`.
   */
  #itemTakesIn(
    q: {
      readonly at: LedgerTime;
      readonly kind: "delete" | "move" | "folder-move" | null;
      readonly toPaths?: readonly VaultPath[];
    },
    action: UserDelete | UserMove,
  ): boolean {
    if (!("fromPath" in action) && (q.kind === "move" || q.kind === "folder-move")) return false;
    return this.#itemTakesInMove(q, action);
  }

  /**
   * Seed 376: a move or folder-move item the device queued takes in a user move of its file only
   * when it names a path the user's moves of that file passed through from this move's target up to
   * the time the item was queued: the move's own target, or where later moves took the file on
   * (seed 34). A later move of the file to a path no item names is judged unobserved. An item
   * with no recorded targets, and a delete or create item, take in as before.
   */
  #itemTakesInMove(
    q: { readonly at: LedgerTime; readonly toPaths?: readonly VaultPath[] },
    action: UserDelete | UserMove,
  ): boolean {
    if (!("fromPath" in action) || action.logical === null) return true;
    if (q.toPaths === undefined) return true;
    const logical = this.identity.canonical(action.logical);
    let path = action.toPath;
    const passed = new Set<VaultPath>([path]);
    for (const move of this.#log.moves) {
      if (move.device !== action.device || move.at <= action.at || move.at >= q.at) continue;
      if (move.logical === null || this.identity.canonical(move.logical) !== logical) continue;
      if (move.fromPath === path) {
        path = move.toPath;
        passed.add(path);
      }
    }
    return q.toPaths.some((p) => passed.has(p));
  }

  /**
   * Seed 3300, device A: the user moved a synced file to the very path a pulled move was taking it to,
   * so the device found its own move already made, binds the file there and has no move to send. The
   * move is taken in, though no queue item names it.
   *
   * Told from the wire and the vault reads: after the move, and before the user's next move or delete
   * of the file, this device sent an edit of the file's own server file that carries a save made at
   * the move's target after it, and the last entry of that server file delivered to the device by
   * then is a live revision at exactly that path. A file the device found gone and sends as a create,
   * a server file that is elsewhere, and a save made before the move are judged as before.
   */
  #movedWithServer(device: DeviceId, action: UserDelete | UserMove): boolean {
    if (!("toPath" in action) || action.logical === null || action.leavesSyncedSet) return false;
    const { identity } = this;
    const logical = identity.canonical(action.logical);
    const file = identity.fileOf(logical);
    if (file === null) return false;
    const until = [...this.#log.deletes, ...this.#log.moves]
      .filter(
        (a) =>
          a.device === device &&
          a.at > action.at &&
          a.logical !== null &&
          identity.canonical(a.logical) === logical,
      )
      .reduce((first, a) => Math.min(first, a.at), Number.POSITIVE_INFINITY);
    return this.#log.sent.some((sent) => {
      if (sent.device !== device || sent.kind !== "edit" || sent.file !== file) return false;
      if (sent.at <= action.at || sent.at >= until || sent.provenance === null) return false;
      const carried = identity.version(sent.provenance.version);
      if (carried === null || carried.origin !== "save" || carried.device !== device) return false;
      if (carried.path !== action.toPath || carried.at <= action.at) return false;
      if (identity.canonical(carried.logical) !== logical) return false;
      const told = this.#log.delivered.findLast(
        (entry) => entry.device === device && entry.file === file && entry.at < sent.at,
      );
      const revision = told?.revision == null ? null : this.revision(told.revision);
      return revision?.state === "live" && revision.path === action.toPath;
    });
  }

  /**
   * Decision F, seed 249: a user move of a file the device had recorded nothing of yet is taken in
   * by a create the device durably queued after it, at the move's target, holding a version of that
   * file. The device's waiting events are recorded against the vault as it is (`deferPastRename`),
   * so such a file is first recorded where the user moved it: at the move's target, or where the
   * user's next moves of that file took it from there before the create was queued (seed 34 at
   * 127 actions); a hop made after the create was queued is still judged. A file the device had
   * already recorded (a queued item, or a server file committed before the move) still needs a
   * move or delete queue item.
   */
  #createdAtMoveTarget(device: DeviceId, action: UserDelete | UserMove): boolean {
    if (!("fromPath" in action) || action.logical === null) return false;
    const { identity } = this;
    const logical = identity.canonical(action.logical);
    const ofFile = (edit: EditRecorded): boolean =>
      edit.device === device &&
      edit.version !== null &&
      identity.canonical(edit.version.logical) === logical;
    if (this.#log.editsRecorded.some((edit) => ofFile(edit) && edit.at < action.at)) return false;
    const queuedBefore = this.#pathOperationsQueued.some(
      (q) =>
        q.device === device &&
        q.at < action.at &&
        q.logicals.some((l) => identity.canonical(l) === logical),
    );
    if (queuedBefore) return false;
    const file = identity.fileOf(logical);
    const firstCommit = file === null ? null : (this.lineOf(file)[0]?.commitAt ?? null);
    if (firstCommit !== null && firstCommit < action.at) return false;
    // Seed 34 at 127 actions: the user moved the file on again before the device recorded it, so
    // the create is at the end of the user's moves from this move's target up to the create.
    const endBefore = (at: LedgerTime): VaultPath => {
      let path = action.toPath;
      for (const move of this.#log.moves) {
        if (move.device !== device || move.at <= action.at || move.at >= at) continue;
        if (move.logical === null || identity.canonical(move.logical) !== logical) continue;
        if (move.fromPath === path) path = move.toPath;
      }
      return path;
    };
    return this.#log.editsRecorded.some(
      (edit) => ofFile(edit) && edit.at > action.at && edit.createdAt === endBefore(edit.at),
    );
  }

  // A delete check that found a file at the path (FR-130), on a running device.

  /** Each `vault-hash` a device asked of its vault double, by device and path: when, and whether a file was there. */
  readonly #hashChecks = new Map<
    string,
    {
      readonly at: LedgerTime;
      readonly present: boolean;
      readonly contentHash: ContentHash | null;
    }[]
  >();

  /**
   * A device asked its vault double for the hash at a path, and the double answered. The answer is
   * the double's, so a machine cannot fake it; only the asking is the machine's.
   */
  recordVaultHash(check: {
    readonly device: DeviceId;
    readonly path: VaultPath;
    readonly contentHash: ContentHash | null;
  }): void {
    const key = `${check.device}\u0000${check.path}`;
    const checks = this.#hashChecks.get(key) ?? [];
    const { contentHash } = check;
    checks.push({ at: this.stamp(), present: contentHash !== null, contentHash });
    this.#hashChecks.set(key, checks);
  }

  /**
   * Whether every hash check the device made at this path after `after` and before `before` found a
   * file there, and there was at least one. A check that found the path empty means the device saw
   * the delete with no file present, and FR-130 then asks for a delete.
   */
  #onlyFoundAFile(device: DeviceId, path: VaultPath, after: LedgerTime, before: LedgerTime) {
    const checks = (this.#hashChecks.get(`${device}\u0000${path}`) ?? []).filter(
      (check) => check.at > after && check.at < before,
    );
    return checks.length > 0 && checks.every((check) => check.present);
  }

  /**
   * Seed 2339, device A: the device read the path after the user's delete and found a file, for a
   * change event that waited before the delete's, and has asked no hash there since the delete. The
   * read found the path as the delete's own check would have: with a file present (FR-130). The
   * change is the user's last save of the deleted file before the delete: the device never read
   * that version, and never crashed after the save, so the save's event was still waiting. With no
   * such save nothing waited before the delete, and only its own check could have found the file.
   */
  #readBeforeDeleteCheck(
    device: DeviceId,
    path: VaultPath,
    after: LedgerTime,
    before: LedgerTime,
  ): boolean {
    const checked = (this.#hashChecks.get(`${device} ${path}`) ?? []).some(
      (check) => check.at > after && check.at < before,
    );
    if (checked) return false;
    const save = this.#log.saves.findLast(
      (s) => s.device === device && s.path === path && s.at < after,
    );
    const removed = this.#log.deletes.find((d) => d.device === device && d.at === after);
    if (save === undefined || removed === undefined || removed.version !== save.version)
      return false;
    const taken =
      this.#log.vaultReads.some(
        (r) => r.device === device && r.version?.version === save.version,
      ) || this.#log.crashes.some((c) => c.device === device && c.at > save.at && c.at < before);
    if (taken) return false;
    return this.#log.vaultReads.some(
      (read) =>
        read.device === device &&
        read.path === path &&
        read.at > after &&
        read.at < before &&
        read.version !== null,
    );
  }

  /**
   * Owner decision F carried to a running device (2026-11-22). The user deleted file X at a path
   * and saved a new file there before the device's delete check ran, for example while its job lane
   * was held and the events waited in its in-memory list (FR-136). The check found a file at the
   * path, so the device queued no delete (FR-130), and it records the new file's save as an edit of
   * X, the file it still binds there. The device took the delete in as "nothing happened", exactly
   * as when it never saw the delete at all, so the delete is judged never taken in now, at the
   * commit of that edit, and the new file continues X as `judgeUnobserved` would make it.
   *
   * Only when all hold: the queue item is an edit of X's server file, and the ledger cannot trace
   * its bytes to X but traces them to the file now at the delete's path; the user deleted X on this device and
   * this is the latest such delete not yet judged never taken in; the device durably queued no
   * delete of X since (a delete it queued and lost is still reported, and a move it queued since is
   * the device taking in an earlier user move, never the delete, since a delete event only ever
   * queues a delete); every hash check the device made at the delete's path since found a file,
   * and there was one; and `foldIntoVacated` folds the traced file into X (it was started by a user
   * save at that path after X left, has no server file, and X is nowhere on the device). Otherwise
   * nothing changes, and the edit is still a conflicting link.
   */
  #judgeOccupiedDeleteCheck(
    device: DeviceId,
    contentHash: ContentHash,
    target: { readonly file?: FileId | null; readonly queued?: OperationId | null },
  ): VersionRef | null {
    const { identity } = this;
    const bound = this.#editedLogical(device, target);
    if (bound === null) return null;
    const now = this.stamp();
    const removal =
      this.#log.deletes
        .filter(
          (d) =>
            d.device === device &&
            d.at < now &&
            d.logical !== null &&
            identity.canonical(d.logical) === identity.canonical(bound),
        )
        .at(-1) ??
      this.#lastDeleteOfAdoptedCopy(device, target.file ?? null, now) ??
      this.#lastDeleteFollowedTo(device, bound, now);
    if (removal === undefined || removal.logical === null) return null;
    if (this.#unobserved.has(removal.at)) return null;
    const followed = this.deleteFollowedAs(removal);
    const x = identity.canonical(removal.logical);
    const deleteQueued = this.#pathOperationsQueued.some(
      (q) =>
        q.device === device &&
        q.at > removal.at &&
        q.kind !== "move" &&
        q.kind !== "folder-move" &&
        q.logicals.some(
          (l) =>
            identity.canonical(l) === x ||
            (followed !== null && identity.canonical(l) === identity.canonical(followed)),
        ),
    );
    if (deleteQueued) return null;
    if (
      !this.#onlyFoundAFile(device, removal.path, removal.at, now) &&
      !this.#readBeforeDeleteCheck(device, removal.path, removal.at, now)
    ) {
      return null;
    }
    // The edit's bytes must be those of the file now at the delete's path, not of some other file.
    const held = identity.occupant(device, removal.path);
    const moved =
      held === null ? this.#movedOnSinceCheck(device, removal, contentHash, bound) : null;
    const read = identity.provenanceFor(device, contentHash, {
      path: moved?.toPath ?? removal.path,
    });
    const gone =
      moved?.ref ?? (held === null ? this.#deletedSinceRead(device, removal, contentHash) : null);
    const there = held ?? gone;
    if (read === null || there === null) return null;
    if (identity.canonical(there.logical) !== identity.canonical(read.logical)) return null;
    this.#unobserved.add(removal.at);
    if (followed !== null && identity.canonical(followed) === identity.canonical(bound)) {
      if (!identity.foldIntoFollowed(device, x, bound, removal.path, now)) {
        this.#unobserved.delete(removal.at);
        return null;
      }
      return identity.provenanceFor(device, contentHash, target);
    }
    if (
      !identity.foldIntoVacated(device, x, removal.path, now, gone, moved?.toPath ?? null) &&
      !identity.foldArrivalIntoVacated(device, x, removal.path, now) &&
      !this.#foldPastDeletedBetween(device, x, removal, now)
    ) {
      this.#unobserved.delete(removal.at);
      return null;
    }
    this.#arrivedAsEdit(device, x, removal.path, removal.at, now);
    return identity.provenanceFor(device, contentHash, target);
  }

  /**
   * `#judgeOccupiedDeleteCheck` where the user moved the new file on after the check and before the
   * device read it for the edit (user-choices seed 941, device C). The check was the device's last
   * look at the path before the move and found exactly the bytes the edit carries, the version moved is
   * still where that one move took it, no crash came between, and the device has durably queued a move
   * of the very file the edit is of, to exactly that path, since: it took the user's move for that
   * file's. Null when one of these does not hold.
   */
  #movedOnSinceCheck(
    device: DeviceId,
    removal: UserDelete,
    contentHash: ContentHash,
    bound: LogicalFileId,
  ): { readonly ref: VersionRef; readonly toPath: VaultPath } | null {
    const move = this.#log.moves.findLast(
      (m) => m.device === device && m.fromPath === removal.path && m.at > removal.at,
    );
    if (move === undefined || move.logical === null || move.leavesSyncedSet) return null;
    const { toPath } = move;
    const version = this.#takenByMove.get(move.at) ?? null;
    const stands = this.identity.occupant(device, toPath);
    if (version === null || stands?.version !== version) return null;
    if (this.#log.crashes.some((c) => c.device === device && c.at > removal.at)) return null;
    const check = (this.#hashChecks.get(`${device} ${removal.path}`) ?? []).findLast(
      (c) => c.at > removal.at && c.at < move.at,
    );
    if (check?.contentHash !== contentHash) return null;
    const taken = this.#pathOperationsQueued.some(
      (q) =>
        q.device === device &&
        q.at > move.at &&
        q.kind === "move" &&
        (q.toPaths ?? []).includes(toPath) &&
        q.logicals.some((l) => this.identity.canonical(l) === this.identity.canonical(bound)),
    );
    return taken ? { ref: stands, toPath } : null;
  }

  /**
   * `#judgeOccupiedDeleteCheck` where the user deleted the new file too, after the device read it there
   * and before it queued the edit it read it for (user-choices seed 1002). That delete is the last thing
   * the user did at the path, it took the very version the device read there since the first delete, and
   * the device has queued no delete of that file yet. Null when one of these does not hold.
   */
  #deletedSinceRead(
    device: DeviceId,
    removal: UserDelete,
    contentHash: ContentHash,
  ): VersionRef | null {
    const { path } = removal;
    const last = this.#log.deletes.findLast((d) => d.device === device && d.path === path);
    if (last === undefined || last.at <= removal.at || last.logical === null) return null;
    const version = last.version ?? null;
    if (version === null || last.localHash !== contentHash) return null;
    const { logical } = last;
    const read = this.#log.vaultReads.some(
      (r) =>
        r.device === device &&
        r.path === path &&
        r.at > removal.at &&
        r.at < last.at &&
        r.version?.version === version,
    );
    if (!read || this.#log.crashes.some((c) => c.device === device && c.at > removal.at))
      return null;
    const queued = this.#pathOperationsQueued.some(
      (q) =>
        q.device === device &&
        q.at > last.at &&
        q.logicals.some((l) => this.identity.canonical(l) === this.identity.canonical(logical)),
    );
    return queued ? null : { logical, version };
  }

  /**
   * Decision F2 at a start (user-choices seed 132, device B). While the device was down, the file X it
   * binds at a path left it by a user move it never took in, and the user moved a file it never knew onto
   * the path after the restart and before the device first looked there. Its startup scan then found
   * those bytes at the path it binds X to and recorded them as X's edit, as it would have had the file
   * arrived just before the start. The moved-in file continues X (`foldArrivalIntoVacated`).
   *
   * The device had asked no hash and read nothing at the path from the leaving to the arrival, the first
   * look since found exactly the edit's bytes, the arrival came after the device's last restart with no
   * crash since, and the device durably queued nothing for X's move. Otherwise nothing changes.
   */
  #judgeArrivedDuringScan(
    device: DeviceId,
    contentHash: ContentHash,
    target: { readonly file?: FileId | null; readonly queued?: OperationId | null },
  ): VersionRef | null {
    const { identity } = this;
    const bound = this.#editedLogical(device, target);
    if (bound === null) return null;
    const now = this.stamp();
    const x = identity.canonical(bound);
    const left = this.#log.moves.findLast(
      (m) =>
        m.device === device &&
        m.logical !== null &&
        this.#unobserved.has(m.at) &&
        identity.canonical(m.logical) === x,
    );
    if (left === undefined) return null;
    const path = left.fromPath;
    const arrival = this.#log.moves.findLast((m) => m.device === device && m.toPath === path);
    const restart = this.#log.restarts.findLast((r) => r.device === device);
    if (arrival === undefined || restart === undefined) return null;
    if (left.at >= restart.at || arrival.at <= restart.at) return null;
    if (this.#log.crashes.some((c) => c.device === device && c.at > restart.at)) return null;
    const looked = [
      ...(this.#hashChecks.get(`${device} ${path}`) ?? []),
      ...this.#log.vaultReads.filter((r) => r.device === device && r.path === path),
    ]
      .filter((l) => l.at > left.at)
      .sort((a, b) => a.at - b.at)[0];
    if (looked === undefined || looked.at <= arrival.at) return null;
    if (looked.contentHash !== contentHash) return null;
    const read = identity.provenanceFor(device, contentHash, { path });
    const there = identity.occupant(device, path);
    if (read === null || there === null) return null;
    if (identity.canonical(there.logical) !== identity.canonical(read.logical)) return null;
    if (!identity.foldArrivalIntoVacated(device, x, path, now)) return null;
    return identity.provenanceFor(device, contentHash, target);
  }

  /**
   * `foldMovedOutOntoVacated` at the edit that shows it (user-choices seed 779): the device's last read of
   * exactly the edit's bytes was at the path, where the bytes are the moved-out file's. Null otherwise.
   */
  #judgeMovedOutOnto(
    device: DeviceId,
    contentHash: ContentHash,
    target: { readonly file?: FileId | null; readonly queued?: OperationId | null },
  ): VersionRef | null {
    const { identity } = this;
    const bound = this.#editedLogical(device, target);
    const read = this.#log.vaultReads.findLast(
      (r) => r.device === device && r.contentHash === contentHash,
    );
    if (bound === null || read === undefined || read.version === null) return null;
    const there = identity.occupant(device, read.path);
    if (there === null) return null;
    if (identity.canonical(there.logical) !== identity.canonical(read.version.logical)) return null;
    if (!identity.foldMovedOutOntoVacated(device, bound, read.path, this.stamp())) return null;
    return identity.provenanceFor(device, contentHash, target);
  }

  /**
   * `#judgeOccupiedDeleteCheck` of an adopted conflict copy (seed 1573, device A): the device's
   * operation ended as copy file `file`, so its local file is that copy while the ledger keeps it
   * under the original's logical file (FR-030, `adoptedCopy`), and the edit of the new file names
   * the copy. The user's delete is then the delete of that adopted copy, told as
   * `adoptedCopyDelete` tells it (`#removedAdoptedCopy`): the copy was acknowledged to this device
   * before the delete, it stood at the path the user emptied, and the version deleted is the copied
   * one or a later save of it. The latest such delete on this device, or undefined.
   */
  #lastDeleteOfAdoptedCopy(
    device: DeviceId,
    file: FileId | null,
    before: LedgerTime,
  ): UserDelete | undefined {
    if (file === null) return undefined;
    return this.#log.deletes
      .filter(
        (d) =>
          d.device === device &&
          d.at < before &&
          d.logical !== null &&
          this.#removedAdoptedCopy(device, file, d),
      )
      .at(-1);
  }

  /**
   * `#judgeOccupiedDeleteCheck` of a file that became a second server file while the delete waited
   * (seeds 4613, 5546): a reconcile offer of it was committed as a new server file after the user
   * deleted it, so the ledger followed the delete to that file's logical file, `bound` (decision AS).
   * The device binds the path to the new file, and the delete's check finds there the file the user
   * saved since. The latest such delete on this device, or undefined.
   */
  #lastDeleteFollowedTo(
    device: DeviceId,
    bound: LogicalFileId,
    before: LedgerTime,
  ): UserDelete | undefined {
    const member = this.identity.canonical(bound);
    return this.#log.deletes.findLast((d) => {
      const followed = this.deleteFollowedAs(d);
      return (
        d.device === device &&
        d.at < before &&
        followed !== null &&
        this.identity.canonical(followed) === member
      );
    });
  }

  /**
   * `#judgeOccupiedDeleteCheck` with more than one file in a row (seed 62 at 138 actions, device
   * C): before the device's delete check ran, the user deleted X, saved a new file at the path,
   * deleted that one too and saved another. Each delete event's check finds the last file, so the
   * device queues no delete at all (FR-130) and records the last file's save as an edit of X. The
   * deletes of the files in between were taken in no more than X's own: each is a user delete at
   * X's path on this device after X's, of a file for which the device durably queued nothing, and
   * every hash check since X's delete found a file (asked by the caller). They are judged never
   * taken in together with X's, and `foldIntoVacated` then counts back past each file whose whole
   * life at the path the device never saw (`GhostIdentity.#livedUnseenAfter`: started there by a
   * user save, none of its versions read, no server file). When that does not fold the file now
   * at the path into X, nothing changes.
   */
  #foldPastDeletedBetween(
    device: DeviceId,
    x: LogicalFileId,
    removal: UserDelete,
    now: LedgerTime,
  ): boolean {
    const { identity } = this;
    const between = this.#log.deletes.filter(
      (d) =>
        d.device === device &&
        d.path === removal.path &&
        d.at > removal.at &&
        d.at < now &&
        d.logical !== null &&
        identity.canonical(d.logical) !== x &&
        !this.#unobserved.has(d.at),
    );
    if (between.length === 0) return false;
    const queued = between.some((d) =>
      this.#pathOperationsQueued.some(
        (q) =>
          q.device === device &&
          q.logicals.some((l) => identity.canonical(l) === identity.canonical(d.logical ?? x)),
      ),
    );
    if (queued) return false;
    for (const d of between) this.#unobserved.add(d.at);
    if (identity.foldIntoVacated(device, x, removal.path, now)) return true;
    for (const d of between) this.#unobserved.delete(d.at);
    return false;
  }

  /**
   * User moves a device took in as an edit of the file it binds at the target (FR-130, owner
   * decision F carried to a running device, seed 239): `#judgeOccupiedDeleteCheck` folded the
   * moved-in file into X. For the device nothing moved, so the next crash or restart does not judge
   * that move again as a move of X the device never took in, which would split the file off X
   * where the device's own later move of X took it.
   */
  readonly #movedInAsEdit = new Set<LedgerTime>();

  #arrivedAsEdit(
    device: DeviceId,
    x: LogicalFileId,
    path: VaultPath,
    after: LedgerTime,
    before: LedgerTime,
  ): void {
    for (const move of this.#log.moves) {
      if (move.device !== device || move.toPath !== path || move.logical === null) continue;
      if (move.at <= after || move.at >= before) continue;
      if (this.identity.canonical(move.logical) === x) this.#movedInAsEdit.add(move.at);
    }
  }

  /**
   * The logical file an edit names: its server file's, or for an edit of a queued create the
   * create's (FR-130: the device sends the new file as an edit of the deleted one, which may still
   * be only queued).
   */
  #editedLogical(
    device: DeviceId,
    target: { readonly file?: FileId | null; readonly queued?: OperationId | null },
  ): LogicalFileId | null {
    if (target.file !== undefined && target.file !== null) return this.identity.linkOf(target.file);
    if (target.queued === undefined || target.queued === null) return null;
    return this.identity.queuedProvenance(device, target.queued)?.logical ?? null;
  }

  /**
   * Owner decision X of 2026-11-23: the device's own commit set the mark that a queued create's
   * local file is absent (`QueueItem.foundAbsent`), or cleared it, or removed that create from its
   * queue (`absent` false).
   */
  noteCreateAbsent(device: DeviceId, operationId: OperationId, absent: boolean): void {
    const marks = this.#absentCreates.get(device) ?? new Set<OperationId>();
    if (absent) marks.add(operationId);
    else marks.delete(operationId);
    this.#absentCreates.set(device, marks);
    if (absent) this.#endCreateMovedUnderOwnRule(device, operationId);
  }

  /**
   * Owner decision BE (seed 712): the device marked a queued create absent because the user renamed
   * its file inside a folder the device's rule excludes. The create is sent as it was recorded, and
   * the local file, wherever it now is, is from then on a new file of the user's, as when the device
   * queues the delete of a queued create the user moved out of the synced set
   * (`#endLinksMovedOut`). Only a move of that create's file, on this device, after the create was
   * queued, under the rule, and not already judged never taken in.
   */
  #endCreateMovedUnderOwnRule(device: DeviceId, operationId: OperationId): void {
    const queued = this.#log.editsRecorded.find(
      (edit) => edit.device === device && edit.operationId === operationId,
    );
    if (queued === undefined || queued.version === null) return;
    const logical = this.identity.canonical(queued.version.logical);
    const renamed = this.#log.moves.some(
      (move) =>
        move.device === device &&
        move.at > queued.at &&
        this.#movedUnderOwnRule.has(move.at) &&
        !this.#unobserved.has(move.at) &&
        move.logical !== null &&
        this.identity.canonical(move.logical) === logical,
    );
    if (renamed) this.identity.leftSyncedSet(device, logical, this.stamp());
  }

  /**
   * Owner decisions X (2026-11-23) and AH (2026-11-24): the device holds the queued create of this
   * logical file recorded absent. Nothing clears that mark while the create is queued, whether the
   * device runs or is down, so a file the user puts where that file was is, for the device, another
   * file: it records it as its own new file, never as the create's file coming back.
   */
  #createRecordedAbsent(device: DeviceId, logical: LogicalFileId): boolean {
    const marks = this.#absentCreates.get(device);
    if (marks === undefined) return false;
    for (const operationId of marks) {
      const queued = this.#log.editsRecorded.find(
        (edit) => edit.device === device && edit.operationId === operationId,
      );
      const of = queued?.version?.logical ?? null;
      if (of !== null && this.identity.canonical(of) === logical) return true;
    }
    return false;
  }

  /**
   * INV-1, FR-045, owner ruling of 2026-12-01 (seeds 3676, 111): the device's record of the untouched
   * local copy of a deleted file (`KeptCopy`) has a cause when, by the harness's records:
   * - the file's newest revision, in the current epoch, is a delete at exactly `path`, `contentHash` is
   *   the content of a revision the server committed for that file, and this device did not send that
   *   delete;
   * - the user saved nothing at `path` on this device, and moved nothing there, since the delete;
   * - and one of two things happened under a rule of this device's own over `path`:
   *   - seed 3676: no pulled entry delivered the delete to this device, and it began a reconcile after
   *     the delete while the rule stood. The reconcile drops the binding, offers nothing under the
   *     rule, and the manifest names no deleted file;
   *   - seed 111: a pulled entry delivered the delete to this device while the rule stood. The device
   *     removes nothing in a folder the user told it to leave alone.
   * The file live again, a delete at another path or of other content, a delete this device made, a
   * delete pulled or a reconcile begun under no rule over the path, and the user's own work there
   * explain nothing.
   */
  keptCopyExplains(
    device: DeviceId,
    file: FileId,
    path: VaultPath,
    contentHash: ContentHash,
    epoch: EpochId,
  ): boolean {
    const last = this.lineOf(file).at(-1);
    if (last === undefined || last.state !== "deleted" || last.epoch !== epoch) return false;
    if (last.path !== path) return false;
    // Under its rule the device takes in no later content of the file, so its copy may hold an
    // earlier revision's (seed 111): any content the server committed for this file, no other.
    if (!this.lineOf(file).some((r) => r.contentHash === contentHash)) return false;
    if (this.sentOperation(last.operationId)?.device === device) return false;
    const gone = last.commitAt;
    const users =
      this.#log.saves.some((s) => s.device === device && s.path === path && s.at > gone) ||
      this.#log.moves.some((m) => m.device === device && m.toPath === path && m.at > gone);
    if (users) return false;
    const underRule = (at: LedgerTime): boolean =>
      this.#log.causes.some(
        (cause) =>
          cause.kind === "selective-sync" &&
          cause.device === device &&
          pathRuleCovers(cause.pathRule, path) &&
          cause.at < at &&
          (this.#ended.get(cause.at) ?? Number.POSITIVE_INFINITY) >= at,
      );
    const pulled = this.#log.delivered.filter(
      (d) => d.device === device && d.file === file && d.revision === last.revisionId,
    );
    if (pulled.length > 0) return pulled.some((d) => underRule(d.at));
    return this.#log.reconcileStarts.some(
      (start) => start.device === device && start.at > gone && underRule(start.at),
    );
  }

  /**
   * INV-1, owner decision AC of 2026-11-23: the device's missing item for this file at this path
   * has a cause when the user deleted the file's logical file on that device at a path the
   * device's own selective-sync rule excluded then. Such a delete event records no delete
   * (FR-045), so the file stays live on the server and is missing on the device, until the user's
   * file is at the item's path again or the user asks to download it again. A delete made at a
   * path no rule of the device covered then explains nothing here. As for a delete the device
   * never took in (`unobservedRemovalExplains`), the item's path is not compared with the path
   * the user deleted at: the item stands at the server's path, which for a queued create answered
   * `conflict-copy` is the copy's path (seed 745).
   */
  removedUnderRuleExplains(device: DeviceId, file: FileId, path: VaultPath): boolean {
    const logical = this.identity.linkOf(file);
    if (logical === null || this.identity.pathOf(logical, device) === path) return false;
    const ofFile = this.#log.deletes.some(
      (d) =>
        d.device === device &&
        this.#deletedUnderRule.has(d.at) &&
        d.logical !== null &&
        this.identity.canonical(d.logical) === logical &&
        !this.#downloadsAgain().some((c) => c.at > d.at && c.device === device && c.file === file),
    );
    return (
      ofFile ||
      this.#movedAwayUnderRule(device, file, logical, path) ||
      this.#adoptedCopyRemovedUnderRule(device, file, path) ||
      this.#copyTookOverRemovedUnderRule(device, file, path) ||
      this.#copyTookOverRenamedUnderRule(device, file, path)
    );
  }

  /**
   * The same for a file the user renamed away under the rule (owner decision BE, seed 738): the
   * device records no move and no delete of it, and while it has queued work it stays bound where
   * it was, missing there. It explains the item when the user moved, on this device, from exactly
   * `path`, to a path outside the synced set and under a rule of this device that excluded `path`
   * then, this file's logical file. A later save of the user at that path, a later move of the user
   * onto it, or a later choice to download the file again ends the explanation. A move from another
   * path, of another file, on another device, with no rule over the path then, or to a path inside
   * the synced set explains nothing.
   */
  #movedAwayUnderRule(
    device: DeviceId,
    file: FileId,
    logical: LogicalFileId,
    path: VaultPath,
  ): boolean {
    return this.#log.moves.some(
      (move) =>
        move.device === device &&
        move.fromPath === path &&
        this.#movedUnderOwnRule.has(move.at) &&
        move.logical !== null &&
        this.identity.canonical(move.logical) === logical &&
        !this.#log.saves.some((s) => s.device === device && s.path === path && s.at > move.at) &&
        !this.#log.moves.some((m) => m.device === device && m.toPath === path && m.at > move.at) &&
        !this.#downloadsAgain().some(
          (c) => c.at > move.at && c.device === device && c.file === file,
        ),
    );
  }

  /**
   * The same for a conflict copy that took over the original's missing item (owner decision C,
   * seed 280; seed 833 on device A). The user deleted the original at `path` while the device's
   * rule excluded it, so the device recorded no delete and kept a missing item there (decision AC);
   * the device's conflict copy of that file was then acknowledged and the copy's binding took the
   * original's missing item, at the original's path, not the copy's. It explains the copy's missing
   * item when `file` is a conflict copy this device's own acknowledged operation created, the user
   * deleted, at exactly `path` and under the device's rule, the logical file whose version that
   * operation carried, that logical file is not at `path` on this device now, and no save or move
   * of the user's at `path` that is of that logical file or that a local file standing there now
   * holds, and no choice to download the copy again, came after the delete. A
   * delete at a path no rule covered, a delete of another logical file and a later download choice
   * explain nothing.
   */
  #copyTookOverRemovedUnderRule(device: DeviceId, file: FileId, path: VaultPath): boolean {
    return this.copiesAcknowledged(device, file, null).some((copied) => {
      const carried = this.identity.canonical(copied.logical);
      if (this.identity.pathOf(carried, device) === path) return false;
      // A later save or move at the path refills it only when it is of the carried logical file,
      // or when a local file still stands there now. The user's other file, saved there and since
      // displaced, leaves the path empty (seed 833).
      const standing = this.identity.occupant(device, path) !== null;
      const refilled = (after: LedgerTime): boolean =>
        this.#log.saves.some(
          (s) =>
            s.device === device &&
            s.path === path &&
            s.at > after &&
            (this.identity.canonical(s.logical) === carried ||
              (standing && !this.#continuesFileWrittenThere(device, file, path, s, after))),
        ) ||
        this.#log.moves.some(
          (m) =>
            m.device === device &&
            m.toPath === path &&
            m.at > after &&
            (standing || (m.logical !== null && this.identity.canonical(m.logical) === carried)),
        );
      return this.#log.deletes.some(
        (d) =>
          d.device === device &&
          d.path === path &&
          this.#deletedUnderRule.has(d.at) &&
          d.logical !== null &&
          this.identity.canonical(d.logical) === carried &&
          !refilled(d.at) &&
          !this.#downloadsAgain().some(
            (c) => c.at > d.at && c.device === device && c.file === file,
          ),
      );
    });
  }

  /**
   * Seed 1430: a save at `path` that continues another server file the device itself wrote there
   * after the user's delete does not bring the deleted file back (data-model 3.2 `localOrder`: the
   * device holds that other file at the path the missing copy keeps). Only when a machine write on
   * this device, at exactly `path`, after the delete and before the save, put there the save's own
   * logical file; that logical file stands at the path now; and it is a server file's, another than
   * the copy. A save with no such write before it, or one written there before the delete, still
   * refills the path.
   */
  #continuesFileWrittenThere(
    device: DeviceId,
    copy: FileId,
    path: VaultPath,
    save: UserSave,
    after: LedgerTime,
  ): boolean {
    const saved = this.identity.canonical(save.logical);
    const standing = this.identity.occupant(device, path);
    if (standing === null || this.identity.canonical(standing.logical) !== saved) return false;
    const other = this.identity.fileOf(saved);
    if (other === null || other === copy) return false;
    return this.#localWrites.some(
      (w) =>
        w.device === device &&
        w.path === path &&
        w.at > after &&
        w.at < save.at &&
        this.identity.canonical(w.logical) === saved,
    );
  }

  /**
   * The same where the user renamed the original away from exactly `path` under the rule (owner
   * decision BE; seed 4859), and the device reported it missing there. The device then holds the
   * renamed local file as a new file of its own, once the rule ended and it queued it as a create.
   * The user's later save at `path` of that file or of one that stands there now (user-choices seed
   * 1420), a later move onto it, or a later choice to download the copy again ends the explanation.
   * Not a move of another file onto it, out of the synced set under the
   * rule, which the user deleted there under the rule. Nor a move that brought back that very local
   * file, as the device's own new file, which the user then deleted at `path`, the last the user did
   * there, when the device sent that delete for the server file its create was answered with, another
   * than the copy.
   */
  #copyTookOverRenamedUnderRule(device: DeviceId, file: FileId, path: VaultPath): boolean {
    return this.copiesAcknowledged(device, file, null).some((copied) => {
      const carried = this.identity.canonical(copied.logical);
      if (this.identity.pathOf(carried, device) === path) return false;
      const of = (logical: LogicalFileId | null): boolean =>
        logical !== null && this.identity.canonical(logical) === carried;
      const here = (e: { readonly device: DeviceId | null; readonly at: LedgerTime }): boolean =>
        e.device === device;
      // As above, the user's other file, saved there and since displaced, leaves the path empty.
      const standing = this.identity.occupant(device, path) !== null;
      const cameBack = (after: LedgerTime): UserMove[] =>
        this.#log.moves.filter((m) => here(m) && m.toPath === path && m.at > after);
      return this.#log.moves.some(
        (move) =>
          here(move) &&
          move.fromPath === path &&
          this.#movedUnderOwnRule.has(move.at) &&
          of(move.logical) &&
          this.#missingItemsPut.some(
            (put) => here(put) && put.path === path && put.at >= move.at && of(put.logical),
          ) &&
          !this.#log.saves.some(
            (s) => here(s) && s.path === path && s.at > move.at && (standing || of(s.logical)),
          ) &&
          !this.#downloadsAgain().some((c) => here(c) && c.at > move.at && c.file === file) &&
          cameBack(move.at).every((m) => {
            const left = [...this.#log.deletes, ...this.#log.moves].find(
              (e) => here(e) && e.at > m.at && ("path" in e ? e.path : e.fromPath) === path,
            );
            if (left === undefined || !("path" in left)) return false;
            // Another file, which stood there outside the synced set only.
            if (!of(m.logical)) return m.leavesSyncedSet && this.#deletedUnderRule.has(left.at);
            return (
              of(left.logical) &&
              cameBack(left.at).length === 0 &&
              this.#deletedAsOwnCreate(device, carried, file, move.at, m.at, left.at)
            );
          }),
      );
    });
  }

  /**
   * Whether the device queued a create with this logical file's content between `after` and
   * `before`, was told which server file that create became, another than `file`, and sent a delete
   * of that server file after `deletedAt`.
   */
  #deletedAsOwnCreate(
    device: DeviceId,
    logical: LogicalFileId,
    file: FileId,
    after: LedgerTime,
    before: LedgerTime,
    deletedAt: LedgerTime,
  ): boolean {
    return this.#log.editsRecorded.some((edit) => {
      if (edit.device !== device || edit.createdAt === null || edit.version === null) return false;
      if (edit.at <= after || edit.at >= before) return false;
      if (this.identity.canonical(edit.version.logical) !== logical) return false;
      return this.#log.acknowledgements.some((ack) => {
        if (ack.operationId !== edit.operationId || !isValidAcknowledgement(ack)) return false;
        if (!this.#acknowledgedTo(device, ack, null)) return false;
        const became = this.revision(ack.revision)?.file ?? null;
        return (
          became !== null &&
          became !== file &&
          this.#log.sent.some(
            (s) =>
              s.device === device && s.kind === "delete" && s.file === became && s.at > deletedAt,
          )
        );
      });
    });
  }

  /**
   * The same for a conflict copy the device adopted (seed 440 at 105 actions). The user's file at
   * an adopted copy's path stays under the original's logical file (FR-030), so the user's delete
   * of it there names that logical file, not the copy's. It explains the copy's missing item when
   * `file` is a conflict copy this device's own acknowledged operation created, `path` is the
   * path of the revision that acknowledgement named, and the user deleted, at exactly that path,
   * after the acknowledgement and under the device's rule, the logical file whose version the
   * operation carried (as `#unobservedRemovalOfCopiedSource` names it). A later save of the user
   * at that path, a later move of the user onto it, or a later choice to download the copy again
   * ends the explanation.
   */
  #adoptedCopyRemovedUnderRule(device: DeviceId, file: FileId, path: VaultPath): boolean {
    for (const ack of this.#log.acknowledgements) {
      if (ack.device !== device || !isValidAcknowledgement(ack)) continue;
      const sent = this.sentOperation(ack.operationId);
      if (sent === null || sent.provenance === null || !endedAsCopy(sent, ack)) continue;
      const revision = this.revision(ack.revision);
      if (revision?.file !== file || revision.path !== path) continue;
      const carried = this.identity.canonical(sent.provenance.logical);
      const explained = this.#log.deletes.some(
        (d) =>
          d.device === device &&
          d.path === path &&
          d.at > ack.at &&
          this.#deletedUnderRule.has(d.at) &&
          d.logical !== null &&
          this.identity.canonical(d.logical) === carried &&
          !this.#log.saves.some((s) => s.device === device && s.path === path && s.at > d.at) &&
          !this.#log.moves.some((m) => m.device === device && m.toPath === path && m.at > d.at) &&
          !this.#downloadsAgain().some(
            (c) => c.at > d.at && c.device === device && c.file === file,
          ),
      );
      if (explained) return true;
    }
    return false;
  }

  /**
   * Decisions F, X and AH: the device's commit acknowledged the queued create `operationId`, which it
   * still held recorded absent, and put a missing item for each of `files`. Only a file the ledger's
   * own record shows that create's acknowledgement named is kept, and only while the mark stands.
   */
  noteAbsentCreateBound(
    device: DeviceId,
    operationId: OperationId,
    files: readonly FileId[],
  ): void {
    if (this.#absentCreates.get(device)?.has(operationId) !== true) return;
    for (const ack of this.#log.acknowledgements) {
      if (ack.device !== device || ack.operationId !== operationId) continue;
      if (!isValidAcknowledgement(ack)) continue;
      const named = this.revision(ack.revision)?.file;
      if (named === undefined || !files.includes(named)) continue;
      const bound = this.#absentCreateMissing.get(device) ?? new Map<FileId, OperationId>();
      bound.set(named, operationId);
      this.#absentCreateMissing.set(device, bound);
    }
  }

  /** The device's missing item for this file ended, or its binding went. */
  noteAbsentCreateEnded(device: DeviceId, file: FileId): void {
    this.#absentCreateMissing.get(device)?.delete(file);
  }

  /**
   * Owner decision AA of 2026-11-23 (FR-119): the device's own commit put a missing item with no
   * hold for `file` at `path`, or ended the file's item (`path` null: the item was removed, it now
   * names a hold, or the binding went). The ledger keeps the items by file, as the device does.
   */
  noteMissingItem(device: DeviceId, file: FileId, path: VaultPath | null): void {
    const items = this.#missingItems.get(device) ?? new Map<FileId, VaultPath>();
    if (path === null) items.delete(file);
    else items.set(file, path);
    this.#missingItems.set(device, items);
    if (path !== null) this.#missingItemsOf.push({ at: this.#clock, device, file, path });
    const logical = path === null ? null : this.identity.linkOf(file);
    if (path !== null && logical !== null) {
      this.#missingItemsPut.push({ at: this.#clock, device, logical, path });
    }
  }

  /**
   * The logical files the device durably reports missing at `path` now (`noteMissingItem`). While
   * the device does, content the user puts there is a new file and never continues one of them
   * (owner decision AA, `GhostIdentity.userSaved`).
   */
  reportedMissingAt(device: DeviceId, path: VaultPath): readonly LogicalFileId[] {
    const out: LogicalFileId[] = [];
    for (const [file, at] of this.#missingItems.get(device) ?? []) {
      if (at !== path) continue;
      const logical = this.identity.linkOf(file);
      if (logical !== null) out.push(logical);
    }
    return out;
  }

  /**
   * Owner decision AA after a pulled move (FR-119; seed 152 at 230 actions, device C). The user
   * deleted a bound file's local file while the device was down, and the server moved that file
   * to another path. After the restart the device reports the file missing where it bound it, then
   * pulls the move, and its missing item goes with the binding to the new path. From then on the
   * device binds nothing at the old path, so content the user saves there is a new file, sent as
   * a create, and can never be an edit of the missing file. The ledger must not continue the
   * missing file there either (`GhostIdentity.userSaved`).
   *
   * Returns the logical files for which all hold: the device durably reports the file's server
   * file missing, with no hold, at a path other than `path` (`noteMissingItem`); the last journal
   * entry of that server file delivered to this device names a live revision at exactly that
   * path; and in the true store's line of that file, the last revision at another path before
   * that one was at `path`. The delivery and the line are the harness's own records; the device's
   * item alone, or a move the device was never given, proves nothing here.
   */
  reportedMissingMovedFrom(device: DeviceId, path: VaultPath): readonly LogicalFileId[] {
    const out: LogicalFileId[] = [];
    for (const [file, at] of this.#missingItems.get(device) ?? []) {
      if (at === path) continue;
      const given = this.#log.delivered.findLast(
        (d) => d.device === device && d.file === file && d.revision !== null,
      );
      if (given === undefined || given.path !== at) continue;
      const line = this.lineOf(file);
      const index = line.findIndex((r) => r.revisionId === given.revision);
      const now = line[index];
      if (now === undefined || now.state !== "live" || now.path !== at) continue;
      const before = line.slice(0, index).findLast((r) => r.path !== at);
      const logical = this.identity.linkOf(file);
      if (before === undefined || before.state !== "live" || logical === null) continue;
      if (before.path !== path && !this.#movedOnFrom(device, logical, line.slice(0, index), path)) {
        continue;
      }
      out.push(logical);
    }
    return out;
  }

  /**
   * Seed 3298: `reportedMissingMovedFrom` where the server moved the file more than once before the
   * device took the moves in: the file was live at `path`, and the device had durably reported it
   * missing at that very path, with no hold, before the pulled moves took its item on.
   */
  #movedOnFrom(
    device: DeviceId,
    logical: LogicalFileId,
    line: readonly CommittedRevision[],
    path: VaultPath,
  ): boolean {
    if (!line.some((r) => r.path === path && r.state === "live")) return false;
    const key = this.identity.canonical(logical);
    return this.#missingItemsPut.some(
      (put) =>
        put.device === device && put.path === path && this.identity.canonical(put.logical) === key,
    );
  }

  /**
   * Decisions I and BE (seeds 5150, 5520): the user's last move of this file on this device made from
   * a path a rule of the device covered, out of its synced set, after which the device durably put
   * the file's missing item at that path: the path, when the file left it, and the versions of this
   * file the device has durably queued as creates since.
   */
  missingUnderOwnRule(
    device: DeviceId,
    logical: LogicalFileId,
  ): {
    readonly path: VaultPath;
    readonly leftAt: LedgerTime;
    readonly created: readonly VersionId[];
  } | null {
    const target = this.identity.canonical(logical);
    const move = this.#log.moves.findLast(
      (m) =>
        m.device === device &&
        m.logical !== null &&
        this.#movedUnderOwnRule.has(m.at) &&
        this.identity.canonical(m.logical) === target,
    );
    const leftAt = move === undefined ? undefined : this.#moveLeftAt.get(move.at);
    if (move === undefined || leftAt === undefined) return null;
    const reported = this.#missingItemsPut.some(
      (put) =>
        put.device === device &&
        put.path === move.fromPath &&
        put.at >= move.at &&
        this.identity.canonical(put.logical) === target,
    );
    if (!reported) return null;
    const created: VersionId[] = [];
    for (const edit of this.#log.editsRecorded) {
      if (edit.device !== device || edit.createdAt === null || edit.at <= move.at) continue;
      if (edit.version === null || this.identity.canonical(edit.version.logical) !== target)
        continue;
      created.push(edit.version.version);
    }
    return { path: move.fromPath, leftAt, created };
  }

  /** Whether the device durably put a missing item of this file at another path after `after`. */
  missingItemPutElsewhere(
    device: DeviceId,
    logical: LogicalFileId,
    path: VaultPath,
    after: LedgerTime,
  ): boolean {
    const target = this.identity.canonical(logical);
    return this.#missingItemsPut.some(
      (put) =>
        put.device === device &&
        put.at > after &&
        put.path !== path &&
        this.identity.canonical(put.logical) === target,
    );
  }

  /** When the harness last made this logical file's local file disappear from `path` there. */
  disappearedAt(device: DeviceId, logical: LogicalFileId, path: VaultPath): LedgerTime | null {
    const target = this.identity.canonical(logical);
    let at: LedgerTime | null = null;
    for (const cause of this.#log.causes) {
      if (cause.kind !== "scripted-disappearance" || cause.device !== device) continue;
      if (cause.path !== path || this.identity.linkOf(cause.file) !== target) continue;
      if (at === null || cause.at > at) at = cause.at;
    }
    return at;
  }

  /**
   * Owner decision F2 as decision AA keeps it (FR-119): the device's own commit ended its missing
   * item for `file` and kept the file bound at the item's path. When a user file stands at that
   * path then and the device has durably queued no create of it, the device's startup scan took it
   * for the missing file returning, and the ledger folds it into that file under the conditions of
   * `GhostIdentity.foldReturned`. A file the device recorded as a create is its own file, whatever
   * ends the item later. Call it before `noteMissingItem` ends the item.
   */
  noteMissingFileReturned(device: DeviceId, file: FileId): boolean {
    const path = this.#missingItems.get(device)?.get(file);
    const logical = this.identity.linkOf(file);
    if (path === undefined || logical === null) return false;
    const there = this.identity.occupant(device, path);
    const movedOn = there === null ? this.#movedOnSinceFound(device, path) : null;
    const held = there ?? (movedOn && this.identity.occupant(device, movedOn.toPath));
    if (held === null) return false;
    const created = this.#log.editsRecorded.some(
      (edit) =>
        edit.device === device &&
        edit.createdAt === path &&
        edit.version !== null &&
        this.identity.canonical(edit.version.logical) === held.logical,
    );
    if (created) return false;
    return this.identity.foldReturned(device, logical, path, this.stamp(), movedOn);
  }

  /**
   * Seed 2843: the startup scan's commit lands after the user moved the file it had found at `path`
   * on. When, and where to. All must hold: the user's move is the last thing the harness recorded at
   * `path` on this device and came after its last restart; the last hash the device asked of its
   * vault double at `path` before that move came after the restart too and found a file; and the
   * moved file is still where that move took it. A check made before the restart, none at all, one
   * that found the path empty, and a file deleted or moved on again give null.
   */
  #movedOnSinceFound(
    device: DeviceId,
    path: VaultPath,
  ): { readonly foundAt: LedgerTime; readonly toPath: VaultPath } | null {
    const restart = this.#log.restarts.findLast((r) => r.device === device);
    const move = this.#log.moves.findLast((m) => m.device === device && m.fromPath === path);
    if (restart === undefined || move === undefined || move.logical === null) return null;
    if (move.at <= restart.at) return null;
    const later =
      this.#log.saves.some((s) => s.device === device && s.path === path && s.at > move.at) ||
      this.#log.moves.some((m) => m.device === device && m.toPath === path && m.at > move.at);
    if (later) return null;
    const checks = this.#hashChecks.get(`${device} ${path}`) ?? [];
    const found = checks.findLast((check) => check.at < move.at);
    if (found === undefined || found.at <= restart.at || !found.present) return null;
    const now = this.identity.occupant(device, move.toPath);
    if (now === null || now.logical !== this.identity.canonical(move.logical)) return null;
    return { foundAt: found.at, toPath: move.toPath };
  }

  /**
   * INV-1, owner decisions F, X and AH (seeds 43 and 109): the device's missing item for `file` was
   * put by the acknowledgement of a create it held recorded absent, and the user deleted or moved
   * that create's file on that device after the create was queued, without the device taking it in,
   * or renamed or deleted it there under the device's own rule (owner decisions BE and AC, seeds 979
   * and 4339). The same when the removal took the file from the create's path while the device was
   * recording it (`#leftWhileRecorded`, seed 4172).
   * That removal is the absence the device recorded, so it explains the item whatever the create
   * was answered and wherever the binding stands (a conflict copy stands at its copy path, and a
   * file the user later put at the create's path does not matter). It ends with the item, and when
   * the user asks to download the file again.
   */
  absentCreateExplains(device: DeviceId, file: FileId): boolean {
    const operationId = this.#absentCreateMissing.get(device)?.get(file);
    if (operationId === undefined) return false;
    const queued = this.#log.editsRecorded.find(
      (edit) => edit.device === device && edit.operationId === operationId,
    );
    if (queued?.version === null || queued === undefined) return false;
    const logical = this.identity.canonical(queued.version.logical);
    const actions: {
      readonly at: LedgerTime;
      readonly logical: LogicalFileId | null;
      readonly from: VaultPath;
    }[] = [
      ...this.#log.deletes.filter((d) => d.device === device).map((d) => ({ ...d, from: d.path })),
      ...this.#log.moves
        .filter((m) => m.device === device)
        .map((m) => ({ ...m, from: m.fromPath })),
    ];
    return actions.some(
      (action) =>
        (action.at > queued.at || this.#leftWhileRecorded(device, queued, action)) &&
        (this.#unobserved.has(action.at) ||
          this.#movedUnderOwnRule.has(action.at) ||
          this.#deletedUnderRule.has(action.at)) &&
        action.logical !== null &&
        this.identity.canonical(action.logical) === logical &&
        !this.#downloadsAgain().some(
          (c) => c.at > action.at && c.device === device && c.file === file,
        ),
    );
  }

  /**
   * Seed 4172: the removal took the file from the path of the create the device recorded, after the
   * user saved the version that create carries and before the device recorded it: the device was
   * reading the file as the user removed it. Not once the user put a file at that path again before
   * the recording, since that file is what the device recorded then.
   */
  #leftWhileRecorded(
    device: DeviceId,
    queued: EditRecorded,
    action: { readonly at: LedgerTime; readonly from: VaultPath },
  ): boolean {
    const path = queued.createdAt ?? null;
    const carried = queued.version === null ? null : this.identity.version(queued.version.version);
    if (path === null || carried === null || action.from !== path) return false;
    if (action.at <= carried.at || action.at >= queued.at) return false;
    const put = (at: LedgerTime) => at > action.at && at < queued.at;
    return (
      !this.#log.saves.some((x) => x.device === device && x.path === path && put(x.at)) &&
      !this.#log.moves.some((m) => m.device === device && m.toPath === path && put(m.at))
    );
  }

  /**
   * INV-1, owner decisions J and AK (seeds 299, 779, 296): the device's missing item for this file
   * at this path has a cause when the user moved the file away from that path on that device while
   * the device was in a cold-start reconcile, and the device wrote a server file at the move's
   * target later in that same reconcile. The reconcile then drops the rename's event on purpose
   * (`forgetBroughtTo`, FR-119): the file stays bound where it was with no local file. It ends when
   * the user asks to download the file again.
   *
   * The same when the reconcile read the moved bytes at the move's target and offered them there,
   * and the server committed them as another server file (decision J, seed 1883;
   * `forgetBroughtToOffer`): the local file is that file's from then on.
   */
  movedInReconcileExplains(device: DeviceId, file: FileId, path: VaultPath): boolean {
    const logical = this.identity.linkOf(file);
    if (logical === null) return false;
    const key = this.identity.canonical(logical);
    return this.#log.moves.some((move) => {
      if (
        move.device !== device ||
        move.fromPath !== path ||
        move.logical === null ||
        this.identity.canonical(move.logical) !== key
      ) {
        return false;
      }
      const start = this.#log.reconcileStarts
        .filter((e) => e.device === device && e.at < move.at)
        .at(-1);
      if (start === undefined) return false;
      const finish = this.#log.reconcileFinishes.find(
        (e) => e.device === device && e.at > start.at,
      );
      if (finish !== undefined && finish.at < move.at) return false;
      const end = finish?.at ?? Number.POSITIVE_INFINITY;
      const last = this.#movedOnTo(move, end);
      return (
        (this.identity.appliedAt(device, move.toPath, move.at, end) ||
          this.identity.appliedAt(device, last.toPath, last.at, end) ||
          this.#offeredWhereMovedTo(device, file, last, end)) &&
        !this.#downloadsAgain().some(
          (c) => c.at > move.at && c.device === device && c.file === file,
        )
      );
    });
  }

  /**
   * INV-1, owner decision BN (seeds 1964, 3570): the device's missing item for `file` at `path` was put
   * by a delete check that found, unchanged, a file the cold-start reconcile had offered there and the
   * server had answered with a copy. The check adopts that file as the copy and infers no delete of the
   * file bound there. All from the harness's records: the user deleted this file's logical file at exactly
   * `path` on this device while a reconcile of it was open, in a delete the device is not judged to have
   * missed; after it, and before that reconcile finished, the user saved a file of another logical file
   * there, the last save or move there in the reconcile; the device offered exactly that save there and
   * was told in the reconcile that it became a conflict copy; the device put this item after the
   * reconcile finished; and it durably queued no delete of the file since. It ends with a later save of
   * the file's at the path or a move of it onto the path, and when the user asks to download it again.
   */
  deletedUnderOfferedCopyExplains(device: DeviceId, file: FileId, path: VaultPath): boolean {
    const { identity } = this;
    const linked = identity.linkOf(file);
    if (linked === null || identity.pathOf(linked, device) === path) return false;
    const own = (l: LogicalFileId | null): boolean =>
      l !== null && identity.canonical(l) === linked;
    const here = (e: { readonly device: DeviceId; readonly at: LedgerTime }, at: LedgerTime) =>
      e.device === device && e.at > at;
    return this.#log.deletes.some((ask) => {
      if (ask.device !== device || ask.path !== path || !own(ask.logical)) return false;
      if (this.#unobserved.has(ask.at)) return false;
      const start = this.#log.reconcileStarts.findLast((r) => r.device === device && r.at < ask.at);
      if (start === undefined) return false;
      const finish = this.#log.reconcileFinishes.find((r) => here(r, start.at));
      if (finish === undefined || finish.at < ask.at) return false;
      const saves = this.#log.saves.filter((s) => here(s, ask.at) && s.path === path);
      const movedOnto = this.#log.moves.filter((m) => here(m, ask.at) && m.toPath === path);
      const last = saves.findLast((s) => s.at < finish.at);
      if (last === undefined || own(last.logical)) return false;
      if (movedOnto.some((m) => m.at < finish.at && m.at > last.at)) return false;
      if (saves.some((s) => own(s.logical)) || movedOnto.some((m) => own(m.logical))) return false;
      const copied = this.#log.acknowledgements.some((ack) => {
        if (!here(ack, last.at) || ack.at >= finish.at || ack.outcome !== "conflict-copy")
          return false;
        if (ack.binding !== "this-operation") return false;
        const sent = this.sentOperation(ack.operationId);
        return (
          sent?.device === device &&
          sent.kind === "reconcile-offer" &&
          sent.path === path &&
          sent.provenance?.version === last.version
        );
      });
      if (!copied) return false;
      const put = this.#missingItemsOf.some(
        (item) =>
          item.device === device &&
          item.at >= finish.at &&
          item.file === file &&
          item.path === path,
      );
      if (!put) return false;
      const queued = this.#pathOperationsQueued.some(
        (q) => here(q, ask.at) && (q.kind === "delete" || q.kind === null) && q.logicals.some(own),
      );
      return !queued && !this.#downloadsAgain().some((c) => here(c, ask.at) && c.file === file);
    });
  }

  /**
   * Owner decision J (seed 1883): after the user's move and before `end`, this device sent a
   * reconcile offer at the move's target that carried the version the move took there, or a save
   * over it, and was told that the server committed it as another server file than `file`. A rule that
   * covered where the move began changes nothing: the reconcile under way had not read it (seed 913 of
   * the user-choices profile).
   */
  #offeredWhereMovedTo(device: DeviceId, file: FileId, move: UserMove, end: LedgerTime): boolean {
    const taken = this.#takenByMove.get(move.at);
    if (taken === undefined) return false;
    for (const sent of this.#sentById.values()) {
      if (sent.device !== device || sent.kind !== "reconcile-offer") continue;
      if (sent.path !== move.toPath || sent.at <= move.at || sent.at >= end) continue;
      const carried = sent.provenance;
      if (carried === null || !this.identity.savedAfter(carried.version, taken)) continue;
      const committed = this.#log.acknowledgements.some((ack) => {
        if (ack.device !== device || ack.operationId !== sent.operationId) return false;
        if (ack.outcome !== "committed" || ack.binding !== "this-operation") return false;
        const revision = this.revision(ack.revision);
        return revision !== null && revision.file !== file && revision.path === move.toPath;
      });
      if (committed) return true;
    }
    return false;
  }

  /**
   * The last of the user's moves of this file on this device that begins with `move`, each starting
   * where the one before it ended, and made before `end` (seed 686: moved twice in one reconcile).
   */
  #movedOnTo(move: UserMove, end: LedgerTime): UserMove {
    let last = move;
    for (const next of this.#log.moves) {
      if (next.device !== move.device || next.at <= last.at || next.at >= end) continue;
      if (next.logical === null || move.logical === null || next.fromPath !== last.toPath) continue;
      if (this.identity.canonical(next.logical) === this.identity.canonical(move.logical)) {
        last = next;
      }
    }
    return last;
  }

  /**
   * When the device last durably recorded a move or folder move of this file before `before`, or
   * null when it recorded none.
   */
  moveRecordedBefore(device: DeviceId, file: FileId, before: LedgerTime): LedgerTime | null {
    const logical = this.identity.linkOf(file);
    if (logical === null) return null;
    const key = this.identity.canonical(logical);
    let latest: LedgerTime | null = null;
    for (const queued of this.#pathOperationsQueued) {
      if (queued.device !== device || queued.at >= before) continue;
      if (queued.kind !== "move" && queued.kind !== "folder-move") continue;
      if (!queued.logicals.some((l) => this.identity.canonical(l) === key)) continue;
      if (latest === null || queued.at > latest) latest = queued.at;
    }
    return latest;
  }

  /** Whether the device never took in this user delete or move (`judgeUnobserved`). */
  isUnobserved(action: UserDelete | UserMove): boolean {
    return this.#unobserved.has(action.at);
  }

  /**
   * Whether the user deleted this file at this path, or moved it away from this path, on this
   * device after `after`, and the device never took that in.
   */
  unobservedRemovalAt(
    device: DeviceId,
    logical: LogicalFileId,
    path: VaultPath,
    after: LedgerTime,
  ): boolean {
    const target = this.identity.canonical(logical);
    // Decisions X and AH: no file put there continues a create the device holds recorded absent.
    if (this.#createRecordedAbsent(device, target)) return false;
    const concerns = (action: UserDelete | UserMove): boolean =>
      action.device === device &&
      action.at > after &&
      this.#unobserved.has(action.at) &&
      action.logical !== null &&
      this.identity.canonical(action.logical) === target;
    return (
      this.#log.deletes.some((d) => d.path === path && concerns(d)) ||
      this.#log.moves.some((m) => m.fromPath === path && concerns(m))
    );
  }

  /**
   * When the user first moved this logical file from `path` on this device after `after` and before
   * `before`, while the device was down and in a move it never took in. Null when no such move is.
   */
  unobservedMoveFromAt(
    device: DeviceId,
    logical: LogicalFileId,
    path: VaultPath,
    after: LedgerTime,
    before: LedgerTime,
  ): LedgerTime | null {
    const target = this.identity.canonical(logical);
    const first = this.#log.moves.find(
      (move) =>
        move.device === device &&
        move.fromPath === path &&
        move.at > after &&
        move.at < before &&
        move.logical !== null &&
        this.identity.canonical(move.logical) === target,
    );
    if (first === undefined || !this.#unobserved.has(first.at)) return null;
    return this.downSince(device, after, first.at) ? first.at : null;
  }

  /**
   * Whether the user's move that took this file off `path` at `leftAt` was never taken in, and the
   * device then durably reported the file missing there before `before` (decision AA).
   */
  movedOffUnseen(
    device: DeviceId,
    logical: LogicalFileId,
    path: VaultPath,
    leftAt: LedgerTime,
    before: LedgerTime,
  ): boolean {
    const target = this.identity.canonical(logical);
    const reported = this.#missingItemsPut.some(
      (m) =>
        m.device === device &&
        m.path === path &&
        m.at > leftAt &&
        m.at < before &&
        this.identity.canonical(m.logical) === target,
    );
    if (!reported) return false;
    return this.#log.moves.some(
      (move) =>
        move.device === device &&
        move.fromPath === path &&
        this.#moveLeftAt.get(move.at) === leftAt &&
        this.#unobserved.has(move.at) &&
        move.logical !== null &&
        this.identity.canonical(move.logical) === target,
    );
  }

  /**
   * Whether the user moved this file onto this path on this device after `after` (and before
   * `before`, when given), and the device never took that in (owner decision F2).
   */
  unobservedMoveOnto(
    device: DeviceId,
    logical: LogicalFileId,
    path: VaultPath,
    after: LedgerTime,
    before: LedgerTime = Number.POSITIVE_INFINITY,
  ): boolean {
    const target = this.identity.canonical(logical);
    return this.#log.moves.some(
      (move) =>
        move.device === device &&
        move.toPath === path &&
        move.at > after &&
        move.at < before &&
        this.#unobserved.has(move.at) &&
        move.logical !== null &&
        this.identity.canonical(move.logical) === target,
    );
  }

  /**
   * Seed 2955: the user's last move of this file onto this path on this device is one the device
   * took in: it has been judged (`judgeUnobserved`) and was not found unobserved. A move not judged
   * yet counts as neither.
   */
  lastMoveOntoTakenIn(device: DeviceId, logical: LogicalFileId, path: VaultPath): boolean {
    const target = this.identity.canonical(logical);
    const last = this.#log.moves.findLast(
      (move) =>
        move.device === device &&
        move.toPath === path &&
        move.logical !== null &&
        this.identity.canonical(move.logical) === target,
    );
    if (last === undefined || this.#unobserved.has(last.at)) return false;
    return last.at <= (this.#unobservedJudgedUntil.get(device) ?? -1);
  }

  /**
   * Owner decision F, same path (seed 255): the last move of this file onto this path that the
   * device never took in only brought the file back to where the device last knew it. The moves of
   * this file on this device that the device never took in, counted back from that move with no
   * taken-in move between them, began by leaving this very path. For the device the file never
   * moved. False when the device last knew the file elsewhere, or no such move exists.
   */
  cameBackUnobserved(device: DeviceId, logical: LogicalFileId, path: VaultPath): boolean {
    const target = this.identity.canonical(logical);
    const moves = this.#log.moves.filter(
      (move) =>
        move.device === device &&
        move.logical !== null &&
        this.identity.canonical(move.logical) === target,
    );
    let last = moves.length - 1;
    while (last >= 0) {
      const move = moves[last] as UserMove;
      if (move.toPath === path && this.#unobserved.has(move.at)) break;
      last -= 1;
    }
    if (last < 0) return false;
    let first = last;
    while (first > 0 && this.#unobserved.has((moves[first - 1] as UserMove).at)) first -= 1;
    return (moves[first] as UserMove).fromPath === path;
  }

  /**
   * INV-1: the device's missing item for this file at this path has a cause when the user deleted
   * or moved the file's logical file on that device, the device never took that in, the user's
   * file is not at that path, and the user has not asked to download it again since. The item's
   * path is not compared with the path the user acted at: INV-1 reports a binding at any path
   * other than the server's by itself, and a missing item never exempts that, so the item stands
   * at the server's path, which is also where a conflict copy of a vanished create is.
   *
   * A delete the ledger followed to the new server file of the deleted local file (decision AS,
   * `deleteFollowedAs`) counts as that file's, as it does when the device takes it in (seed 5571).
   */
  unobservedRemovalExplains(device: DeviceId, file: FileId, path: VaultPath): boolean {
    if (this.#unobservedRemovalOfCopied(device, file, path)) return true;
    if (
      this.#movedByOwnOperation(device, file, path).some((from) =>
        this.#unobservedRemovalOfCopied(device, file, from),
      )
    ) {
      return true;
    }
    if (this.#unobservedRemovalOfCopiedSource(device, file, path)) return true;
    if (this.#unobservedMoveOfOffered(device, file, path)) return true;
    const logical = this.identity.linkOf(file);
    if (logical === null) return false;
    const stands = this.identity.pathOf(logical, device) === path;
    const actions: { readonly at: LedgerTime; readonly logical: LogicalFileId | null }[] = [
      ...this.#log.deletes.filter((d) => d.device === device),
      ...this.#log.deletes
        .filter((d) => d.device === device)
        .map((d) => ({ at: d.at, logical: this.deleteFollowedAs(d) })),
      ...this.#log.moves.filter((m) => m.device === device),
    ];
    return actions.some(
      (action) =>
        (!stands || this.#takenAsOwnCreate(device, logical, path, action.at)) &&
        this.#unobserved.has(action.at) &&
        action.logical !== null &&
        this.identity.canonical(action.logical) === logical &&
        !this.#downloadsAgain().some(
          (c) => c.at > action.at && c.device === device && c.file === file,
        ),
    );
  }

  /**
   * FR-068 with decision F (seed 1871, device A): `file` is the new server file a reconcile offer of
   * this device was committed as, at `path`, beside the offered file's own server file, so the user's
   * actions are recorded under the offered file's logical file. The user moved the offered file away
   * from exactly `path` after the offer was sent, and the device never took that in, so the local file
   * it binds there is gone. The user's later save at `path`, a later move onto it, a file standing
   * there, or a later choice to download the file ends the explanation.
   *
   * The same for a delete (user-choices seed 190), and for an offer that ended as a conflict copy, once
   * the device's own move took the offered local file, with the copy's bytes, to the copy's path
   * (FR-073; user-choices seed 149).
   */
  #unobservedMoveOfOffered(device: DeviceId, file: FileId, path: VaultPath): boolean {
    if (this.identity.occupant(device, path) !== null) return false;
    const created = this.lineOf(file)[0];
    if (created === undefined || created.path !== path) return false;
    const offer = this.sentOperation(created.operationId);
    if (offer?.device !== device || offer.kind !== "reconcile-offer") return false;
    const bound =
      offer.path === path
        ? this.#log.acknowledgements.some(
            (ack) =>
              ack.device === device &&
              ack.operationId === offer.operationId &&
              ack.outcome === "committed" &&
              ack.binding === "this-operation" &&
              ack.revision === created.revisionId,
          )
        : this.#log.localMoves.some(
            (move) =>
              move.device === device &&
              move.fromPath === offer.path &&
              move.toPath === path &&
              move.contentHash === created.contentHash &&
              move.at > created.commitAt,
          );
    if (!bound || offer.provenance === null) return false;
    const offered = this.identity.canonical(offer.provenance.logical);
    const removals = [
      ...this.#log.moves
        .filter((m) => m.device === device && m.fromPath === path)
        .map(({ at, logical }) => ({ at, logical })),
      ...this.#log.deletes
        .filter((d) => d.device === device && d.path === path)
        .map(({ at, logical }) => ({ at, logical })),
    ];
    return removals.some(
      (move) =>
        move.at > offer.at &&
        this.#unobserved.has(move.at) &&
        move.logical !== null &&
        this.identity.canonical(move.logical) === offered &&
        !this.#log.saves.some((s) => s.device === device && s.path === path && s.at > move.at) &&
        !this.#log.moves.some((m) => m.device === device && m.toPath === path && m.at > move.at) &&
        !this.#downloadsAgain().some(
          (c) => c.at > move.at && c.device === device && c.file === file,
        ),
    );
  }

  /**
   * Seed 1302, device C: the device found the file gone at its startup listing, and the user saved a
   * new file at the path before the missing item was durable, so the ledger continued the file
   * (decision F) while the device recorded the new file as its own create (decision AA). That create
   * ended as a conflict copy and the device moved the file to the copy's path, which the ledger
   * keeps no path of (FR-030). So the file is not at `path`: nothing stands there, and after the
   * user's delete at `after` the device durably queued a create at exactly `path` of a version of
   * this logical file. A file the device took as an edit of the file it binds is not one.
   */
  #takenAsOwnCreate(
    device: DeviceId,
    logical: LogicalFileId,
    path: VaultPath,
    after: LedgerTime,
  ): boolean {
    if (this.identity.occupant(device, path) !== null) return false;
    const ofFile = (edit: EditRecorded): boolean =>
      edit.device === device &&
      edit.at > after &&
      edit.version !== null &&
      this.identity.canonical(edit.version.logical) === logical;
    const first = this.#log.editsRecorded.find(ofFile);
    return first !== undefined && first.createdAt === path;
  }

  /**
   * Owner decisions C and F (seed 280): `file` is a conflict copy this device's own copied operation
   * created, carrying a version of a logical file the user then deleted or moved away from `path` on
   * this device without the device taking it in. When a queued move follows the copy, the device
   * binds the copy at the user's path, where that version's local file was, so the copy stands for
   * that local file and the unobserved delete or move explains its absence there, as it would the
   * original's. The action must have removed exactly `path`.
   */
  #unobservedRemovalOfCopied(device: DeviceId, file: FileId, path: VaultPath): boolean {
    const carried = new Set(
      this.copiesAcknowledged(device, file, null).map((version) =>
        this.identity.canonical(version.logical),
      ),
    );
    if (carried.size === 0) return false;
    const actions = [
      ...this.#log.deletes
        .filter((d) => d.device === device && d.path === path)
        .map((d) => ({ at: d.at, logical: d.logical })),
      ...this.#log.moves
        .filter((m) => m.device === device && m.fromPath === path)
        .map((m) => ({ at: m.at, logical: m.logical })),
    ];
    return actions.some(
      (action) =>
        this.#unobserved.has(action.at) &&
        action.logical !== null &&
        carried.has(this.identity.canonical(action.logical)) &&
        !this.#downloadsAgain().some(
          (c) => c.at > action.at && c.device === device && c.file === file,
        ),
    );
  }

  /**
   * Where this device durably reported `file` missing, when its own operation then moved the file
   * from there to `path` (seed 1978): a move queued before the file was found gone is still sent
   * (FR-042), and the missing item goes with the binding to the path the server committed it to.
   */
  #movedByOwnOperation(device: DeviceId, file: FileId, path: VaultPath): VaultPath[] {
    const moved = this.lineOf(file).find((revision) => {
      const sent = this.sentOperation(revision.operationId);
      return (
        revision.path === path &&
        sent?.device === device &&
        (sent.kind === "move" || sent.kind === "folder-move")
      );
    });
    if (moved === undefined) return [];
    return this.#missingItemsOf
      .filter(
        (item) =>
          item.device === device &&
          item.file === file &&
          item.path !== path &&
          item.at < moved.commitAt,
      )
      .map((item) => item.path);
  }

  /** Each missing item a device durably put, by file, and when. */
  readonly #missingItemsOf: {
    readonly at: LedgerTime;
    readonly device: DeviceId;
    readonly file: FileId;
    readonly path: VaultPath;
  }[] = [];

  /**
   * The same copy bound where the server put it (seeds 113, 271, 288, 949): `file` is a conflict
   * copy this device's own copied operation created, `path` is the path of the revision the
   * acknowledgement named, and the version the operation carried is one the user saved on this
   * device at a path the user then deleted that logical file at, or moved it away from, without
   * the device taking it in. The device binds the copy and moves the local file it believes it
   * holds to the copy's path; that file is gone, so the copy stands there with a missing item
   * and the server keeps the content. The action must be later than the save, at exactly the
   * path the version was saved at, or where the device then durably reported the copied file itself
   * missing (user-choices seed 630), and the last the user did there with that file: a later user
   * save of the file at that path, or a later user move of it onto that path, ends the
   * explanation, as does a later choice to download the copy again.
   */
  #unobservedRemovalOfCopiedSource(device: DeviceId, file: FileId, path: VaultPath): boolean {
    for (const ack of this.#log.acknowledgements) {
      if (ack.device !== device || !isValidAcknowledgement(ack)) continue;
      const sent = this.sentOperation(ack.operationId);
      if (sent === null || sent.provenance === null || !endedAsCopy(sent, ack)) continue;
      const revision = this.revision(ack.revision);
      if (revision?.file !== file || revision.path !== path) continue;
      const saved = this.identity.version(sent.provenance.version);
      if (saved === null || saved.device !== device || saved.origin !== "save") continue;
      const target = this.identity.canonical(saved.logical);
      const ofTarget = (logical: LogicalFileId | null): boolean =>
        logical !== null && this.identity.canonical(logical) === target;
      const own = this.identity.fileOf(target);
      const reportedAt = (from: VaultPath, at: LedgerTime): boolean =>
        from === saved.path ||
        this.#missingItemsOf.some(
          (m) => m.device === device && m.file === own && m.path === from && m.at > at,
        );
      const removals: { readonly at: LedgerTime; readonly from: VaultPath }[] = [
        ...this.#log.deletes
          .filter((d) => d.device === device && ofTarget(d.logical))
          .map((d) => ({ at: d.at, from: d.path })),
        ...this.#log.moves
          .filter((m) => m.device === device && ofTarget(m.logical))
          .map((m) => ({ at: m.at, from: m.fromPath })),
      ].filter(({ at, from }) => reportedAt(from, at));
      const explained = removals.some(
        ({ at, from }) =>
          at > saved.at &&
          this.#unobserved.has(at) &&
          !this.#log.saves.some(
            (s) => s.device === device && s.path === from && s.at > at && ofTarget(s.logical),
          ) &&
          !this.#log.moves.some(
            (m) => m.device === device && m.toPath === from && m.at > at && ofTarget(m.logical),
          ) &&
          !this.#downloadsAgain().some((c) => c.at > at && c.device === device && c.file === file),
      );
      if (explained) return true;
    }
    return false;
  }

  /**
   * The versions of this device's creates acknowledged `already-present` as `file` before `before`,
   * the revision named holding exactly the queued bytes (Table K). Each comes from the operation as
   * it was sent and from an acknowledgement the true store confirms.
   */
  createsFoundPresent(device: DeviceId, file: FileId, before: LedgerTime): readonly VersionRef[] {
    const out: VersionRef[] = [];
    for (const ack of this.#log.acknowledgements) {
      if (ack.device !== device || ack.outcome !== "already-present") continue;
      if (ack.at >= before || !isValidAcknowledgement(ack)) continue;
      if (ack.queuedHash === null || ack.queuedHash !== ack.revisionHash) continue;
      const sent = this.sentOperation(ack.operationId);
      if (sent === null || sent.kind !== "create" || sent.provenance === null) continue;
      if (this.revision(ack.revision)?.file !== file) continue;
      out.push(sent.provenance);
    }
    return out;
  }

  /**
   * The versions this device's conflict-copy operations carried, each validly acknowledged before
   * `before` (at any time with null) by a result naming a revision of `file`: a `conflict-copy`
   * that created it, or an `already-present` naming it as a live copy (FR-030). The device sends
   * later edits of those versions to that file. A create or edit the server answered
   * `conflict-copy` ended as that copy just the same (owner decision C, seed 380): the device binds
   * the copy, and the move, delete and edits queued behind the operation follow it.
   *
   * Decision AP (seeds 3126, 5236): a clone's state is its source's at the copy, so a copy the source
   * was told of before then counts for the clone, until the clone's store is destroyed.
   */
  copiesAcknowledged(
    device: DeviceId,
    file: FileId,
    before: LedgerTime | null,
  ): readonly VersionRef[] {
    const out: VersionRef[] = [];
    for (const ack of this.#log.acknowledgements) {
      if (!this.#acknowledgedTo(device, ack, before) || !isValidAcknowledgement(ack)) continue;
      if (before !== null && ack.at >= before) continue;
      const sent = this.sentOperation(ack.operationId);
      if (sent === null || sent.provenance === null || !endedAsCopy(sent, ack)) continue;
      if (this.revision(ack.revision)?.file !== file) continue;
      out.push(sent.provenance);
    }
    return out;
  }

  /** Decision AP: the device received this acknowledgement, or its `device-clone` source had by then. */
  #acknowledgedTo(device: DeviceId, ack: Acknowledgement, before: LedgerTime | null): boolean {
    if (ack.device === device) return true;
    const copied = this.#clonedFrom.get(device);
    if (copied === undefined || ack.device !== copied.source || ack.at >= copied.at) return false;
    const ended = this.#inheritedDeletesEnded.get(device);
    return ended === undefined || (before !== null && before <= ended);
  }

  /**
   * FR-073 (seed 726 at full length): the versions this device offered in a cold-start reconcile,
   * each validly acknowledged as conflict copy `file`, whose local file the device then adopted as
   * that copy. The harness's own records say so: after the acknowledgement the last read at the
   * offered path returned exactly that version, and the device itself then moved that file, with
   * the offered bytes, from the offered path to the path the copy was committed at, before `before`.
   * With each, when it moved the file.
   */
  offeredCopiesAdopted(
    device: DeviceId,
    file: FileId,
    before: LedgerTime | null,
  ): readonly { readonly copied: VersionRef; readonly at: LedgerTime }[] {
    const out: { copied: VersionRef; at: LedgerTime }[] = [];
    for (const ack of this.#log.acknowledgements) {
      if (ack.device !== device || ack.outcome !== "conflict-copy") continue;
      if (!isValidAcknowledgement(ack)) continue;
      const sent = this.sentOperation(ack.operationId);
      if (sent === null || sent.kind !== "reconcile-offer" || sent.path === null) continue;
      const offered = sent.provenance;
      const copy = this.revision(ack.revision);
      if (offered === null || copy?.file !== file) continue;
      const adopted = this.#log.localMoves.find((move) => {
        if (move.device !== device || move.at <= ack.at) return false;
        if (before !== null && move.at >= before) return false;
        if (move.fromPath !== sent.path || move.toPath !== copy.path) return false;
        if (move.contentHash !== sent.contentHash) return false;
        const reads = this.#log.vaultReads.filter(
          (read) =>
            read.device === device &&
            read.path === sent.path &&
            read.at > ack.at &&
            read.at < move.at,
        );
        return reads.at(-1)?.version?.version === offered.version;
      });
      if (adopted !== undefined) out.push({ copied: offered, at: adopted.at });
    }
    return out;
  }

  /**
   * The versions this device's edits carried, each validly acknowledged by a result naming a
   * revision of `file` and not ended as a conflict copy: the saves the device sent to that file as
   * its content. Decision G (seed 61): saves of an adopted copy's local file go to the copy file.
   * Only acknowledgements received before `before`.
   */
  editsAcknowledged(
    device: DeviceId,
    file: FileId,
    before = Number.POSITIVE_INFINITY,
  ): readonly VersionRef[] {
    const out: VersionRef[] = [];
    for (const ack of this.#log.acknowledgements) {
      if (ack.device !== device || ack.at >= before || !isValidAcknowledgement(ack)) continue;
      const sent = this.sentOperation(ack.operationId);
      if (sent === null || sent.kind !== "edit" || sent.provenance === null) continue;
      if (endedAsCopy(sent, ack) || this.revision(ack.revision)?.file !== file) continue;
      out.push(sent.provenance);
    }
    return out;
  }

  readsOf(device: DeviceId, contentHash: ContentHash): readonly VaultRead[] {
    const clone = this.#clonedFrom.get(device);
    return this.#log.vaultReads.filter(
      (read) =>
        read.contentHash === contentHash &&
        (read.device === device ||
          (clone !== undefined && read.device === clone.source && read.at < clone.at)),
    );
  }

  /** When the current `sequence-exhausted` hold began, or null when none is in force. */
  sequenceHoldSince(): LedgerTime | null {
    const latest = this.#log.syncHolds[this.#log.syncHolds.length - 1];
    if (latest?.reason !== "sequence-exhausted") return null;
    let since = latest.at;
    for (let i = this.#log.syncHolds.length - 2; i >= 0; i -= 1) {
      const earlier = this.#log.syncHolds[i] as SyncHoldChange;
      if (earlier.reason !== "sequence-exhausted") break;
      since = earlier.at;
    }
    return since;
  }

  /**
   * The lowest value the next sequence can take, from what the ledger saw for itself: one past the
   * highest sequence it can explain in this history, plus the smallest restart gap (2^32, data-model
   * N5) for each server start since that commit. A machine's own `nextSeq` is deliberately not read,
   * and a jump the ledger could not explain does not count (G8).
   *
   * Using the smallest gap can only raise a false alarm, for a real hold that relied on a larger
   * drawn gap. It can never hide a loss, because a hold this bound does not prove is not terminal,
   * so the run still goes through heal, settle and every check.
   */
  nextSequenceAtLeast(): bigint {
    const starts = this.#log.serverStarts.filter((start) => start.at > this.#legalHeadAt).length;
    return this.#legalHead + 1n + BigInt(starts) * MINIMUM_RESTART_GAP;
  }

  /** Every user save on a device that changed the content at its path, in order. */
  versions(device: DeviceId): readonly UserSave[] {
    return this.#log.saves.filter(
      (save) => save.device === device && save.contentHash !== save.priorLocalHash,
    );
  }

  /** A new server revision of the file means the old refusal no longer describes what it holds. */
  #laterRevisionOf(file: FileId | null, at: LedgerTime): boolean {
    if (file === null) return false;
    return this.#log.commits.some(
      (commit) => commit.at > at && commit.revisions.some((revision) => revision.file === file),
    );
  }

  /**
   * The `download-again` choices that ask for a file now (FR-134, owner ruling of 2026-12-01). The
   * choice is not offered while the server's refusal of the file's own move stands, so one made then
   * asks for nothing, and one made before waits until the device has fixed the path. Judged from the
   * server's refusals of this device's operations and their fixes alone (`#pathFixed`): a refusal of
   * another file or another device, and one fixed before the choice, change nothing.
   */
  #downloadsAgain(): readonly DownloadAgainChoice[] {
    return this.#log.downloadChoices.filter(
      (choice) =>
        !this.#downloadLost(choice) &&
        !this.#downloadRuledOut(choice) &&
        !this.#downloadBehindOther(choice) &&
        !this.#downloadBehindRefused(choice) &&
        !this.#log.causes.some(
          (cause) =>
            (cause.kind === "path-outcome" || cause.kind === "not-representable") &&
            cause.device === choice.device &&
            cause.file === choice.file &&
            !this.#ended.has(cause.at) &&
            !this.#pathFixed(
              cause,
              choice.file,
              cause.at < choice.at ? choice.at : Number.POSITIVE_INFINITY,
            ),
        ),
    );
  }

  /**
   * Whether the device fixed the refused path of the cause's file (FR-044, data-model 3.5, owner
   * decision of 2026-11-22): an acknowledging outcome on a later delete, move or folder move of that
   * file by the same device. A folder-move member the server skipped did not move, so only members
   * the decision committed a revision for count. Nothing else ends the refusal: not an acknowledged
   * edit of the file, and not another device's revision of it. This is the set the device clears its
   * blocked item for (`clearFixedRefusals`), so the ledger and the device agree.
   */
  #pathFixed(
    cause: OutcomeCause,
    file: FileId,
    until: LedgerTime = Number.POSITIVE_INFINITY,
  ): boolean {
    return this.#log.decisions.some((d) => {
      if (d.at <= cause.at || d.at >= until || d.device !== cause.device) return false;
      if (d.operationId === cause.operationId || !isAcknowledgingOutcome(d.outcome)) return false;
      const sent = this.#sentById.get(d.operationId);
      const kind = sent?.kind ?? d.kind;
      if (kind === "delete" || kind === "move") return (d.file ?? sent?.file ?? null) === file;
      if (kind !== "folder-move") return false;
      if (sent !== undefined && !sent.members.some((member) => member.file === file)) return false;
      return d.revisions.some((revision) => this.revision(revision)?.file === file);
    });
  }

  /**
   * INV-7 `held-vanished` (seed 4506): the user took the file away before the server's `held-local`
   * answer for it came. The device had read the file and its offer was on its way; the user then
   * moved it, or deleted it, from the offer's path. The held path was empty before the item was held,
   * because the user took the file, as a move or delete made after it would have emptied it. Its
   * content stays owed where the user put it. Only when the file the user took is the very version
   * the offer carried, and the user put no file at the path between that and the answer.
   *
   * Seed 5406: another file the user moved to the path in between, holding other bytes than the item
   * names, does not put the held file back. The item names bytes the path has not held since the user
   * took the file, and the file now there is judged as any other. A move that brings the item's own
   * bytes, or one whose file the ledger cannot name, still puts it back.
   */
  #takenBeforeHeld(cause: HeldLocalCause): boolean {
    const carried = this.sentOperation(cause.operationId)?.provenance ?? null;
    if (carried === null) return false;
    const root = this.identity.dutyRoot(carried.version);
    const isCarried = (version: VersionId | null | undefined): boolean =>
      version !== null && version !== undefined && this.identity.dutyRoot(version) === root;
    const before = (a: { readonly device: DeviceId; readonly at: LedgerTime }): boolean =>
      a.device === cause.device && a.at < cause.at;
    const taken = [
      ...this.#log.moves.filter(
        (m) => before(m) && m.fromPath === cause.path && isCarried(this.#movedVersions.get(m.at)),
      ),
      ...this.#log.deletes.filter(
        (d) => before(d) && d.path === cause.path && isCarried(d.version),
      ),
    ].reduce((latest, action) => Math.max(latest, action.at), 0);
    if (taken === 0) return false;
    const putBack =
      this.#log.saves.some((s) => before(s) && s.at > taken && s.path === cause.path) ||
      this.#log.moves.some(
        (m) =>
          before(m) &&
          m.at > taken &&
          m.toPath === cause.path &&
          !this.#broughtOtherBytes(m, cause),
      );
    return !putBack;
  }

  /** The file this user move took along is known, and holds other bytes than the held item names. */
  #broughtOtherBytes(move: UserMove, cause: HeldLocalCause): boolean {
    const taken = this.#takenByMove.get(move.at);
    const version = taken === undefined ? null : this.identity.version(taken);
    return version !== null && version.contentHash !== cause.contentHash;
  }

  /** Whether a cause still stands, judged only from what the ledger itself recorded. */
  causeInForce(cause: ExemptionCause): boolean {
    if (this.#ended.has(cause.at)) return false;
    switch (cause.kind) {
      case "path-outcome":
      case "not-representable":
        if (cause.file !== null) return !this.#pathFixed(cause, cause.file);
        return !this.#log.decisions.some(
          (d) =>
            d.at > cause.at &&
            d.device === cause.device &&
            isAcknowledgingOutcome(d.outcome) &&
            cause.path !== null &&
            d.path === cause.path,
        );
      case "content-verification-failure":
        return !this.#laterRevisionOf(cause.file, cause.at);
      case "held-local":
        return !(
          this.#log.saves.some(
            (s) =>
              s.at > cause.at &&
              s.device === cause.device &&
              s.path === cause.path &&
              s.contentHash !== cause.contentHash,
          ) ||
          this.#log.deletes.some(
            (d) => d.at > cause.at && d.device === cause.device && d.path === cause.path,
          ) ||
          // The user moved the held file away (seed 876): it is gone from the path because the user
          // took it. Its content stays owed at the path it now has, where no cause covers it.
          this.#log.moves.some(
            (m) => m.at > cause.at && m.device === cause.device && m.fromPath === cause.path,
          ) ||
          // The harness destroyed the device's store (seed 836): the device holds no item any
          // more, and its next reconcile offers the file again. The content is owed by INV-7's
          // ordinary rules from then on, with no cause to exempt it.
          this.#log.storesDestroyed.some((e) => e.at > cause.at && e.device === cause.device) ||
          this.#takenBeforeHeld(cause)
        );
      case "delete-held":
        return !this.#log.holdResolutions.some((r) => r.holdId === cause.holdId);
      case "scripted-disappearance":
        return !this.#downloadsAgain().some(
          (c) => c.at > cause.at && c.device === cause.device && c.file === cause.file,
        );
      default:
        return true;
    }
  }
}
