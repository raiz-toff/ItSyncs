/**
 * Applying one pull entry (machine-interface section 5.5, rules 0 to 8).
 *
 * The first matching rule wins, and each rule writes `appliedSeq` with its binding change, so
 * applying an entry twice changes nothing (FR-052). Rule 0 holds by construction: the machine
 * processes every waiting vault event, and finishes any recording, before it applies an entry.
 */
import {
  type Binding,
  type ContentHash,
  type DeviceEnv,
  type FileId,
  type PendingBinding,
  type PresentedEntry,
  type Seq,
  toSafeCount,
  type VaultIntent,
  type VaultPath,
} from "@obsidockd/protocol";
import {
  bindingOf,
  changeWork,
  commitEffect,
  endJob,
  isLive,
  nextIntentId,
  nextPosition,
  prependEvents,
  runEffects,
  startJob,
  storeOf,
} from "../core.js";
import type { PlannedDeviceEffect } from "../effects.js";
import { Draft } from "../mirror.js";
import {
  createKey,
  fileKey,
  heldLocalHash,
  itemsOnKey,
  latestLocalHash,
  rebaseOnOwnMove,
} from "../queue/base-resolution.js";
import {
  awaitsCopyAt,
  awaitsCopyOf,
  clearRefusalsOfDeletedFile,
  contentWithheldAt,
  dropMovesOfEndedFile,
  holderAt,
  isPathRefusalItem,
  isSyncedPath,
  liveCreateAt,
  subjectSeen,
} from "../queue/record.js";
import { rowsBy } from "../row-index.js";
import { RETRY_DELAY_MS } from "../settings.js";
import type { DeviceState, DownloadProgress, EntryJob, EntryRevision } from "../state.js";
import {
  BLOCKED,
  bindingsAtKey,
  blockedOf,
  exclusionOf,
  exclusionsAt,
  hasMissingItem,
  missingOf,
} from "../tables.js";
import {
  downloadEffect,
  expectedHash,
  keepMore,
  keepPartial,
  moreWanted,
  nextAttempt,
  onDownloadResponse,
  resumeDownload,
  revisionDownload,
  takeKept,
} from "./download.js";
import { heldThereAt } from "./fetch-current.js";
import { leaveWaitingGroups } from "./folder-move.js";
import { carryTornWrite, neverHeld, startIntent } from "./intents.js";
import { excludedByRules, pulledIntoExclusion } from "./leave-synced-set.js";
import { followMissing } from "./missing-path.js";
import {
  blocksPath,
  clearOccupied,
  clearOccupiedElsewhere,
  clearOccupiedOutdated,
  occupiedBy,
  recordOccupied,
} from "./occupied.js";
import { endPulledExclusion, neverHeldGivesWay, pulledExclusion } from "./released.js";
import { putTombstone } from "./tombstone.js";

function seqMax(a: Seq, b: Seq): Seq {
  return a > b ? a : b;
}

/** The revisions of an entry the device applies: the newest one per file that is not history. */
export function entryTargets(entry: PresentedEntry): EntryRevision[] {
  const out = new Map<FileId, EntryRevision>();
  for (const revision of entry.revisions) {
    if (revision.role === "device-version") continue;
    out.set(revision.file, revision);
  }
  return [...out.values()];
}

const CONTENT_OR_DELETE = ["create", "edit", "merge", "conflict-copy", "delete"];

/** Local content, or a local delete, the server has not acknowledged (rule 3). */
export function hasUnacknowledgedChange(state: DeviceState, file: FileId): boolean {
  return itemsOnKey(storeOf(state).queue, fileKey(file)).some(
    (item) => CONTENT_OR_DELETE.includes(item.kind) && item.status !== "blocked",
  );
}

/** A queued move of this file: its path is the user's until the server decides (FR-050). */
export function hasQueuedMove(state: DeviceState, file: FileId): boolean {
  return itemsOnKey(storeOf(state).queue, fileKey(file)).some(
    (item) => item.kind === "move" || item.kind === "folder-move",
  );
}

/** True when a change at `path` would be recorded, so rule 2 can record it before going on. */
export function recordable(
  state: DeviceState,
  path: VaultPath,
  file: FileId | null = null,
): boolean {
  const store = storeOf(state);
  // Decision AM: with `file` named, only an item of that file (or a refused create's) holds it back.
  // With none, what the recording itself would find there decides (`savesWithheldAt`).
  const held =
    file === null
      ? contentWithheldAt(state, path)
      : rowsBy(store.blocked, BLOCKED, "path", path).some(
          (b) => blocksPath(b, path) && (b.fileId === null || b.fileId === file),
        );
  return (
    exclusionsAt(store.exclusions, path).length === 0 &&
    !held &&
    !awaitsCopyAt(store, path) &&
    isSyncedPath(state, path)
  );
}

/** True when the file at the binding's path is this binding's file, as recording decides it. */
export function holdsThisFile(state: DeviceState, binding: Binding): boolean {
  const subject = subjectSeen(state, "holdsThisFile", binding.path);
  return subject.kind === "file" && subject.binding.fileId === binding.fileId;
}

/**
 * True when rule 2 already sent the revision being decided back for recording and the recording
 * committed no queue item. The page's `target` has already moved past the revision in progress.
 */
export function recordedNothing(state: DeviceState): boolean {
  const page = state.page;
  const tried = page?.recording;
  if (page === null || tried === undefined) return false;
  if (tried.index !== page.index || tried.target !== page.target - 1) return false;
  return nextPosition(storeOf(state)) <= tried.position;
}

/**
 * Security finding S1 and R11: a path the server names that the device must never write or move a
 * file to, whatever else is true. One the device cannot represent, or that fails the path rules (a
 * path that leaves the vault, such as `../x`), is a quarantine. One the path rules keep outside the
 * synced set (a hidden folder, a name that must stay local) is an exclusion, as the first sync
 * records it (`cold-start/reconcile.ts`). Every path from a response is asked this before it reaches
 * an intent: an entry's revision (`exclusionFor`), a download answer's current path, a folder move's
 * member target, and the path a fetch names. A correct server sends no such path.
 */
export function unsafeServerPath(
  state: DeviceState,
  path: VaultPath,
): "quarantine" | "excluded" | null {
  const { capabilities, paths } = state.settings;
  if (!capabilities.canRepresent(path) || !paths.check(path).ok) return "quarantine";
  if (!paths.inSyncedSet(path)) return "excluded";
  return null;
}

/** Rule 5: the device cannot hold this revision as a file (FR-049, FR-055). */
export function exclusionFor(
  state: DeviceState,
  rev: EntryRevision,
): "quarantine" | "excluded" | "placeholder" | null {
  const { capabilities } = state.settings;
  const unsafe = unsafeServerPath(state, rev.path);
  if (unsafe !== null) return unsafe;
  const rules = state.capabilities.rules;
  if (rules !== null && !capabilities.inSelectiveSync(rules, rev.path)) return "excluded";
  if (!capabilities.fitsOnDevice(rev.size)) return "placeholder";
  return null;
}

/**
 * True when the revision is this device's own acknowledged move. Its acknowledgement adopted no
 * base, so the entry is applied rather than skipped: it brings the new base, and the items recorded
 * on the file since the move take it (FR-026, FR-052).
 */
function isOwnMove(binding: Binding, kind: PresentedEntry["kind"], rev: EntryRevision): boolean {
  return (
    kind === "move" &&
    rev.state === "live" &&
    isLive(binding) &&
    binding.lastAck !== null &&
    binding.lastAck.revisionId === rev.revision.revision &&
    binding.base.revision !== rev.revision.revision
  );
}

