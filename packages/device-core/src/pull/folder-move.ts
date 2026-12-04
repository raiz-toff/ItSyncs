/**
 * Folder-move delivery (FR-054, machine-interface section 5.5, "Applying a folder move").
 *
 * A folder move is one journal entry. The device first receives every member, across continuation
 * pages, then writes one `group-move` intent for the whole entry and applies its steps in order,
 * each target vacated before a member moves onto it. The cursor passes the entry only after its
 * last member, because the page that carries it is the only page that saves a cursor.
 *
 * Members are ordered so each target is vacated first, and cycles and members moving into or out of
 * their own folder pass through temporary paths outside the vault (`group-steps.ts`). A crash
 * resumes the group from the step its `group-move` intent records. Members that cannot move now
 * wait in a `waiting` group intent, retried on start, after an acknowledgement for a member, and
 * after a local change at a path a member needs (FR-033, FR-130, FR-144).
 */
import type {
  Binding,
  ContentHash,
  DeviceEnv,
  FileId,
  GroupMoveStep,
  PendingBinding,
  Seq,
  VaultIntent,
  VaultPath,
} from "@obsidockd/protocol";
import {
  bindingOf,
  changeWork,
  commitEffect,
  endJob,
  isLive,
  neverHeld,
  nextIntentId,
  nextPosition,
  planEffects,
  prependEvents,
  runEffects,
  startJob,
  storeOf,
} from "../core.js";
import type { PlannedDeviceEffect } from "../effects.js";
import { Draft } from "../mirror.js";
import {
  baseUnbasedMoves,
  fileKey,
  itemsOnKey,
  latestLocalHash,
  queuedCreateAt,
  rebaseOnOwnFolderMove,
} from "../queue/base-resolution.js";
import { deleteHeld, goneFrom, isSyncedPath, queueDelete, takeKept } from "../queue/record.js";
import type {
  DeviceState,
  EntryJob,
  EntryMember,
  EntryRevision,
  PendingEvent,
  WaitingRetryJob,
} from "../state.js";
import { bindingsAtKey, exclusionOf } from "../tables.js";
import {
  endLostFiles,
  exclusionFor,
  hasQueuedMove,
  hasUnacknowledgedChange,
  holdsThisFile,
  keptUnderRule,
  leftBehind,
  recordable,
  recordedNothing,
  tornWriteWaits,
  unsafeServerPath,
} from "./apply-entry.js";
import {
  groupFiles,
  type MoveMember,
  planGroup,
  related,
  stepFor,
  waitingIntent,
} from "./group-steps.js";
import { deferred, movedIn, startIntent } from "./intents.js";
import { pulledIntoExclusion } from "./leave-synced-set.js";
import { clearOccupiedOutdated, recordOccupied } from "./occupied.js";
import { neverHeldGivesWay, pulledExclusion } from "./released.js";

type MembersJob = Extract<EntryJob, { stage: "members" }>;

function seqMax(a: Seq, b: Seq): Seq {
  return a > b ? a : b;
}

/** Starts a complete folder-move entry: first the local hash of every member's file. */
export function startFolderMove(
  state: DeviceState,
  seq: Seq,
  members: readonly EntryMember[],
  revisions: readonly EntryRevision[],
): DeviceState {
  const store = storeOf(state);
  const remaining: FileId[] = [];
  for (const member of members) {
    const binding = bindingOf(store, member.file);
    if (binding === null || !isLive(binding)) continue;
    if (seq <= binding.appliedSeq) continue;
    // A never-held member's path holds no bytes of its own (rule 2a): it is not hashed.
    if (neverHeld(binding)) continue;
    if (binding.lastAck !== null && binding.lastAck.revisionId === member.revision.revision)
      continue;
    remaining.push(member.file);
  }
  const job: MembersJob = {
    kind: "entry",
    stage: "members",
    seq,
    members,
    revisions,
    remaining,
    hashes: [],
  };
  return hashNext({ ...state, job });
}

