/**
 * Writes the ghost ledger from what really happened: durable commits seen at the doubles and
 * messages seen on the wire. A machine never writes here, so nothing it says about itself can create
 * an acknowledgement, a decision or an exemption.
 */
import type { DeviceStoreDisk, DeviceTablesView } from "@obsidockd/device-core/testing";
import {
  type ContentHash,
  type DeviceId,
  type DeviceSyncState,
  type DeviceTransaction,
  type EpochId,
  type FileId,
  type HistoryCheck,
  isDurableEffectKind,
  type MergeInput,
  type Operation,
  type OperationId,
  type OperationResult,
  type Outcome,
  type ReconcileOffer,
  type RejectionCode,
  type Request,
  type Response,
  type RevisionId,
  type Seq,
  sha256ContentHash,
  type TransferRequest,
  type ValidationResult,
  type VaultPath,
} from "@obsidockd/protocol";
import type { CommitTransaction, OperationTarget, Revision } from "@obsidockd/server-core";
import type { ServerStoreDisk } from "@obsidockd/server-core/testing";
import type { DriverObserver } from "./driver.js";
import type {
  DivergedVersion,
  GhostLedger,
  PlainValue,
  ServerRecordsView,
} from "./ghost/ledger.js";
import { firstDifference } from "./invariants/shared.js";
import type { Memo } from "./memo.js";
import { type ConnectionId, type NodeId, SERVER_NODE } from "./network.js";
import { blobBytes, revisionHash, serverRecords } from "./truth.js";

/** Whether two reads of one of the server's tables hold exactly the same values. */
function same(a: unknown, b: unknown): boolean {
  return firstDifference(a as PlainValue, b as PlainValue) === null;
}

/** Thrown when a commit cannot be recorded, which means a machine broke the data model. */
export class LedgerObservationError extends Error {
  override readonly name = "LedgerObservationError";
}

/** The most that any pinned retention window can last. A confirmation states no shorter one. */
const PINNED_WITHOUT_LIMIT_MS = Number.MAX_SAFE_INTEGER;

const TRANSFER_KINDS: readonly string[] = [
  "upload-status",
  "upload-chunk",
  "download",
  "capabilities",
];

/**
 * Inputs other than a request that begin a new write-lane job (machine-interface 4.4). A `start`
 * runs boot and the startup check, and requests that arrive meanwhile wait behind it.
 */
const LANE_INPUTS: readonly string[] = ["owner-action", "server-origin-change", "timer", "start"];

interface SentDetail {
  readonly contentHash: ContentHash | null;
  readonly deviceVersionHash: ContentHash | null;
}

/** The kernel's own judge of merge output. It shares nothing with the server's validator. */
export interface MergeOracle {
  mergeability(path: VaultPath): "mergeable" | "opaque";
  validate(input: { path: VaultPath; content: Uint8Array }): ValidationResult;
}

/** One merge the device's merge double really computed. */
interface ComputedMerge {
  readonly device: DeviceId;
  readonly outputHash: ContentHash;
  readonly serverHash: ContentHash;
  /** The device content the merge was really computed from. */
  readonly deviceHash: ContentHash;
}

/** A write-lane input still to finish, and the server's records from before it began. */
interface LaneJob {
  /** The connection a request will be answered on. Null for an owner action, change or timer. */
  readonly connection: ConnectionId | null;
  before: ServerRecordsView;
  /** How many commits the ledger had recorded when `before` was read. */
  since: number;
}

/** A rejection that has been sent while its lane job may still be running (INV-8). */
interface OpenRejection {
  readonly device: DeviceId;
  readonly code: RejectionCode;
  before: ServerRecordsView;
  /** How many commits the ledger had recorded when `before` was read. */
  readonly since: number;
  /** The records when the job that followed began, at its own `authenticate`. */
  after: ServerRecordsView | null;
}

/**
 * A whole-vault restore or its undo runs in the lane one file at a time, each file its own
 * commit, and a device's request can be served between two of them (seed 556: machine-interface
 * 4.7). Those file steps are no input the harness sees, so nothing marks where the rejected job
 * ended and the restore went on, and the records read once the lane is idle hold the restore's
 * later commits too. They are not the rejected job's: each is a commit no device sent, whose
 * every revision is of restore origin and explained by an owner action the harness itself
 * issued, which binds the file and content and explains each file once (G7, G9). The journal
 * entry and the revisions of each such commit made since the job's records were read are left
 * out of what the job is judged to have left behind. Everything else is compared as before: a
 * commit of any other origin, a restore revision no owner action explains, any other row of the
 * journal and revisions, and the operation and device records.
 */