/**
 * The sequence up to which a tombstone stands: its delete (data-model 3.2). A pulled delete sets
 * `appliedSeq`, and the device's own acknowledged delete sets `heldContentSeq` to the delete's
 * position. An acknowledgement of an earlier move of the file can name a later position than a
 * pulled delete, when the server committed the move on a file another device revived after that
 * delete; the revival and the move after the delete must still be applied (FR-052, seed 421).
 */
export function tombstoneSeq(binding: Binding): Seq {
  return seqMax(binding.appliedSeq, binding.heldContentSeq);
}

function pendingOf(
  state: DeviceState,
  binding: Pick<Binding, "base" | "baseHash" | "heldContentSeq">,
  appliedSeq: Seq,
  path: VaultPath,
): PendingBinding {
  return {
    base: binding.base,
    baseHash: binding.baseHash,
    heldContentSeq: binding.heldContentSeq,
    appliedSeq,
    path,
    canonicalKey: state.settings.paths.canonicalKey(path),
  };
}

function intentBase(
  draft: Draft,
  fields: Pick<
    VaultIntent,
    "action" | "fileId" | "path" | "toPath" | "contentHash" | "expectedSource" | "expectedTarget"
  >,
): VaultIntent {
  return {
    intentId: nextIntentId({ ...draft.base, intents: draft.intents() }),
    started: false,
    awaitingCopy: false,
    waiting: false,
    steps: null,
    nextStep: toSafeCount(0),
    ...fields,
  };
}

/**
 * The file's binding once a later entry for it has taken it out of any `waiting` group it was in
 * (section 5.5, FR-033). The rules then decide the entry on its own, from the binding without the
 * group's pending values. Every step that commits a decision about the entry calls it, so the group
 * never keeps a member that the entry has moved, rewritten or deleted.
 */
function leftBinding(draft: Draft, file: FileId): Binding | null {
  leaveWaitingGroups(draft, file);
  return draft.binding(file);
}

function commitOnly(state: DeviceState, draft: Draft): DeviceState {
  return runEffects(state, commitEffect(draft.transaction()));
}

function commitWith(
  state: DeviceState,
  draft: Draft,
  notices: readonly PlannedDeviceEffect[],
): DeviceState {
  return runEffects(state, [...commitEffect(draft.transaction()), ...notices]);
}

/** An entry that names a file and carries no revision: it changes no file content by itself. */
export function isNote(entry: PresentedEntry): boolean {
  return entry.kind === "conflict-note" || entry.kind === "hold-resolved";
}

/**
 * Rules 1, 1a and 1b for a `conflict-note` or `hold-resolved` entry (FR-036, FR-037, FR-119). A
 * `hold-resolved` entry, or a conflict note naming a hold, ends the device's missing item for that
 * hold and marks the file `needsCurrent`, so the file is downloaded once nothing blocks it. Any
 * other conflict note changes no file. A device holding no missing item for the hold has nothing
 * to restore, so the entry changes nothing there either.
 */
export function applyNote(state: DeviceState, entry: PresentedEntry): DeviceState {
  if (!isNote(entry) || entry.file === null) return state;
  // Rule 1b: a conflict note that names no hold only makes the conflict visible.
  if (entry.kind === "conflict-note" && entry.holdId === null) return state;
  const store = storeOf(state);
  const file = entry.file;
  const binding = bindingOf(store, file);
  // Rule 1: already applied (FR-052).
  if (binding !== null && entry.seq <= binding.appliedSeq) return state;
  const missing = missingOf(store.missing, file);
  if (missing === undefined || missing.holdId === null) return state;
  if (entry.holdId !== null && missing.holdId !== entry.holdId) return state;
  // Rule 1a.
  const draft = new Draft(store);
  draft.removeMissing(file);
  if (binding !== null && isLive(binding)) {
    const next: Binding = {
      ...binding,
      needsCurrent: true,
      appliedSeq: seqMax(binding.appliedSeq, entry.seq),
    };
    // The user's delete removed the local file, so until the download the device holds none of it
    // (`neverHeld`), as after `delete-stale`: what stands at its path meanwhile is another file
    // (decisions Z and AA; seed 2603).
    // The file was bound where the user's refused move had put it: the server holds it elsewhere,
    // so a file standing at that path keeps it waiting for nothing (decision AR; seed 3149).
    const refused = blockedOf(store.blocked, file).some(
      (b) => b.path === binding.path && isPathRefusalItem(b),
    );
    draft.putBinding(
      binding.pending === null
        ? {
            ...next,
            lastAck: null,
            heldContentSeq: 0n as Seq,
            ...(refused ? { localPathOnly: true as const } : {}),
          }
        : next,
    );
  }
  // Decision BC: the choice was to restore a delete the user made, so the local copy is gone by
  // the user's own act and the server's content is what was chosen. The file's own refusal items
  // and refused moves wanted to move a file that was deleted here: they end, so the fetch can run.
  if (entry.kind === "hold-resolved") {
    const recheck = clearRefusalsOfDeletedFile(draft, file);
    return runEffects(
      prependEvents(
        state,
        recheck.map((path) => ({ kind: "modify" as const, path })),
      ),
      commitEffect(draft.transaction()),
    );
  }
  return commitOnly(state, draft);
}

/** Begins applying one revision of an entry. A skipped entry returns the state unchanged. */
export function startEntry(
  state: DeviceState,
  entry: PresentedEntry,
  rev: EntryRevision,
): DeviceState {
  const store = storeOf(state);
  const seq = entry.seq;
  const binding = bindingOf(store, rev.file);
  // Rule 1: already applied, or this device's own acknowledged revision (FR-052).
  if (binding !== null) {
    if (seq <= binding.appliedSeq) return state;
    if (
      binding.lastAck !== null &&
      binding.lastAck.revisionId === rev.revision.revision &&
      !isOwnMove(binding, entry.kind, rev)
    ) {
      return state;
    }
    if (!isLive(binding) && seq <= tombstoneSeq(binding)) return state;
  }
  const draft = new Draft(store);
  const left = leftBinding(draft, rev.file);
  const live = left !== null && isLive(left) ? left : null;
  // Rule 1c: a missing item stays missing; a delete clears it and ends the binding (FR-119).
  const missing = missingOf(store.missing, rev.file);
  if (missing !== undefined && live !== null) {
    const revived = live.lastAck !== null && live.lastAck.seq > seq;
    if (rev.state === "deleted" && (live.heldContentSeq > seq || revived)) {
      // The device holds content newer than this delete (its own revival, FR-052), or was told of that
      // revival while it holds none (user-choices seed 1302): the delete is older than the file and
      // ends nothing. The entries after it decide the file (seed 720).
      draft.putBinding({ ...live, appliedSeq: seqMax(live.appliedSeq, seq) });
    } else if (rev.state === "deleted") {
      draft.removeMissing(rev.file);
      draft.putBinding({
        ...live,
        tombstone: true,
        pending: null,
        needsCurrent: false,
        appliedSeq: seq,
      });
      // Decision AV: the delete ends the file's refusal items and refused moves now. The tombstone
      // may stand until the cursor passes it, and a file revived meanwhile never reaches that end.
      // A file that left the synced set keeps its exclusion record and is not one.
      if (exclusionOf(draft.exclusions(), rev.file) === undefined) {
        const recheck = clearRefusalsOfDeletedFile(draft, rev.file);
        return runEffects(
          prependEvents(
            state,
            recheck.map((path) => ({ kind: "modify" as const, path })),
          ),
          commitEffect(draft.transaction()),
        );
      }
    } else {
      const kept = { ...live, needsCurrent: true, appliedSeq: seqMax(live.appliedSeq, seq) };
      const next = missingFollows(state, draft, kept, rev, seq) ?? kept;
      draft.putBinding(next);
      missingLeaves(state, draft, live, rev);
      return commitWith(state, draft, backAtOwnPath(state, draft, next, rev));
    }
    return commitOnly(state, draft);
  }
  if (live === null) {
    if (rev.state === "deleted") {
      // Owner decision I: the record of a server file the rules exclude ends with its delete.
      const ended = endPulledExclusion(draft, rev.file);
      if (binding === null) return ended ? commitOnly(state, draft) : state;
      draft.putBinding({ ...binding, appliedSeq: seqMax(binding.appliedSeq, seq) });
      return commitOnly(state, draft);
    }
    const excluded = exclusionFor(state, rev);
    if (excluded !== null) {
      draft.putExclusion(pulledExclusion(rev.file, rev.path, excluded, rev));
      return commitOnly(state, draft);
    }
  }
  const job: EntryJob = { kind: "entry", stage: "local", seq, entryKind: entry.kind, rev };
  return startJob(state, job, [{ kind: "vault-hash", path: live?.path ?? rev.path }]);
}