function hashNext(state: DeviceState): DeviceState {
  const job = state.job as MembersJob;
  const file = job.remaining[0];
  if (file === undefined) return buildGroup(state, job);
  const binding = bindingOf(storeOf(state), file) as Binding;
  return startJob(state, job, [{ kind: "vault-hash", path: binding.path }]);
}

export function onMemberHash(
  state: DeviceState,
  job: MembersJob,
  hash: ContentHash | null,
): DeviceState {
  const file = job.remaining[0] as FileId;
  const next: MembersJob = {
    ...job,
    remaining: job.remaining.slice(1),
    hashes: [...job.hashes, [file, hash] as const],
  };
  return hashNext({ ...state, job: next });
}

interface Moving {
  readonly member: MoveMember;
  readonly pending: PendingBinding;
}

function nextId(state: DeviceState, draft: Draft): VaultIntent["intentId"] {
  return nextIntentId({ ...storeOf(state), intents: draft.intents() });
}

/** The active group for planned steps, applied one durable step at a time (data-model 3.6). */
function groupIntent(intentId: VaultIntent["intentId"], steps: GroupMoveStep[]): VaultIntent {
  return { ...waitingIntent(intentId, steps), waiting: false };
}

/**
 * Takes a file out of every `waiting` group it is in, dropping its pending values. A later entry
 * for that file is then decided by the rules on its own (section 5.5). A group left with no member
 * is removed.
 */
export function leaveWaitingGroups(draft: Draft, file: FileId): void {
  let left = false;
  for (const intent of draft.intents()) {
    if (!intent.waiting || intent.steps === null) continue;
    if (!intent.steps.some((s) => s.fileId === file)) continue;
    left = true;
    const steps = intent.steps.filter((s) => s.fileId !== file);
    if (steps.length === 0) draft.removeIntent(intent.intentId);
    else draft.putIntent(waitingIntent(intent.intentId, steps));
  }
  const binding = draft.binding(file);
  if (left && binding !== null && binding.pending !== null) {
    draft.putBinding({ ...binding, pending: null });
  }
}

/**
 * A member the device holds only as an exclusion, with no binding, is decided as a single file's
 * entry is (rule 5 in `startEntry`; FR-049, data-model `LocalExclusion` "Conditions change"). When
 * the device can hold the member's new revision, the exclusion ends and the file is bound as one
 * the device was told about and does not hold, at its new path and marked needsCurrent, so the
 * server's current revision is fetched there (FR-049; a local file at that path is recorded first,
 * as rule 2a does). Otherwise the exclusion follows the file to its new path. A member with no
 * exclusion, or whose revision the entry does not carry, is left as before.
 */
function takeExcludedMember(
  state: DeviceState,
  draft: Draft,
  member: EntryMember,
  revisions: readonly EntryRevision[],
  seq: Seq,
): void {
  if (draft.binding(member.file) !== null) return;
  if (exclusionOf(draft.exclusions(), member.file) === undefined) return;
  const rev = revisions.find(
    (r) => r.file === member.file && r.role !== "device-version" && r.state === "live",
  );
  if (rev === undefined) return;
  const excluded = exclusionFor(state, rev);
  if (excluded !== null) {
    draft.putExclusion(pulledExclusion(member.file, rev.path, excluded, rev));
    return;
  }
  draft.removeExclusion(member.file);
  draft.putBinding({
    fileId: member.file,
    path: rev.path,
    canonicalKey: state.settings.paths.canonicalKey(rev.path),
    base: rev.revision,
    baseHash: rev.hash,
    heldContentSeq: 0n as Seq,
    lastAck: null,
    appliedSeq: seq,
    needsCurrent: true,
    pending: null,
  });
}

/**
 * A member the device was told about and never held (rule 2a, `neverHeld`) has no local bytes: a
 * file at its path is another file's, so it is never hashed, recorded or moved. Its binding follows
 * the entry to the member's new path, still marked needsCurrent, so the server's current revision
 * is fetched there, as a single file's entry treats it (`onLocalNew`). When the device cannot hold
 * the new revision, the binding gives way to an exclusion at the new path.
 */