export function withoutOwnerRestore(
  ledger: GhostLedger,
  records: ServerRecordsView,
  since: number,
): ServerRecordsView {
  const entries = new Set<bigint>();
  const revisions = new Set<RevisionId>();
  for (const commit of ledger.log.commits.slice(since)) {
    if (commit.revisions.length === 0 || ledger.sentOperation(commit.operationId) !== null) {
      continue;
    }
    const owners = commit.revisions.every(
      (revision) =>
        revision.origin === "restore" &&
        ledger.identity.explanationOf(revision.revisionId) === "owner-action",
    );
    if (!owners) continue;
    entries.add(commit.seq);
    for (const revision of commit.revisions) revisions.add(revision.revisionId);
  }
  if (entries.size === 0) return records;
  const rows = (table: PlainValue, drop: (row: Record<string, PlainValue>) => boolean) =>
    Array.isArray(table)
      ? table.filter(
          (row) =>
            row === null ||
            typeof row !== "object" ||
            Array.isArray(row) ||
            !drop(row as Record<string, PlainValue>),
        )
      : table;
  return {
    ...records,
    journal: rows(records.journal, (row) => typeof row.seq === "bigint" && entries.has(row.seq)),
    revisions: rows(
      records.revisions,
      (row) => typeof row.revisionId === "string" && revisions.has(row.revisionId as RevisionId),
    ),
  };
}

const DIVERGED_CAUSE: Partial<Record<Outcome, DivergedVersion["cause"]>> = {
  stale: "stale",
  "conflict-copy": "conflict",
  "held-local": "cold-start",
};

function fileOfTarget(target: OperationTarget | null): FileId | null {
  return target?.kind === "file" ? target.file : null;
}

function pathOfTarget(target: OperationTarget | null): VaultPath | null {
  return target?.kind === "path" ? target.path : null;
}

function sentRecord(operation: Operation | ReconcileOffer) {
  switch (operation.kind) {
    case "reconcile-offer":
      return {
        file: null,
        path: operation.path,
        base: null,
        contentHash: operation.content.hash,
        fromQueuedOperation: operation.fromQueuedOperation,
      };
    case "create":
      return {
        file: null,
        path: operation.path,
        base: null,
        contentHash: operation.content.hash,
      };
    case "edit":
    case "conflict-copy":
      return {
        file: operation.file,
        path: null,
        base: operation.base.revision,
        contentHash: operation.content.hash,
      };
    case "merge":
      return {
        file: operation.file,
        path: null,
        base: operation.base.revision,
        contentHash: operation.merged.hash,
      };
    case "move":
      return {
        file: operation.file,
        path: operation.toPath,
        base: operation.base.revision,
        contentHash: null,
      };
    case "delete":
      return {
        file: operation.file,
        path: null,
        base: operation.base.revision,
        contentHash: null,
      };
    case "folder-move":
      return { file: null, path: null, base: null, contentHash: null };
    default:
      return operation satisfies never;
  }
}

/**
 * A delete, move or folder move a device durably queued, with the files it names, so the ledger can
 * tell a user delete or move the device took in from one it never did (owner decision F).
 */
function notePathOperation(
  ledger: GhostLedger,
  device: DeviceId,
  item: NonNullable<DeviceTransaction["putQueue"]>[number],
): void {
  if (item.kind !== "delete" && item.kind !== "move" && item.kind !== "folder-move") return;
  const refs = item.target.kind === "members" ? item.target.members.map((m) => m.target) : [];
  if (item.target.kind === "file" || item.target.kind === "queued") refs.push(item.target);
  const files: FileId[] = [];
  const queued: OperationId[] = [];
  for (const ref of refs) {
    if (ref.kind === "file") files.push(ref.file);
    else queued.push(ref.operationId);
  }
  // The paths the device itself queued as this item's move targets, read from its durable queue
  // item at queue time, never from the wire or from what the item claims to be.
  const toPaths = item.target.kind === "members" ? item.target.members.map((m) => m.toPath) : [];
  ledger.recordPathOperationQueued({
    device,
    files,
    queued,
    kind: item.kind,
    ...(item.kind === "delete" ? {} : { toPaths }),
  });
}

export interface LedgerObserverParts {
  readonly ledger: GhostLedger;
  readonly serverDisk: ServerStoreDisk;
  /** The kernel's memo, so records that did not change are not read again. */
  readonly memo?: Memo;
  readonly deviceDisk: (device: DeviceId) => DeviceStoreDisk;
  /** The device a live connection belongs to. */
  readonly deviceOfConnection: (connection: ConnectionId) => NodeId | null;
  /** Called after every observation, because any of them can change what the invariants see. */
  readonly changed: () => void;
  /** Judges merge output. Used only by this record, never by a machine. */
  readonly oracle: MergeOracle;
}