/**
 * The entry is decided with the local file's hash in hand. `target` is what a move's target path
 * holds, or `undefined` while that path has not been compared yet (rule 2a).
 */
function onLocal(
  state: DeviceState,
  job: Extract<EntryJob, { stage: "local" | "target" }>,
  local: ContentHash | null,
  target?: ContentHash | null,
): DeviceState {
  const store = storeOf(state);
  const { rev, seq } = job;
  const done = endJob(state);
  const draft = new Draft(store);
  const found = leftBinding(draft, rev.file);
  const binding = found !== null && isLive(found) ? found : null;
  if (binding === null || neverHeld(binding)) {
    return onLocalNew(done, job, local, binding, draft);
  }
  if (isOwnMove(binding, job.entryKind, rev)) {
    // FR-026: the items recorded on the file since its own move go on from the move's revision
    // when that is provably what they were made from. They commit with the rule that applies.
    for (const item of rebaseOnOwnMove(store.queue, binding, rev)) draft.putItem(item);
  }
  const latest = heldLocalHash(store.queue, fileKey(binding.fileId), binding);
  const awaiting = awaitsCopyAt(store, binding.path);
  const unacked = hasUnacknowledgedChange(state, binding.fileId);
  const pinned = hasQueuedMove(state, binding.fileId);
  if (local === null && !unacked) {
    // A bound file disappeared with no delete event: a missing item, never a delete (FR-119).
    if (rev.state === "deleted") {
      draft.putBinding({
        ...binding,
        tombstone: true,
        pending: null,
        needsCurrent: false,
        appliedSeq: seq,
      });
    } else {
      draft.putMissing({ fileId: binding.fileId, path: binding.path, holdId: null });
      draft.putBinding({
        ...binding,
        needsCurrent: true,
        appliedSeq: seqMax(binding.appliedSeq, seq),
      });
      missingLeaves(state, draft, binding, rev);
      return commitWith(done, draft, backAtOwnPath(state, draft, binding, rev));
    }
    return commitOnly(done, draft);
  }
  if (local === null && !awaiting && binding.pending === null && !hasQueuedDelete(state, binding)) {
    return missingWithQueuedChange(done, draft, binding, rev, seq);
  }
  // Rule 2: differing local content is recorded first, then the entry is decided again (FR-050).
  // Only content of this file counts: a new file the user put at the path after deleting this one
  // belongs to its own create. A retry that recorded nothing goes on to rule 3, so an entry never
  // asks for the same recording twice.
  if (
    local !== null &&
    local !== latest &&
    !awaiting &&
    recordable(state, binding.path, binding.fileId) &&
    holdsThisFile(state, binding) &&
    !recordedNothing(state)
  ) {
    const page = done.page;
    const again: DeviceState =
      page === null
        ? done
        : {
            ...done,
            page: {
              ...page,
              target: page.target - 1,
              recording: {
                index: page.index,
                target: page.target - 1,
                position: nextPosition(store),
              },
            },
          };
    return prependEvents(again, [{ kind: "modify", path: binding.path }]);
  }
  const keep = unacked || awaiting || local !== binding.baseHash;
  const ackLater = binding.lastAck !== null && binding.lastAck.seq > seq;
  // The entry is older than what the device holds (FR-052). By content that is `seq <
  // heldContentSeq`. An entry at exactly `heldContentSeq` carries the content held, but when the
  // device's own later acknowledgement placed the file, it is older by path too: the file is where
  // that acknowledgement put it, so this entry moves it nowhere, into an exclusion or otherwise.
  const older = seq < binding.heldContentSeq || (seq === binding.heldContentSeq && ackLater);
  // Decision H: a move into a folder the rules exclude moves the file, which then leaves the set.
  const leaving = rev.state === "live" && intoExclusion(state, binding, rev);
  // Whether the rules below move the file: rule 3 carries kept content, rule 4 moves unless a later
  // acknowledgement placed the file (`older`), and rules 6b to 8 move it unless rule 5 records it
  // instead.
  // Kept content waits at its path for a move into an excluded folder until it is acknowledged.
  // S1: nothing moves to a path the device must not hold, kept content included.
  const moves =
    rev.state === "live" &&
    rev.path !== binding.path &&
    !pinned &&
    unsafeServerPath(state, rev.path) === null &&
    (keep
      ? local !== null && !leaving && !keptUnderRule(state, binding, local, awaiting)
      : older
        ? !ackLater
        : leaving || exclusionFor(state, rev) === null);
  // Rule 2a: a move's target path is compared too, before the file moves (FR-050, SP-114). Another
  // spelling of the file's own canonical key names the file itself, so it is not compared.
  if (moves && state.settings.paths.canonicalKey(rev.path) !== binding.canonicalKey) {
    if (target === undefined) {
      const next: EntryJob = { ...job, stage: "target", local };
      return startJob(done, next, [{ kind: "vault-hash", path: rev.path }]);
    }
    if (target !== null) {
      endLostAt(state, draft, rev, seq);
      // A local file that is not this file occupies the target. It is recorded under rule 2, and
      // this file stays at its old path, marked needsCurrent, until the path is free. The file
      // gets a blocked item at that path naming the occupied target (FR-049, owner decision of
      // 2026-11-22).
      draft.putBinding({
        ...binding,
        needsCurrent: true,
        appliedSeq: seqMax(binding.appliedSeq, seq),
      });
      const notice = recordOccupied(draft, binding, rev.path);
      const recorded = runEffects(done, [...commitEffect(draft.transaction()), ...notice]);
      return recordable(state, rev.path)
        ? prependEvents(recorded, [{ kind: "create", path: rev.path }])
        : recorded;
    }
  }
  // Decision M (seed 5759): the local bytes are a save the user made under a rule of this device, so
  // they are never recorded and nothing is queued. The server's delete ends the file here too. The
  // local file stays, as the user's own file under the rule: kept bound, it would name a file the
  // server does not have for as long as the rule stands.
  if (
    rev.state === "deleted" &&
    local !== null &&
    local !== binding.baseHash &&
    !awaiting &&
    !older &&
    binding.pending === null &&
    itemsOnKey(store.queue, fileKey(binding.fileId)).length === 0 &&
    excludedByRules(state, binding.path)
  ) {
    endPulledExclusion(draft, rev.file);
    draft.putBinding({ ...binding, tombstone: true, needsCurrent: false, appliedSeq: seq });
    return commitOnly(done, draft);
  }
  // Rule 3: keep unacknowledged local content, carry it along a move, mark needsCurrent.
  if (keep) {
    // Owner ruling of 2026-12-01 (user-choices seed 33): what the user saved under the rules stays there.
    if (
      rev.state === "live" &&
      rev.path !== binding.path &&
      binding.pending === null &&
      holdsThisFile(state, binding) &&
      exclusionFor(state, rev) === null &&
      keptUnderRule(state, binding, local, awaiting) &&
      itemsOnKey(store.queue, fileKey(binding.fileId)).length === 0
    ) {
      draft.putBinding(leftBehind(state, binding, rev.path, seqMax(binding.appliedSeq, seq)));
      return commitOnly(done, draft);
    }
    const kept: Binding = {
      ...binding,
      needsCurrent: true,
      appliedSeq: seqMax(binding.appliedSeq, seq),
    };
    // A torn write waiting for its copy goes along with its bytes (data-model 3.6, FR-125).
    const carried =
      moves && local !== null && awaiting
        ? carryTornWrite(done, draft, kept, rev.path, local)
        : null;
    if (carried !== null) return carried;
    // Only this file's own bytes move: a new file the user put at the path after deleting this one
    // belongs to its own create and stays where the user put it (seed 82).
    if (moves && local !== null && !awaiting && holdsThisFile(state, binding)) {
      return moveFile(done, draft, kept, rev.path, local, pendingOf(state, kept, seq, rev.path));
    }
    draft.putBinding(kept);
    // Seeds 3639, 5060 and 5810: the server holds a deleted file at no path, so a rule 2a item naming
    // one an earlier entry gave it ends. Left in place it holds back the fetch that ends the binding.
    if (rev.state === "deleted") clearOccupiedOutdated(draft, rev.file, null);
    // Decision AV: a pulled delete ends the file's refusal items and refused moves even when kept
    // content keeps the binding, or a save they withheld is never recorded.
    if (rev.state === "deleted" && exclusionOf(draft.exclusions(), rev.file) === undefined) {
      const recheck = clearRefusalsOfDeletedFile(draft, rev.file);
      return runEffects(
        prependEvents(
          done,
          recheck.map((path) => ({ kind: "modify" as const, path })),
        ),
        commitEffect(draft.transaction()),
      );
    }
    const notice = backAtOwnPath(state, draft, binding, rev);
    return notice.length === 0
      ? commitOnly(done, draft)
      : runEffects(done, [...commitEffect(draft.transaction()), ...notice]);
  }
  // From here the local file holds exactly the binding's base content.
  // Rule 4: an entry older than the content held changes no content (FR-052).
  if (older) {
    if (moves) {
      return moveFile(
        done,
        draft,
        binding,
        rev.path,
        binding.baseHash,
        pendingOf(state, binding, seq, rev.path),
      );
    }
    draft.putBinding({ ...binding, appliedSeq: seqMax(binding.appliedSeq, seq) });
    return commitOnly(done, draft);
  }
  // Rule 5, decision H: a move into a folder the rules exclude moves the held bytes there, and the
  // commit that finishes the move ends the file's syncing (`leaveSyncedSet`). Nothing is fetched.
  // A revision whose content is the held content is adopted, so the marker names it (decision I).
  if (moves && leaving) {
    const held =
      rev.hash === binding.baseHash
        ? { ...binding, base: rev.revision, heldContentSeq: seqMax(binding.heldContentSeq, seq) }
        : binding;
    return moveFile(
      done,
      draft,
      binding,
      rev.path,
      binding.baseHash,
      pendingOf(state, held, seq, rev.path),
    );
  }
  // Rule 5: quarantine, exclusion or placeholder. The local file stays (FR-049).
  if (rev.state === "live") {
    const excluded = exclusionFor(state, rev);
    if (excluded !== null) {
      draft.putExclusion({ fileId: binding.fileId, path: rev.path, kind: excluded });
      draft.putBinding({ ...binding, appliedSeq: seqMax(binding.appliedSeq, seq) });
      // Seed 5380: the file waits for no path an earlier entry gave it. Left in place, such an item
      // would hold the file's fetch back once the rules include it again.
      clearOccupiedOutdated(draft, binding.fileId, rev.path);
      return commitOnly(done, draft);
    }
  }
  // FR-045, owner ruling of 2026-12-01: the server deleted a file this device holds at a path its
  // rules exclude now. The untouched local copy stays where it stands, as a kept copy (`KeptCopy`):
  // the device removes nothing in a folder the user told it to leave alone, and the copy is not sent
  // as a new file when the rules include the folder again. The file ends here as under decision M
  // above. A file with anything queued or pending is decided as before.
  if (
    rev.state === "deleted" &&
    local === binding.baseHash &&
    binding.pending === null &&
    itemsOnKey(store.queue, fileKey(binding.fileId)).length === 0 &&
    excludedByRules(state, binding.path)
  ) {
    const { fileId: file, path, baseHash: contentHash } = binding;
    draft.removeExclusion(file);
    draft.putKeptCopy({ file, path, contentHash, told: false });
    draft.putBinding({ ...binding, tombstone: true, needsCurrent: false, appliedSeq: seq });
    return commitOnly(done, draft);
  }
  // Rule 6a: a delete becomes a `remove` intent that checks the base content.
  if (rev.state === "deleted") {
    const intent = intentBase(draft, {
      action: "remove",
      fileId: binding.fileId,
      path: binding.path,
      toPath: null,
      contentHash: null,
      expectedSource: binding.baseHash,
      expectedTarget: "absent",
    });
    draft.putIntent(intent);
    draft.putBinding({ ...binding, pending: pendingOf(state, binding, seq, binding.path) });
    return startIntent(done, draft, intent.intentId, "page");
  }
  // Rule 6b: the content is already held, so only the path can change. Nothing is downloaded.
  if (rev.hash === binding.baseHash) {
    const adopted = {
      base: rev.revision,
      baseHash: rev.hash,
      heldContentSeq: seqMax(binding.heldContentSeq, seq),
    };
    if (rev.path === binding.path || pinned) {
      draft.putBinding({ ...binding, ...adopted, appliedSeq: seqMax(binding.appliedSeq, seq) });
      draft.removeExclusion(binding.fileId);
      // Rule 2a: the server holds the file where the device does, so it waits for no other path
      // (seed 821: a move onto a kept file, then a restore to the file's own path).
      const notice = backAtOwnPath(state, draft, binding, rev);
      return notice.length === 0
        ? commitOnly(done, draft)
        : runEffects(done, [...commitEffect(draft.transaction()), ...notice]);
    }
    // The held content is this fitting revision, so any stand-in recorded for the file ends.
    draft.removeExclusion(binding.fileId);
    return moveFile(
      done,
      draft,
      binding,
      rev.path,
      binding.baseHash,
      pendingOf(state, adopted, seq, rev.path),
    );
  }
  // Rule 7: the content is needed.
  return startDownload(done, job, local, revisionDownload(rev.file, rev.revision, rev.hash));
}

