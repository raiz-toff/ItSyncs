/**
 * Outcome handling (FR-032, FR-033, FR-040, FR-041, FR-042, FR-044, FR-143).
 *
 * A push result is applied in one atomic `device-commit` that also clears the outstanding request
 * and raises `seen` (data-model section 6, "Device: acknowledge"). An edit leaves the queue only
 * on an acknowledgement: a result that carries the epoch the device holds, names the operation,
 * states an acknowledging outcome and names a revision whose content hash equals the queued
 * content (FR-040). Nothing else, whether a timeout, a closed connection, a rejection, a hint or a
 * pull entry, ever clears an edit (FR-042).
 */
import {
  type Binding,
  type ContentHash,
  type DeviceEnv,
  type FileId,
  isAcknowledging,
  type OperationResult,
  OUTSIDE_SYNCED_SET_REASON,
  outcomeClass,
  type PushResponse,
  type QueueItem,
  type RevisionRef,
  type Seq,
  toSafeCount,
  type VaultPath,
} from "@obsidockd/protocol";
import {
  changeWork,
  commitEffect,
  followWith,
  ignored,
  isLive,
  neverHeld,
  runEffects,
  storeOf,
} from "../core.js";
import type { PlannedDeviceEffect } from "../effects.js";
import { Draft } from "../mirror.js";
import { tornCopyAcknowledged } from "../pull/intents.js";
import { followMissing, isMissing } from "../pull/missing-path.js";
import { recordOccupied } from "../pull/occupied.js";
import { putTombstone } from "../pull/tombstone.js";
import { createFoundAbsent } from "../queue/absent-creates.js";
import {
  type AckFacts,
  CONTENT_KINDS,
  createKey,
  type FileKey,
  fileKey,
  itemsOnKey,
  itemsOnKeys,
  keyOfRef,
  keysOf,
  lastItemOn,
  lastQueuedMoveTarget,
  latestLocalHash,
  localPathOfCreate,
  resolveSuccessors,
  sameRevision,
} from "../queue/base-resolution.js";
import { leftoversBackedAt } from "../queue/leftovers.js";
import {
  blockRefusedCreate,
  clearFixedRefusals,
  clearRefusedCreate,
  createReplacedAt,
  heldOverAbsentCreate,
  isSyncedPath,
  liveCreateAt,
  missingAt,
  refusedPathStands,
  resendRefusedFolderMove,
  serverFileAt,
  subjectAt,
  writtenFromServer,
} from "../queue/record.js";
import { rowsBy } from "../row-index.js";
import { MAX_PUSH_OPERATIONS, RETRY_DELAY_MS } from "../settings.js";
import type { DeviceState, FollowUp, OwnFolderMove, PendingEvent } from "../state.js";
import {
  bindingsNaming,
  blockedOf,
  exclusionOf,
  hasMissingItem,
  missingOf,
  QUEUE,
} from "../tables.js";
import { boundTo, followPath, madeFrom, seqMax } from "./bind.js";
import { endRefusalOfCopied } from "./copied-refusal.js";
import { replaceWithConflictCopy } from "./stale-rounds.js";

const REFUSED: readonly OperationResult["outcome"][] = [
  "path-collision",
  "path-rejected",
  "not-representable",
];

/** The path the item's file has on this device now. */
export function localPathOf(draft: Draft, item: QueueItem): VaultPath | null {
  const target = item.target;
  if (item.kind === "create") return localPathOfCreate(draft.queue(), item);
  if (target.kind === "file") return draft.binding(target.file)?.path ?? null;
  if (target.kind === "members" && target.members.length === 1) {
    return (target.members[0] as { toPath: VaultPath }).toPath;
  }
  return null;
}

/** The four-part acknowledgement test (FR-040). The epoch part is checked for the whole response. */
export function isAcknowledgement(item: QueueItem, result: OperationResult): boolean {
  if (result.operationId !== item.operationId) return false;
  if (!isAcknowledging(result.outcome)) return false;
  if (!CONTENT_KINDS.includes(item.kind)) return true;
  return item.contentHash !== null && result.contentHash === item.contentHash;
}

/** Later queued deletes of the file an item created or changed (FR-143). */
function queuedDeleteAfter(draft: Draft, item: QueueItem): QueueItem | null {
  for (const later of itemsOnKeys(draft.queue(), keysOf(item))) {
    if (later.position > item.position && later.kind === "delete") return later;
  }
  return null;
}

function clearItem(draft: Draft, item: QueueItem): void {
  draft.removeItem(item.operationId);
  draft.dropStagedIfUnused(item.contentHash);
  draft.dropStagedIfUnused(item.deviceVersionHash);
}

/**
 * FR-030, FR-119 (seed 578): a binding the device was told to fetch and holds no content of, such as
 * the conflict copy of a file that vanished while the device was down. An edit that followed the
 * copy carries bytes read from the vanished file, not from a local file of this one, so its
 * acknowledgement leaves the binding holding no content and still to be fetched.
 */
/**
 * A missing file whose acknowledged path a local file the device keeps occupies stays where it is
 * (`followMissing`). It is then at a path the server has given up, so it is marked `needsCurrent`
 * with a rule 2a item naming the occupied path (FR-049 exception 2, owner decision B of
 * 2026-11-22), as when a pulled entry or a fetch finds the path taken. The fetch places it at the
 * server's path once that path is free (seed 934: the occupying file was a queued create that
 * ended as a conflict copy and left the path, and nothing brought the file there afterwards).
 */
function missingWaitsForPath(
  draft: Draft,
  binding: Binding,
  target: VaultPath,
  effects: Effects,
): Binding {
  effects.notices.push(...recordOccupied(draft, binding, target));
  return { ...binding, needsCurrent: true };
}

function holdsNoContent(binding: Binding): boolean {
  return binding.needsCurrent && binding.heldContentSeq === 0n;
}

/**
 * True when the queued create `item` is the file recording reads at `path` (`subjectAt`): its local
 * file is the one there, before any binding that names the path.
 */
function createHoldsPath(draft: Draft, item: QueueItem, path: VaultPath): boolean {
  const subject = subjectAt(
    { ...draft.base, bindings: draft.bindings(), queue: draft.queue(), missing: draft.missing() },
    path,
  );
  return subject.kind === "queued" && subject.create.operationId === item.operationId;
}

/** True when a live binding of another file names `path`. */
function heldByAnother(draft: Draft, file: Binding["fileId"], path: VaultPath): boolean {
  return bindingsNaming(draft.bindings(), path).some((b) => b.fileId !== file && isLive(b));
}

/**
 * FR-130, FR-143 (seed 877): the binding of an acknowledged create whose file the user deleted
 * since, at a path another file is bound at. The server file must stay bound, with its
 * acknowledgement, because its queued moves and delete are still to be sent and a delete after a
 * move takes its base from the move's own entry (`rebaseOnOwnMove`). But it has no local file, so
 * it holds no content there (`holdsNoContent`): the other file is the one that holds the path
 * (`holdsBefore`), whatever the store order, and an acknowledged edit of the deleted file leaves it
 * so. Its delete ends the binding as a tombstone.
 */
function withoutContent(binding: Binding): Binding {
  return { ...binding, needsCurrent: true, heldContentSeq: 0n as Seq };
}

interface Effects {
  notices: PlannedDeviceEffect[];
  retryTimer: boolean;
  coldStart: boolean;
  readonly uploads: Set<Binding["baseHash"]>;
  acknowledged: boolean;
  protocolError: boolean;
  /** Paths whose refused operation's item an acknowledged fix cleared, read again (FR-044). */
  recheck: VaultPath[];
  /** The folder moves this push committed (`VolatileWork.ownFolderMoves`). */
  folderMoves: OwnFolderMove[];
}

function notice(
  effects: Effects,
  code: string,
  item: QueueItem,
  path: VaultPath | null,
  reason: string | null,
): void {
  const target = item.target;
  effects.notices.push({
    kind: "notify-user",
    code,
    detail: { path, file: target.kind === "file" ? target.file : null, reason },
  });
}

function membersOf(item: QueueItem): FileId[] {
  if (item.target.kind !== "members") return [];
  return item.target.members.flatMap((m) => (m.target.kind === "file" ? [m.target.file] : []));
}

