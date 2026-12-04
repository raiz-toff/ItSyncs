/**
 * INV-7 (unacknowledged edits survive), INV-9 (clock independence), INV-11 (no blind overwrite) and
 * INV-12 (no stale delete over an acknowledged edit), from simulation-kernel section 5.
 */
import type {
  ContentHash,
  DeviceId,
  FileId,
  OperationId,
  RevisionId,
  VaultPath,
} from "@obsidockd/protocol";
import {
  type Acknowledgement,
  type CommittedRevision,
  type GhostLedger,
  isAcknowledgingOutcome,
  isValidAcknowledgement,
  type LedgerOperationKind,
  type LogicalFileId,
  type PlainValue,
  pathRuleCovers,
  type RemoveLocalCopyChoice,
  type ServerDecision,
  type StoreDestroyed,
  type UserDelete,
  type UserSave,
  type VersionId,
  type VersionRef,
} from "../ghost/ledger.js";
import { type Memo, NO_MEMO } from "../memo.js";
import { carriedVersionWithheld } from "./carried-under-refusal.js";
import {
  carriedVersionKeptUnderRule,
  copyUnderRuleAtDestruction,
  movedUnderStandingRule,
} from "./carried-under-rule.js";
import { rollbackExcuses } from "./convergence.js";
import {
  type AcknowledgementsByRoot,
  acknowledgedAfter,
  acknowledgementsByRoot,
  blobProblem,
  copyDeleteAsk,
  currentPathOf,
  familyOfVersion,
  familyReachabilityProblem,
  finding,
  firstDifference,
  indexServer,
  justifyHeldRemoval,
  provenanceOfOperation,
  reachableByClone,
  removalsInOrder,
  replacingSave,
  retentionExempts,
  savedInFileOf,
  traceDeletes,
  userDeleteBetween,
  userSaveOf,
  versionLossExempt,
} from "./shared.js";
import { shortcutOn } from "./shortcuts.js";
import type { InvariantFinding, LocalRemoval, TrueDevice, TrueState } from "./types.js";

type StagedByHash = ReadonlyMap<ContentHash, TrueDevice["staged"][number]>;

/** The first staged content under each hash, as a search of the device's list finds it. */
function stagedByHash(device: TrueDevice): StagedByHash {
  const byHash = new Map<ContentHash, TrueDevice["staged"][number]>();
  for (const staged of device.staged) {
    if (!byHash.has(staged.contentHash)) byHash.set(staged.contentHash, staged);
  }
  return byHash;
}

function stagedProblem(
  device: TrueDevice,
  hash: ContentHash,
  byHash: StagedByHash = stagedByHash(device),
): string | null {
  const staged = byHash.get(hash);
  if (staged === undefined) return "no staged bytes exist for it";
  if (!staged.readable) return "its staged bytes cannot be read";
  if (staged.bytesHash !== hash) return `its staged bytes hash to ${String(staged.bytesHash)}`;
  return null;
}

function queueHashes(device: TrueDevice): ContentHash[] {
  const hashes: ContentHash[] = [];
  for (const item of device.queue) {
    if (item.contentHash !== null) hashes.push(item.contentHash);
    if (item.deviceVersionHash !== null) hashes.push(item.deviceVersionHash);
  }
  return hashes;
}

function checkStaged(device: TrueDevice): InvariantFinding[] {
  const out: InvariantFinding[] = [];
  const byHash = stagedByHash(device);
  for (const staged of device.staged) {
    const problem = stagedProblem(device, staged.contentHash, byHash);
    if (problem !== null) {
      out.push(
        finding(
          "INV-7",
          "staged-bytes",
          `device ${device.device}: staged content ${staged.contentHash} is damaged: ${problem}`,
        ),
      );
    }
  }
  for (const hash of queueHashes(device)) {
    if (byHash.has(hash)) continue;
    out.push(
      finding(
        "INV-7",
        "staged-bytes",
        `device ${device.device}: a queue item names ${hash}, but no staged bytes exist for it`,
      ),
    );
  }
  return out;
}

/** The content hashes of the device's local files, by path. */
type LocalIndex = ReadonlyMap<VaultPath, ReadonlySet<ContentHash>>;

function indexLocal(device: TrueDevice): LocalIndex {
  const index = new Map<VaultPath, Set<ContentHash>>();
  for (const file of device.files) {
    const known = index.get(file.path);
    if (known === undefined) index.set(file.path, new Set([file.contentHash]));
    else known.add(file.contentHash);
  }
  return index;
}

/**
 * In the local file at this file's current path, or in a queue item that holds this version. A
 * queue item holds the version the device had read when it queued the item, whatever its fields say.
 */
function isHeldOnDeviceNow(
  ledger: GhostLedger,
  device: TrueDevice,
  version: UserSave,
  local: () => LocalIndex = () => indexLocal(device),
  queue?: () => QueueIndex,
): boolean {
  const hash = version.contentHash;
  const path = currentPathOf(ledger, version);
  if (path !== null && local().get(path)?.has(hash) === true) return true;
  if (path !== version.path && heldWhereSaved(ledger, version, local)) return true;
  // Owner decision F: the file an unobserved move left behind still holds the moved version.
  const carried = ledger.identity.carriedOn(device.device, version.version);
  if (carried.some((at) => local().get(at)?.has(hash) === true)) return true;
  if (heldWhereLedgerPlacedIt(ledger, device, version)) return true;
  const root = ledger.identity.dutyRoot(version.version);
  if (queue !== undefined) return queue().held(root, hash);
  const queued = device.queue.some((item) => {
    if (item.contentHash !== hash && item.deviceVersionHash !== hash) return false;
    const held = ledger.identity.queuedProvenance(device.device, item.operationId);
    if (held !== null && ledger.identity.dutyRoot(held.version) === root) return true;
    const read = versionReadForItem(ledger, device.device, item.operationId, hash);
    return read !== null && ledger.identity.dutyRoot(read) === root;
  });
  return queued && stagedProblem(device, hash) === null;
}

/**
 * INV-7, "following the moves the ledger recorded" (2026-11-23, seeds 361, 166, 36, 119): the local
 * file at a path where the ledger's own record of that path names this very version, holding its
 * bytes. `pathOf` names one path for a logical file, and a machine's step can take it elsewhere
 * while the file the user saved or moved stays where the user left it: a reconcile that binds the
 * file's server file at another path (decision J), or a conflict copy bound at its own path. Only
 * the same version counts, never another version or file with the same bytes.
 */
function heldWhereLedgerPlacedIt(
  ledger: GhostLedger,
  device: TrueDevice,
  version: UserSave,
): boolean {
  return device.files.some(
    (file) =>
      file.contentHash === version.contentHash &&
      ledger.identity.occupant(device.device, file.path)?.version === version.version,
  );
}

/**
 * INV-7: "a queue item holds the version the device had read when it queued the item, whatever its
 * fields say". The version behind a queue item's bytes, taken from the read itself: the last read
 * on this device that returned these bytes before the commit that recorded the item, when the
 * ledger could name the version read and no crash fell between the two. The ledger's provenance
 * for the item also asks that the item's target be that version's file, and records none when the
 * device aimed the bytes at another file (seeds 114, 174, 205: an edit of a queued create whose
 * file the ledger counts as another). The wrong target is reported when the operation is sent (G3,
 * G4); the bytes are in the queue.
 */
function versionReadForItem(
  ledger: GhostLedger,
  device: DeviceId,
  operationId: OperationId,
  hash: ContentHash,
): VersionId | null {
  const recorded = ledger.log.editsRecorded.filter(
    (edit) =>
      edit.device === device && edit.operationId === operationId && edit.contentHash === hash,
  );
  const edit = recorded[recorded.length - 1];
  if (edit === undefined) return null;
  const reads = ledger.readsOf(device, hash).filter((read) => read.at < edit.at);
  const read = reads[reads.length - 1];
  if (read === undefined || read.version === null) return null;
  const crashed = ledger.log.crashes.some(
    (crash) => crash.device === device && crash.at > read.at && crash.at < edit.at,
  );
  return crashed ? null : read.version.version;
}

/**
 * The file the user saved this version in is still at the path of the save, still this logical
 * file, and still holds its bytes. A machine's own move, such as the move of the local file to its
 * conflict copy's path (FR-030), carries the file without changing where the ledger last placed
 * it, so the save there is held even while `pathOf` names the path the machine moved it from.
 */
function heldWhereSaved(ledger: GhostLedger, version: UserSave, local: () => LocalIndex): boolean {
  return savedPathStillHolding(ledger, version).some(
    (at) => local().get(at)?.has(version.contentHash) === true,
  );
}

/** What the device's queue holds, read once for a check that asks about many versions. */
interface QueueIndex {
  /** Whether a queue item holding a version under this duty root holds these bytes, staged whole. */
  held(root: VersionId, hash: ContentHash): boolean;
}