/**
 * Rule 2a (FR-049): a live revision gives the file a server path, and the file stays where it is
 * (rule 3 keeping its content, or a queued move pinning its path). The file's own rule 2a item
 * names the path an earlier entry wanted, so it is out of date once this entry names another.
 * At the very path the device holds the file at, the item ends, as it does when the content is
 * already held (rule 6b, seed 821; seed 173: the file had an unacknowledged edit when a restore put
 * it back). At another path, the item is aimed at the new one when a file the device keeps stands
 * there, and ends when it is free, so the file is fetched there (seeds 371, 613, 112, 322: left
 * naming the old path, it held the fetch back for as long as that path stayed taken). An item
 * that belongs to a queued operation is left alone (decision AG). Returns the notice for a new item.
 */
function backAtOwnPath(
  state: DeviceState,
  draft: Draft,
  binding: Binding,
  rev: EntryRevision,
): PlannedDeviceEffect[] {
  if (rev.state !== "live") return [];
  const stale = draft
    .blocked()
    .filter(
      (b) =>
        b.fileId === binding.fileId &&
        b.operationId === null &&
        b.targetPath !== null &&
        b.targetPath !== rev.path,
    );
  if (stale.length === 0) return [];
  if (rev.path === binding.path) {
    clearOccupied(draft, binding.fileId);
    return [];
  }
  const taken =
    state.settings.paths.canonicalKey(rev.path) !== binding.canonicalKey &&
    occupiedBy(storeOf(state), state.settings.paths, binding.fileId, rev.path);
  for (const item of stale) draft.removeBlocked(item);
  return taken ? recordOccupied(draft, binding, rev.path) : [];
}