function takeNeverHeldMember(
  state: DeviceState,
  draft: Draft,
  member: EntryMember,
  revisions: readonly EntryRevision[],
  seq: Seq,
): void {
  const found = draft.binding(member.file);
  if (found === null || !isLive(found) || !neverHeld(found) || seq <= found.appliedSeq) return;
  leaveWaitingGroups(draft, member.file);
  const binding = draft.binding(member.file) as Binding;
  const rev = revisions.find(
    (r) => r.file === member.file && r.role !== "device-version" && r.state === "live",
  );
  if (tornWriteWaits(state, binding)) {
    // FR-125: the content at the path is the bytes of this file's own write, kept by a queued conflict
    // copy. The write and its pending values stand and the entry waits behind them, as a single
    // file's entry does (`onLocalNew`). Taken away, the acknowledged copy would find no write to
    // finish and nothing that names those bytes: they would be sent again as a new file (seed 3832).
    const { deleteSeenAt: _seen, ...rest } = binding;
    draft.putBinding({ ...rest, appliedSeq: seq });
    return;
  }
  // S1: the member's target is asked too, not only its revision's path.
  const unsafe = unsafeServerPath(state, member.toPath);
  const excluded = rev === undefined ? null : (exclusionFor(state, rev) ?? unsafe);
  if (rev !== undefined && excluded !== null) {
    neverHeldGivesWay(draft, binding, seq);
    draft.putExclusion(pulledExclusion(member.file, member.toPath, excluded, rev));
    return;
  }
  if (unsafe !== null) return;
  // The path now comes from the server, so a local-only mark (decision AR) ends.
  const { localPathOnly: _local, ...taken } = binding;
  draft.putBinding({
    ...taken,
    path: member.toPath,
    canonicalKey: state.settings.paths.canonicalKey(member.toPath),
    ...(rev === undefined ? {} : { base: member.revision, baseHash: rev.hash }),
    appliedSeq: seq,
    needsCurrent: true,
    pending: null,
  });
}

/**
 * FR-026: a move recorded on the member while it was a queued create has no base, and a folder
 * move's acknowledgement names one member's revision only, so the member's own revision reaches the
 * device in this pulled entry alone. It is given to that file's queued moves before the member's
 * branch is chosen: whether the member has no local file, differs from its latest content, is
 * pinned or is applied, a move left without a base is never sendable and never refused.
 */
function baseQueuedMoves(
  draft: Draft,
  member: EntryMember,
  revision: EntryRevision | null,
  ownAt: Seq | null,
) {
  const binding = draft.binding(member.file);
  if (binding === null || !isLive(binding) || revision === null || revision.state !== "live")
    return;
  for (const item of baseUnbasedMoves(draft.queue(), member.file, member.revision, revision.path)) {
    draft.putItem(item);
  }
  if (ownAt === null || ownAt <= binding.appliedSeq || neverHeld(binding)) return;
  if (binding.lastAck !== null && binding.lastAck.seq > ownAt) return;
  const { hash, path } = revision;
  const own = { revision: member.revision, hash, path };
  for (const item of rebaseOnOwnFolderMove(draft.queue(), binding, own)) draft.putItem(item);
}

/**
 * The entry at `seq` is the device's own acknowledged folder move, and no later one of its own that
 * names `file` is acknowledged, so no queued operation can name a later revision of it than the
 * entry's (as `isOwnMove` requires of a move).
 */
function ownFolderMove(
  state: DeviceState,
  seq: Seq,
  members: readonly EntryMember[],
): (file: FileId) => boolean {
  const known = state.work.ownFolderMoves ?? [];
  if (known.length === 0) return () => false;
  const revisions = new Set(members.map((m) => m.revision.revision));
  if (!known.some((move) => revisions.has(move.revision))) return () => false;
  const later = new Set(known.flatMap((move) => (move.seq > seq ? move.files : [])));
  return (file) => !later.has(file);
}