/**
 * The queue items' duty roots and bytes, and the staged bytes, read once. The ledger and the device
 * stand still during one check, so each answer is the one `isHeldOnDeviceNow` would find by searching
 * the queue for that version.
 */
function indexQueue(ledger: GhostLedger, device: TrueDevice): QueueIndex {
  const byRoot = new Map<VersionId, Set<ContentHash>>();
  const note = (root: VersionId, hash: ContentHash): void => {
    const hashes = byRoot.get(root) ?? new Set<ContentHash>();
    byRoot.set(root, hashes.add(hash));
  };
  for (const item of device.queue) {
    const held = ledger.identity.queuedProvenance(device.device, item.operationId);
    for (const hash of [item.contentHash, item.deviceVersionHash]) {
      if (hash === null) continue;
      if (held !== null) note(ledger.identity.dutyRoot(held.version), hash);
      const read = versionReadForItem(ledger, device.device, item.operationId, hash);
      if (read !== null) note(ledger.identity.dutyRoot(read), hash);
    }
  }
  const staged = stagedByHash(device);
  return {
    held: (root, hash) =>
      byRoot.get(root)?.has(hash) === true && stagedProblem(device, hash, staged) === null,
  };
}

/**
 * A read returned the bytes and the device is still staging and queueing them. The duty is due at
 * the commit that records them. A crash or quiescence with no such commit leaves it unmet.
 */
function recordingInProgress(
  state: TrueState,
  ledger: GhostLedger,
  version: UserSave,
  recording?: () => RecordingIndex,
): boolean {
  if (state.quiescent || state.terminal === true) return false;
  if (recording !== undefined) return recording().inProgress(version);
  const root = ledger.identity.dutyRoot(version.version);
  const reads = ledger.log.vaultReads.filter(
    (read) =>
      read.device === version.device &&
      read.version !== null &&
      ledger.identity.dutyRoot(read.version.version) === root &&
      read.at > version.at,
  );
  const read = reads[reads.length - 1];
  if (read === undefined) return false;
  const recorded = ledger.log.editsRecorded.some(
    (edit) =>
      edit.device === version.device &&
      edit.version !== null &&
      ledger.identity.dutyRoot(edit.version.version) === root &&
      edit.at > read.at,
  );
  const crashed = ledger.log.crashes.some(
    (crash) => crash.device === version.device && crash.at > read.at,
  );
  return !recorded && !crashed;
}

/**
 * Seed 104 (2026-11-22): while the device is down after a crash that discarded this version's
 * recording, or a store destruction that took its bytes, what the user does before the restart
 * decides whether it is lost (decision E), so the version is judged once the device restarts. Only
 * a version no commit realized, on a device whose last crash came after its last restart; quiescence
 * and a terminal state judge it as it stands.
 */
function lossJudgedAtRestart(state: TrueState, ledger: GhostLedger, version: UserSave): boolean {
  if (state.quiescent || state.terminal === true) return false;
  const { device } = version;
  const restarted = ledger.log.restarts.filter((r) => r.device === device).at(-1)?.at ?? 0;
  const down = ledger.log.crashes.some((crash) => crash.device === device && crash.at > restarted);
  if (!down || ledger.identity.realizedBy(version.version).size > 0) return false;
  const lostAt = [
    ...ledger.log.crashes
      .filter(
        (crash) => crash.device === device && crash.discardedVersions.includes(version.version),
      )
      .map((crash) => crash.at),
    ...ledger.log.storesDestroyed
      .filter((event) => event.device === device && event.storeHashes.includes(version.contentHash))
      .map((event) => event.at),
  ];
  return lostAt.some((at) => at > version.at && at > restarted);
}

/** The ledger's reads, recorded edits and crashes, read once for a check about many versions. */
interface RecordingIndex {
  inProgress(version: UserSave): boolean;
}

/**
 * The reads and recorded edits that name a version, by device and duty root, and the crashes by
 * device, each in the ledger's order. The ledger stands still during one check, so each answer is
 * the one `recordingInProgress` finds by searching the whole log: the same filters, applied to the
 * records that can pass them.
 */
function indexRecording(ledger: GhostLedger): RecordingIndex {
  const key = (device: DeviceId, root: VersionId): string => `${device}/${root}`;
  const group = <T>(map: Map<string, T[]>, at: string, record: T): void => {
    const known = map.get(at);
    if (known === undefined) map.set(at, [record]);
    else known.push(record);
  };
  const { identity, log } = ledger;
  const reads = new Map<string, (typeof log.vaultReads)[number][]>();
  for (const read of log.vaultReads) {
    if (read.version !== null) {
      group(reads, key(read.device, identity.dutyRoot(read.version.version)), read);
    }
  }
  const edits = new Map<string, (typeof log.editsRecorded)[number][]>();
  for (const edit of log.editsRecorded) {
    if (edit.version !== null) {
      group(edits, key(edit.device, identity.dutyRoot(edit.version.version)), edit);
    }
  }
  const crashes = new Map<string, (typeof log.crashes)[number][]>();
  for (const crash of log.crashes) group(crashes, crash.device, crash);
  return {
    inProgress: (version) => {
      const at = key(version.device, identity.dutyRoot(version.version));
      const after = (reads.get(at) ?? []).filter((read) => read.at > version.at);
      const read = after[after.length - 1];
      if (read === undefined) return false;
      const recorded = (edits.get(at) ?? []).some((edit) => edit.at > read.at);
      const crashed = (crashes.get(version.device) ?? []).some((crash) => crash.at > read.at);
      return !recorded && !crashed;
    },
  };
}

/**
 * FR-030, INV-10 (2026-11-23, seeds 8, 178): the server keeps this version in a conflict copy of
 * its own file. A commit of the device's own operation carrying this version made the copy (the
 * ledger realized the version on it, G5), the copy is a recorded conflict copy in the version's
 * family, and its revision is retained with readable bytes that match. The result that would have
 * acknowledged it can be lost, for example to a crash between the send and the answer, and the
 * device then finds a later save in the file; the version is where FR-030 puts it. The same bytes
 * in an unrelated file, in a copy another operation made, or in a copy no longer retained do not
 * count.
 *
 * Decision AE (2026-11-23, seed 458) extends this to a version the device's own operation committed
 * on its own file, not a copy, when the result was lost to a crash (`resultLostToCrash`): the
 * server holds the version where the operation put it, and the crash took the queue item or offer
 * that would have received the answer. The same conditions hold: the ledger realized this very
 * version on that revision, the file is in the version's family, and the revision is retained with
 * readable bytes that match. With no crash between the send and any answer, the device still owes
 * the version until the result arrives.
 *
 * Seed 646: the revision may be recorded on a version standing in for this one, with the same duty
 * root and so the same bytes of the same save (`realizedByRoot`): the version a reconcile read
 * where an unobserved move had taken the file the user saved while the device was down.
 */
function heldInRecordedCopy(state: TrueState, ledger: GhostLedger, version: UserSave): boolean {
  const realized = ledger.identity.realizedByRoot(version.version);
  if (realized.size === 0) return false;
  const family = familyOfVersion(ledger, version);
  for (const revisionId of realized) {
    const revision = ledger.revision(revisionId);
    if (revision === null || revision.contentHash !== version.contentHash) continue;
    if (!family.has(revision.file)) continue;
    if (
      !ledger.identity.isConflictCopyFile(revision.file) &&
      !resultLostToCrash(ledger, version, revisionId) &&
      !resultLostToReconcile(ledger, version, revisionId)
    ) {
      continue;
    }
    const only = new Set([revision.file]);
    if (familyReachabilityProblem(state.server, version.contentHash, only) === null) return true;
  }
  return false;
}

/**
 * INV-7 (2026-11-22, seed 6 and 14 more): a version, "sent or not, whose bytes a reconcile binds by
 * matching bytes to a server file whose current revision holds exactly those bytes", is discharged.
 * The device's own reconcile offer of this very version was answered `already-present` with a
 * current-revision binding, the revision the answer named holds exactly the version's bytes, and
 * that revision is still retained with readable bytes. The file it names may belong to another
 * family: a cloned device's offer is bound to the conflict copy another device's offer made. A later
 * save of the user is another version, an offer by another device is not this device's, and a
 * revision that does not hold the bytes, or is gone or unreadable, binds nothing. Decision AO
 * (2026-11-25): the same conditions make the latest version reachable for `latest-at-quiescence`.
 */
function boundByOwnOffer(state: TrueState, ledger: GhostLedger, version: UserSave): boolean {
  const hash = version.contentHash;
  return ledger.log.acknowledgements.some((ack) => {
    if (!namesRevisionHolding(ledger, version, ack)) return false;
    const retained = state.server.revisions.some(
      (revision) => revision.revisionId === ack.revision && revision.contentHash === hash,
    );
    if (!retained) return false;
    return (
      blobProblem(
        state.server.blobs.find((blob) => blob.contentHash === hash),
        hash,
      ) === null
    );
  });
}