/**
 * Decision M (seed 776): the bytes at the file's path are work the user did under a rule of this
 * device, never recorded: they are no content queued for the file, though an earlier save of it may
 * still be (user-choices seed 739), and the entry moves the file inside what the rules
 * exclude. The device moves nothing there: it does not know the bytes for this file's, and unchanged
 * content stays where it is as well (rule 5). A path the device syncs, at either end, is decided by
 * the other rules, as is content that is queued.
 */
export function workUnderRule(
  state: DeviceState,
  binding: Binding,
  to: VaultPath,
  local: ContentHash | null,
  awaiting: boolean,
): boolean {
  return keptUnderRule(state, binding, local, awaiting) && excludedByRules(state, to);
}

/**
 * The bytes at the file's path are the user's work under a rule of this device, as above. No pulled move
 * carries them out of the folder the user excluded (owner ruling of 2026-12-01; user-choices seed 33).
 */
export function keptUnderRule(
  state: DeviceState,
  binding: Binding,
  local: ContentHash | null,
  awaiting: boolean,
): boolean {
  return (
    local !== null &&
    local !== binding.baseHash &&
    !awaiting &&
    local !== latestLocalHash(storeOf(state).queue, fileKey(binding.fileId), binding) &&
    excludedByRules(state, binding.path)
  );
}

/**
 * The server's file goes on to `to`, where the device fetches it as one it never held. What the user saved
 * under the rule stays, as the user's own file there (decisions H and M).
 */
export function leftBehind(
  state: DeviceState,
  binding: Binding,
  to: VaultPath,
  appliedSeq: Seq,
): Binding {
  return {
    ...binding,
    path: to,
    canonicalKey: state.settings.paths.canonicalKey(to),
    heldContentSeq: 0n as Seq,
    lastAck: null,
    needsCurrent: true,
    pending: null,
    appliedSeq,
  };
}

/**
 * Decision H (2026-11-22): the entry gives a file the device holds at a synced path a path its
 * selective-sync rules exclude. Only `excluded` counts: a quarantine or placeholder keeps rule 5.
 */
function intoExclusion(state: DeviceState, binding: Binding, rev: EntryRevision): boolean {
  return (
    exclusionFor(state, rev) === "excluded" && pulledIntoExclusion(state, binding.path, rev.path)
  );
}

/**
 * Rule 1c with decision H (2026-11-22): a missing file moved into a folder the rules exclude is not
 * moved, since there is nothing to move. Its binding and missing item stay at the old path (FR-119:
 * the item stands until the file returns), and an exclusion at the new path records why the device
 * does not fetch it there (`canFetch`). If the file returns, it is moved and leaves the synced set
 * then. A later entry giving the file a path the device syncs again ends that exclusion.
 */
function missingLeaves(
  state: DeviceState,
  draft: Draft,
  binding: Binding,
  rev: EntryRevision,
): void {
  if (rev.state !== "live") return;
  if (intoExclusion(state, binding, rev)) {
    draft.putExclusion(pulledExclusion(binding.fileId, rev.path, "excluded", rev));
  } else if (draft.exclusions().some((e) => e.fileId === binding.fileId && e.kind === "excluded")) {
    if (exclusionFor(state, rev) === null) draft.removeExclusion(binding.fileId);
  }
}

/** A queued delete of this file: its local file is absent because the user deleted it. */
function hasQueuedDelete(state: DeviceState, binding: Binding): boolean {
  return itemsOnKey(storeOf(state).queue, fileKey(binding.fileId)).some(
    (item) => item.kind === "delete",
  );
}

/**
 * Rule 1c's path change for a missing file (FR-119, FR-052): a live revision at another path moves
 * the binding and its missing item there, unless the user moved the file again since (FR-050), an
 * acknowledgement naming a later revision placed it, or the device cannot hold the file there.
 * Null when the binding stays.
 */
function missingFollows(
  state: DeviceState,
  draft: Draft,
  binding: Binding,
  rev: EntryRevision,
  seq: Seq,
): Binding | null {
  if (rev.state !== "live" || rev.path === binding.path) return null;
  if (hasQueuedMove(state, binding.fileId)) return null;
  if (binding.lastAck !== null && binding.lastAck.seq > seq) return null;
  if (exclusionFor(state, rev) !== null) return null;
  return followMissing(draft, state, binding, rev.path);
}

/**
 * A bound file that disappeared with no delete event while a change of it is queued (FR-119,
 * owner decision F of 2026-11-22). It is missing like any other: a missing item is recorded, and a
 * live revision at another path moves the binding and the item there, so no other file the server
 * places at the old path is ever taken for this one. The queued change is not cleared (FR-042): its
 * staged bytes are still sent, as for a queued create whose file vanished while the device was
 * down, and its acknowledgement keeps the item.
 */
function missingWithQueuedChange(
  state: DeviceState,
  draft: Draft,
  binding: Binding,
  rev: EntryRevision,
  seq: Seq,
): DeviceState {
  draft.putMissing({ fileId: binding.fileId, path: binding.path, holdId: null });
  const kept: Binding = {
    ...binding,
    needsCurrent: true,
    appliedSeq: seqMax(binding.appliedSeq, seq),
  };
  const next = missingFollows(state, draft, kept, rev, seq) ?? kept;
  draft.putBinding(next);
  return commitWith(state, draft, backAtOwnPath(state, draft, next, rev));
}

/**
 * FR-071, FR-085 (seed 5657): a server put back to an older state with no restore evidence keeps its
 * epoch, so a file it committed for this device and then lost is named by no entry, and the device
 * keeps it bound. The journal shows it when an entry gives its path to another file: the server holds
 * no two live files at one path, and an entry that had moved or deleted the first one would have been
 * applied already. So the device's own file there ends as one the server no longer has, and what stands
 * at the path is decided as the user's own file, or is the entry's when its content is.
 *
 * Only a file the device put there by its own acknowledged change, which no entry has changed since and
 * nothing local has either (no queued operation, pending write, blocked, missing or excluded item), at a
 * path the server last gave it before this entry. Another revision of the same entry that names the file
 * says where it went.
 */
function endLostAt(state: DeviceState, draft: Draft, rev: EntryRevision, seq: Seq): void {
  const page = state.page;
  const named = new Set(page?.page.entries[page.index]?.revisions.map((r) => r.file) ?? []);
  endLostFiles(state, draft, rev, seq, named);
}