function acknowledge(
  draft: Draft,
  state: DeviceState,
  item: QueueItem,
  result: OperationResult,
  effects: Effects,
): void {
  const path = localPathOf(draft, item);
  const seq = result.position?.seq ?? null;
  const key: FileKey = keysOf(item)[0] as FileKey;
  const target = item.target;
  const laterDelete = queuedDeleteAfter(draft, item);
  effects.acknowledged = true;
  // False when the local file did not become the copy, so later operations stay on the original.
  let retarget = true;
  switch (result.outcome) {
    case "committed":
    case "revived":
    case "already-present":
    case "matched-history": {
      if (namesCopy(item, result)) {
        // FR-030: a live conflict copy of the file already holds this content.
        retarget = adoptCopy(draft, state, item, result, path, seq, laterDelete, effects);
        break;
      }
      if (item.kind === "create") {
        if (result.outcome === "already-present" && laterDelete !== null) {
          // FR-143: the named file came from another create. The delete is cleared, and the file
          // arrives with the next pull.
          clearItem(draft, laterDelete);
          break;
        }
        const named = result.copy ?? null;
        const file = named?.file ?? result.file;
        const revision = named?.revision ?? result.revision;
        if (
          file === undefined ||
          revision === undefined ||
          path === null ||
          item.contentHash === null
        ) {
          break;
        }
        // A file the device already has bound, named by `already-present`, keeps what it holds.
        const fresh = draft.binding(file) === null;
        const bound = madeFrom(
          item,
          boundTo(draft, state, file, path, { revision, seq }, item.contentHash, result.outcome),
        );
        // A create found absent by the startup scan binds a missing file, as before (FR-119).
        const absent = laterDelete === null && createAbsent(state, draft, file, path, item);
        // The absent create's file is gone, but the server file it binds may stand here already.
        if (absent && absentCreateFileStands(draft, file, item)) break;
        const replaced =
          laterDelete === null &&
          !absent &&
          fresh &&
          createReplacedAt({ bindings: draft.bindings(), queue: draft.queue() }, item, path);
        if (laterDelete !== null && heldByAnother(draft, file, path)) {
          draft.putBinding(withoutContent(bound));
        } else if (replaced) {
          draft.putBinding({ ...withoutContent(bound), lastAck: null });
        } else if (!absent && createHoldsPath(draft, item, path)) {
          // The create's local file held the path while it was queued, and is this file now: the
          // local write order keeps that once the queue no longer says it (`putHolder`).
          draft.putHolder(bound);
        } else {
          draft.putBinding(bound);
        }
        if (result.outcome === "already-present" && !absent) {
          // FR-074 (seeds 5413, 140): the server holds this file's delete and has it at this path with
          // the created bytes. Noted, so that the device takes those bytes for the file returned when it
          // next reads them there (`returnedOverHeldDelete`); what stands there now may be newer.
          const item = missingOf(draft.missing(), file);
          if (item !== undefined && item.holdId !== null && item.path === path) {
            draft.putPresentOverHold(file);
          }
        }
        if (absent) {
          // FR-119 (owner decision of 2026-11-22): the startup scan found this create's file
          // absent with no delete event, so the file it binds is missing. No delete is inferred.
          draft.putMissing({ fileId: file, path, holdId: null });
        }
      } else if (item.kind === "delete") {
        const file = target.kind === "file" ? target.file : null;
        const binding = file === null ? null : draft.binding(file);
        if (binding !== null && result.revision !== undefined) {
          // The binding stays as a tombstone until the cursor passes the delete (data-model 3.2),
          // and ends at once when it already has.
          putTombstone(draft, {
            ...binding,
            tombstone: true,
            needsCurrent: false,
            pending: null,
            lastAck: seq === null ? binding.lastAck : { revisionId: result.revision.revision, seq },
            heldContentSeq:
              seq === null ? binding.heldContentSeq : seqMax(binding.heldContentSeq, seq),
          });
          draft.removeMissing(binding.fileId);
          // FR-045: a file the user moved out of the synced set stays there, recorded as excluded.
          if (!item.movedOutOfSyncedSet) draft.removeExclusion(binding.fileId);
          else keepMovedOut(draft, state, binding);
        } else if (binding !== null) {
          draft.removeBinding(binding.fileId);
        }
      } else if (CONTENT_KINDS.includes(item.kind) && target.kind === "file") {
        const binding = draft.binding(target.file);
        if (binding !== null && result.revision !== undefined && item.contentHash !== null) {
          let next = boundTo(
            draft,
            state,
            target.file,
            binding.path,
            { revision: result.revision, seq },
            item.contentHash,
            result.outcome,
          );
          next = { ...next, tombstone: false };
          if (
            ackMovesFile(draft, item, result, binding) &&
            result.currentPath !== undefined &&
            result.currentPath !== binding.path &&
            next.pending === null &&
            !refusedPathStands(draft, target.file)
          ) {
            // A missing file has no local file to move: its binding and item follow (FR-119).
            next = isMissing(draft, next)
              ? (followMissing(draft, state, next, result.currentPath) ??
                missingWaitsForPath(draft, next, result.currentPath, effects))
              : followPath(
                  draft,
                  state,
                  next,
                  result.currentPath,
                  latestLocalHash(draft.queue(), key, binding) ?? next.baseHash,
                );
          }
          if (result.outcome === "matched-history") next = { ...next, needsCurrent: true };
          if (holdsNoContent(binding))
            next = { ...next, needsCurrent: true, heldContentSeq: 0n as Seq };
          // FR-119, FR-134: a missing file the user chose to download again is, once its saves are
          // sent. The server has the content acknowledged here; the device has no local file of it.
          const again = draft.state.downloadAgain?.includes(target.file) === true;
          if (again && binding.needsCurrent && isMissing(draft, next))
            next = { ...next, needsCurrent: true };
          // Owner decision Q: a file the device holds no local file of stays so (`neverHeld`)
          // when an edit queued before its bytes were replaced is acknowledged.
          if (neverHeld(binding)) next = { ...next, lastAck: null };
          // FR-143 (user-choices seed 412): a pulled delete ended the binding while this save
          // waited, and the save revived the file. A tombstone has no local file, so the device
          // holds nothing of the revived one and is told to fetch it, as it is when the cursor had
          // passed the delete and the binding was gone.
          if (
            binding.tombstone === true &&
            result.outcome === "revived" &&
            exclusionOf(draft.exclusions(), binding.fileId) === undefined
          ) {
            next = { ...next, needsCurrent: true, lastAck: null, heldContentSeq: 0n as Seq };
          }
          draft.putBinding(next);
        }
      } else if (item.kind === "move" && result.outcome === "committed") {
        // Moves change no base here: the pulled entry, which states the content its revision
        // holds, adopts the new base, so a base never names content the device lacks. `lastAck`
        // marks that entry as this device's own, so applying it can also move the items recorded
        // on the file since onto the new revision (FR-026, rebaseOnOwnMove).
        const file = result.file ?? null;
        const binding = file === null ? null : draft.binding(file);
        // FR-119 (seed 5279): a file the device holds no content of stays so (`neverHeld`), as when
        // an edit of it is acknowledged: the move's entry binds it where the server then holds it and
        // it is fetched there. Marked as held, its absent local file was taken for a missing one. A
        // queued edit or delete of it keeps the mark, which gives it the move's revision (FR-026).
        const unheld =
          binding !== null &&
          neverHeld(binding) &&
          !itemsOnKey(draft.queue(), fileKey(binding.fileId)).some(
            (other) => other.operationId !== item.operationId && other.target.kind !== "members",
          );
        if (
          binding !== null &&
          isLive(binding) &&
          !unheld &&
          result.revision !== undefined &&
          seq !== null
        ) {
          draft.putBinding({
            ...binding,
            lastAck: { revisionId: result.revision.revision, seq },
          });
        }
      } else if (item.kind === "folder-move") {
        // Folder moves change no moved member's binding here, for the same reason. A member the
        // server skipped did not move (SP-107), so it is handled as a stale move of that file.
        skippedMembers(draft, item, result, effects);
        if (result.outcome === "committed" && result.revision !== undefined && seq !== null) {
          const files = membersOf(item);
          effects.folderMoves.push({ seq, revision: result.revision.revision, files });
        }
        // FR-026: nothing names a revision of a skipped member, and the folder move's entry never
        // does. A later move of it recorded while it was a queued create keeps the base held before,
        // as behind a move answered `move-stale`. Without it that move is never sent or refused, it
        // holds back the fetch of the file, and the device never settles.
        const skipped = (result.skippedMembers ?? []).map(fileKey);
        for (const later of keepRefusedBase(draft, item, true, skipped)) draft.putItem(later);
      }
      break;
    }
    case "merged": {
      // FR-029: the device holds its own version, so the device-version revision is its base,
      // and an edit recorded since the merge input was read goes on from that revision (see
      // `ackFacts`). The merged content arrives through the current revision, and only if the
      // local file still holds the device version: otherwise rule 3 keeps the local content.
      if (target.kind === "file" && result.deviceVersionRevision !== undefined) {
        const binding = draft.binding(target.file);
        if (binding !== null && isLive(binding) && item.deviceVersionHash !== null) {
          let next: Binding = {
            ...binding,
            base: result.deviceVersionRevision,
            baseHash: item.deviceVersionHash,
            needsCurrent: true,
          };
          if (
            ackMovesFile(draft, item, result, binding) &&
            result.currentPath !== undefined &&
            result.currentPath !== binding.path &&
            next.pending === null &&
            !refusedPathStands(draft, target.file)
          ) {
            // FR-041: the acknowledgement names another current path, so the local file follows,
            // unless the file's move was refused and not yet fixed (FR-044), or the user moved or
            // deleted the file again since (FR-050): that queued operation decides on its own.
            next = followPath(
              draft,
              state,
              next,
              result.currentPath,
              latestLocalHash(draft.queue(), key, binding) ?? item.deviceVersionHash,
            );
          }
          draft.putBinding(next);
        }
      }
      break;
    }
    case "conflict-copy":
      retarget = adoptCopy(draft, state, item, result, path, seq, laterDelete, effects);
      break;
    default:
      break;
  }
  effects.recheck.push(...clearFixedRefusals(draft, item, fixedFiles(item, result)));
  leftoversBackedAt(draft, fixedFiles(item, result), seq, draft.state.cursor);
  const ack = retarget ? ackFacts(item, result) : null;
  if (ack !== null) {
    const follow = ack.from === undefined || movesDescribeLocalFile(draft, ack.file, [ack.from]);
    for (const later of resolveSuccessors(draft.queue(), item, ack, follow)) draft.putItem(later);
  }
  clearItem(draft, item);
}