/**
 * This acknowledgement answered the version's device's own reconcile offer of this very version
 * `already-present`, naming a current revision that holds exactly its bytes.
 */
function namesRevisionHolding(
  ledger: GhostLedger,
  version: UserSave,
  ack: Acknowledgement,
): boolean {
  const hash = version.contentHash;
  const { identity } = ledger;
  // Decisions AP and AW (seed 626): a clone's inherited version is the one its source offered, and
  // the answer its source had before the copy is the clone's too.
  const inherited = identity.inheritedFrom(version.version);
  const own = ack.device === version.device;
  if (own) {
    if (ack.at <= version.at) return false;
  } else if (inherited === null || !ledger.cloneHolds(version.device, ack.device, ack.at)) {
    return false;
  }
  if (ack.outcome !== "already-present" || ack.binding !== "current-revision") return false;
  if (!isValidAcknowledgement(ack) || ack.queuedHash !== hash) return false;
  const sent = ledger.sentOperation(ack.operationId);
  if (sent === null || sent.kind !== "reconcile-offer" || sent.device !== ack.device) {
    return false;
  }
  const root = identity.dutyRoot(own || inherited === null ? version.version : inherited);
  if (sent.provenance === null || identity.dutyRoot(sent.provenance.version) !== root) {
    return false;
  }
  return ledger.revision(ack.revision)?.contentHash === hash;
}

/**
 * `boundByOwnOffer` when the store was destroyed (seed 5196): the answer that bound the latest
 * version to the revision holding its bytes came before the destruction, no rollback took that
 * revision in between, and the harness saw the server hold the bytes durably when the store went.
 * The device may then have put the server's content over the local file: the server, and the copy it
 * named, hold the version. Whether it is still reachable is `latest-at-quiescence`.
 */
function boundBeforeDestruction(
  ledger: GhostLedger,
  version: UserSave,
  event: StoreDestroyed,
): boolean {
  if (!event.serverDurableHashes.includes(version.contentHash)) return false;
  return ledger.log.acknowledgements.some(
    (ack) =>
      ack.at < event.at &&
      namesRevisionHolding(ledger, version, ack) &&
      !ledger.log.rollbacks.some(
        (rollback) => rollback.at < event.at && rollback.removedRevisions.includes(ack.revision),
      ),
  );
}

/**
 * Whether the result of the operation that committed this revision was lost to a crash of the
 * version's device: that device sent the operation, and it crashed after the send before any
 * answer for the operation reached it.
 */
function resultLostToCrash(
  ledger: GhostLedger,
  version: UserSave,
  revisionId: RevisionId,
  before = Number.POSITIVE_INFINITY,
): boolean {
  const commit = ledger.log.commits.find((c) =>
    c.revisions.some((revision) => revision.revisionId === revisionId),
  );
  if (commit === undefined || commit.at >= before) return false;
  const sent = ledger.sentOperation(commit.operationId);
  if (sent === null || sent.device !== version.device) return false;
  return ledger.log.crashes.some(
    (crash) =>
      crash.device === version.device &&
      crash.at > sent.at &&
      crash.at < before &&
      !ledger.log.acknowledgements.some(
        (ack) =>
          ack.device === version.device &&
          ack.operationId === commit.operationId &&
          ack.at < crash.at,
      ),
  );
}

/**
 * INV-7 (a version whose bytes a reconcile binds by matching bytes to a server file whose current
 * revision holds exactly those bytes), seed 432: the device sent the operation that committed this
 * revision, and began a cold-start reconcile before any answer for it arrived. The reconcile takes
 * the queue item that would have received the answer, and finds the revision current on the
 * version's own file, so it offers nothing. Only when the revision was the file's current one when
 * the reconcile began.
 */
function resultLostToReconcile(
  ledger: GhostLedger,
  version: UserSave,
  revisionId: RevisionId,
): boolean {
  const revision = ledger.revision(revisionId);
  if (revision === null) return false;
  const sent = ledger.sentOperation(revision.operationId);
  if (sent === null || sent.device !== version.device) return false;
  return ledger.log.reconcileStarts.some(
    (start) =>
      start.device === version.device &&
      start.at > sent.at &&
      ledger
        .lineOf(revision.file)
        .filter((r) => r.commitAt < start.at)
        .at(-1)?.revisionId === revisionId &&
      !ledger.log.acknowledgements.some(
        (ack) =>
          ack.device === version.device &&
          ack.operationId === revision.operationId &&
          ack.at < start.at,
      ),
  );
}

/**
 * The latest version of each file a device's user saved, as of a ledger time. A file the user
 * started where a version's file had been moved from is another local file: the moved file's last
 * version stays that file's latest (`savedInFileOf`).
 */
function latestVersions(ledger: GhostLedger, device: string, before: number): UserSave[] {
  const versions = ledger.versions(device).filter((v) => v.at < before);
  return versions.filter(
    (version) => !versions.some((later) => savedInFileOf(ledger, version, later)),
  );
}

function confirmedRemovals(ledger: GhostLedger, device: TrueDevice): LocalRemoval[] {
  const used = new Set<RemoveLocalCopyChoice>();
  return removalsInOrder(device).filter(
    (removal) => justifyHeldRemoval(ledger, device.device, removal, used).ok,
  );
}

function checkVersions(
  state: TrueState,
  ledger: GhostLedger,
  device: TrueDevice,
  acks: AcknowledgementsByRoot,
  memo: Memo = NO_MEMO,
  recording?: () => RecordingIndex,
): InvariantFinding[] {
  const out: InvariantFinding[] = [];
  const confirmed = confirmedRemovals(ledger, device);
  // Built once, and only when some version is not already acknowledged.
  let index: LocalIndex | null = null;
  const local = (): LocalIndex => {
    index ??= indexLocal(device);
    return index;
  };
  let queued: QueueIndex | null = null;
  const queue = shortcutOn(memo, "queueIndex")
    ? (): QueueIndex => {
        queued ??= indexQueue(ledger, device);
        return queued;
      }
    : undefined;
  for (const version of ledger.versions(device.device)) {
    const hash = version.contentHash;
    if (acknowledgedAfter(ledger, version, Number.POSITIVE_INFINITY, acks)) continue;
    if (isHeldOnDeviceNow(ledger, device, version, local, queue)) continue;
    if (heldInRecordedCopy(state, ledger, version)) continue;
    if (boundByOwnOffer(state, ledger, version)) continue;
    if (removedAfterConfirmation(ledger, confirmed, version)) continue;
    if (recordingInProgress(state, ledger, version, recording)) continue;
    if (lossJudgedAtRestart(state, ledger, version)) continue;
    if (versionLossExempt(state, ledger, version)) continue;
    if (rolledBackButSurvives(state, ledger, device, version)) continue;
    if (supersededAndRolledBack(state, ledger, version)) continue;
    out.push(
      finding(
        "INV-7",
        "unacknowledged-lost",
        `device ${device.device}: unacknowledged version ${hash} of ${version.path} is in neither the local file nor the queue, and no exemption applies`,
      ),
    );
  }
  return out;
}

/**
 * Decision T (the same rollback rules excuse INV-7 and INV-10; seed 277): a rollback removed a
 * revision of the version's family holding these bytes, and the bytes survive, in a readable live
 * server file and in a local file on this device. A rollback where the bytes are on no device or in
 * no live server file leaves the finding.
 */
function rolledBackButSurvives(
  state: TrueState,
  ledger: GhostLedger,
  device: TrueDevice,
  version: UserSave,
): boolean {
  const hash = version.contentHash;
  if (!device.files.some((file) => file.contentHash === hash)) return false;
  const index = indexServer(state.server, [hash]);
  const live = (index.revisions.get(hash) ?? []).some((revision) => revision.state === "live");
  if (!live || blobProblem(index.blobs.get(hash), hash) !== null) return false;
  return rollbackExcuses(state, ledger, version, hash, version.at);
}

/**
 * The accepted rule of 2026-11-30, with decision T: an older version the user already saved over, or
 * explicitly deleted, on that device may be lost to a rollback, as to a crash (seeds 3737, 3957 and
 * 4197). A rollback removed a revision of the version's family holding these bytes, and INV-2's own
 * rollback rules ask for nothing more: no holder remains, or the bytes are reachable on what its offer
 * made. The latest version, a version superseded only on another device, one no rollback removed, and
 * one a remaining holder still owes keep the finding.
 */
function supersededAndRolledBack(
  state: TrueState,
  ledger: GhostLedger,
  version: UserSave,
): boolean {
  const superseded =
    replacingSave(ledger, version) !== null ||
    userDeleteBetween(ledger, version, version.at, Number.POSITIVE_INFINITY) !== null;
  return superseded && rollbackExcuses(state, ledger, version, version.contentHash, version.at);
}