/** `endLostAt` for an entry that names the files `named` and gives `rev.path` to `rev.file`. */
export function endLostFiles(
  state: DeviceState,
  draft: Draft,
  rev: { readonly file: FileId; readonly path: VaultPath },
  seq: Seq,
  named: ReadonlySet<FileId>,
): void {
  const key = state.settings.paths.canonicalKey(rev.path);
  for (const lost of bindingsAtKey(draft.bindings(), key)) {
    if (lost.fileId === rev.file || !isLive(lost)) continue;
    if (lost.needsCurrent || lost.pending !== null || named.has(lost.fileId)) continue;
    if (lost.lastAck === null || lost.lastAck.revisionId !== lost.base.revision) continue;
    if (lost.lastAck.seq >= seq || lost.appliedSeq >= seq || lost.heldContentSeq >= seq) continue;
    if (itemsOnKey(draft.queue(), fileKey(lost.fileId)).length > 0) continue;
    if (blockedOf(draft.blocked(), lost.fileId).length > 0) continue;
    if (hasMissingItem(draft.missing(), lost.fileId)) continue;
    if (exclusionOf(draft.exclusions(), lost.fileId) !== undefined) continue;
    putTombstone(draft, { ...lost, tombstone: true, needsCurrent: false });
  }
}

/** A file this device does not hold yet. */
function onLocalNew(
  state: DeviceState,
  job: Extract<EntryJob, { stage: "local" | "target" }>,
  local: ContentHash | null,
  binding: Binding | null,
  draft: Draft,
): DeviceState {
  const { rev, seq } = job;
  if (rev.state === "deleted") {
    if (binding !== null && tornWriteWaits(state, binding)) {
      // FR-125: the torn bytes at the path wait for their conflict copy. Ending the binding here
      // would leave the write waiting for ever, so the delete waits behind it as any later entry
      // does, and is fetched once the write has finished (`finish`).
      // Nothing else records that the server's file is gone, and the write that waits may end
      // without being applied (`onTornStaged`): the delete's sequence is kept on the binding.
      draft.putBinding({
        ...binding,
        appliedSeq: seqMax(binding.appliedSeq, seq),
        deleteSeenAt: seq,
      });
      return commitOnly(state, draft);
    }
    if (binding !== null) {
      draft.putBinding({
        ...binding,
        tombstone: true,
        pending: null,
        needsCurrent: false,
        appliedSeq: seq,
      });
      return commitOnly(state, draft);
    }
    return state;
  }
  const excluded = exclusionFor(state, rev);
  if (excluded !== null && binding !== null && tornWriteWaits(state, binding)) {
    // FR-125 (user-choices seed 369): the rules came to exclude the path while the file's first write
    // waits for its conflict copy. The entry waits behind the write, as any other does: its copy's
    // acknowledgement ends it under the rules. Without the binding nothing would ever end it.
    const { deleteSeenAt: _seen, ...rest } = binding;
    draft.putBinding({ ...rest, appliedSeq: seqMax(binding.appliedSeq, seq) });
    return commitOnly(state, draft);
  }
  if (excluded !== null) {
    // A never-held file's binding gives way to the exclusion: the device holds nothing of it.
    if (binding !== null) neverHeldGivesWay(draft, binding, seq);
    draft.putExclusion(pulledExclusion(rev.file, rev.path, excluded, rev));
    return commitOnly(state, draft);
  }
  // A never-held file bound elsewhere was compared at its old path, where it has no local file: the
  // bytes there are no file of this entry's path.
  const atPath = binding === null || binding.path === rev.path;
  if (atPath) endLostAt(state, draft, rev, seq);
  if (
    atPath &&
    local === rev.hash &&
    !unsentCreateHolds(state, rev.path, local) &&
    !otherHeldThereSince(state, rev, seq)
  ) {
    // The path already holds exactly this content, as after a crash before the binding commit.
    // The device binds the local file it has just read there to this file (`putHolder`).
    draft.putHolder({
      fileId: rev.file,
      path: rev.path,
      canonicalKey: state.settings.paths.canonicalKey(rev.path),
      base: rev.revision,
      baseHash: rev.hash,
      heldContentSeq: seq,
      lastAck: binding?.lastAck ?? null,
      appliedSeq: seq,
      needsCurrent: false,
      pending: null,
    });
    draft.removeExclusion(rev.file);
    return commitOnly(state, draft);
  }
  if (local !== null && binding !== null && tornWriteWaits(state, binding)) {
    // FR-125: the content at the path is the torn bytes of this file's own write, kept by a queued
    // conflict copy. The write and its pending values stand, and the entry waits behind them.
    // A later entry of the file after a delete seen ends that mark (it stands only at `appliedSeq`).
    const { deleteSeenAt: _seen, ...rest } = binding;
    draft.putBinding({ ...rest, appliedSeq: seqMax(binding.appliedSeq, seq) });
    return commitOnly(state, draft);
  }
  if (local !== null) {
    // Rule 2a: a local file not bound to this file occupies the path. It is recorded, and the
    // server's file waits, marked needsCurrent, until the path is free (FR-050, SP-114).
    if (binding === null) dropMovesOfEndedFile(draft, rev.file);
    draft.putBinding(unheld(state, rev, seq));
    // The file is bound where the server holds it, so an item it kept at an older path ends.
    clearOccupiedElsewhere(draft, rev.file, rev.path);
    clearOccupiedOutdated(draft, rev.file, rev.path);
    const recorded = commitOnly(triedElsewhere(state, binding, rev), draft);
    return prependEvents(recorded, [{ kind: "create", path: rev.path }]);
  }
  if (queuedContentWaits(state, rev.file)) {
    // FR-125 (seed 84): the torn bytes this file's write waited over have left the path with no
    // event, as when the user moved them away while the device was down. Nothing is left there to
    // preserve or to finish over, and the binding takes this entry's values, so the wait ends in
    // the same commit: left in place it would wait for ever at a path the file no longer names,
    // and nothing at that path would be recorded again. The queued copy is still sent (FR-042).
    if (binding !== null) endTornWait(state, draft, binding);
    draft.putBinding(unheld(state, rev, seq));
    // Seed 5531: as above, the item it kept at an older path, or naming one, ends with that binding.
    clearOccupiedElsewhere(draft, rev.file, rev.path);
    clearOccupiedOutdated(draft, rev.file, rev.path);
    return commitOnly(triedElsewhere(state, binding, rev), draft);
  }
  return startDownload(state, job, null, revisionDownload(rev.file, rev.revision, rev.hash));
}

/**
 * FR-049 (seed 5075): a fetch of a never-held file that found its path taken is not tried again before
 * the next pull (`fetchFailed`). The entry binds the file at another path, so what stopped the fetch
 * is no longer in its way, and the fetch may run.
 */
function triedElsewhere(
  state: DeviceState,
  binding: Binding | null,
  rev: EntryRevision,
): DeviceState {
  if (binding === null || binding.path === rev.path) return state;
  if (!state.work.fetchFailed.includes(rev.file)) return state;
  return changeWork(state, {
    fetchFailed: state.work.fetchFailed.filter((file) => file !== rev.file),
  });
}

/**
 * Rule 2a (seed 2349): the bytes at `path` are the content of a create the user queued there and the
 * device has not sent, so the entry is another file's, whatever its bytes. The create keeps the path
 * and is sent as it is (FR-125, seed 980), and the server's file waits, as a fetch leaves it. Bound
 * to the server's file, the local file would take that file's later content and leave the create
 * with no local file, so its conflict copy would be missing here for good. A create already sent may
 * be what the entry itself committed, so it does not count.
 */
function unsentCreateHolds(state: DeviceState, path: VaultPath, local: ContentHash): boolean {
  const { queue } = storeOf(state);
  const create = liveCreateAt(queue, path);
  return (
    create !== null &&
    create.status === "recorded" &&
    create.foundAbsent !== true &&
    latestLocalHash(queue, createKey(create.operationId), null) === local
  );
}