/**
 * The files whose earlier refused operation an acknowledged operation fixes (FR-044): the file a
 * delete removes, or each file a move or folder move moved. A folder-move member the server
 * skipped did not move, so it fixes nothing. An acknowledged edit is not counted as a fix.
 */
function fixedFiles(item: QueueItem, result: OperationResult): FileId[] {
  const target = item.target;
  if (item.kind === "delete") return target.kind === "file" ? [target.file] : [];
  if (item.kind !== "move" && item.kind !== "folder-move") return [];
  if (target.kind !== "members") return [];
  const skipped = result.skippedMembers ?? [];
  const out: FileId[] = [];
  for (const member of target.members) {
    if (member.target.kind !== "file" || skipped.includes(member.target.file)) continue;
    out.push(member.target.file);
  }
  return out;
}

/**
 * True when the outcome names a conflict copy holding the pushed content: a `conflict-copy`, or an
 * `already-present` naming a live copy that already holds it (FR-030).
 */
function namesCopy(item: QueueItem, result: OperationResult): boolean {
  if (result.copy === undefined) return false;
  return (
    result.outcome === "conflict-copy" ||
    (result.outcome === "already-present" && item.kind !== "create")
  );
}

/**
 * The pushed content is durable as the copy file (Table O, FR-030, FR-143). The local file becomes
 * the copy and moves to the copy's path, carrying whatever the user saved since the operation's
 * content was read, and the original file is fetched at its own path and never changed here. When
 * the user has deleted the local file since, nothing moves: the copy is bound at its own path with
 * no local file, and the queued delete targets it.
 *
 * Returns whether the local file became the copy, so that the operations recorded on it since go
 * to the copy file (`ackFacts`). It does not when a pull already brought the copy file to its own
 * path: the device then holds the copy as a separate local file, and the file at F's path stays
 * F's. A save the user made there since is an edit of F, decided against F's current revision
 * (stale, then FR-035), and is never sent as an edit of a copy whose local file does not hold it.
 *
 * Decision AR: where the original is bound again as never held at a path the device did not get
 * from the server for it (the user's path in the `following` and `from` branches, the path its
 * local file had in the `laterDelete` branch), the binding is marked `localPathOnly`, so that a
 * held file standing at that path does not keep it from being fetched where the server holds it.
 */