function removedAfterConfirmation(
  ledger: GhostLedger,
  confirmed: readonly LocalRemoval[],
  version: UserSave,
): boolean {
  return confirmed.some(
    (removal) =>
      removal.contentHash === version.contentHash &&
      removal.at > version.at &&
      removal.path === currentPathOf(ledger, version, removal.at),
  );
}

/**
 * Owner decision F (2026-11-22, seed 886): the file an unobserved move left behind holds the moved
 * version (`carriedOn`), so its bytes in the local file where that file was then count as held.
 */
function carriedAtDestruction(ledger: GhostLedger, version: UserSave, event: StoreDestroyed) {
  const carried = ledger.identity.moveCopyPathsAt(version.logical, version.device, event.at);
  return event.localFiles.some(
    (file) => carried.includes(file.path) && file.contentHash === version.contentHash,
  );
}

/**
 * A local file the ledger still had as this logical file when the store was destroyed held the
 * save there: the file the user saved in, at its own path when a download of the same logical file
 * elsewhere moved `pathOf` (seed 726), as `heldWhereSaved` accepts at quiescence, or where a
 * machine's own move took that file, which leaves `pathOf` alone (seed 166: a conflict copy's
 * local move, FR-030).
 */
function heldWhereSavedAtDestruction(
  ledger: GhostLedger,
  version: UserSave,
  event: StoreDestroyed,
): boolean {
  const logical = ledger.identity.canonical(version.logical);
  return event.localFiles.some(
    (file) =>
      file.contentHash === version.contentHash &&
      ledger.occupantWhenDestroyed(event, file.path) === logical,
  );
}

/**
 * Decision AE at a destroyed store (seed 646 at full length): before the store was destroyed the
 * device's own operation had committed this version, or the version standing in for it
 * (`realizedByRoot`), on a file of its family, and a crash of the device before the destruction
 * took the result. The server held the latest version where the operation put it when the store
 * went, so the destruction lost nothing of it, whatever the local file held by then; whether it is
 * still reachable is `latest-at-quiescence`. A commit after the destruction, another device's
 * operation, and a result no crash took discharge nothing here.
 */
function committedBeforeDestruction(
  ledger: GhostLedger,
  version: UserSave,
  event: StoreDestroyed,
): boolean {
  const family = familyOfVersion(ledger, version);
  for (const revisionId of ledger.identity.realizedByRoot(version.version)) {
    const revision = ledger.revision(revisionId);
    if (revision === null || revision.contentHash !== version.contentHash) continue;
    if (!family.has(revision.file)) continue;
    if (resultLostToCrash(ledger, version, revisionId, event.at)) return true;
  }
  return false;
}

function checkLatestAtDestruction(ledger: GhostLedger, device: TrueDevice): InvariantFinding[] {
  const out: InvariantFinding[] = [];
  for (const event of ledger.log.storesDestroyed) {
    if (event.device !== device.device) continue;
    for (const version of latestVersions(ledger, device.device, event.at)) {
      if (userDeleteBetween(ledger, version, version.at, event.at) !== null) continue;
      if (acknowledgedAfter(ledger, version, event.at)) continue;
      const path = currentPathOf(ledger, version, event.at);
      const held = event.localFiles.some(
        (file) => file.path === path && file.contentHash === version.contentHash,
      );
      if (held || carriedAtDestruction(ledger, version, event)) continue;
      if (heldWhereSavedAtDestruction(ledger, version, event)) continue;
      if (committedBeforeDestruction(ledger, version, event)) continue;
      if (boundBeforeDestruction(ledger, version, event)) continue;
      out.push(
        finding(
          "INV-7",
          "latest-at-destruction",
          `device ${device.device}: latest version ${version.contentHash} of ${version.path} was not in the local file when the store was destroyed`,
        ),
      );
    }
  }
  return out;
}

/**
 * A held or blocked item, or a file outside the synced set, kept in the local file for a cause the
 * ledger recorded. The file being there is not enough, because a device could simply never offer it.
 */
function keptForRecordedCause(ledger: GhostLedger, device: TrueDevice, version: UserSave): boolean {
  const path = currentPathOf(ledger, version);
  const paths = path === version.path ? [path] : [path, ...savedPathStillHolding(ledger, version)];
  return paths.some((at) => keptAtForRecordedCause(ledger, device, version, at));
}

/**
 * The path of the save, when the file there is still this logical file (`heldWhereSaved`): a
 * machine's move or a download of the same logical file elsewhere moves `pathOf` without moving
 * the file the user saved in. So is the file the ledger gave its own identity there when a move or a
 * rule ended the logical file on the device, with the version's bytes (`carriedOn`; user-choices seeds
 * 410, 606, 742, 896, 925 and 999).
 */
function savedPathStillHolding(ledger: GhostLedger, version: UserSave): VaultPath[] {
  const there = ledger.identity.occupant(version.device, version.path);
  const { identity } = ledger;
  return there !== null &&
    (there.logical === identity.canonical(version.logical) ||
      identity.carriedOn(version.device, version.version).includes(version.path))
    ? [version.path]
    : [];
}

function keptAtForRecordedCause(
  ledger: GhostLedger,
  device: TrueDevice,
  version: UserSave,
  path: VaultPath | null,
): boolean {
  const local = device.files.find((f) => f.path === path && f.contentHash === version.contentHash);
  if (local === undefined) return false;
  return ledger.log.causes.some((cause) => {
    if (cause.device !== device.device || !ledger.causeInForce(cause)) return false;
    switch (cause.kind) {
      case "held-local":
        return cause.path === local.path && cause.contentHash === version.contentHash;
      case "path-outcome":
      case "not-representable":
        // A refused move's cause path is the wire target; the refused file stays bound at its own
        // path, where its saves are held (decision AM, FR-044; seed 920).
        // The bound path covers only a save of the refused file itself: the ledger must place the
        // version in that file's family (FR-044: a blocked item withholds only its own file's saves).
        return (
          cause.path === local.path ||
          (boundHere(device, cause.file, local.path) &&
            cause.file !== null &&
            familyOfVersion(ledger, version).has(cause.file))
        );
      case "local-obstacle":
      case "content-verification-failure":
        return cause.path === local.path;
      case "selective-sync":
        return pathRuleCovers(cause.pathRule, local.path);
      default:
        return false;
    }
  });
}

/** The cause names a file, and the device keeps that file bound at this path. */
function boundHere(device: TrueDevice, file: FileId | null, path: VaultPath): boolean {
  return file !== null && device.bindings.some((b) => b.file === file && b.path === path);
}

function checkLatestAtQuiescence(
  state: TrueState,
  ledger: GhostLedger,
  device: TrueDevice,
): InvariantFinding[] {
  const out: InvariantFinding[] = [];
  const confirmed = confirmedRemovals(ledger, device);
  for (const version of latestVersions(ledger, device.device, Number.POSITIVE_INFINITY)) {
    const hash = version.contentHash;
    if (userDeleteBetween(ledger, version, version.at, Number.POSITIVE_INFINITY) !== null) continue;
    if (removedAfterConfirmation(ledger, confirmed, version)) continue;
    const problem = familyReachabilityProblem(state.server, hash, familyOfVersion(ledger, version));
    if (problem === null || keptForRecordedCause(ledger, device, version)) continue;
    if (reachableByClone(state, ledger, version, hash)) continue;
    if (boundByOwnOffer(state, ledger, version)) continue;
    if (carriedVersionKeptUnderRule(ledger, device, version)) continue;
    if (movedUnderStandingRule(ledger, device, version)) continue;
    if (copyUnderRuleAtDestruction(ledger, device, version)) continue;
    if (carriedVersionWithheld(ledger, device, version)) continue;
    if (retentionExempts(state.server, ledger, version, hash)) continue;
    if (rollbackExcuses(state, ledger, version, hash, version.at)) continue;
    // A terminal hold stops the run, so unacknowledged work waits on the device (N6).
    if (state.terminal === true && isHeldOnDeviceNow(ledger, device, version)) continue;
    out.push(
      finding(
        "INV-7",
        "latest-at-quiescence",
        `device ${device.device}: latest version ${hash} of ${version.path} is not reachable on the server (${problem}) and is not held on the device for a recorded cause`,
      ),
    );
  }
  return out;
}

/**
 * Seed 3910: the user of the device moved the held file away from the item's path, or deleted it there,
 * after the `held-local` outcome and before `before` (the same acts that end the cause for `held-vanished`,
 * `causeInForce`, seed 876). The held file itself is gone from the path by the user's own hand, so a file
 * the device removes there later is another one, though it holds the same bytes: in seed 3910 the server's
 * unchanged file, moved there by a pulled entry and removed by a pulled delete. INV-3 still judges that
 * removal as any other. A move or delete on another device, or after the removal, changes nothing.
 */