/**
 * Rule 2a (seed 4663): the bytes at the path are those of another file the device holds there, and the
 * device knows the server held that file at the path later than this entry (its own later entry, or
 * its own change the server acknowledged). So this file left the path since, and equal bytes do not
 * make that local file this one's: bound to it, this file's older entries would be written over it
 * and this file's delete would remove it. This file waits instead, and its later entries decide it.
 * Only while the holder's local file is the server's: no change of it queued, no refusal, no missing
 * item, no open step.
 */
function otherHeldThereSince(state: DeviceState, rev: EntryRevision, seq: Seq): boolean {
  const store = storeOf(state);
  const holder = holderAt(store, rev.path);
  if (holder === null || holder.fileId === rev.file || neverHeld(holder)) return false;
  return (
    holder.baseHash === rev.hash &&
    heldThereAt(holder) > seq &&
    holder.pending === null &&
    itemsOnKey(store.queue, fileKey(holder.fileId)).length === 0 &&
    blockedOf(store.blocked, holder.fileId).length === 0 &&
    !hasMissingItem(store.missing, holder.fileId)
  );
}

/** Removes the `awaitingCopy` write of this binding, if one waits at its path. */
function endTornWait(state: DeviceState, draft: Draft, binding: Binding): void {
  if (!tornWriteWaits(state, binding)) return;
  for (const intent of draft.intents()) {
    if (awaitsCopyOf(intent, binding)) draft.removeIntent(intent.intentId);
  }
}

/**
 * True when a content operation of this file is still queued and not refused, while the device
 * holds no local file of it: its file went missing with the change queued (FR-119, FR-042), and a
 * pulled delete then ended its binding. The queued bytes are staged, not in the vault. Writing this
 * entry's revision at the path now would leave a local file that holds an older version than the
 * one the queued operation is about to commit, under a binding whose base the acknowledgement then
 * sets to content the file does not hold (seed 645: the first queued edit revived the file, its
 * entry wrote those bytes, and the second edit's acknowledgement left the older bytes in place for
 * good). So the file is only bound, as one the device does not hold (rule 2a's `needsCurrent`
 * binding), and it is fetched once its queued operations are decided (`canFetch`).
 *
 * The same holds while the user's delete of the file is queued: the entry must not put back a file
 * the user deleted here, which a delete then held on the server would leave standing beside its
 * missing item, never fetched again (rule 3, FR-045; seed 1523).
 */
function queuedContentWaits(state: DeviceState, file: EntryRevision["file"]): boolean {
  return itemsOnKey(storeOf(state).queue, fileKey(file)).some(
    (item) => (item.contentHash !== null || item.kind === "delete") && item.status !== "blocked",
  );
}

/**
 * FR-125, data-model 3.6: a never-held file's first write tore and waits, `awaitingCopy`, at the
 * binding's path with the binding's pending values, until the copy of the torn bytes is
 * acknowledged. An entry of the file delivered meanwhile, such as the same entry again after the
 * restart, must not take the pending values away: without them the acknowledged copy no longer
 * finds its write (`tornCopyAcknowledged`), the write waits for ever and nothing at the path is
 * recorded again (seed 483). A later entry is fetched once the write has finished (`finish`).
 */
export function tornWriteWaits(state: DeviceState, binding: Binding): boolean {
  return storeOf(state).intents.some((i) => i.path === binding.path && awaitsCopyOf(i, binding));
}

/** A binding for a file the device has been told about and does not hold (rule 2a). */
function unheld(state: DeviceState, rev: EntryRevision, seq: Seq): Binding {
  return {
    fileId: rev.file,
    path: rev.path,
    canonicalKey: state.settings.paths.canonicalKey(rev.path),
    base: rev.revision,
    baseHash: rev.hash,
    heldContentSeq: 0n as Seq,
    lastAck: null,
    appliedSeq: seq,
    needsCurrent: true,
    pending: null,
  };
}

/** Rules 3, 4 and 6b: a `move` intent that checks the content it carries (FR-050). */
function moveFile(
  state: DeviceState,
  draft: Draft,
  binding: Binding,
  to: VaultPath,
  expected: ContentHash,
  pending: PendingBinding,
): DeviceState {
  const intent = intentBase(draft, {
    action: "move",
    fileId: binding.fileId,
    path: binding.path,
    toPath: to,
    contentHash: null,
    expectedSource: expected,
    expectedTarget: "absent",
  });
  draft.putIntent(intent);
  draft.putBinding({ ...binding, pending });
  return startIntent(state, draft, intent.intentId, "page");
}

function startDownload(
  state: DeviceState,
  job: {
    readonly seq: Seq;
    readonly entryKind: PresentedEntry["kind"];
    readonly rev: EntryRevision;
  },
  local: ContentHash | null,
  fresh: DownloadProgress,
): DeviceState {
  // FR-101: an interrupted download of this revision continues from the bytes already held.
  const { state: resumed, download } = resumeDownload(state, fresh);
  const next: EntryJob = {
    kind: "entry",
    stage: "download",
    seq: job.seq,
    entryKind: job.entryKind,
    rev: job.rev,
    local,
    download,
    bytes: null,
  };
  // An earlier answer brought this content beside the one it was asked for: its bytes take the way
  // of downloaded ones from here, hashed and compared before anything is staged.
  const kept = takeKept(resumed, download);
  if (kept !== null) {
    const verify: EntryJob = {
      ...next,
      stage: "verify",
      download: kept.download,
      bytes: kept.bytes,
    };
    return startJob(kept.state, verify, [{ kind: "hash-content", bytes: kept.bytes }]);
  }
  return startJob(resumed, next, [
    downloadEffect(resumed, download, moreWanted(resumed, download)),
  ]);
}

type DownloadingEntry = Extract<EntryJob, { stage: "download" | "verify" | "stage" | "arrival" }>;

/** A failure to obtain content stops the page, so the cursor does not pass the entry (FR-049). */
function abortPage(state: DeviceState): DeviceState {
  const stopped =
    state.page === null ? state : { ...state, page: { ...state.page, aborted: true } };
  return runEffects(endJob(stopped), [
    { kind: "schedule-timer", purpose: "retry", delayMs: toSafeCount(RETRY_DELAY_MS) },
  ]);
}

function onTransfer(before: DeviceState, job: DownloadingEntry, value: unknown): DeviceState {
  // What the answer brought beside the content asked for is kept for the entries that follow.
  const state = keepMore(before, value as never);
  const step = onDownloadResponse(job.download, value as never);
  switch (step.kind) {
    case "abort":
      return abortPage(keepPartial(state, job.download));
    case "failed":
      return retryOrGiveUp(state, job);
    case "more":
      return startJob(state, { ...job, download: step.download }, [
        downloadEffect(state, step.download),
      ]);
    case "complete": {
      const current = step.download.current;
      if (current !== null && current.state === "deleted") return currentDeleted(state, job);
      const next: DownloadingEntry = {
        ...job,
        stage: "verify",
        download: step.download,
        bytes: step.bytes,
      };
      return startJob(state, next, [{ kind: "hash-content", bytes: step.bytes }]);
    }
    default:
      return step satisfies never;
  }
}