function adoptCopy(
  draft: Draft,
  state: DeviceState,
  item: QueueItem,
  result: OperationResult,
  path: VaultPath | null,
  seq: Seq | null,
  laterDelete: QueueItem | null,
  effects: Effects,
): boolean {
  const copy = result.copy;
  if (copy === undefined) return true;
  // FR-125: the copy preserves torn bytes a resumed write found. That write now finishes, and the
  // local file is not adopted as the copy.
  if (tornCopyAcknowledged(state, draft, item, effects.recheck)) return false;
  const target = item.target;
  const original = target.kind === "file" ? draft.binding(target.file) : null;
  if (original !== null && isLive(original)) draft.putBinding({ ...original, needsCurrent: true });
  if (path === null || item.contentHash === null) return true;
  const local =
    latestLocalHash(draft.queue(), keysOf(item)[0] as FileKey, original) ?? item.contentHash;
  const pulled = draft.binding(copy.file);
  const another =
    result.outcome === "already-present" &&
    pulled !== null &&
    pulled.path !== path &&
    holdsOwnWork(draft, pulled);
  if (another && laterDelete !== null) {
    // The user deleted the item's own local file; the named copy's is another one and stays. As for
    // a create answered with another create's file (FR-143), nothing of the delete is left to send.
    clearItem(draft, laterDelete);
    const held = original === null ? null : draft.binding(original.fileId);
    if (held !== null && isLive(held) && held.pending === null) {
      draft.putBinding({ ...held, lastAck: null, heldContentSeq: 0n as Seq, localPathOnly: true });
      effects.recheck.push(...endRefusalOfCopied(draft, state, held.fileId));
    }
    return false;
  }
  if (laterDelete !== null && pulled !== null && isLive(pulled)) {
    // A pull already bound the copy file, so its binding stands; the queued delete targets it. The
    // local file the pull wrote is not the user's: in the acknowledgement-first order the copy has
    // no local file here. It is recorded as a leftover, removed once the delete commits.
    if (pulled.pending === null && pulled.leftover === undefined) {
      draft.putBinding({
        ...pulled,
        leftover: { path: pulled.path, contentHash: pulled.baseHash, after: null },
      });
    }
    return true;
  }
  const following =
    !another && pulled !== null && isLive(pulled) && pulled.path !== path && pulled.pending === null
      ? moveFollowsCopy(draft, item, copy.path)
      : null;
  if (following !== null && pulled !== null) {
    // FR-030, decision C: the user's move since follows the copy, as in the acknowledgement-first
    // order. The local file at the user's path becomes the copy, the original is bound where the
    // server holds it with no local file (it is fetched there), and the file the pull wrote at the
    // copy's path is a leftover, removed once the move commits and the journal backs it (INV-3).
    const kept = original === null ? null : draft.binding(original.fileId);
    if (kept !== null && isLive(kept) && kept.path === path) {
      const canonicalKey = state.settings.paths.canonicalKey(following);
      draft.putBinding({
        ...kept,
        path: following,
        canonicalKey,
        needsCurrent: true,
        lastAck: null,
        heldContentSeq: 0n as Seq,
        localPathOnly: true,
      });
    }
    const acked = { revision: copy.revision, seq };
    const bound = madeFrom(
      item,
      boundTo(draft, state, copy.file, path, acked, item.contentHash, result.outcome),
    );
    // The local file at the user's path is the copy from now on (`putHolder`).
    draft.putHolder({
      ...bound,
      canonicalKey: state.settings.paths.canonicalKey(path),
      tombstone: false,
      needsCurrent: false,
      leftover: pulled.leftover ?? { path: pulled.path, contentHash: pulled.baseHash, after: null },
    });
    return true;
  }
  if (pulled !== null && isLive(pulled) && pulled.path !== path) {
    // A pull already brought the copy file to its own path, so the device holds it there and
    // nothing moves onto it: that move would only remove the user's file, which no journaled
    // delete asks for (INV-3). The local file at F's path still holds the pushed content, which
    // is now acknowledged as the copy, so it is no unacknowledged edit of F and F's current
    // content may replace it (Table O, FR-052: the device holds that content).
    if (original !== null && isLive(original) && local === item.contentHash) {
      draft.putBinding({ ...original, baseHash: item.contentHash, needsCurrent: true });
    }
    return false;
  }
  // FR-030: a move the user made since follows the copy. The local file stays at the user's path,
  // and the move takes the copy as its file and the copy's revision as its base.
  const from = moveFollowsCopy(draft, item, copy.path);
  if (from !== null) {
    const kept = original === null ? null : draft.binding(original.fileId);
    if (kept !== null && isLive(kept) && kept.path === path) {
      // The original file stays where the server holds it, at the path the user moved from. Its
      // local file went with the user's move and became the copy, so the device holds no content of
      // it there (`neverHeld`, as in the pull-first order above): a file the user saves at that
      // path before the fetch is a new file, never an edit of the original (seed 848).
      const canonicalKey = state.settings.paths.canonicalKey(from);
      draft.putBinding({
        ...kept,
        path: from,
        canonicalKey,
        needsCurrent: true,
        lastAck: null,
        heldContentSeq: 0n as Seq,
        localPathOnly: true,
      });
    }
  }
  let bound = madeFrom(
    item,
    boundTo(
      draft,
      state,
      copy.file,
      path,
      { revision: copy.revision, seq },
      item.contentHash,
      result.outcome,
    ),
  );
  bound = { ...bound, tombstone: false, needsCurrent: false };
  if (laterDelete !== null) {
    // FR-143, FR-030: the user deleted the local file that became the copy, so no local file moves
    // and none is missing. The copy is bound where the server holds it (or at the path a move
    // following the copy chose), with no local file, as a file whose delete is queued is. The
    // copy's own pulled entry is then the acknowledged revision and is skipped (FR-052 rule 1), so
    // it never writes the copied content back, and the queued edit and delete act on this binding.
    const at = from === null ? copy.path : path;
    const canonicalKey = state.settings.paths.canonicalKey(at);
    draft.putBinding({ ...bound, path: at, canonicalKey });
    // The original's local bytes became the copy and the user deleted that file, so the device
    // holds no content of the original: it is told to fetch it and has not written it (data-model
    // 3.2, `neverHeld`). That durable state, not the absent file, is what a startup scan after a
    // crash reads, so the original is fetched as it is with no crash, never recorded missing.
    const held = original === null ? null : draft.binding(original.fileId);
    if (held !== null && isLive(held) && held.pending === null && held.fileId !== copy.file) {
      draft.putBinding({
        ...held,
        needsCurrent: true,
        lastAck: null,
        heldContentSeq: 0n as Seq,
        localPathOnly: true,
      });
    }
    // FR-044 (2026-11-22): the copy took the user's bytes, so a refused move of the original ends.
    if (original !== null) {
      effects.recheck.push(...endRefusalOfCopied(draft, state, original.fileId));
    }
    return true;
  }
  if (
    from === null &&
    item.kind === "create" &&
    createAbsent(state, draft, copy.file, path, item)
  ) {
    // FR-119 (owner decision of 2026-11-22): the startup scan found this create's file absent, so
    // no local file moves. The copy is bound where the server holds it, and it is missing.
    const canonicalKey = state.settings.paths.canonicalKey(copy.path);
    draft.putBinding({ ...bound, path: copy.path, canonicalKey });
    draft.putMissing({ fileId: copy.file, path: copy.path, holdId: null });
    return true;
  }
  if (
    from === null &&
    original !== null &&
    missingOf(draft.missing(), original.fileId)?.holdId === null
  ) {
    // FR-119, FR-144 (owner decision F of 2026-11-22): the local file that would become the copy
    // vanished while the device was down, so no local file moves and none is bound at F's path for
    // the copy. The copy is bound where the server holds it. The vanished local file was F's, so the
    // missing item stays F's (no delete is inferred, and F is fetched as any copied original is);
    // the copy is a server file the device does not hold, so its content is fetched there. It
    // holds no content of the copy (`heldContentSeq` 0), which an edit following it keeps.
    const canonicalKey = state.settings.paths.canonicalKey(copy.path);
    draft.putBinding({
      ...bound,
      path: copy.path,
      canonicalKey,
      needsCurrent: true,
      heldContentSeq: 0n as Seq,
    });
    return true;
  }
  if (copy.path !== path && from === null && movedAwayByOther(draft, copy.file, path)) {
    // FR-030, INV-1: the local file at `path` already became another copy, acknowledged in this
    // same result (two creates of one local file, each copied). This copy is a server file the
    // device does not hold here: it is bound where the server holds it and fetched there, never
    // left bound at the original path, where the next file written there is not its content.
    // It holds no content of the copy (`heldContentSeq` 0, no `lastAck`), so the acknowledgement of
    // an edit queued behind the create never clears `needsCurrent` (`holdsNoContent`; seeds 812,
    // 951, 383): the copy is written, not left with no local file.
    const canonicalKey = state.settings.paths.canonicalKey(copy.path);
    draft.putBinding({
      ...bound,
      path: copy.path,
      canonicalKey,
      needsCurrent: true,
      heldContentSeq: 0n as Seq,
      lastAck: null,
    });
    return true;
  }
  if (
    copy.path !== path &&
    from === null &&
    item.kind === "conflict-copy" &&
    original !== null &&
    isLive(original) &&
    neverHeld(original)
  ) {
    // FR-125, FR-030, decision AA (seed 84): the copy preserves bytes the device found at the
    // original's path, and the original has since become a file the device never held: its torn
    // write no longer waits (`tornCopyAcknowledged` found none), because the bytes left the path
    // unseen and a pulled entry then bound the file where the server holds it. No local file of
    // the original stands at `path`, so none became the copy: whatever stands there is another
    // file of the user's, and binding the copy there as held would send that file's bytes as an
    // edit of the copy. As when another copy took the local file (`movedAwayByOther`), the copy is
    // bound where the server holds it with no content, and is fetched there.
    const canonicalKey = state.settings.paths.canonicalKey(copy.path);
    draft.putBinding({
      ...bound,
      path: copy.path,
      canonicalKey,
      needsCurrent: true,
      heldContentSeq: 0n as Seq,
      lastAck: null,
    });
    return true;
  }
  if (
    copy.path !== path &&
    from !== null &&
    original !== null &&
    isLive(original) &&
    holdsNoContent(original)
  ) {
    // FR-030, INV-1 (seeds 103, 230): the original is bound at `path` but holds no content there
    // (`holdsNoContent`), so no local file of it became the copy and none stands at `path` for the
    // copy to hold. Binding the copy there with `putHolder` would name a file nothing ever writes,
    // and the move that follows it would be refused. As when another copy took the local file
    // (`movedAwayByOther`), the copy is bound where the server holds it with no content, so it is
    // fetched there; the move that follows it takes it from there. An original held at its path
    // with its local file still follows (seeds 848, 280).
    const canonicalKey = state.settings.paths.canonicalKey(copy.path);
    draft.putBinding({
      ...bound,
      path: copy.path,
      canonicalKey,
      needsCurrent: true,
      heldContentSeq: 0n as Seq,
      lastAck: null,
    });
    return true;
  }
  if (
    from !== null &&
    original !== null &&
    copy.path !== path &&
    draft.state.followedMissing?.includes(original.fileId) === true &&
    missingAt({ missing: draft.missing() }, { fileId: original.fileId }, path)
  ) {
    // FR-119 (user-choices seed 630): the original's missing item had followed the server to `path`
    // (`followedMissing`), where its file never stood on this device. The vanished local file is the
    // copy's, so the item becomes the copy's, where the server holds the copy: bound at `path`, a copy
    // whose move is refused would name a path neither the user nor the server ever put it at.
    const canonicalKey = state.settings.paths.canonicalKey(copy.path);
    draft.removeMissing(original.fileId);
    draft.putBinding({ ...bound, path: copy.path, canonicalKey });
    draft.putMissing({ fileId: copy.file, path: copy.path, holdId: null });
    draft.putFollowedMissing(copy.file);
    effects.recheck.push(...endRefusalOfCopied(draft, state, original.fileId));
    return true;
  }
  if (from !== null && original !== null)
    copyTakesVanished(draft, original.fileId, copy.file, path);
  if (
    from !== null &&
    item.kind === "create" &&
    createAbsent(state, draft, copy.file, path, item)
  ) {
    missingAtUserPath(draft, copy.file, path);
  }
  // FR-044 (2026-11-22): the local bytes become the copy, so a refused move of the original ends.
  if (original !== null) {
    effects.recheck.push(...endRefusalOfCopied(draft, state, original.fileId));
  }
  if (copy.path !== path && from === null) {
    bound = followPath(draft, state, bound, copy.path, local);
    if (original !== null) originalHoldsNothing(draft, original.fileId, copy.file, path);
  }
  // The local file at the path is the copy from now on. A copy about to move to its own path
  // takes its place there when that move is applied (`putHolder`, `finish`).
  draft.putHolder(bound);
  return true;
}

/**
 * The file an answer names as the copy is another local file of the user's here, not the copy a pull
 * wrote: the device sent work of its own on it that was acknowledged, or holds such work in the
 * queue. An `already-present` names any live copy of the original with the same content, also one
 * another local file became (FR-030). Its local file is no leftover, and neither the move nor the
 * delete recorded on the item's own file is about it (FR-026, FR-143; seed 3699, device A: the copy's
 * server file was moved to the other file's path and given that file's edits).
 */
function holdsOwnWork(draft: Draft, copy: Binding): boolean {
  return (
    isLive(copy) &&
    (copy.lastAck !== null || lastItemOn(draft.queue(), fileKey(copy.fileId)) !== null)
  );
}

/**
 * FR-030, FR-045 (seed 978): the local file at the original's path became the copy and moves to the
 * copy's path, so the device holds no content of the original there until it is fetched (data-model
 * 3.2, `neverHeld`), as when a move follows the copy (seed 848). A file the user saves at that path
 * before the fetch is a new file, never an edit of the original, and a delete of that new file is
 * never a delete of the original. Only when the original is still bound at that path with no
 * pending values of its own.
 */
function originalHoldsNothing(draft: Draft, original: FileId, copy: FileId, path: VaultPath): void {
  const kept = draft.binding(original);
  if (kept === null || !isLive(kept) || kept.fileId === copy) return;
  if (kept.path !== path || kept.pending !== null) return;
  draft.putBinding({ ...kept, needsCurrent: true, lastAck: null, heldContentSeq: 0n as Seq });
}