/** The device's own folder moves whose entries are still to come once the one at `seq` is applied. */
function passFolderMove(state: DeviceState, seq: Seq): DeviceState {
  const known = state.work.ownFolderMoves;
  if (known === undefined) return state;
  return changeWork(state, { ownFolderMoves: known.filter((move) => move.seq > seq) });
}

/**
 * FR-049 rule 5 and decision H (seed 5959): a move changes no content, so a member whose revision in
 * the entry has other content than the device holds is one whose content the device did not fetch
 * while its path was excluded. When the device can hold it at its new path, the record that stood for
 * that revision ends and the server's current revision is fetched. The move itself carries the older
 * bytes along, and without this nothing would ever ask for the newer ones.
 */
function takeKeptBack(
  state: DeviceState,
  draft: Draft,
  binding: Binding,
  revision: EntryRevision | null,
  seq: Seq,
): void {
  if (revision === null || revision.state !== "live") return;
  if (exclusionFor(state, revision) !== null) return;
  draft.removeExclusion(binding.fileId);
  if (revision.hash === binding.baseHash || binding.heldContentSeq >= seq) return;
  draft.putBinding({ ...binding, needsCurrent: true });
}

function buildGroup(state: DeviceState, job: MembersJob): DeviceState {
  const store = storeOf(state);
  const draft = new Draft(store);
  const { seq } = job;
  const hashes = new Map(job.hashes);
  const isOwn = ownFolderMove(state, seq, job.members);
  const revisionOf = new Map<FileId, EntryRevision>();
  for (const revision of job.revisions) {
    if (!revisionOf.has(revision.file)) revisionOf.set(revision.file, revision);
  }
  const events: PendingEvent[] = [];
  const moving: Moving[] = [];
  const key = (path: VaultPath) => state.settings.paths.canonicalKey(path);
  for (const [index, member] of job.members.entries()) {
    const sent = isOwn(member.file);
    const revision = revisionOf.get(member.file) ?? null;
    baseQueuedMoves(draft, member, revision, sent ? seq : null);
    if (!hashes.has(member.file)) {
      takeExcludedMember(state, draft, member, job.revisions, seq);
      takeNeverHeldMember(state, draft, member, job.revisions, seq);
      continue;
    }
    // A later entry takes the member out of any waiting group, and the rules decide it.
    leaveWaitingGroups(draft, member.file);
    const binding = draft.binding(member.file) as Binding;
    // FR-049 (user-choices seed 675): an item naming a path an earlier entry gave the file ends with
    // this one, as with a single file's entry. Left in place it holds the file's fetch back.
    if (binding.appliedSeq < seq && !(binding.lastAck !== null && binding.lastAck.seq > seq)) {
      clearOccupiedOutdated(draft, member.file, member.toPath);
    }
    // Bytes another file holds at the member's path are not the member's (FR-050 rule 2, as
    // `holdsThisFile` decides for a single file's entry): its own local file is not there.
    // Nor are bytes at the path of a file the device reports gone from it: recording makes them a
    // new file's (`goneFrom`; seeds 3423, 4204).
    const own = !goneFrom(store, binding.fileId, binding.path) && holdsThisFile(state, binding);
    const local = own ? (hashes.get(member.file) ?? null) : null;
    const latest = latestLocalHash(store.queue, fileKey(member.file), binding);
    const unacked = hasUnacknowledgedChange(state, member.file);
    const pinned = hasQueuedMove(state, member.file);
    const applied = seqMax(binding.appliedSeq, seq);
    if (local === null) {
      // A file whose delete the server holds keeps the missing item that names the hold (FR-074).
      if (unacked || deleteHeld(store, binding))
        draft.putBinding({ ...binding, needsCurrent: true, appliedSeq: applied });
      else {
        // FR-119, FR-144: an absent member is never moved and never waited for.
        draft.putMissing({ fileId: binding.fileId, path: binding.path, holdId: null });
        draft.putBinding({ ...binding, needsCurrent: true, appliedSeq: applied });
      }
      continue;
    }
    if (
      local !== latest &&
      recordable(state, binding.path, member.file) &&
      !recordedNothing(state)
    ) {
      // Rule 2: record the differing content first, then decide the whole entry again. Content a
      // standing refusal withholds is never recorded (FR-044), so rule 3 keeps it, as for a single
      // file's entry; asking again would never end. Nor is the same recording asked for twice: a
      // retry that recorded nothing goes on to rule 3 (`recordedNothing`).
      events.push({ kind: "modify", path: binding.path });
      continue;
    }
    if (pinned || (binding.lastAck !== null && binding.lastAck.seq > seq)) {
      draft.putBinding({ ...binding, appliedSeq: applied });
      continue;
    }
    // S1, rule 5: a held member is never moved to a path the device must not hold. Its local file
    // stays where it is and the stand-in names the target, as for a single file's entry.
    const unsafe = unsafeServerPath(state, member.toPath);
    if (unsafe !== null) {
      draft.putExclusion({ fileId: binding.fileId, path: member.toPath, kind: unsafe });
      draft.putBinding({ ...binding, appliedSeq: applied });
      continue;
    }
    const moveOf = (expectedSource: ContentHash, carried: boolean): MoveMember => ({
      fileId: member.file,
      fromPath: binding.path,
      toPath: member.toPath,
      expectedSource,
      expectedTarget: "absent",
      unacked: carried,
      seq,
      index,
    });
    takeKeptBack(state, draft, binding, revision, seq);
    if (unacked || local !== binding.baseHash) {
      // Rule 3: the unacknowledged content moves with its file and stays unacknowledged.
      const kept = { ...binding, needsCurrent: true };
      draft.putBinding(kept);
      // Decision H: kept content waits at its path for a move into an excluded folder until it
      // is acknowledged; the file is then fetched there and leaves the synced set (FR-042).
      const work = keptUnderRule(state, binding, local, tornWriteWaits(state, binding));
      if (
        work &&
        binding.pending === null &&
        isSyncedPath(state, member.toPath) &&
        itemsOnKey(store.queue, fileKey(member.file)).length === 0
      ) {
        draft.putBinding(leftBehind(state, binding, member.toPath, applied));
        continue;
      }
      if (
        binding.path === member.toPath ||
        pulledIntoExclusion(state, binding.path, member.toPath) ||
        work
      ) {
        draft.putBinding({ ...kept, appliedSeq: applied });
        continue;
      }
      moving.push({
        member: moveOf(local, true),
        pending: {
          base: binding.base,
          baseHash: binding.baseHash,
          heldContentSeq: binding.heldContentSeq,
          appliedSeq: seq,
          path: member.toPath,
          canonicalKey: key(member.toPath),
        },
      });
      continue;
    }
    const adopt = revision !== null && revision.hash === binding.baseHash;
    const pending: PendingBinding = {
      base: adopt ? member.revision : binding.base,
      baseHash: binding.baseHash,
      heldContentSeq: adopt ? seqMax(binding.heldContentSeq, seq) : binding.heldContentSeq,
      appliedSeq: seq,
      path: member.toPath,
      canonicalKey: key(member.toPath),
    };
    if (binding.path === member.toPath) {
      const taken = draft.binding(binding.fileId) as Binding;
      draft.putBinding({ ...taken, ...pending, pending: null, appliedSeq: applied });
      continue;
    }
    moving.push({ member: moveOf(binding.baseHash, false), pending });
  }
  if (events.length > 0) {
    // Nothing is committed: the entry runs again once the changes are recorded.
    const again: DeviceState = {
      ...state,
      page:
        state.page === null
          ? null
          : {
              ...state.page,
              index: state.page.index - 1,
              recording: {
                index: state.page.index,
                target: state.page.target - 1,
                position: nextPosition(store),
              },
            },
      folder: {
        seq,
        members: job.members,
        revisions: job.revisions,
        memberOffset: 0,
        complete: true,
      },
    };
    return prependEvents(endJob(again), events);
  }
  // FR-071, FR-085: as for a single file's entry (`endLostAt`), a file of the device's own at a path
  // the entry gives to a member is one the server no longer has. What stands there is the user's own.
  const named = new Set(job.members.map((m) => m.file));
  for (const { file, toPath } of job.members) {
    const binding = draft.binding(file);
    if (binding === null || !isLive(binding)) continue;
    endLostFiles(state, draft, { file, path: toPath }, seq, named);
  }
  const plan = planGroup(
    moving.map((m) => m.member),
    state.settings.paths,
  );
  const pendingOf = new Map(moving.map((m) => [m.member.fileId, m.pending] as const));
  let active: VaultIntent | null = null;
  if (plan.steps.length > 0) {
    active = groupIntent(nextId(state, draft), plan.steps);
    draft.putIntent(active);
    for (const file of groupFiles(plan.steps)) {
      const binding = draft.binding(file) as Binding;
      draft.putBinding({ ...binding, pending: pendingOf.get(file) as PendingBinding });
    }
  }
  if (plan.deferred.length > 0) {
    // FR-033, SP-332: these members keep their paths and wait together until the obstacle clears.
    const steps = plan.deferred.map((m) => stepFor(m));
    draft.putIntent(waitingIntent(nextId(state, draft), steps));
    for (const m of plan.deferred) {
      const binding = draft.binding(m.fileId) as Binding;
      const pending = pendingOf.get(m.fileId) as PendingBinding;
      draft.putBinding({ ...binding, pending, appliedSeq: seqMax(binding.appliedSeq, seq) });
    }
  }
  const passed = passFolderMove(endJob(state), seq);
  if (active === null) return runEffects(passed, commitEffect(draft.transaction()));
  return startIntent(passed, draft, active.intentId, "page");
}