function heldFileTakenAway(
  ledger: GhostLedger,
  cause: { readonly device: DeviceId; readonly path: VaultPath | null; readonly at: number },
  before: number,
): boolean {
  const { device, path, at } = cause;
  return (
    ledger.log.moves.some(
      (m) => m.device === device && m.fromPath === path && m.at > at && m.at < before,
    ) ||
    ledger.log.deletes.some(
      (d) => d.device === device && d.path === path && d.at > at && d.at < before,
    )
  );
}

function checkHeldItems(
  state: TrueState,
  ledger: GhostLedger,
  device: TrueDevice,
): InvariantFinding[] {
  const out: InvariantFinding[] = [];
  const used = new Set<RemoveLocalCopyChoice>();
  const confirmed: LocalRemoval[] = [];

  for (const removal of removalsInOrder(device)) {
    const held = ledger.log.causes.some(
      (cause) =>
        cause.kind === "held-local" &&
        cause.device === device.device &&
        cause.path === removal.path &&
        cause.contentHash === removal.contentHash &&
        cause.at < removal.at &&
        !heldFileTakenAway(ledger, cause, removal.at),
    );
    const justified = justifyHeldRemoval(ledger, device.device, removal, used);
    if (justified.ok) confirmed.push(removal);
    if (held && !justified.ok) {
      out.push(
        finding(
          "INV-7",
          "held-removed",
          `device ${device.device} removed held item ${removal.path} (${removal.contentHash}) with no confirmation: ${justified.reason}`,
        ),
      );
    }
  }

  for (const cause of ledger.log.causes) {
    if (cause.kind !== "held-local" || cause.device !== device.device) continue;
    if (cause.epoch !== state.server.currentEpoch || !ledger.causeInForce(cause)) continue;
    if (device.files.some((f) => f.path === cause.path && f.contentHash === cause.contentHash)) {
      continue;
    }
    if (device.removals.some((r) => r.path === cause.path && r.contentHash === cause.contentHash)) {
      continue;
    }
    out.push(
      finding(
        "INV-7",
        "held-vanished",
        `device ${device.device}: held item ${cause.path} (${cause.contentHash}) is gone, and no removal of it was recorded`,
      ),
    );
  }
  return out;
}

/** INV-7, asserted at every device step and at quiescence. */
export function checkInv7(
  state: TrueState,
  ledger: GhostLedger,
  memo: Memo = NO_MEMO,
): InvariantFinding[] {
  const out: InvariantFinding[] = [];
  // The ledger's acknowledgements are the same for every device, so they are indexed once.
  const acks = acknowledgementsByRoot(ledger, memo);
  let indexed: RecordingIndex | null = null;
  const recording = shortcutOn(memo, "recordingIndex")
    ? (): RecordingIndex => {
        indexed ??= indexRecording(ledger);
        return indexed;
      }
    : undefined;
  for (const device of state.devices) {
    out.push(...checkStaged(device));
    out.push(...checkVersions(state, ledger, device, acks, memo, recording));
    out.push(...checkLatestAtDestruction(ledger, device));
    out.push(...checkHeldItems(state, ledger, device));
    if (state.quiescent || state.terminal === true) {
      out.push(...checkLatestAtQuiescence(state, ledger, device));
    }
  }
  return out;
}

/** One run's results, reduced to what INV-9 compares. T186 builds these from the twin runs. */
export interface TwinRunView {
  readonly journal: readonly PlainValue[];
  readonly outcomes: readonly PlainValue[];
  readonly finalState: PlainValue;
}

/** INV-9: a twin run that changes only device clocks gives the same journal, outcomes and state. */
export function compareTwinRuns(first: TwinRunView, twin: TwinRunView): InvariantFinding[] {
  const out: InvariantFinding[] = [];
  const parts = [
    ["journal", first.journal, twin.journal],
    ["outcomes", first.outcomes, twin.outcomes],
    ["final-state", first.finalState, twin.finalState],
  ] as const;
  for (const [clause, a, b] of parts) {
    const difference = firstDifference(a, b);
    if (difference !== null) {
      out.push(
        finding(
          "INV-9",
          clause,
          `the twin run with changed device clocks differs in its ${clause} at ${difference}`,
        ),
      );
    }
  }
  return out;
}

/** One change INV-11 judges: what the wire carried, and what the store really committed for it. */
interface JudgedChange {
  readonly operationId: OperationId;
  readonly kind: LedgerOperationKind;
  readonly label: string;
  readonly device: DeviceId | null;
  readonly file: FileId | null;
  readonly base: RevisionId | null;
  /** The first revision the commit added to the file, or null when no commit was seen. */
  readonly revision: CommittedRevision | null;
  /** The machine's own word, used only when nothing was committed. */
  readonly revivedOutcome: boolean;
}

const JUDGED_KINDS: readonly LedgerOperationKind[] = ["edit", "merge", "delete"];

function qualifies(decision: ServerDecision): boolean {
  if (decision.device === null) return false;
  if (decision.kind === "edit") {
    return decision.outcome === "committed" || decision.outcome === "revived";
  }
  if (decision.kind === "merge") return decision.outcome === "merged";
  return decision.kind === "delete" && decision.outcome === "committed";
}

/**
 * Every device edit, merge and delete, judged from the operation seen on the wire and the commit the
 * store holds. A decision with no commit is still judged, from what its record says (R3-C8).
 */
function changesToJudge(ledger: GhostLedger, memo: Memo): JudgedChange[] {
  const out: JudgedChange[] = [];
  const seen = new Set<OperationId>();
  const { commits, sent: sentLog } = ledger.log;
  // Only an operation seen on the wire is judged, so the commits of no such operation are passed over.
  const ofSent = memo.part("sent-commits", [commits.length, sentLog.length], () =>
    commits.filter((commit) => ledger.sentOperation(commit.operationId) !== null),
  );
  for (const commit of ofSent) {
    const sent = ledger.sentOperation(commit.operationId);
    if (sent === null || !JUDGED_KINDS.includes(sent.kind) || seen.has(sent.operationId)) continue;
    const revision = commit.revisions.find((candidate) => candidate.file === sent.file);
    // A change kept as a conflict copy adds nothing to this file, and is outside INV-11.
    if (revision === undefined) continue;
    seen.add(sent.operationId);
    out.push({
      operationId: sent.operationId,
      kind: sent.kind,
      label: `${sent.kind} ${sent.operationId} committed as ${commit.kind}`,
      device: sent.device,
      file: sent.file,
      base: sent.base,
      revision,
      revivedOutcome: false,
    });
  }
  for (const decision of ledger.log.decisions) {
    if (!qualifies(decision) || seen.has(decision.operationId)) continue;
    seen.add(decision.operationId);
    const revision = decision.revisions
      .map((id) => ledger.revision(id))
      .find((candidate) => candidate !== null);
    out.push({
      operationId: decision.operationId,
      kind: decision.kind,
      label: `${decision.kind} ${decision.operationId} decided ${decision.outcome}`,
      device: decision.device,
      file: decision.file,
      base: decision.base,
      revision: revision ?? null,
      revivedOutcome: decision.outcome === "revived",
    });
  }
  return out;
}

/**
 * Whether one of these versions reached the server before a time. With `file`, only where that
 * server file held it: a save the server holds only on another file, such as the conflict copy an
 * offer of it became, never was the content of this one (`heldElsewhereOnly`).
 */
function reachedServer(
  ledger: GhostLedger,
  versions: readonly VersionId[],
  before: number,
  file: FileId | null,
): boolean {
  return versions.some((version) =>
    [...ledger.identity.realizedBy(version)].some((id) => {
      const revision = ledger.revision(id);
      if ((revision?.commitAt ?? before) >= before) return false;
      return file === null || revision?.file === file;
    }),
  );
}

/**
 * The save this one replaced, when it holds these bytes and never reached the server, or, with
 * `file`, never reached that server file.
 */
function unsentPredecessor(
  ledger: GhostLedger,
  save: UserSave,
  hash: ContentHash,
  before: number,
  file: FileId | null = null,
): UserSave | null {
  const replaced = ledger.identity.version(save.version)?.replaces ?? null;
  // A version the ledger put in place of the user's save (`standsFor`) is no save of its own: the
  // unsent save it stands for is what the next save replaced (seed 538).
  const previous =
    replaced === null
      ? null
      : (userSaveOf(ledger, { ...save, version: replaced }) ??
        savePutInPlace(ledger, { ...save, version: replaced }) ??
        saveMovedUnobserved(ledger, { ...save, version: replaced }));
  if (replaced === null || previous?.contentHash !== hash) return null;
  return reachedServer(ledger, [previous.version, replaced], before, file) ? null : previous;
}

/**
 * The content a line of unsent saves started from: the last content the server held before them.
 * Saves pushed as one edit derive from that content (R3-M6). A save that replaced the whole text
 * derives from what it replaced.
 */