/**
 * FR-119, FR-030, decision C (seed 280): the queued move follows the copy, so the copy is bound at
 * the user's path and the original goes back where the user moved it from. When the user's file at
 * that path vanished while the device was down, the startup scan recorded the original missing
 * there; but that local file is the copy's, so the missing item becomes the copy's. The original,
 * rebound at its old path, is fetched there as any copied original is.
 */
function copyTakesVanished(draft: Draft, original: FileId, copy: FileId, path: VaultPath): void {
  if (!missingAt({ missing: draft.missing() }, { fileId: original }, path)) return;
  draft.removeMissing(original);
  draft.putMissing({ fileId: copy, path, holdId: null });
}

/**
 * FR-119, FR-030, decision C (seed 140): the startup scan found this create's file absent, and a
 * queued move follows its conflict copy, so the copy is bound at the user's path with no local file
 * there. It is missing at that path, as an absent create answered `committed` is. Without the item
 * the copy would hold the path as a held file, and a server file the device later writes there
 * would be read as the copy's content and sent as its edit.
 */
function missingAtUserPath(draft: Draft, copy: FileId, path: VaultPath): void {
  if (hasMissingItem(draft.missing(), copy)) return;
  draft.putMissing({ fileId: copy, path, holdId: null });
}

/** True when another file's binding is moving the local file at `path` away (`followPath`). */
function movedAwayByOther(draft: Draft, file: FileId, path: VaultPath): boolean {
  return bindingsNaming(draft.bindings(), path).some(
    (b) => b.fileId !== file && isLive(b) && b.pending !== null && b.pending.path !== path,
  );
}

/**
 * FR-030 (2026-11-22): the first move or folder move of the file recorded after `item` follows the
 * conflict copy. Its member for the file is moved from the copy's path, so `resolveSuccessors`
 * retargets it to the copy file with the copy's revision as its base (FR-026). Returns the path
 * the user moved the file from, or null when no such move is queued. A move already sent keeps its
 * frozen fields (FR-020).
 */
function moveFollowsCopy(draft: Draft, item: QueueItem, copyPath: VaultPath): VaultPath | null {
  const key = keysOf(item)[0] as FileKey;
  for (const later of itemsOnKey(draft.queue(), key)) {
    if (later.position <= item.position || later.operationId === item.operationId) continue;
    if (later.kind !== "move" && later.kind !== "folder-move") continue;
    const target = later.target;
    if (later.status !== "recorded" || target.kind !== "members") return null;
    const member = target.members.find((m) => keyOfRef(m.target) === key);
    if (member === undefined || member.derivedFromPath === null) return null;
    const from = member.derivedFromPath;
    const members = target.members.map((m) =>
      m === member ? { ...m, derivedFromPath: copyPath } : m,
    );
    draft.putItem({
      ...later,
      target: { kind: "members", members },
      ...(later.kind === "move" ? { derivedFromPath: copyPath } : {}),
    });
    return from;
  }
  return null;
}

/**
 * What an acknowledgement established for the operations recorded after it (FR-026). After a
 * merge, the local file holds the device version, which the device-version revision holds
 * (FR-029). After a conflict copy, the local file is the copy, so later operations on the original
 * go to the copy file (FR-030).
 */
function ackFacts(item: QueueItem, result: OperationResult): AckFacts | null {
  const content = CONTENT_KINDS.includes(item.kind) ? item.contentHash : null;
  const target = item.target;
  if (namesCopy(item, result) && result.copy !== undefined) {
    return {
      file: result.copy.file,
      revision: result.copy.revision,
      hash: content,
      path: result.copy.path,
      ...(target.kind === "file" ? { from: target.file } : {}),
    };
  }
  if (result.outcome === "merged") {
    const file = result.file ?? (target.kind === "file" ? target.file : undefined);
    if (file === undefined) return null;
    return {
      file,
      revision: result.deviceVersionRevision ?? null,
      hash: item.deviceVersionHash,
      path: result.currentPath ?? null,
    };
  }
  if (result.file === undefined) return null;
  return {
    file: result.file,
    revision: result.revision ?? null,
    hash: content,
    path: result.currentPath ?? null,
  };
}

/**
 * FR-041: whether an acknowledgement of content moves the local file to the current path it names.
 * Every content outcome names the file's current path, and a `committed` edit can name a path
 * another device moved the file to before this device pulled that move: FR-052 then skips that
 * move's path change, so the acknowledgement is what moves the file. A move or delete the user
 * recorded since is the user's newer choice and is decided on its own (FR-050). A `revived` file
 * follows as before, except while the next move of it the user recorded since starts at the very
 * path the acknowledgement names: that move is sent from there and settles the path (seeds 371,
 * 413, 529), and except while the user's delete of it is its newest operation: no local file of it
 * is there to move, and what stands at its old path is another file (FR-050; seeds 105 and 39).
 */
function ackMovesFile(
  draft: Draft,
  item: QueueItem,
  result: OperationResult,
  binding: Binding,
): boolean {
  if (result.outcome === "revived") {
    if (lastItemOn(draft.queue(), fileKey(binding.fileId))?.kind === "delete") return false;
    return !nextMoveStartsAt(draft, item, result, binding.fileId);
  }
  return !laterPathChange(draft, item, binding.fileId);
}

/**
 * True when the next move of `file` recorded after `item` is one the user made of the file alone,
 * was never sent, and starts at the current path `result` names. That is FR-026's own test for a
 * move taking an acknowledged revision as its base (`resolveSuccessor`), so exactly then the queued
 * move can still be carried out. When the server revived the file at another path, such as one with
 * a suffix because the old path was taken, the move keeps the base it was recorded with and can
 * only come back `move-stale`: the file follows the acknowledgement at once, and does not keep a
 * path meanwhile that the server may give to another file (seeds 348, 592).
 */
function nextMoveStartsAt(
  draft: Draft,
  item: QueueItem,
  result: OperationResult,
  file: Binding["fileId"],
): boolean {
  const key = fileKey(file);
  const next = itemsOnKey(draft.queue(), key).find(
    (later) =>
      later.position > item.position &&
      later.operationId !== item.operationId &&
      (later.kind === "move" || later.kind === "folder-move") &&
      later.status !== "blocked",
  );
  return (
    next !== undefined &&
    next.kind === "move" &&
    next.status === "recorded" &&
    result.currentPath !== undefined &&
    next.derivedFromPath === result.currentPath
  );
}

/** True when an operation recorded after `item` moves or deletes `file` again. */
function laterPathChange(draft: Draft, item: QueueItem, file: Binding["fileId"]): boolean {
  const key = fileKey(file);
  return itemsOnKey(draft.queue(), key).some(
    (later) =>
      later.position > item.position &&
      later.operationId !== item.operationId &&
      (later.kind === "move" || later.kind === "folder-move" || later.kind === "delete"),
  );
}

/**
 * Table O `move-stale` (FR-032, FR-041): the file's path changed first, or the file is deleted. The
 * operation is cleared and the device follows the server's state. When the result names the
 * file's current path, the local file moves there in the same atomic step, as an intent under
 * FR-050, unless the user has since moved or deleted the file again: that later operation is the
 * user's newer choice and is decided on its own. When the file is deleted, or a folder move skipped
 * every member, the server's current revision is fetched for each file and the pulled entries move
 * them. The user is told either way.
 */
function moveStale(
  draft: Draft,
  state: DeviceState,
  item: QueueItem,
  result: OperationResult,
  effects: Effects,
): void {
  const target = item.target;
  const members = target.kind === "members" ? target.members : [];
  const files: Binding["fileId"][] = [];
  if (item.kind === "move" && result.file !== undefined) files.push(result.file);
  else {
    for (const member of members) {
      if (member.target.kind === "file") files.push(member.target.file);
    }
  }
  const to = item.kind === "move" ? (result.currentPath ?? null) : null;
  const decided: Binding["fileId"][] = [];
  for (const file of files) {
    const binding = draft.binding(file);
    if (binding === null || !isLive(binding)) continue;
    if (!laterPathChange(draft, item, file)) decided.push(file);
    let next: Binding = { ...binding, needsCurrent: true };
    if (
      to !== null &&
      to !== binding.path &&
      next.pending === null &&
      !laterPathChange(draft, item, file)
    ) {
      next = followPath(
        draft,
        state,
        next,
        to,
        latestLocalHash(draft.queue(), fileKey(file), binding) ?? binding.baseHash,
      );
    }
    draft.putBinding(next);
  }
  // Decision AY (seed 641): the answer decides the move away of a refused file without clearing
  // the item at the path it left. A save withheld there is read again once no move of the file
  // waits for a decision.
  effects.recheck.push(...withheldAtSourceOf(draft, item, true));
  // FR-044, as decision AN rules for a delete answered `delete-stale` (storm seed 8): this move was
  // the user's last word on where the file goes, and its answer leaves the file to the server's
  // state. An earlier move of the file the server refused asks for nothing any more, yet left queued
  // it holds the fetch back for good (`canFetch`), with its blocked item at a path the file has left
  // and nothing there for the user to resolve. So the file's refusals end with this answer, and a
  // refused folder move loses only this member. Not when the user moved or deleted the file again
  // since: that operation is decided on its own.
  for (const path of clearFixedRefusals(draft, item, decided)) {
    if (!effects.recheck.includes(path)) effects.recheck.push(path);
  }
  notice(
    effects,
    "move-stale",
    item,
    to ?? localPathOf(draft, item),
    item.kind === "move" && result.currentPath === undefined ? "deleted" : null,
  );
}