// Waiting groups (FR-033, FR-054, FR-144, machine-interface section 5.3 step 1).

/** Every `waiting` group, in intent order. */
function waitingGroups(state: DeviceState): VaultIntent[] {
  if (state.store === null) return [];
  return state.store.intents.filter((i) => i.waiting && i.steps !== null);
}

/** True when a local change at one of these paths is one a waiting member needs. */
export function touchesWaitingGroup(state: DeviceState, at: readonly VaultPath[]): boolean {
  const paths = state.settings.paths;
  return waitingGroups(state).some((intent) =>
    (intent.steps ?? []).some((step) =>
      at.some((p) => related(paths, p, step.fromPath) || related(paths, p, step.toPath)),
    ),
  );
}

/** Where a waiting member is now and where it goes, read from its binding. */
function memberPaths(state: DeviceState, step: GroupMoveStep): VaultPath[] {
  const binding = bindingOf(storeOf(state), step.fileId);
  if (binding === null || binding.pending === null) return [step.fromPath, step.toPath];
  return [binding.path, binding.pending.path];
}

/**
 * Starts a retry of every waiting group: on start, after an acknowledgement for a member, and after
 * a local change at a path a member needs. The retry first hashes each member's source and target.
 */
export function startWaitingRetry(state: DeviceState): DeviceState {
  const cleared = changeWork(state, { waitingGroupRetryDue: false });
  const paths = waitingGroups(state).flatMap((intent) =>
    (intent.steps ?? []).flatMap((step) => memberPaths(state, step)),
  );
  const first = paths[0];
  if (first === undefined) return cleared;
  const job: WaitingRetryJob = { kind: "waiting-retry", paths, hashes: [] };
  return startJob(cleared, job, [{ kind: "vault-hash", path: first }]);
}