function originOfSaves(
  ledger: GhostLedger,
  save: UserSave,
  before: number,
  file: FileId | null = null,
): ContentHash | null {
  let current = save;
  for (;;) {
    const origin = current.derivedFromHash ?? current.priorLocalHash;
    if (origin === null) return null;
    const previous = unsentPredecessor(ledger, current, origin, before, file);
    if (previous === null) return origin;
    current = previous;
  }
}

/** A delete's content: the last the server held, so an unsent edit before the delete is passed over. */
function contentADeleteRemoved(
  ledger: GhostLedger,
  action: UserDelete,
  before: number,
  file: FileId | null = null,
): ContentHash | null {
  const hash = action.localHash;
  if (hash === null || action.logical === null) return hash;
  const { identity } = ledger;
  const logical = identity.canonical(action.logical);
  const saved = ledger
    .versions(action.device)
    .filter(
      (candidate) =>
        candidate.at < action.at &&
        candidate.contentHash === hash &&
        identity.canonical(candidate.logical) === logical,
    )
    .at(-1);
  // A version the ledger put in place of the user's save (`standsFor`) is no save of its own: the
  // delete is of the content of the save it stands for (seed 80).
  const standIn =
    saved !== undefined || action.version === undefined || action.version === null
      ? null
      : savePutInPlace(ledger, { logical: action.logical, version: action.version });
  // Seed 3910: the removal names the very version it took away, and the ledger has since given the
  // file that left to the new server file its delete was followed to (decision AS), so the save of
  // that version carries the logical file it had when it was made. It is still that save.
  const named =
    saved !== undefined || standIn !== null || action.version === undefined
      ? undefined
      : ledger
          .versions(action.device)
          .find(
            (candidate) =>
              candidate.version === action.version &&
              candidate.at < action.at &&
              candidate.contentHash === hash,
          );
  const save =
    saved ??
    (standIn?.contentHash === hash && standIn.at < action.at ? standIn : undefined) ??
    named;
  // A file moved onto the path another file left continues that file (decision F2), also where the
  // removed file is the one moved onto it: its content is what the device last saw there (seed 34).
  const removed = action.logical;
  const version = action.version;
  const movedOnto = (): ContentHash | null =>
    version === undefined ||
    version === null ||
    [...identity.realizedBy(version)].some(
      (id) => (ledger.revision(id)?.commitAt ?? before) < before,
    )
      ? null
      : acrossMoveOntoVacated(ledger, { logical: removed, version }, before);
  if (save === undefined) return movedOnto() ?? hash;
  const versions = [save.version];
  if (save === standIn && action.version !== undefined && action.version !== null) {
    versions.push(action.version);
  }
  if (reachedServer(ledger, versions, before, file)) return hash;
  // An unsent save with no origin of its own may itself continue a file that left the path
  // unobserved before it (decision F, seed 805), or stand where the harness made the file's local
  // copy vanish (seed 1141): the chain is followed back as for any such save.
  // So may a file the user moved onto a path another file left, saved over since (decision F2,
  // seeds 3584 and 4792): the change is read through the move, as for an edit sent of it.
  return (
    acrossMoveOntoVacated(ledger, save, before) ??
    originOfSaves(ledger, save, before, file) ??
    acrossUnobservedRemoval(ledger, save, before, file) ??
    acrossDisappearance(ledger, save, before) ??
    hash
  );
}

/**
 * A file the user saved at the path an unobserved delete or move emptied continues the file that
 * left (owner decision of 2026-11-22): the device cannot tell it from an edit. Its change is read
 * as derived from the content the device last saw at that path, as for a delete of it. Null for any
 * other save with no recorded origin.
 */
function acrossUnobservedRemoval(
  ledger: GhostLedger,
  save: UserSave,
  before: number,
  file: FileId | null = null,
): ContentHash | null {
  let current = save;
  for (;;) {
    const origin = current.derivedFromHash ?? current.priorLocalHash;
    if (origin === null) break;
    const previous = unsentPredecessor(ledger, current, origin, before, file);
    if (previous === null) return null;
    current = previous;
  }
  const left = ledger.identity.continuedFrom(current.version);
  if (left === null) return null;
  const removal: UserDelete = {
    at: left.at,
    device: current.device,
    path: current.path,
    logical: left.logical,
    localHash: left.contentHash,
    version: left.version,
  };
  return contentADeleteRemoved(ledger, removal, before, file);
}

/**
 * An edit read as derived from a save the server held only on other files when it was sent: the
 * conflict copy an offer of that save became (seed 3882), or the new file the user's move out of the
 * path started (seed 3182). The file this edit names never held that save, so the edit goes on from
 * the last content of the user's chain of saves which that file held, or which a chain of saves
 * unsent to it started from. Null when the save's own content is what the file held, or the chain
 * does not lead to such content.
 */
function heldElsewhereOnly(
  ledger: GhostLedger,
  save: UserSave,
  before: number,
  file: FileId | null,
): ContentHash | null {
  if (file === null) return null;
  return (
    originOfSaves(ledger, save, before, file) ?? acrossUnobservedRemoval(ledger, save, before, file)
  );
}

/**
 * Decision AW (seed 636 at 238 actions): a clone's inherited file is its source's version of the
 * same file (`inheritedFrom`), put in the clone's vault by the copy, so it is no save of the
 * clone's own and records no content it was derived from. The clone's startup scan finds those
 * bytes at the path its copied store binds to the file, and sends them as that file's edit on the
 * binding's base. A save whose chain of unsent saves ends at such an inherited version is read as
 * derived from the content its cloned binding held, when the base the edit names is a revision of the file
 * the operation names, lies at the inherited file's path and was committed before the copy. A
 * version no clone copy made, a base committed after the copy and a base at another path stay
 * unexplained. The derivation is the content the cloned store bound that file to at that path (the
 * harness's record of the copy), not the content of the base the edit names (checker audit E).
 */
function acrossCloneInheritance(
  ledger: GhostLedger,
  save: UserSave,
  before: number,
  change: JudgedChange,
): ContentHash | null {
  let current = save;
  for (;;) {
    const origin = current.derivedFromHash ?? current.priorLocalHash;
    if (origin === null) break;
    const previous = unsentPredecessor(ledger, current, origin, before);
    if (previous === null) return null;
    current = previous;
  }
  const { identity } = ledger;
  const inherited = identity.version(current.version);
  if (inherited === null || inherited.origin !== "seed") return null;
  if (identity.inheritedFrom(current.version) === null) return null;
  // The store the clone copied bound this path to the file the operation names, at a revision the
  // server had committed before the copy: that is the content the clone's file was linked to.
  if (change.file === null || change.base === null) return null;
  const base = ledger.revision(change.base);
  if (
    base === null ||
    base.file !== change.file ||
    base.path !== current.path ||
    base.lineBefore.at(-1)?.state === "deleted"
  ) {
    return null;
  }
  if (base.commitAt >= inherited.at) {
    return (
      contentBehindOwnMoves(ledger, current, base, inherited.at) ??
      inheritedQueuedContent(ledger, current, base)
    );
  }
  // The content the copied store bound the file to is what the clone's file was linked to. The base
  // the device names is what is judged against it, so it is never read as its own derivation.
  return ledger.clonedBindingBase(current.device, change.file, current.path);
}

/**
 * `acrossCloneInheritance` on a base committed after the copy by the clone's own moves (seed 1366):
 * the source had renamed the file and saved over it, and the clone sent the rename its copied queue
 * held before it sent the saved bytes. A move changes no content, so the derivation is still the
 * content the cloned store bound the file to. Only when every revision of the file since the copy is
 * a move this clone sent, from content the copied store held to the same content; any other revision
 * since the copy explains nothing.
 */
function contentBehindOwnMoves(
  ledger: GhostLedger,
  save: UserSave,
  base: CommittedRevision,
  copiedAt: number,
): ContentHash | null {
  const bound = ledger.clonedBindingBase(save.device, base.file, save.path);
  if (bound === null) return null;
  const line = ledger.lineOf(base.file).filter((r) => r.commitAt <= base.commitAt);
  const before = line.findLast((r) => r.commitAt < copiedAt);
  if (before === undefined || before.contentHash !== bound) return null;
  const since = line.filter((r) => r.commitAt >= copiedAt);
  const moved = since.every((r) => {
    const sent = ledger.sentOperation(r.operationId);
    return (
      r.state === "live" &&
      r.contentHash === bound &&
      sent !== null &&
      sent.device === save.device &&
      (sent.kind === "move" || sent.kind === "folder-move")
    );
  });
  return moved ? bound : null;
}

/**
 * `acrossCloneInheritance` on a base committed after the copy (seed 486, device D): the source had
 * queued an edit of the file, the user then saved over it, and the clone was copied before the
 * source read that save. The clone's scan finds the saved bytes and queues them behind the edit
 * its copied queue holds, so the base they are sent on is that edit's own commit. The content the
 * save was derived from is the queued edit's. Only when the operation that committed the base was
 * queued by the source before the copy and stood in the queue the clone copied, holding the
 * content the source's own save was derived from; a revision of any other operation committed after
 * the copy explains nothing.
 */