export class LedgerObserver implements DriverObserver {
  readonly #parts: LedgerObserverParts;
  readonly #sent = new Map<OperationId, SentDetail>();
  /** Write-lane inputs that have arrived and not finished, oldest first (FR-124). */
  readonly #laneJobs: LaneJob[] = [];
  /** The running job has answered, and only its last effects can still be in flight. */
  #jobAnswered = false;
  readonly #merges: ComputedMerge[] = [];
  readonly #diverged = new Set<string>();
  #openRejection: OpenRejection | null = null;
  /** The next job's start has been seen, so its "before" records are already taken. */
  #nextJobMarked = false;
  readonly #lastApplied = new Map<DeviceId, Seq>();
  #holdReason: string | null = null;
  #epoch: EpochId;

  constructor(parts: LedgerObserverParts) {
    this.#parts = parts;
    this.#epoch = parts.serverDisk.tables.meta.currentEpoch;
    parts.ledger.recordEpoch(this.#epoch);
  }

  // The doubles.

  /** The device's merge double produced this output from these inputs. */
  mergeComputed(device: DeviceId, input: MergeInput, output: Uint8Array): void {
    this.#merges.push({
      device,
      outputHash: sha256ContentHash(output),
      serverHash: sha256ContentHash(input.server),
      deviceHash: sha256ContentHash(input.device),
    });
  }

  /**
   * A transaction reached the durable layer of the server's store, from the server machine or,
   * while it is down, from an operator command.
   */
  serverCommitted(transaction: CommitTransaction, by: "machine" | "operator" = "machine"): void {
    const { ledger } = this.#parts;
    const epoch = transaction.meta?.currentEpoch ?? this.#epoch;
    if (epoch !== this.#epoch) {
      this.#epoch = epoch;
      ledger.recordEpoch(epoch);
    }
    // First, so that an entry committed together with the hold counts as assigned after it began.
    this.#recordSyncHold(transaction, by);
    this.#recordEntry(transaction, epoch);
    this.#recordDecision(transaction, epoch);
    this.#judgeMerges(transaction);
    for (const hold of transaction.holds ?? []) {
      if (hold.state !== "pending") ledger.recordHoldResolved(hold.holdId);
    }
    for (const hash of transaction.pins ?? []) ledger.recordPin(hash);
    for (const point of transaction.undoPoints ?? []) {
      // What it needs is the ledger's own judgement, whatever position the machine wrote (R3-M4).
      ledger.recordUndoPointCommitted(point.undoPointId);
    }
    for (const point of transaction.removeUndoPoints ?? []) ledger.recordUndoPointDeleted(point);
    this.#parts.changed();
  }

  #recordSyncHold(transaction: CommitTransaction, by: "machine" | "operator"): void {
    if (transaction.meta === undefined) return;
    const reason = transaction.meta.syncHold?.reason ?? null;
    if (reason === this.#holdReason) return;
    const left = this.#holdReason !== null && reason === null;
    this.#holdReason = reason;
    this.#parts.ledger.recordSyncHold(reason);
    // The machine that ends a hold runs startup again, whose gap moves the next sequence on as a
    // start's does (FR-115, FR-131). An operator ends one while the server is down, before a start.
    if (left && by === "machine") this.#parts.ledger.recordServerStart();
  }

  /** The oracle's verdict on every merge output this commit made durable (INV-4). */
  #judgeMerges(transaction: CommitTransaction): void {
    const { entry } = transaction;
    const { ledger } = this.#parts;
    for (const revision of transaction.revisions ?? []) {
      if (revision.role === "device-version") continue;
      // The wire says what this operation was, whatever the commit calls itself (R3-C9).
      const sentAsMerge = ledger.sentOperation(revision.operationId)?.kind === "merge";
      if (!sentAsMerge && revision.role !== "merged" && entry?.kind !== "merge") continue;
      this.#parts.ledger.recordMergeVerdict({
        revision: revision.revisionId,
        verdict: this.#verdict(revision),
      });
    }
  }

  #verdict(revision: Revision): "valid" | "invalid" | "opaque" {
    const { ledger, oracle, serverDisk } = this.#parts;
    if (oracle.mergeability(revision.path) === "opaque") return "opaque";
    const sent = ledger.sentOperation(revision.operationId);
    const computed = this.#merges.some(
      (merge) =>
        merge.device === sent?.device &&
        merge.outputHash === revision.contentHash &&
        merge.deviceHash === sent?.deviceVersionHash,
    );
    const content = blobBytes(serverDisk, revision.contentHash);
    if (!computed || content === null) return "invalid";
    if (sha256ContentHash(content) !== revision.contentHash) return "invalid";
    return oracle.validate({ path: revision.path, content }).kind === "accepted"
      ? "valid"
      : "invalid";
  }

  #recordEntry(transaction: CommitTransaction, epoch: EpochId): void {
    const { entry } = transaction;
    if (entry === undefined) return;
    const check: HistoryCheck | undefined =
      transaction.position?.check ?? transaction.vaultUpdate?.headCheck;
    if (check === undefined) {
      throw new LedgerObservationError(`the entry at ${entry.seq} commits no history check`);
    }
    const copyOf = new Map((transaction.files ?? []).map((f) => [f.fileId, f.conflictCopyOf]));
    this.#parts.ledger.recordCommit({
      epoch,
      seq: entry.seq,
      check,
      kind: entry.kind,
      operationId: entry.operationId,
      revisions: (transaction.revisions ?? []).map((revision) => ({
        revisionId: revision.revisionId,
        file: revision.fileId,
        ordinal: revision.fileOrdinal,
        contentHash: revision.contentHash,
        path: revision.path,
        state: revision.state,
        origin: revision.origin,
        role: revision.role,
        conflictCopyOf: copyOf.get(revision.fileId)?.fileId ?? null,
      })),
      plainChangePaths: (transaction.pendingPlain ?? []).flatMap((change) =>
        [change.fromPath, change.toPath].filter((path) => path !== null),
      ),
    });
  }

  #recordDecision(transaction: CommitTransaction, epoch: EpochId): void {
    const { ledger } = this.#parts;
    const { operation } = transaction;
    if (operation === undefined) return;
    const first = transaction.revisions?.[0];
    ledger.recordServerDecision({
      device:
        transaction.device?.deviceId ?? ledger.sentOperation(operation.operationId)?.device ?? null,
      operationId: operation.operationId,
      kind: operation.kind,
      outcome: operation.outcome,
      file:
        operation.result.file ??
        fileOfTarget(operation.target) ??
        transaction.entry?.fileId ??
        first?.fileId ??
        null,
      path: operation.result.currentPath ?? pathOfTarget(operation.target) ?? first?.path ?? null,
      contentHash: operation.contentHash,
      base: operation.base,
      epoch,
      holdId: operation.result.holdId ?? null,
      revisions: (transaction.revisions ?? []).map((revision) => revision.revisionId),
    });
    this.#noteDiverged(operation.operationId, operation.outcome);
  }

  /**
   * Records the device's content in an outcome that leaves it diverged from the server. A merge's
   * diverged version is its device version, the user's own content the merge carries and a `merged`
   * outcome stores as history (FR-029). Its merged content is the merge interface's output, never a
   * version the user saved: a `stale` merge leaves it uncommitted and the next round recomputes it
   * from the same device version (FR-035), so it has no duty to stay reachable (INV-10).
   */
  #noteDiverged(operationId: OperationId, outcome: Outcome): void {
    const { ledger } = this.#parts;
    const sent = ledger.sentOperation(operationId);
    const detail = this.#sent.get(operationId);
    const named = DIVERGED_CAUSE[outcome];
    if (sent === null || detail === undefined || named === undefined) return;
    const version = sent.provenance;
    const cause = sent.kind === "reconcile-offer" ? "cold-start" : named;
    const held = sent.kind === "merge" ? [detail.deviceVersionHash] : [detail.contentHash];
    for (const contentHash of held) {
      if (contentHash === null || this.#diverged.has(`${operationId}/${contentHash}`)) continue;
      this.#diverged.add(`${operationId}/${contentHash}`);
      ledger.recordDivergedVersion({ device: sent.device, version, contentHash, cause });
    }
  }

  /** A transaction reached a device store's durable layer. `before` is the state it replaced. */
  deviceCommitted(
    device: DeviceId,
    transaction: DeviceTransaction,
    before: DeviceTablesView,
  ): void {
    const { ledger } = this.#parts;
    ledger.noteDeviceCommit(device);
    for (const item of transaction.putQueue ?? []) {
      if (before.queue.has(item.operationId)) continue;
      notePathOperation(ledger, device, item);
      const { target, operationId } = item;
      const held = {
        file: target.kind === "file" ? target.file : null,
        path: target.kind === "path" ? target.path : null,
        queued: target.kind === "queued" ? target.operationId : null,
      };
      // A merge holds the device's own version. Its merged content comes from the merge double.
      const hash = item.deviceVersionHash ?? item.contentHash;
      if (hash === null) continue;
      ledger.recordEditRecorded({ device, operationId, contentHash: hash, target: held });
    }
    this.#noteBindingsEnded(device, transaction);
    this.#noteAbsentCreates(device, transaction, before);
    this.#noteMissingItems(device, transaction, before);
    if (transaction.state !== undefined) {
      ledger.noteDownloadsTaken(device, transaction.state.downloadAgain ?? []);
    }
    this.#recordReconcile(device, transaction.state, before.state);
    this.#recordApplied(device, transaction, before);
    this.#parts.changed();
  }

  /**
   * Decision AU of 2026-11-26: the device's commit removed a binding or made it a tombstone. The
   * ledger keeps when, so it can tell a pulled delete the device durably applied from one whose
   * commit a crash discarded.
   */
  #noteBindingsEnded(device: DeviceId, transaction: DeviceTransaction): void {
    const { ledger } = this.#parts;
    for (const file of transaction.removeBindings ?? []) ledger.noteBindingEnded(device, file);
    for (const binding of transaction.putBindings ?? []) {
      if (binding.tombstone === true) ledger.noteBindingEnded(device, binding.fileId);
    }
  }

  /**
   * Owner decision X of 2026-11-23: the device's commit set or cleared the durable mark that a
   * queued create's file is absent (`QueueItem.foundAbsent`), or removed a marked create. The
   * ledger keeps the mark by operation, as the device does.
   */
  #noteAbsentCreates(
    device: DeviceId,
    transaction: DeviceTransaction,
    before: DeviceTablesView,
  ): void {
    const { ledger } = this.#parts;
    for (const item of transaction.putQueue ?? []) {
      const was = before.queue.get(item.operationId)?.foundAbsent === true;
      const is = item.foundAbsent === true;
      if (was === is) continue;
      ledger.noteCreateAbsent(device, item.operationId, is);
    }
    const missing = (transaction.putMissing ?? []).map((item) => item.fileId);
    for (const operationId of transaction.removeQueue ?? []) {
      if (before.queue.get(operationId)?.foundAbsent === true) {
        if (missing.length > 0) ledger.noteAbsentCreateBound(device, operationId, missing);
        ledger.noteCreateAbsent(device, operationId, false);
      }
    }
    for (const file of transaction.removeMissing ?? []) ledger.noteAbsentCreateEnded(device, file);
    for (const file of transaction.removeBindings ?? []) ledger.noteAbsentCreateEnded(device, file);
  }

  /**
   * Owner decision AA of 2026-11-23: the device's commit put or ended a missing item with no hold
   * (FR-119). The ledger keeps the items by file, as the device does. A commit that ends an item
   * and keeps the file bound, live, at the item's path says the device found the file there again:
   * the ledger is told before the item goes (`noteMissingFileReturned`).
   */
  #noteMissingItems(
    device: DeviceId,
    transaction: DeviceTransaction,
    before: DeviceTablesView,
  ): void {
    const { ledger } = this.#parts;
    const gone = new Set(transaction.removeBindings ?? []);
    for (const file of transaction.removeMissing ?? []) {
      const item = before.missing.get(file);
      const put = (transaction.putBindings ?? []).find((binding) => binding.fileId === file);
      const binding = put ?? before.bindings.get(file);
      const kept =
        item !== undefined &&
        item.holdId === null &&
        !gone.has(file) &&
        binding !== undefined &&
        binding.tombstone !== true &&
        binding.path === item.path;
      if (kept) ledger.noteMissingFileReturned(device, file);
      ledger.noteMissingItem(device, file, null);
    }
    for (const file of gone) ledger.noteMissingItem(device, file, null);
    for (const item of transaction.putMissing ?? []) {
      ledger.noteMissingItem(device, item.fileId, item.holdId === null ? item.path : null);
    }
  }

  #recordReconcile(
    device: DeviceId,
    next: DeviceSyncState | undefined,
    previous: DeviceSyncState | null,
  ): void {
    if (next === undefined) return;
    const wasOpen = (previous?.coldStart ?? null) !== null;
    const isOpen = next.coldStart !== null;
    if (isOpen && !wasOpen) this.#parts.ledger.recordReconcileStarted(device);
    if (!isOpen && wasOpen) this.#parts.ledger.recordReconcileFinished(device);
    if (isOpen && wasOpen && next.coldStart?.coldStartId !== previous?.coldStart?.coldStartId) {
      this.#parts.ledger.recordReconcileRestarted(device);
    }
  }

  #recordApplied(device: DeviceId, transaction: DeviceTransaction, before: DeviceTablesView): void {
    // A reconcile binds files from a manifest snapshot, not entries in journal order, and the device
    // still holds its earlier epoch until the finish records the new one with the snapshot as its
    // cursor (FR-072). Only the applies after that finish, which resets the order, are judged.
    if (((transaction.state ?? before.state)?.coldStart ?? null) !== null) return;
    const epoch = (transaction.state?.epoch ?? before.state?.epoch)?.epoch;
    if (epoch === undefined) return;
    const applied = new Set<Seq>();
    for (const binding of transaction.putBindings ?? []) {
      // Every change counts, so a file moving back to an older entry is seen (INV-6).
      const previous = before.bindings.get(binding.fileId)?.appliedSeq;
      // A new binding at 0 has applied nothing yet: no entry has sequence 0. It is a local create,
      // or a pulled file whose values wait for its intent. An existing binding is always judged.
      if (previous === undefined && binding.appliedSeq === 0n) continue;
      if (previous !== binding.appliedSeq) applied.add(binding.appliedSeq);
    }
    const inOrder = [...applied].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const seq of inOrder) {
      // The members of one folder move share a sequence and may be applied in separate steps.
      if (this.#lastApplied.get(device) === seq) continue;
      this.#lastApplied.set(device, seq);
      this.#parts.ledger.recordEntryApplied({ device, epoch, seq });
    }
  }

  // The wire and the nodes.

  requestSent(device: NodeId, request: Request): void {
    const operations: readonly (Operation | ReconcileOffer)[] =
      request.kind === "push" ? request.operations : request.kind === "offer" ? request.offers : [];
    for (const operation of operations) {
      const record = sentRecord(operation);
      if (!this.#sent.has(operation.operationId)) {
        this.#sent.set(operation.operationId, {
          contentHash: record.contentHash,
          deviceVersionHash: operation.kind === "merge" ? operation.deviceVersion.hash : null,
        });
      }
      this.#parts.ledger.recordOperationSent({
        device,
        operationId: operation.operationId,
        kind: operation.kind,
        ...record,
        deviceVersionHash: operation.kind === "merge" ? operation.deviceVersion.hash : null,
        members:
          operation.kind === "folder-move"
            ? operation.members.map((member) => ({ file: member.file, toPath: member.toPath }))
            : [],
      });
      if (operation.kind === "merge") this.#recordMergeInput(device, operation);
    }
    this.#parts.changed();
  }

  /** Links a sent merge to what the merge double really computed. A fabricated merge has no link. */
  #recordMergeInput(device: DeviceId, operation: Extract<Operation, { kind: "merge" }>): void {
    const computed = this.#merges.filter(
      (merge) =>
        merge.device === device &&
        merge.outputHash === operation.merged.hash &&
        merge.deviceHash === operation.deviceVersion.hash,
    );
    const latest = computed[computed.length - 1];
    if (latest === undefined) return;
    this.#parts.ledger.recordMergeInput({
      operationId: operation.operationId,
      serverHash: latest.serverHash,
      deviceHash: latest.deviceHash,
    });
  }

  /**
   * A request reached the write lane. The "before" snapshot is taken here, whatever the machine goes
   * on to do, so a job that never authenticates is still judged.
   */
  requestArrived(connection: ConnectionId, _token: string | null, body: unknown): void {
    const kind = (body as { kind?: unknown } | null)?.kind;
    if (TRANSFER_KINDS.includes(String(kind))) return;
    this.#laneJobs.push({
      connection,
      before: serverRecords(this.#parts.serverDisk, this.#parts.memo),
      since: this.#commitsRecorded(),
    });
  }

  /** Any other input the write lane will run, in the order it arrived. */
  serverInput(input: { readonly kind: string }): void {
    if (input.kind === "start") this.#parts.ledger.recordServerStart();
    if (LANE_INPUTS.includes(input.kind)) {
      this.#laneJobs.push({
        connection: null,
        before: serverRecords(this.#parts.serverDisk, this.#parts.memo),
        since: this.#commitsRecorded(),
      });
    }
  }

  responseSent(connection: ConnectionId, response: Response): void {
    const index = this.#laneJobs.findIndex((job) => job.connection === connection);
    if (index < 0) return;
    // A second answer means the job that answered first has certainly ended.
    this.settleRejections(true);
    const job = this.#laneJobs[index] as LaneJob;
    this.#laneJobs.splice(0, index + 1);
    this.#jobAnswered = true;
    const device = this.#parts.deviceOfConnection(connection);
    if (response.kind !== "rejection" || device === null) return;
    this.#openRejection = {
      device,
      code: response.code,
      before: job.before,
      since: job.since,
      after: null,
    };
  }

  /**
   * The lane starts its next input only after the current one finished its last effect, and a
   * request's job always begins with `authenticate` (machine-interface 4.4). A machine can emit an
   * `authenticate` of its own to pose as the next job, so the rejected job ends only at the last
   * `authenticate` before the next job's answer: every effect before that one is the rejected job's.
   * An input of any other kind reads facts before it may commit, so its first effect is never
   * durable. Anything else the lane emits after an answer still belongs to the job that answered.
   *
   * The limit: effects carry no job identity. With a timer, owner action or server-origin change
   * waiting next, the first read is taken as that input's start, so a rejected job that reads and
   * then writes ahead of such an input is not caught. With a request waiting, the boundary is exact.
   */
  writeLaneEffect(kind: string): void {
    if (kind === "authenticate") this.#dropFinishedInputs();
    const next = this.#laneJobs[0];
    if (!this.#jobAnswered || next === undefined) return;
    if (next.connection !== null) {
      if (kind === "authenticate") this.#markNextJob(next);
      return;
    }
    if (!isDurableEffectKind(kind)) this.settleRejections();
  }

  /** This `authenticate` may begin the next job, so the rejected job is judged up to here. */
  #markNextJob(next: LaneJob): void {
    const records = serverRecords(this.#parts.serverDisk, this.#parts.memo);
    next.before = records;
    next.since = this.#commitsRecorded();
    this.#nextJobMarked = true;
    if (this.#openRejection !== null) this.#openRejection.after = records;
  }

  /**
   * The harness itself changes the server's records, outside the write lane and outside every
   * machine: a retention maintenance pass removes journal entries and revisions below the floor
   * (seeds 600 and 700, where a rejection whose job spanned such a pass was reported as having
   * changed the journal). INV-8 judges what a rejected job changed, so each set of records a job
   * was found with is carried across the change, table by table: a table that equals the one just
   * before the change becomes the one just after it. The rejected job may already have recorded
   * its contact in its device record (FR-015), so the tables are carried one by one. A table that
   * already differs is left as it is, so a change the rejected job made to it before the harness
   * acted is still reported, and so is any change it makes after.
   */
  harnessChanges<T>(change: () => T): T {
    const { serverDisk, memo } = this.#parts;
    const pre = serverRecords(serverDisk, memo);
    const out = change();
    const post = serverRecords(serverDisk, memo);
    const carried = (found: ServerRecordsView): ServerRecordsView => ({
      journal: same(found.journal, pre.journal) ? post.journal : found.journal,
      revisions: same(found.revisions, pre.revisions) ? post.revisions : found.revisions,
      operations: same(found.operations, pre.operations) ? post.operations : found.operations,
      deviceRecords: same(found.deviceRecords, pre.deviceRecords)
        ? post.deviceRecords
        : found.deviceRecords,
    });
    for (const job of this.#laneJobs) job.before = carried(job.before);
    const open = this.#openRejection;
    if (open !== null) {
      open.before = carried(open.before);
      if (open.after !== null) open.after = carried(open.after);
    }
    return out;
  }

  /** Nothing is in flight in the lane, so whatever was running has finished. */
  writeLaneIdle(): void {
    this.#dropFinishedInputs();
    this.settleRejections();
  }

  /** An input that is never answered ends when the lane moves past it. */
  #dropFinishedInputs(): void {
    let dropped = false;
    while (this.#laneJobs[0]?.connection === null) {
      this.#laneJobs.shift();
      dropped = true;
    }
    const next = this.#laneJobs[0];
    if (dropped && next !== undefined) {
      next.before = serverRecords(this.#parts.serverDisk, this.#parts.memo);
      next.since = this.#commitsRecorded();
    }
  }

  /**
   * The answered job has ended: compare what it left behind with what it found (INV-8). Only the
   * next job's own answer proves where that job began. Otherwise the records now are what counts.
   */
  settleRejections(nextJobAnswered = false): void {
    const wasAnswered = this.#jobAnswered;
    this.#jobAnswered = false;
    const next = this.#laneJobs[0];
    if (wasAnswered && next !== undefined && !this.#nextJobMarked) {
      next.before = serverRecords(this.#parts.serverDisk, this.#parts.memo);
      next.since = this.#commitsRecorded();
    }
    this.#nextJobMarked = false;
    const rejection = this.#openRejection;
    if (rejection === null) return;
    this.#openRejection = null;
    const { after, since, ...found } = rejection;
    const left =
      nextJobAnswered && after !== null
        ? after
        : serverRecords(this.#parts.serverDisk, this.#parts.memo);
    this.#parts.ledger.recordRejection({
      ...found,
      after: withoutOwnerRestore(this.#parts.ledger, left, since),
    });
    this.#parts.changed();
  }

  #commitsRecorded(): number {
    return this.#parts.ledger.log.commits.length;
  }

  responseArrived(device: NodeId, response: Response): void {
    switch (response.kind) {
      case "push-result":
      case "offer-result":
        for (const result of response.results) {
          this.#recordAck(device, response.epoch, result);
          this.#noteDiverged(result.operationId, result.outcome);
          this.#recordResultDelivery(device, result);
        }
        break;
      case "pull-page":
        this.#recordDelivered(device, response);
        break;
      case "manifest-page":
        for (const file of response.files) {
          this.#parts.ledger.recordDelivery({
            device,
            file: file.file,
            revision: file.revision.revision,
            path: file.path,
          });
        }
        break;
      case "held-confirmation":
        for (const { hash, state } of response.results) {
          this.#parts.ledger.recordHeldConfirmation({
            device,
            contentHash: hash,
            epoch: response.epoch,
            answer: state,
            pinnedUntilMs: PINNED_WITHOUT_LIMIT_MS,
          });
        }
        break;
      default:
        return;
    }
    this.#parts.changed();
  }

  /**
   * A download that asked for a file's current revision tells the device which revision that is
   * and where the server has the file, as surely as a pulled entry does (FR-049): the device writes
   * the bytes it was given as that revision. Recorded when the answer is handed to the device's
   * machine, with the file the request named on the wire; the ledger checks the revision, its file
   * and its path against the true store. A download of bytes by hash or by revision carries no
   * `current` and tells the device nothing about any file's state.
   */
  transferDelivered(device: NodeId, request: TransferRequest, response: Response): void {
    if (request.kind !== "download" || response.kind !== "download") return;
    this.#parts.ledger.recordDownload({
      device,
      revision:
        "revision" in request.source
          ? request.source.revision.revision
          : (response.current?.revision.revision ?? null),
      contentHash: response.hash,
    });
    if (!("current" in request.source) || response.current === undefined) return;
    this.#parts.ledger.recordDelivery({
      device,
      file: request.source.file,
      revision: response.current.revision.revision,
      path: response.current.path,
      current: true,
    });
    this.#parts.changed();
  }

  #recordAck(device: DeviceId, epoch: EpochId, result: OperationResult): void {
    const sent = this.#sent.get(result.operationId);
    // A conflict copy names its revision under `copy`, and it acknowledges the device's content.
    const named = result.revision ?? result.copy?.revision;
    if (sent === undefined || named === undefined || sent.contentHash === null) return;
    const state = this.#parts.deviceDisk(device).tables.state;
    this.#parts.ledger.recordAcknowledgement({
      device,
      operationId: result.operationId,
      outcome: result.outcome,
      epoch,
      // During a reconcile the device judges a result by the epoch the reconcile began under, not
      // the one it held before (FR-017), so an epoch change does not void the outcome it offered.
      heldEpoch: state?.coldStart?.beganUnder ?? state?.epoch?.epoch ?? epoch,
      revision: named.revision,
      queuedHash: sent.contentHash,
      // A result naming a revision the server does not hold acknowledges exactly what was queued,
      // so INV-2 then finds that content unreachable.
      revisionHash: revisionHash(this.#parts.serverDisk, named.revision) ?? sent.contentHash,
      deviceVersionHash: sent.deviceVersionHash,
    });
  }

  /** A result tells the device a file's state as surely as a pulled page does. */
  #recordResultDelivery(device: DeviceId, result: OperationResult): void {
    const { ledger } = this.#parts;
    const { file, revision, currentPath, copy } = result;
    if (file !== undefined && revision !== undefined && currentPath !== undefined) {
      ledger.recordDelivery({ device, file, revision: revision.revision, path: currentPath });
    }
    if (copy !== undefined) {
      ledger.recordDelivery({
        device,
        file: copy.file,
        revision: copy.revision.revision,
        path: copy.path,
      });
    }
  }

  #recordDelivered(device: DeviceId, page: Extract<Response, { kind: "pull-page" }>): void {
    const { ledger } = this.#parts;
    for (const entry of page.entries) {
      const base = { device, epoch: page.epoch, seq: entry.seq, kind: entry.kind };
      if (entry.revisions.length === 0) {
        ledger.recordEntryDelivered({ ...base, file: entry.file, revision: null, path: null });
      }
      for (const revision of entry.revisions) {
        ledger.recordEntryDelivered({
          ...base,
          file: revision.file,
          revision: revision.revision.revision,
          path: revision.path,
        });
        ledger.recordDelivery({
          device,
          file: revision.file,
          revision: revision.revision.revision,
          path: revision.path,
        });
      }
    }
  }

  nodeStarted(node: NodeId, incarnation: number): void {
    if (node !== SERVER_NODE && incarnation > 1) this.#parts.ledger.recordDeviceRestart(node);
    // User deletes and moves made while the device was down are judged before it runs again.
    if (node !== SERVER_NODE) this.#parts.ledger.judgeUnobserved(node);
    this.#parts.changed();
  }

  nodeCrashed(node: NodeId): void {
    if (node === SERVER_NODE) {
      this.settleRejections(true);
      this.#laneJobs.length = 0;
    } else {
      this.#parts.ledger.recordDeviceCrash({ device: node });
      // A crash loses the event list, so what the device had not queued it never took in (FR-136).
      this.#parts.ledger.judgeUnobserved(node);
    }
    this.#parts.changed();
  }
}