/**
 * SP-107, FR-033, FR-041: a committed folder move lists the members the server did not move, each
 * because its file's path changed first. Each is handled as `moveStale` handles a single move: the
 * file is marked to take the server's current revision, whose fetch moves the local file to the
 * server's path, unless the user has since moved or deleted it again, which is decided on its own
 * (the fetch waits while any operation on the file is queued). The user is told for each.
 */
function skippedMembers(
  draft: Draft,
  item: QueueItem,
  result: OperationResult,
  effects: Effects,
): void {
  const target = item.target;
  if (target.kind !== "members") return;
  for (const file of result.skippedMembers ?? []) {
    const named = target.members.some((m) => m.target.kind === "file" && m.target.file === file);
    if (!named) continue;
    const binding = draft.binding(file);
    if (binding === null || !isLive(binding)) continue;
    draft.putBinding({ ...binding, needsCurrent: true });
    effects.notices.push({
      kind: "notify-user",
      code: "move-stale",
      detail: {
        path: binding.path,
        file,
        reason: laterPathChange(draft, item, file) ? "moved-again" : "skipped",
      },
    });
  }
}

/**
 * FR-045: the acknowledged delete of a file the user moved out of the synced set. The local file
 * stays where the user put it, recorded as excluded at that path so that it is not offered as a new
 * file, until the rules include it again (data-model LocalExclusion). A delete resent for a refused
 * folder move (FR-033) has no exclusion yet, since the folder move recorded none. A member whose
 * path the device's rules include gets none: it is recorded as a new file, as any local file at a
 * synced path the server does not hold.
 */
function keepMovedOut(draft: Draft, state: DeviceState, binding: Binding): void {
  if (exclusionOf(draft.exclusions(), binding.fileId) !== undefined) return;
  if (isSyncedPath(state, binding.path)) return;
  draft.putExclusion({ fileId: binding.fileId, path: binding.path, kind: "excluded" });
}

function finalOutcome(
  draft: Draft,
  state: DeviceState,
  item: QueueItem,
  result: OperationResult,
  epoch: PushResponse["epoch"],
  effects: Effects,
): void {
  const target = item.target;
  const path = localPathOf(draft, item);
  const file = result.file ?? (target.kind === "file" ? target.file : null);
  const binding = file === null ? null : draft.binding(file);
  switch (result.outcome) {
    case "held-local":
      if (path !== null && item.contentHash !== null) {
        draft.putHeld({ path, contentHash: item.contentHash, fileId: file, epoch });
      }
      notice(effects, "held-item", item, path, result.reason ?? null);
      break;
    case "delete-held":
      if (binding !== null && result.holdId !== undefined) {
        draft.putMissing({ fileId: binding.fileId, path: binding.path, holdId: result.holdId });
        // Decision AY: the refusal of the file's move stands until the owner decides (decision BC),
        // but it withholds no new file's save any more (`savesWithheldAt`). One saved at its path
        // before this answer is read again (seed 2228).
        for (const refused of draft.blocked()) {
          if (refused.fileId !== binding.fileId || refused.targetPath !== null) continue;
          effects.recheck.push(refused.path);
        }
      }
      break;
    case "delete-stale":
      if (binding !== null) deleteStale(draft, state, binding, result.currentPath);
      // Decision AN (2026-11-24): the user's delete of a file whose move was refused ends that
      // refusal with its answer, whatever it is. The user deleted the file's local file, so the
      // file holds no content here, whether or not another file shares its path: it is bound as
      // one to be fetched at the server's path, and nothing at the freed path is its save.
      if (binding !== null && file !== null && item.kind === "delete") {
        const ended = clearFixedRefusals(draft, item, [file]);
        // What the user saved at the path meanwhile is another file's, withheld until now.
        effects.recheck.push(...ended);
        const current = draft.binding(file);
        if (
          ended.length > 0 &&
          current !== null &&
          current.pending === null &&
          !current.tombstone
        ) {
          // The answer names the path the server holds the file at, and the file is bound there:
          // a held file that stands at the path the user had put it, with a refusal of its own,
          // does not hold this file back, and what waits for a path waits for the server's.
          const at = result.currentPath ?? current.path;
          draft.putBinding({
            ...current,
            path: at,
            canonicalKey: state.settings.paths.canonicalKey(at),
            needsCurrent: true,
            lastAck: null,
            heldContentSeq: 0n as Seq,
          });
        }
      }
      break;
    case "move-stale":
      moveStale(draft, state, item, result, effects);
      // FR-026: a stale outcome names no revision either, so a later move of the file recorded
      // while it was a queued create keeps the base held before this move. Without it that move
      // has no base, is never sent or refused, and the device never settles (seed 683).
      for (const later of keepRefusedBase(draft, item, true)) draft.putItem(later);
      break;
    default:
      break;
  }
  clearItem(draft, item);
}

/**
 * Table O `delete-stale`: the delete is cleared and the file downloaded again (SP-080). The user's
 * delete removed its local file, so until the download the device holds no content of it at its
 * path (`neverHeld`, data-model 3.2): a file the user saves there first is a new file, never an
 * edit of this one (seed 838). A binding with a pending local write, a file an open intent still
 * names, or one whose path another bound file holds (SP-367), keeps what it holds.
 *
 * Owner decision Z (2026-11-23, seed 21): when the user has already saved a new file at the path
 * and its create is queued (`createTookPath`), the bytes there are that new file's, so this file
 * holds none whatever else is bound at the path. The new file stays its own create, and this file
 * is fetched once the path is free, or waits under rule 2a.
 *
 * The path it waits for is the server's, which the answer names (seed 821): while the delete was
 * queued, entries that moved the file were deferred, so its binding still names the path the
 * user deleted it at. It is bound at the server's path, as after a refused move (decision AN), and
 * the new file at the old one does not hold it back.
 */
function deleteStale(
  draft: Draft,
  state: DeviceState,
  binding: Binding,
  currentPath: VaultPath | undefined,
): void {
  // An open intent that names the file (a group move's step, say) still owns its local file.
  const touched = draft
    .intents()
    .some(
      (intent) =>
        intent.fileId === binding.fileId ||
        (intent.steps ?? []).some((step) => step.fileId === binding.fileId),
    );
  // Another file bound at the path holds it (SP-367: a swap member moved back while its group
  // waited), so this file goes to the server's path on its fetch, not to this one. A file with a
  // missing item, or whose newest queued operation is a delete, has no local file there and holds
  // nothing (decision AQ, seed 98; seed 168). Neither does a file the device never held there, when
  // the answer says the server holds this file at another path: this file's bytes are not at the
  // path, and it is fetched at the server's (seed 1631).
  const elsewhere = currentPath !== undefined && currentPath !== binding.path;
  const sharing = bindingsNaming(draft.bindings(), binding.path).filter(
    (other) =>
      other.fileId !== binding.fileId &&
      isLive(other) &&
      !(elsewhere && neverHeld(other)) &&
      !hasMissingItem(draft.missing(), other.fileId) &&
      // The same for a file whose newest queued operation is a delete (seed 168).
      lastItemOn(draft.queue(), fileKey(other.fileId))?.kind !== "delete",
  );
  // Seed 861: a sharing file whose content is the user's own, acknowledged by the server and never
  // replaced by a pull (the content it holds is the one its `lastAck` names), holds the path
  // whether or not its create is still queued: it is the new file the user saved there after the
  // delete, so the deleted file holds nothing (decision Z). A file that holds the path by a move
  // has an acknowledgement later than the content it holds, and does not count.
  const ownedBySharing = sharing.some(
    (other) => other.lastAck !== null && other.heldContentSeq === other.lastAck.seq,
  );
  const shared = sharing.length > 0;
  // Seed 2088: so does a file the user moved onto the path, while that move is queued: the user
  // deleted this file and put the other one there. Only when the answer names the path the server
  // holds this file at, where it then waits; an answer that names none leaves it as before (SP-367).
  const movedOnto =
    currentPath !== undefined && sharing.some((other) => queuedMoveOnto(draft, other));
  // Seed 4668: so does a file the device itself wrote there from the server while the path was shared
  // (`localOrder`): it wrote it where the delete had left the path empty. The answer must name the
  // path the server holds this file at, which is another one.
  const writtenThere =
    elsewhere &&
    sharing.some(
      (other) => writtenFromServer(other) && (other.localOrder ?? 0) > (binding.localOrder ?? 0),
    );
  const kept = binding.pending !== null || binding.tombstone === true || touched;
  const othersFile = ownedBySharing || movedOnto || writtenThere || createTookPath(draft, binding);
  if (kept || (shared && !othersFile)) {
    draft.putBinding({ ...binding, needsCurrent: true });
    return;
  }
  // The device holds nothing of it, so nothing keeps it at the path it was deleted at, also when a
  // file comes to stand there before it is fetched (seed 2832).
  const at = currentPath ?? binding.path;
  draft.putBinding({
    ...binding,
    path: at,
    canonicalKey: state.settings.paths.canonicalKey(at),
    needsCurrent: true,
    lastAck: null,
    heldContentSeq: 0n as Seq,
  });
}