function retryOrGiveUp(state: DeviceState, job: DownloadingEntry): DeviceState {
  const next = nextAttempt(job.download);
  if (next !== null) {
    return startJob(state, { ...job, stage: "download", download: next, bytes: null }, [
      downloadEffect(state, next),
    ]);
  }
  // FR-049, first exception: keep the local file, record a blocked item, report it and advance.
  const store = storeOf(state);
  const draft = new Draft(store);
  const { rev, seq } = job;
  const found = leftBinding(draft, rev.file);
  const binding = found !== null && isLive(found) ? found : null;
  const path = binding?.path ?? rev.path;
  draft.putBlocked({
    path,
    reason: "verification-failed",
    fileId: rev.file,
    operationId: null,
    contentHash: rev.hash,
    targetPath: null,
  });
  draft.putBinding(
    binding === null
      ? unheld(state, rev, seq)
      : { ...binding, needsCurrent: true, appliedSeq: seqMax(binding.appliedSeq, seq) },
  );
  // The fetch of the current revision is tried again after the next pull, not at once (FR-049).
  const failed = changeWork(endJob(state), { fetchFailed: [...state.work.fetchFailed, rev.file] });
  return runEffects({ ...failed, lastError: "verification-failed" }, [
    ...commitEffect(draft.transaction()),
    {
      kind: "notify-user",
      code: "blocked-item",
      detail: { path, file: rev.file, reason: "verification-failed" },
    },
  ]);
}

/** The current revision is a delete, so the content named here is history. A later entry deletes. */
function currentDeleted(state: DeviceState, job: DownloadingEntry): DeviceState {
  const store = storeOf(state);
  const draft = new Draft(store);
  const binding = leftBinding(draft, job.rev.file);
  if (binding !== null) {
    draft.putBinding({
      ...binding,
      needsCurrent: true,
      appliedSeq: seqMax(binding.appliedSeq, job.seq),
    });
  }
  return commitOnly(endJob(state), draft);
}

function onVerified(state: DeviceState, job: DownloadingEntry, hash: ContentHash): DeviceState {
  // FR-053, FR-136: a mismatch stages nothing and counts as a failed attempt.
  if (job.bytes === null || hash !== expectedHash(job.download)) return retryOrGiveUp(state, job);
  return startJob(state, { ...job, stage: "stage" }, [
    { kind: "stage-content", hash, bytes: job.bytes },
  ]);
}

/**
 * Rule 8: the verified content is staged, so one `write` intent can apply it. `arrival` is what
 * `arrivalPath` names holds, or `undefined` while that path has not been compared yet.
 */
function onStagedContent(
  state: DeviceState,
  job: DownloadingEntry,
  arrival?: ContentHash | null,
): DeviceState {
  const store = storeOf(state);
  const draft = new Draft(store);
  const { seq, download } = job;
  const current = download.current;
  const hash = expectedHash(download) as ContentHash;
  const revision = current?.revision ?? job.rev.revision;
  // S1: the answer's current path is the server's word alone, and the entry's own path is the one
  // rule 5 accepted. A current path the device must not hold is not followed: the content is
  // written at the entry's path, and a later entry or fetch decides the file's path under rule 5.
  const path =
    current !== null && unsafeServerPath(state, current.path) === null
      ? current.path
      : job.rev.path;
  // Content read as the current revision is at least as new as the seen position (FR-049).
  const held = current === null ? seq : seqMax(seq, store.state.seen?.seq ?? seq);
  const found = leftBinding(draft, job.rev.file);
  const binding = found !== null && isLive(found) && !neverHeld(found) ? found : null;
  const done = endJob(state);
  if (binding !== null) {
    const pinned = hasQueuedMove(state, binding.fileId);
    const toPath = !pinned && path !== binding.path ? path : null;
    const source = job.local ?? "absent";
    const intent = intentBase(draft, {
      action: "write",
      fileId: binding.fileId,
      path: binding.path,
      toPath,
      contentHash: hash,
      expectedSource: source,
      expectedTarget: toPath === null ? source : "absent",
    });
    draft.putIntent(intent);
    draft.putBinding({
      ...binding,
      pending: pendingOf(
        state,
        { base: revision, baseHash: hash, heldContentSeq: seqMax(binding.heldContentSeq, held) },
        seq,
        toPath ?? binding.path,
      ),
    });
    return startIntent(done, draft, intent.intentId, "page");
  }
  // A new file. Only the path it was compared at is known to be free (`arrivedAt`).
  const compared = found !== null && isLive(found) ? found.path : job.rev.path;
  if (compared !== path) {
    if (arrival === undefined) {
      return startJob(state, { ...job, stage: "arrival" }, [{ kind: "vault-hash", path }]);
    }
    if (arrival !== null && arrival !== hash) {
      return arrivedAt(done, draft, job, { path, revision, hash });
    }
  }
  if (found === null || !isLive(found)) dropMovesOfEndedFile(draft, job.rev.file);
  // The binding names the file only through pending values until the write lands.
  const intent = intentBase(draft, {
    action: "write",
    fileId: job.rev.file,
    path,
    toPath: null,
    contentHash: hash,
    expectedSource: "absent",
    expectedTarget: "absent",
  });
  draft.putIntent(intent);
  draft.removeExclusion(job.rev.file);
  draft.putBinding({
    fileId: job.rev.file,
    path,
    canonicalKey: state.settings.paths.canonicalKey(path),
    base: revision,
    baseHash: hash,
    heldContentSeq: 0n as Seq,
    lastAck: found?.lastAck ?? null,
    appliedSeq: found?.appliedSeq ?? (0n as Seq),
    needsCurrent: false,
    pending: pendingOf(state, { base: revision, baseHash: hash, heldContentSeq: held }, seq, path),
  });
  return startIntent(done, draft, intent.intentId, "page");
}

/**
 * Rule 2a (owner decision B) with FR-125, seeds 1242 and 2740: the content of a file the device never
 * held goes to another path than the one compared, the path it is bound at, and the user's own file
 * stands there. Planning the write would be unsafe: recorded as started before a crash, it makes the
 * restart take the user's file for that write's torn bytes, send it as a conflict copy of the
 * server's file and replace it. So the local file is recorded and kept, and the server's file waits
 * for the path, marked `needsCurrent`, as when the write itself finds the path taken.
 */
function arrivedAt(
  state: DeviceState,
  draft: Draft,
  job: DownloadingEntry,
  at: {
    readonly path: VaultPath;
    readonly revision: EntryRevision["revision"];
    readonly hash: ContentHash;
  },
): DeviceState {
  draft.dropStagedIfUnused(at.hash);
  // The device syncs the file at that path, so any stand-in recorded for it ends, as when the write
  // is planned.
  draft.removeExclusion(job.rev.file);
  draft.putBinding({
    ...unheld(state, job.rev, job.seq),
    path: at.path,
    canonicalKey: state.settings.paths.canonicalKey(at.path),
    base: at.revision,
    baseHash: at.hash,
  });
  clearOccupiedElsewhere(draft, job.rev.file, at.path);
  clearOccupiedOutdated(draft, job.rev.file, at.path);
  const recorded = changeWork(commitOnly(state, draft), {
    fetchFailed: [...state.work.fetchFailed, job.rev.file],
  });
  return prependEvents(recorded, [{ kind: "create", path: at.path }]);
}

export function onEntryResult(
  state: DeviceState,
  job: EntryJob,
  value: unknown,
  env: DeviceEnv,
): DeviceState {
  void env;
  switch (job.stage) {
    case "local":
      return onLocal(state, job, value as ContentHash | null);
    case "target":
      return onLocal(state, job, job.local, value as ContentHash | null);
    case "download":
      return onTransfer(state, job, value);
    case "verify":
      return onVerified(state, job, value as ContentHash);
    case "stage":
      return onStagedContent(state, job);
    case "arrival":
      return onStagedContent(state, job, value as ContentHash | null);
    default:
      return endJob(state);
  }
}