export function onRetryHash(
  state: DeviceState,
  job: WaitingRetryJob,
  hash: ContentHash | null,
  env: DeviceEnv,
): DeviceState {
  const hashes = [...job.hashes, hash];
  const path = job.paths[hashes.length];
  if (path !== undefined) {
    return startJob(state, { ...job, hashes }, [{ kind: "vault-hash", path }]);
  }
  const found = new Map<VaultPath, ContentHash | null>();
  job.paths.forEach((p, i) => {
    found.set(p, hashes[i] ?? null);
  });
  let next = endJob(state);
  const draft = new Draft(storeOf(state));
  for (const intent of waitingGroups(state)) next = retryGroup(next, draft, intent, found, env);
  return runEffects(next, commitEffect(draft.transaction()));
}

/**
 * Decides one waiting group from what the vault holds now. Each member's expected source comes
 * from its binding's current `baseHash`, and a member whose binding holds a later revision keeps
 * that revision and takes only the path change. An absent member leaves under FR-144. A target that
 * holds exactly the member's content, at a path no other file the device knows holds, is expected
 * as it is, so the move completes by removing the identical source. If any obstacle remains the
 * group stays waiting and nothing new is recorded; otherwise it becomes an ordinary group, which the
 * device then resumes and applies. Temporary paths are named from the entry's sequence and each
 * step's member index.
 */