/** The user's own move of this file onto the path it is bound at is queued and not refused. */
function queuedMoveOnto(draft: Draft, binding: Binding): boolean {
  return itemsOnKey(draft.queue(), fileKey(binding.fileId)).some(
    (item) =>
      item.status !== "blocked" &&
      item.target.kind === "members" &&
      item.target.members.some(
        (member) =>
          member.target.kind === "file" &&
          member.target.file === binding.fileId &&
          member.toPath === binding.path,
      ),
  );
}

/**
 * Owner decision Z (2026-11-23): a create the user queued at the path of a file whose delete came
 * back `delete-stale`, still live (not blocked, and not deleted again since). The user deleted the
 * file and put a new one there, so the local file at the path is the new file's.
 */
function createTookPath(draft: Draft, binding: Binding): boolean {
  return liveCreateAt(draft.queue(), binding.path) !== null;
}

/**
 * The local files a refused operation leaves blocked, each at the path it has on this device now
 * (FR-044). A move or folder move names each member's file, so the blocked item says which file it
 * keeps; a folder move blocks every member, since no member moved on the server (FR-033).
 */
function refusedFiles(
  draft: Draft,
  item: QueueItem,
  path: VaultPath | null,
): { path: VaultPath; fileId: Binding["fileId"] | null }[] {
  const target = item.target;
  if (target.kind === "file") return path === null ? [] : [{ path, fileId: target.file }];
  if (target.kind !== "members") return path === null ? [] : [{ path, fileId: null }];
  const out: { path: VaultPath; fileId: Binding["fileId"] | null }[] = [];
  for (const member of target.members) {
    const ref = member.target;
    const at = ref.kind === "file" ? (draft.binding(ref.file)?.path ?? null) : member.toPath;
    if (at === null) continue;
    out.push({ path: at, fileId: ref.kind === "file" ? ref.file : null });
  }
  return out;
}

/**
 * Whether the local file of `file` stands where the queued moves of it put it (FR-041, FR-050).
 * When the device has since moved the local file itself, following an acknowledgement to the path
 * the server named (`ackMovesFile`), the moves recorded before no longer describe it: they keep the
 * base they were recorded with and come back stale, and the device follows the server. Given a
 * newer base they would be carried out, or refused at a path the local file has left, and the
 * file would stay bound away from both (seeds 2103, 3849).
 */
function movesDescribeLocalFile(
  draft: Draft,
  file: Binding["fileId"],
  others: readonly Binding["fileId"][] = [],
): boolean {
  const binding = draft.binding(file);
  if (binding === null) return true;
  const end = lastQueuedMoveTarget(draft.queue(), [file, ...others].map(fileKey));
  return end === null || end === binding.path;
}

/**
 * FR-026: a refused outcome names no revision, so each later operation on the refused item's files
 * that still has no base keeps the base the device held before the refused operation: the refused
 * item's base, or for a move or folder move its member's base for that file. This arises when the
 * file came from a queued create whose outcome gave the refused move a base but not the moves after
 * it (SP-037, decision C); without it such a move could never be built or sent. Only items never
 * sent change (FR-020).
 *
 * A move that goes on from the very path the refused move named may carry an older base: the
 * device's own acknowledged operations had taken the refused move onto the revision the device
 * holds, but not the move after it, whose source path no revision names (seed 4420). It takes the
 * refused move's base too. Sent with the older one, it is answered as if another device had moved
 * the file, and the user's move is lost. Only the refused move's own base is passed on, only while
 * it is the binding's or names the device's own latest acknowledged operation on the file, whose
 * revision the binding does not take as base (a move's: seed 1731), and never when the answer was
 * `move-stale`: another device did move the file.
 *
 * `only` limits it to the members a committed folder move skipped. Its other members take the
 * revision its pulled entry states (`baseUnbasedMoves`).
 */
function keepRefusedBase(
  draft: Draft,
  refused: QueueItem,
  stale = false,
  only: readonly FileKey[] | null = null,
): QueueItem[] {
  const bases = new Map<FileKey, RevisionRef>();
  const refusedTo = new Map<FileKey, VaultPath>();
  const target = refused.target;
  if (target.kind === "members") {
    for (const member of target.members) {
      if (member.base === null) continue;
      if (only !== null && !only.includes(keyOfRef(member.target))) continue;
      bases.set(keyOfRef(member.target), member.base);
      const binding = member.target.kind === "file" ? draft.binding(member.target.file) : null;
      const { base } = member;
      const own =
        binding !== null &&
        (sameRevision(base, binding.base) ||
          (base.revision === binding.lastAck?.revisionId && base.epoch === binding.base.epoch));
      if (!stale && own && movesDescribeLocalFile(draft, binding.fileId)) {
        refusedTo.set(keyOfRef(member.target), member.toPath);
      }
    }
  } else if (refused.base !== null) {
    for (const key of keysOf(refused)) bases.set(key, refused.base);
  }
  if (bases.size === 0) return [];
  const changed: QueueItem[] = [];
  for (const later of itemsOnKeys(draft.queue(), [...bases.keys()])) {
    if (later.position <= refused.position || later.status !== "recorded") continue;
    const shape = later.target;
    if (shape.kind === "members") {
      let touched = false;
      const members = shape.members.map((member) => {
        const base = bases.get(keyOfRef(member.target));
        if (base === undefined) return member;
        const onward = refusedTo.get(keyOfRef(member.target)) === member.derivedFromPath;
        if (member.base !== null && (!onward || sameRevision(member.base, base))) return member;
        touched = true;
        return { ...member, base };
      });
      if (!touched) continue;
      const single = later.kind === "move" ? (members[0] ?? null) : null;
      changed.push({
        ...later,
        target: { kind: "members", members },
        base: single !== null ? single.base : later.base,
      });
    } else if (shape.kind === "file" || shape.kind === "queued") {
      const base = bases.get(keyOfRef(shape));
      if (later.base !== null || base === undefined) continue;
      changed.push({ ...later, base });
    }
  }
  return changed;
}

/**
 * Decision AY (2026-11-28): a refused move away of a file no longer holds back a new file's save at
 * the path it left (`savesWithheldAt`). The save was withheld while the move could still be
 * decided and nothing else reads the path again, so the paths the refused move left, where the same
 * file has a blocked item, are read again. With `cleared` set the move was answered `move-stale`
 * and is cleared, not blocked: the path is read again only when no other queued move of the file
 * waits for a decision, which is when the item stops withholding (seeds 641, 133).
 */
function withheldAtSourceOf(draft: Draft, item: QueueItem, cleared = false): VaultPath[] {
  if (item.target.kind !== "members") return [];
  const at: VaultPath[] = [];
  for (const member of item.target.members) {
    const from = member.derivedFromPath;
    if (member.target.kind !== "file" || from === null || at.includes(from)) continue;
    const file = member.target.file;
    if (!blockedOf(draft.blocked(), file).some((b) => b.path === from)) continue;
    const undecided =
      cleared &&
      rowsBy(draft.queue(), QUEUE, "member", fileKey(file)).some(
        (q) =>
          q.operationId !== item.operationId &&
          q.status !== "blocked" &&
          q.target.kind === "members" &&
          q.target.members.some((m) => m.target.kind === "file" && m.target.file === file),
      );
    if (!undecided) at.push(from);
  }
  return at;
}