function inheritedQueuedContent(
  ledger: GhostLedger,
  save: UserSave,
  base: CommittedRevision,
): ContentHash | null {
  const { identity } = ledger;
  const source = identity.inheritedFrom(save.version);
  const original = source === null ? null : identity.version(source);
  if (source === null || original === null) return null;
  const saved = userSaveOf(ledger, { logical: original.logical, version: source });
  const derived = saved === null ? null : (saved.derivedFromHash ?? saved.priorLocalHash);
  if (derived === null) return null;
  const { operationId } = base;
  const queued = ledger.log.editsRecorded.some(
    (edit) =>
      edit.device === original.device &&
      edit.operationId === operationId &&
      edit.at < save.at &&
      edit.contentHash === derived,
  );
  const copied = identity.queuedProvenance(save.device, operationId) !== null;
  const ownQueued = ledger.log.editsRecorded.some(
    (edit) => edit.device === save.device && edit.operationId === operationId,
  );
  return queued && copied && !ownQueued && base.contentHash === derived ? derived : null;
}

/**
 * Orchestrator ruling of 2026-11-27 (seed 581 at 226 actions): a save after a harness-made
 * disappearance is read like a save after an unobserved user removal. The harness made the file's
 * local copy vanish from its path with no vault event, so the device still binds that path to the
 * file, and the user's new file saved there is sent as its edit. The change is read as derived
 * from the content of the version the save replaced, when that version was at the same path on
 * the same device, the harness recorded a scripted disappearance of that logical file there after
 * the version came to be and before the save, and the device does not report that file missing
 * at the path (then decision AA makes the new content a create, so an edit stays reported).
 * Unsent saves made over the new file since are passed over, as for an unobserved removal.
 */
function acrossDisappearance(
  ledger: GhostLedger,
  save: UserSave,
  before: number,
): ContentHash | null {
  const { identity } = ledger;
  let current = save;
  for (;;) {
    const origin = current.derivedFromHash ?? current.priorLocalHash;
    if (origin === null) break;
    const previous = unsentPredecessor(ledger, current, origin, before);
    if (previous === null) return null;
    current = previous;
  }
  const here = identity.version(current.version);
  const replaced = here === null || here.replaces === null ? null : identity.version(here.replaces);
  if (replaced === null || replaced.device !== current.device || replaced.path !== current.path) {
    return null;
  }
  const logical = identity.canonical(replaced.logical);
  const gone = ledger.disappearedAt(current.device, logical, current.path);
  if (gone === null || gone < replaced.at || gone > current.at) return null;
  const missing = ledger
    .reportedMissingAt(current.device, current.path)
    .some((l) => identity.canonical(l) === logical);
  return missing ? null : replaced.contentHash;
}

/**
 * Owner decision F2 (2026-11-22): a file the user moved onto the path another file left, both
 * unobserved, continues the file that left (`GhostIdentity.foldMovedOntoVacated`). The device sends
 * it as an edit of that file, so its change is read as derived from the content the device last saw
 * at that path, as for a delete of it. Unsent user saves made over the moved file since are passed
 * over, and so is a file that left the path which was itself moved onto it and never reached the
 * server. Null when the carried version does not lead back to such a move.
 */
function acrossMoveOntoVacated(
  ledger: GhostLedger,
  carried: VersionRef,
  before: number,
  file: FileId | null = null,
): ContentHash | null {
  const { identity } = ledger;
  let current = carried.version;
  for (;;) {
    const here = identity.version(current);
    if (here === null) return null;
    const left = identity.movedOntoFrom(current);
    if (left !== null) {
      // Seed 975: what left the path may itself be a file moved onto it during an earlier down
      // time, which the server never held: the device never saw it, so the content it last saw
      // there is what that earlier file found, counted back in the same way.
      const held = [...identity.realizedBy(left.version)].some(
        (id) => (ledger.revision(id)?.commitAt ?? before) < before,
      );
      const earlier =
        held || left.version === current
          ? null
          : acrossMoveOntoVacated(ledger, { logical: left.logical, version: left.version }, before);
      if (earlier !== null) return earlier;
      const removal: UserDelete = {
        at: left.at,
        device: here.device,
        path: here.path,
        logical: left.logical,
        localHash: left.contentHash,
      };
      return contentADeleteRemoved(ledger, removal, before, file);
    }
    const save = userSaveOf(ledger, here);
    const origin = save === null ? null : (save.derivedFromHash ?? save.priorLocalHash);
    const replaced = here.replaces === null ? null : identity.version(here.replaces);
    if (origin === null || replaced === null || replaced.contentHash !== origin) return null;
    const held = [...identity.realizedBy(replaced.version)].some(
      (id) => (ledger.revision(id)?.commitAt ?? before) < before,
    );
    if (held) return null;
    current = replaced.version;
  }
}

/**
 * Owner decision G: the user's delete that a delete of a conflict copy follows, read as a delete of
 * the content the copy's device held when the user deleted it (FR-030).
 */
function copyDeleteAction(
  ledger: GhostLedger,
  change: JudgedChange,
  sentAt: number,
): UserDelete | undefined {
  if (change.device === null) return undefined;
  const ask = copyDeleteAsk(ledger, {
    device: change.device,
    file: change.file,
    at: sentAt,
    operationId: change.operationId,
  });
  if (ask === undefined || !("fromPath" in ask)) return ask;
  return {
    at: ask.at,
    device: ask.device,
    path: ask.toPath,
    logical: ask.logical,
    localHash: ask.localHash ?? null,
  };
}

/** What the change was really derived from, or a string explaining why the ledger cannot say. */
function derivedContent(
  ledger: GhostLedger,
  change: JudgedChange,
): { hash: ContentHash } | { problem: string } {
  const sentAt = ledger.sentOperation(change.operationId)?.at ?? Number.POSITIVE_INFINITY;
  if (change.kind === "merge") {
    const input = ledger.log.mergeInputs.find((m) => m.operationId === change.operationId);
    return input === undefined
      ? { problem: "the ledger saw no merge input for it" }
      : { hash: input.serverHash };
  }
  if (change.kind === "delete") {
    const logical = change.file === null ? null : ledger.identity.linkOf(change.file);
    const inheritedFrom =
      change.device === null ? null : ledger.inheritedDeleteFrom(change.device, logical, sentAt);
    const deletes = ledger.log.deletes.filter(
      (d) =>
        ((d.device === change.device && d.at < sentAt) ||
          // Decision AP: a delete the clone inherited stands for the user's delete on the source.
          (inheritedFrom !== null &&
            d.device === inheritedFrom.source &&
            d.at < inheritedFrom.at)) &&
        logical !== null &&
        d.logical !== null &&
        (ledger.identity.canonical(d.logical) === logical ||
          // Decision AS: a delete followed to the new server file its local file started.
          followedTo(ledger, d) === logical),
    );
    // A move out of the synced set is the other user action a delete comes from (FR-045). It is
    // read as a delete of the content the file held when it arrived outside the set.
    const movesOut: UserDelete[] = ledger.log.moves
      .filter(
        (m) =>
          m.device === change.device &&
          m.at < sentAt &&
          m.leavesSyncedSet &&
          logical !== null &&
          m.logical !== null &&
          ledger.identity.canonical(m.logical) === logical,
      )
      .map((m) => ({
        at: m.at,
        device: m.device,
        path: m.toPath,
        logical: m.logical,
        localHash: m.localHash ?? null,
      }));
    // A removal of an adopted conflict copy is the copy's alone: it asked for no delete of this file,
    // which the device holds in another local file (FR-030; seed 2301).
    const asked = [...deletes, ...movesOut].filter((ask) => !otherCopyRemoved(ledger, ask, change));
    const action =
      asked.sort((a, b) => a.at - b.at).at(-1) ?? copyDeleteAction(ledger, change, sentAt);
    if (action === undefined) return { problem: "the ledger records no user delete behind it" };
    const removed = contentADeleteRemoved(ledger, action, sentAt);
    const named = change.base === null ? null : (ledger.revision(change.base)?.contentHash ?? null);
    if (change.file !== null && removed !== null && named !== null && removed !== named) {
      // Seed 533: as `heldElsewhereOnly`, the server held what the delete removed on another file.
      const onFile = contentADeleteRemoved(ledger, action, sentAt, change.file);
      if (onFile === named) return { hash: onFile };
    }
    return removed === null
      ? { problem: "the user's delete recorded no local content" }
      : { hash: removed };
  }
  const carried = provenanceOfOperation(ledger, change.operationId);
  const movedOnto = carried === null ? null : acrossMoveOntoVacated(ledger, carried, sentAt);
  if (movedOnto !== null) {
    const base = change.base === null ? null : (ledger.revision(change.base)?.contentHash ?? null);
    if (carried !== null && change.file !== null && base !== null && movedOnto !== base) {
      // Seed 5150: as `heldElsewhereOnly`, what the move found there the server held on another file.
      const onFile = acrossMoveOntoVacated(ledger, carried, sentAt, change.file);
      if (onFile !== null && onFile === base) return { hash: onFile };
    }
    return { hash: movedOnto };
  }
  const save =
    carried === null ? null : (userSaveOf(ledger, carried) ?? savePutInPlace(ledger, carried));
  if (save === null) return { problem: "the ledger records no user save behind this operation" };
  const origin =
    originOfSaves(ledger, save, sentAt) ??
    acrossUnobservedRemoval(ledger, save, sentAt) ??
    acrossDisappearance(ledger, save, sentAt) ??
    acrossCloneInheritance(ledger, save, sentAt, change);
  const base = change.base === null ? null : (ledger.revision(change.base)?.contentHash ?? null);
  if (origin !== null && base !== null && origin !== base) {
    const onFile = heldElsewhereOnly(ledger, save, sentAt, change.file);
    if (onFile !== null && onFile === base) return { hash: onFile };
  }
  return origin === null
    ? { problem: "the user's save records no content it was derived from" }
    : { hash: origin };
}