function retryGroup(
  state: DeviceState,
  draft: Draft,
  intent: VaultIntent,
  found: ReadonlyMap<VaultPath, ContentHash | null>,
  env: DeviceEnv,
): DeviceState {
  const paths = state.settings.paths;
  let next = state;
  let obstacle = false;
  const members: { member: MoveMember; target: ContentHash | null }[] = [];
  for (const step of intent.steps ?? []) {
    const binding = draft.binding(step.fileId);
    if (binding === null || !isLive(binding) || binding.pending === null) continue;
    const pending = binding.pending;
    if (binding.path === pending.path) {
      draft.putBinding(movedIn(binding, false));
      continue;
    }
    const source = found.get(binding.path) ?? null;
    if (source === null) {
      // FR-144: a member whose file is absent leaves the group and is never waited for.
      const [taken, wasKept] = takeKept(next, binding.path);
      next = taken;
      if (wasKept) {
        const plain = { ...binding, pending: null };
        draft.putBinding(plain);
        queueDelete(draft, env, { kind: "file", binding: plain }, false);
      } else {
        draft.putBinding(deferred(binding));
        draft.putMissing({ fileId: binding.fileId, path: binding.path, holdId: null });
      }
      continue;
    }
    // Owner ruling of 2026-12-01: the user's work under a rule waits for no group and goes with none.
    if (keptUnderRule(next, binding, source, tornWriteWaits(next, binding))) {
      const applied = seqMax(binding.appliedSeq, pending.appliedSeq);
      const queued = itemsOnKey(storeOf(next).queue, fileKey(step.fileId)).length > 0;
      draft.putBinding(
        !queued && isSyncedPath(next, pending.path)
          ? leftBehind(next, binding, pending.path, applied)
          : deferred(binding),
      );
      continue;
    }
    // A binding that holds a later revision keeps it, and the member takes only the path change.
    const later = binding.heldContentSeq >= pending.heldContentSeq;
    const refreshed: PendingBinding = later
      ? {
          ...pending,
          base: binding.base,
          baseHash: binding.baseHash,
          heldContentSeq: binding.heldContentSeq,
        }
      : pending;
    draft.putBinding({ ...binding, pending: refreshed });
    const unacked = hasUnacknowledgedChange(next, step.fileId);
    let expected = binding.baseHash;
    if (source !== binding.baseHash) {
      // Unacknowledged content moves with its file. A change not yet recorded is an obstacle.
      if (unacked) expected = source;
      else obstacle = true;
    }
    members.push({
      member: {
        fileId: step.fileId,
        fromPath: binding.path,
        toPath: pending.path,
        expectedSource: expected,
        expectedTarget: "absent",
        unacked: unacked || source !== binding.baseHash,
        // The temporary path is named from the entry's sequence and the member's index in it.
        seq: pending.appliedSeq,
        index: step.memberIndex,
      },
      target: found.get(pending.path) ?? null,
    });
  }
  // Rule 2a (FR-049, FR-033, owner decision of 2026-11-22; seed 102 at 155 actions), as `groupFailure`
  // applies it: a member whose target another file the device holds occupies, and that no member of
  // this group vacates, leaves the group and waits alone for the path, marked needsCurrent, with a
  // blocked item naming the occupied target. The user's own file stood there when the group was
  // deferred, so the rule did not fire then; once that file is bound, the group would otherwise wait
  // for ever. A member whose target its leaving makes occupied follows the rule on the next round.
  // A file at a target outside the synced set is kept and never recorded (seed 4896), so a member
  // waiting for it leaves the same way, unless the target holds the member's own content.
  const notices: PlannedDeviceEffect[] = [];
  for (let again = true; again; ) {
    again = false;
    for (const [at, { member, target }] of members.entries()) {
      if (target === null) continue;
      const vacated = members.some(
        (o) => o.member !== member && paths.sameKey(o.member.fromPath, member.toPath),
      );
      if (vacated) continue;
      const key = paths.canonicalKey(member.toPath);
      const missing = draft.missing();
      const held = bindingsAtKey(draft.bindings(), key).some(
        (b) =>
          isLive(b) && b.fileId !== member.fileId && !neverHeld(b) && !deleteHeld({ missing }, b),
      );
      const unsynced = target !== member.expectedSource && !isSyncedPath(state, member.toPath);
      const binding = draft.binding(member.fileId);
      if ((!held && !unsynced) || binding === null) continue;
      draft.putBinding(deferred(binding));
      notices.push(...recordOccupied(draft, binding, member.toPath));
      if (!next.work.fetchFailed.includes(member.fileId)) {
        next = changeWork(next, { fetchFailed: [...next.work.fetchFailed, member.fileId] });
      }
      members.splice(at, 1);
      again = true;
      break;
    }
  }
  if (notices.length > 0) next = planEffects(next, notices);
  if (members.length === 0) {
    draft.removeIntent(intent.intentId);
    return next;
  }
  for (const [at, { member, target }] of members.entries()) {
    if (target === null) continue;
    const vacated = members.some(
      (o) => o.member !== member && paths.sameKey(o.member.fromPath, member.toPath),
    );
    if (vacated) continue;
    if (target === member.expectedSource && !claimedByOther(state, draft, member)) {
      // The target already holds exactly this content and no other file the device knows is
      // there: the move completes by removing the identical source (table-h-interfaces rule 3).
      members[at] = { member: { ...member, expectedTarget: target }, target };
      continue;
    }
    obstacle = true;
    // The user's own file at the target is recorded when the group fails. One whose event was lost
    // since, such as one put there while the device was down, is recorded here: nothing the device
    // knows names it, and the group would wait for it for ever. Its answer frees the path.
    if (!claimedByOther(state, draft, member)) {
      next = prependEvents(next, [{ kind: "create", path: member.toPath }]);
    }
  }
  const plan = planGroup(
    members.map((m) => m.member),
    paths,
  );
  if (obstacle || plan.deferred.length > 0) {
    const steps = members.map(({ member: m }) => stepFor({ ...m, expectedTarget: "absent" }));
    draft.putIntent(waitingIntent(intent.intentId, steps));
    return next;
  }
  draft.putIntent(groupIntent(intent.intentId, plan.steps));
  return next;
}

/** True when another live binding or a queued create names the member's target. */
function claimedByOther(state: DeviceState, draft: Draft, member: MoveMember): boolean {
  const paths = state.settings.paths;
  const bound = draft
    .bindings()
    .some((b) => isLive(b) && b.fileId !== member.fileId && paths.sameKey(b.path, member.toPath));
  return bound || queuedCreateAt(storeOf(state).queue, member.toPath) !== null;
}