function notAcknowledged(
  draft: Draft,
  item: QueueItem,
  result: OperationResult,
  effects: Effects,
  state: DeviceState,
  env: DeviceEnv,
): void {
  const path = localPathOf(draft, item);
  if (
    item.kind === "folder-move" &&
    result.outcome === "path-rejected" &&
    result.reason === OUTSIDE_SYNCED_SET_REASON &&
    // FR-033, FR-044: the exception to blocking. The members whose targets are outside are resent
    // as explicit deletes and the others as a folder move. When this device finds no target outside,
    // the folder move is blocked below like any other refusal.
    resendRefusedFolderMove(draft, state, env, item) !== null
  ) {
    notice(effects, "moved-out-of-synced-set", item, path, result.reason);
    return;
  }
  if (REFUSED.includes(result.outcome)) {
    const laterDelete = item.kind === "create" ? queuedDeleteAfter(draft, item) : null;
    if (laterDelete !== null) {
      // FR-143: no server file will ever exist for this create.
      clearRefusedCreate(draft, item);
      return;
    }
    draft.putItem({ ...item, status: "blocked" });
    if (item.kind === "create") blockRefusedCreate(draft, item);
    for (const later of keepRefusedBase(draft, item)) draft.putItem(later);
    const reason = result.outcome as "path-collision" | "path-rejected" | "not-representable";
    for (const { path: at, fileId } of refusedFiles(draft, item, path)) {
      draft.putBlocked({
        path: at,
        reason,
        fileId,
        operationId: item.operationId,
        contentHash: item.contentHash,
        targetPath: null,
      });
    }
    effects.recheck.push(...withheldAtSourceOf(draft, item));
    notice(effects, "blocked-item", item, path, result.reason ?? result.outcome);
    return;
  }
  switch (result.outcome) {
    case "stale":
      // FR-035: kept for resolution, which counts this round (stale-rounds.ts).
      draft.putItem({
        ...item,
        status: "resolving",
        staleRounds: toSafeCount(item.staleRounds + 1),
      });
      break;
    case "merge-rejected":
      // Table O, FR-035: keep the device's version and push it as a conflict copy, in the place
      // of the merge. Nothing needs fetching, so the copy is queued in this commit.
      replaceWithConflictCopy(draft, item, env, null);
      break;
    case "base-unknown":
    case "operation-id-reused":
      // Table O: keep the content and run a cold-start reconcile. The item stays as it is, so the
      // reconcile's entry freezes its content as an offer from a queued operation and only then
      // moves it to `reconciling` (FR-068). Moving it here would leave it out of the frozen offers.
      effects.coldStart = true;
      if (result.outcome === "operation-id-reused") {
        notice(effects, "operation-id-reused", item, path, null);
      }
      break;
    default:
      break;
  }
}

function deferred(draft: Draft, item: QueueItem, result: OperationResult, effects: Effects): void {
  draft.putItem({ ...item, status: "deferred" });
  if (result.outcome === "content-missing") {
    for (const hash of result.missingContent ?? []) {
      effects.uploads.add(hash);
    }
  } else {
    effects.retryTimer = true;
    notice(effects, "retry-later", item, localPathOf(draft, item), result.reason ?? null);
  }
}

/**
 * Applies a matched push result. Returns the state with the commit and its follow-up effects
 * planned, or with nothing applied when the result fails a check that applies to the whole
 * response (FR-017, FR-048).
 */
export function handlePushResult(
  state: DeviceState,
  response: PushResponse,
  env: DeviceEnv,
): DeviceState {
  const store = storeOf(state);
  const sync = store.state;
  const settled: DeviceState = { ...state, awaiting: null };
  // FR-017: a success response under another epoch is not applied. The push stays outstanding.
  if (sync.epoch === null || response.epoch !== sync.epoch.epoch) {
    return ignored({ ...settled, lastError: "epoch-differs" }, "epoch-differs");
  }
  // FR-048: a seen position below the durable one in the same epoch means the history changed.
  if (
    sync.seen !== null &&
    response.seen.epoch === sync.seen.epoch &&
    response.seen.seq < sync.seen.seq
  ) {
    return followWith(settled, { kind: "cold-start", cause: "positions" });
  }
  const draft = new Draft(store);
  const seen =
    sync.seen === null ||
    (response.seen.epoch === sync.seen.epoch && response.seen.seq > sync.seen.seq) ||
    response.seen.epoch !== sync.seen.epoch
      ? response.seen
      : sync.seen;
  draft.setState({ ...sync, outstanding: null, seen });
  const sent = new Set(sync.outstanding?.operationIds ?? []);
  const effects: Effects = {
    notices: [],
    retryTimer: false,
    coldStart: false,
    uploads: new Set(state.work.uploads),
    acknowledged: false,
    protocolError: false,
    recheck: [],
    folderMoves: [],
  };
  for (const result of response.results) {
    if (!sent.has(result.operationId)) continue;
    const item = draft.item(result.operationId);
    if (item === null) continue;
    const kind = outcomeClass(result.outcome);
    if (kind === "acknowledging") {
      if (!isAcknowledgement(item, result)) {
        // SP-030: the named revision does not hold the queued content. The edit stays queued.
        effects.protocolError = true;
        notice(effects, "protocol-error", item, localPathOf(draft, item), "content-hash-differs");
        continue;
      }
      acknowledge(draft, state, item, result, effects);
    } else if (kind === "final") {
      finalOutcome(draft, state, item, result, response.epoch, effects);
    } else if (kind === "not-acknowledged") {
      notAcknowledged(draft, item, result, effects, state, env);
    } else {
      deferred(draft, item, result, effects);
    }
  }
  // Deferred items can have been left out of this push: it is capped (decision BI), or they wait
  // behind another operation (`eachSendable`). While the push could carry deferred items and none
  // of its own was deferred again for a timer, the ones left out stay due for the next push, since
  // no timer is set for them (seed 5609 at 96 actions). Those still waiting for an upload are due
  // again when it ends.
  const leftOut =
    state.work.deferredRetryDue &&
    !effects.retryTimer &&
    draft
      .queue()
      .some(
        (item) =>
          item.status === "deferred" &&
          !sent.has(item.operationId) &&
          (sent.size >= MAX_PUSH_OPERATIONS || !awaitsUpload(item, effects.uploads)),
      );
  const followUp: FollowUp = effects.coldStart
    ? { kind: "cold-start", cause: "outcome" }
    : { kind: "none" };
  const timer: PlannedDeviceEffect[] = effects.retryTimer
    ? [{ kind: "schedule-timer", purpose: "retry", delayMs: toSafeCount(RETRY_DELAY_MS) }]
    : [];
  // A change at a path a cleared item stood for was not recorded (FR-044), so it is read again
  // after the events already waiting.
  const recheck: PendingEvent[] = effects.recheck.map((path) => ({ kind: "modify", path }));
  const next = changeWork(
    {
      ...settled,
      events: [...settled.events, ...recheck],
      lastError: effects.protocolError ? "protocol-error" : state.lastError,
    },
    {
      // FR-057: a pull follows a finished push.
      pullDue: true,
      uploads: [...effects.uploads],
      deferredRetryDue: leftOut,
      waitingGroupRetryDue: state.work.waitingGroupRetryDue || effects.acknowledged,
      ...(effects.folderMoves.length === 0
        ? {}
        : { ownFolderMoves: [...(state.work.ownFolderMoves ?? []), ...effects.folderMoves] }),
    },
  );
  return runEffects(
    next,
    [...commitEffect(draft.transaction()), ...effects.notices, ...timer],
    followUp,
  );
}

/** The server asked for content of this item that is still to be uploaded. */
function awaitsUpload(item: QueueItem, uploads: ReadonlySet<ContentHash>): boolean {
  return [item.contentHash, item.deviceVersionHash].some((h) => h !== null && uploads.has(h));
}

/**
 * A queued create's local file is absent from `path`: the startup scan found it absent, or another
 * file stands there that the device holds only from the server (written, never acknowledged as
 * this device's change), which it wrote only because the path was free (seed 83). Its own write
 * there is never the create's file coming back (FR-119).
 */
function createAbsent(
  state: DeviceState,
  draft: Draft,
  file: FileId,
  path: VaultPath,
  create: QueueItem,
): boolean {
  if (createFoundAbsent(state, create)) return true;
  const store = { bindings: draft.bindings(), queue: draft.queue(), missing: draft.missing() };
  return serverFileAt(store, path, file);
}

/**
 * FR-119, FR-042: the server file an absent create's acknowledgement names is one the device holds
 * already: a pull brought it before the acknowledgement, as when the create's own result was lost
 * or the server answered `already-present`, and the device wrote it because the path was empty.
 * That one file is live, not being written, has no missing item and no queued delete, and holds its
 * path, so it is not missing, and the pulled entries say what it holds and where. Recorded missing,
 * the user's next save in it would be taken for a new file (decision AA) and sent as a create.
 * Operations queued behind the create act on the binding as a missing file's, as before: their
 * content is not in the file the pull wrote.
 */
function absentCreateFileStands(draft: Draft, file: FileId, create: QueueItem): boolean {
  const known = draft.binding(file);
  if (known === null) return false;
  const queue = draft.queue();
  if (lastItemOn(queue, createKey(create.operationId))?.operationId !== create.operationId) {
    return false;
  }
  if (itemsOnKey(queue, fileKey(file)).length > 0) return false;
  const store = {
    ...draft.base,
    queue,
    bindings: draft.bindings(),
    missing: draft.missing(),
  };
  return heldOverAbsentCreate(store, known.path)?.fileId === file;
}