/**
 * Whether this user removal took away the adopted conflict copy of another server file than the one
 * the delete names (`removedOtherAdoptedCopy`).
 */
function otherCopyRemoved(ledger: GhostLedger, ask: UserDelete, change: JudgedChange): boolean {
  const move = ledger.log.moves.find((m) => m.at === ask.at);
  return ledger.removedOtherAdoptedCopy(move ?? ask, change.file);
}

/** The logical file of the new server file this user delete was followed to (decision AS), or null. */
function followedTo(ledger: GhostLedger, action: UserDelete): LogicalFileId | null {
  const member = ledger.deleteFollowedAs(action);
  return member === null ? null : ledger.identity.canonical(member);
}

/**
 * The user's save behind a version the ledger put in place of it when the local file became a new
 * server file's logical file (`standsFor`): the device read the file only after that, so its
 * operation carries the version that stands for the save. Null for any other version.
 */
function savePutInPlace(ledger: GhostLedger, carried: VersionRef): UserSave | null {
  const version = ledger.identity.standsFor(carried.version);
  return version === null ? null : userSaveOf(ledger, { logical: carried.logical, version });
}

/**
 * The user's save behind the version an unobserved move left of a file where it now is
 * (`unobservedMove`, owner decision F). The local file and its bytes are the same, so when no
 * commit of either version reached the server, the next save in it goes on from what that save was
 * derived from (seed 1741). Null for any other version, and for one folded into the file that left
 * the path it was moved onto (decision F2, `acrossMoveOntoVacated`).
 */
function saveMovedUnobserved(ledger: GhostLedger, made: VersionRef): UserSave | null {
  if (ledger.identity.movedOntoFrom(made.version) !== null) return null;
  const version = ledger.identity.movedVersionOf(made.version);
  return version === null ? null : userSaveOf(ledger, { logical: made.logical, version });
}

function checkChangeBase(ledger: GhostLedger, change: JudgedChange): InvariantFinding[] {
  const name = change.label;
  if (change.base === null) {
    return [finding("INV-11", "no-base", `${name} names no base revision`)];
  }
  const base = ledger.revision(change.base);
  if (base === null) {
    return [finding("INV-11", "unknown-base", `${name} names unknown base ${change.base}`)];
  }
  const derived = derivedContent(ledger, change);
  if ("problem" in derived) {
    return [finding("INV-11", "unknown-derivation", `${name}: ${derived.problem}`)];
  }
  if (base.contentHash !== derived.hash) {
    return [
      finding(
        "INV-11",
        "base-content",
        `${name} names base ${change.base} holding ${base.contentHash}, but the change was derived from ${derived.hash}`,
      ),
    ];
  }
  const { revision } = change;
  if (revision === null) {
    if (change.revivedOutcome) return [];
    return [finding("INV-11", "no-revision", `${name} committed no revision the ledger can see`)];
  }
  // A revival is what the commit shows, whatever the machine called the outcome.
  if (revision.lineBefore.at(-1)?.state === "deleted") return [];
  return checkBaseOnLine(ledger, name, revision, change.base);
}

function checkBaseOnLine(
  ledger: GhostLedger,
  name: string,
  revision: CommittedRevision,
  base: RevisionId,
): InvariantFinding[] {
  if (!revision.lineBefore.some((r) => r.revisionId === base)) {
    return [
      finding(
        "INV-11",
        "base-off-line",
        `${name} names a base outside the file's line of revisions`,
      ),
    ];
  }
  const differing = ledger.overwrites(revision, base);
  if (differing === null) return [];
  return [
    finding(
      "INV-11",
      "differing-revision",
      `${name}: revision ${differing.revisionId} with different content lies between base ${base} and the commit`,
    ),
  ];
}

/**
 * A web or API edit is held to the same rule, against the base the workload said it last read, and a
 * restore against the file's revision when the owner issued it (FR-038, FR-126).
 */
function checkServerOriginEdits(ledger: GhostLedger, memo: Memo): InvariantFinding[] {
  const out: InvariantFinding[] = [];
  // What a commit is judged on is bound when the ledger sees it, so each commit is judged once.
  memo.fold(
    "INV-11/server-origin",
    ledger.log.commits,
    [],
    () => null,
    (_none, commit) => {
      for (const revision of commit.revisions) {
        if (revision.lineBefore.length === 0) continue;
        const change = ledger.changeBehind(revision.revisionId);
        const restored = ledger.restoreBase(revision.revisionId);
        let base: RevisionId | null;
        let name: string;
        if (change?.action === "edit") {
          base = change.base;
          name = `${change.origin} edit of ${revision.path} at sequence ${commit.seq}`;
        } else if (restored !== undefined) {
          // FR-128 (seed 510): an undo replaces a newer change only by keeping it as a conflict
          // copy in its own commit, which the ledger checked when it accepted the revision.
          if (ledger.undoKeptReplaced(revision.revisionId)) continue;
          // FR-128 as written (seed 1891): or it replaced the file's restore-position content, which
          // needs no copy and is in the file's history still.
          if (ledger.undoReplacedRestored(revision.revisionId)) continue;
          base = restored;
          name = `restore of ${revision.path} at sequence ${commit.seq}`;
        } else {
          continue;
        }
        if (base === null) {
          out.push(finding("INV-11", "no-base", `${name} names no base revision`));
        } else {
          out.push(...checkBaseOnLine(ledger, name, revision, base));
        }
      }
    },
  );
  return out;
}

/** INV-11, asserted at every commit. */
export function checkInv11(
  _state: TrueState,
  ledger: GhostLedger,
  memo: Memo = NO_MEMO,
): InvariantFinding[] {
  return [
    ...changesToJudge(ledger, memo).flatMap((change) => checkChangeBase(ledger, change)),
    ...checkServerOriginEdits(ledger, memo),
  ];
}

function decidedAcknowledging(ledger: GhostLedger, revision: CommittedRevision): boolean {
  if (!["edit", "merge", "revival"].includes(revision.entryKind)) return false;
  const decision = ledger.decisionFor(revision.operationId);
  return decision === null || isAcknowledgingOutcome(decision.outcome);
}

/** INV-12, asserted at every commit. */
export function checkInv12(
  _state: TrueState,
  ledger: GhostLedger,
  memo: Memo = NO_MEMO,
): InvariantFinding[] {
  const out: InvariantFinding[] = [];
  for (const trace of traceDeletes(ledger, memo)) {
    const { revision, namedBase, observedRevision, serverOrigin } = trace;
    const name = `delete revision ${revision.revisionId} of file ${revision.file}`;

    if (serverOrigin && observedRevision === null) {
      out.push(
        finding("INV-12", "no-observation", `${name}: the ledger records no owner observation`),
      );
    }
    if (namedBase === null) {
      out.push(finding("INV-12", "no-base", `${name} names no base revision`));
      continue;
    }
    if (observedRevision !== null && observedRevision !== namedBase) {
      out.push(
        finding(
          "INV-12",
          "observed-base",
          `${name} names base ${namedBase}, but the owner observed ${observedRevision}`,
        ),
      );
    }
    const index = revision.lineBefore.findIndex((r) => r.revisionId === namedBase);
    if (index < 0) {
      out.push(
        finding("INV-12", "base-off-line", `${name} names ${namedBase}, which is not in its line`),
      );
      continue;
    }
    const overwritten: RevisionId[] = revision.lineBefore
      .slice(index + 1)
      .filter((r) => decidedAcknowledging(ledger, r))
      .map((r) => r.revisionId);
    for (const edit of overwritten) {
      out.push(
        finding(
          "INV-12",
          "acknowledged-edit",
          `${name} supersedes acknowledged revision ${edit}, which lies after its named base ${namedBase}`,
        ),
      );
    }
  }
  return out;
}
