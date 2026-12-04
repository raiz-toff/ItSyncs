/**
 * The intent lifecycle (FR-050, FR-052, FR-144, data-model section 3.6).
 *
 * A local file changes only through a recorded intent. The intent is committed with the binding's
 * pending values while `base` and `baseHash` stay unchanged. A second commit sets `started`, the
 * intent is applied against its expected source and target, and a third commit moves the pending
 * values into the binding and removes the intent. A crash at any boundary resumes from the store:
 * applying an intent twice has the same result as applying it once.
 *
 * A failed expectation never overwrites local content. Differing content is recorded as an edit or
 * create, the pending values are dropped and the file is marked `needsCurrent`. A move whose source
 * is absent follows FR-144: a delete event kept for that path is a real user delete, and with no
 * event, as after a crash, the file becomes a missing item.
 *
 * Torn writes (FR-125, data-model 3.6). A `write` found `started` at restart whose path holds
 * content matching neither its expected source nor its end state leaves that content at the path
 * and never records it as an edit or create. The bytes are read, hashed and staged, and one
 * `device-commit` queues a conflict copy of them (based on the binding's `base`, or `pending.base`
 * for a file with no earlier binding) and sets `awaitingCopy`. The intent is skipped until that
 * copy is acknowledged; then it expects the path to hold the staged torn bytes and is resumed, so
 * it finishes from its own staged content, and other content found by then is handled the same way
 * again. Recording a cold-start ID removes the intent, and the queued copy becomes an offer. A move
 * entry for the file meanwhile carries the torn bytes along (rule 3): a `move` intent moves them,
 * and the commit that finishes it moves the waiting write's path and pending path with them, so the
 * write finishes at the new path. A write found not `started` never began, so it is not torn.
 */
import {
  type Binding,
  type ContentHash,
  type DeviceEnv,
  type DeviceStoreSnapshot,
  type FileId,
  type GroupMoveStep,
  type IntentResult,
  type LocalFileInfo,
  type QueueItem,
  type Seq,
  toByteSize,
  toSafeCount,
  type VaultIntent,
  type VaultPath,
} from "@obsidockd/protocol";
import {
  bindingForIntent,
  changeWork,
  commitEffect,
  endJob,
  isLive,
  liveBindingOf,
  neverHeld,
  newOperationId,
  nextIntentId,
  nextPosition,
  planEffects,
  prependEvents,
  runEffects,
  startJob,
  storeOf,
} from "../core.js";
import type { PlannedDeviceEffect } from "../effects.js";
import { markOf, stampedFrom } from "../identity/shadow.js";
import { Draft } from "../mirror.js";
import {
  createKey,
  fileKey,
  itemsOnKey,
  lastItemOn,
  latestLocalHash,
} from "../queue/base-resolution.js";
import {
  awaitsCopyAt,
  awaitsCopyOf,
  clearRefusalsOfDeletedFile,
  deleteHeld,
  holderAt,
  isPathRefusalItem,
  isSyncedPath,
  liveCreateAt,
  missingAt,
  queueDelete,
  spareKeptAt,
  takeKept,
  withoutWritten,
} from "../queue/record.js";
import { RETRY_DELAY_MS } from "../settings.js";
import type { DeviceState, IntentJob, IntentOrigin, PendingEvent } from "../state.js";
import { bindingsAtKey, bindingsNaming, blockedOf, hasMissingItem } from "../tables.js";
import {
  deferDependents,
  groupFiles,
  isDiscard,
  isMoveBack,
  isOutbound,
  waitingIntent,
  waitingStep,
} from "./group-steps.js";
import { excludedByRules, leaveSyncedSet } from "./leave-synced-set.js";
import { clearOccupied, clearOccupiedElsewhere, occupiedBy, recordOccupied } from "./occupied.js";
import { putTombstone } from "./tombstone.js";

function seqMax(a: Seq, b: Seq): Seq {
  return a > b ? a : b;
}

export { neverHeld } from "../core.js";

/** The binding after its pending values took effect. */
export function movedIn(binding: Binding, contentWritten: boolean): Binding {
  const pending = binding.pending;
  if (pending === null) return binding;
  return {
    ...binding,
    base: pending.base,
    baseHash: pending.baseHash,
    heldContentSeq: pending.heldContentSeq,
    appliedSeq: seqMax(binding.appliedSeq, pending.appliedSeq),
    path: pending.path,
    canonicalKey: pending.canonicalKey,
    needsCurrent: contentWritten ? false : binding.needsCurrent,
    pending: null,
  };
}

/** The binding after a failed expectation: pending dropped, the entry deferred (FR-049, FR-050). */
export function deferred(binding: Binding): Binding {
  const applied = binding.pending?.appliedSeq ?? binding.appliedSeq;
  return {
    ...binding,
    pending: null,
    needsCurrent: true,
    appliedSeq: seqMax(binding.appliedSeq, applied),
  };
}

/** Starts an intent whose record, with any pending values, is in `draft`. */
export function startIntent(
  state: DeviceState,
  draft: Draft,
  intentId: VaultIntent["intentId"],
  origin: IntentOrigin,
): DeviceState {
  const job: IntentJob = { kind: "intent", intentId, stage: "started", origin, failure: null };
  return startJob(state, job, commitEffect(draft.transaction()));
}

function intentOf(state: DeviceState, id: VaultIntent["intentId"]): VaultIntent | null {
  return storeOf(state).intents.find((i) => i.intentId === id) ?? null;
}

/** Sets `started` durably before the first write, or applies an intent already started. */
function proceed(state: DeviceState, job: IntentJob): DeviceState {
  const intent = intentOf(state, job.intentId);
  if (intent === null) return endJob(state);
  if (!intent.started) {
    const tx = { putIntents: [{ ...intent, started: true }] };
    return startJob(state, { ...job, stage: "apply" }, [
      { kind: "device-commit", transaction: tx },
    ]);
  }
  const finishing: IntentJob = { ...job, stage: "finish", eventsBeforeApply: state.events.length };
  return startJob(state, finishing, [{ kind: "vault-apply", intent }]);
}

/** Resumes an intent found in the store (machine-interface 5.3, step 1). */
export function resumeIntent(state: DeviceState, intent: VaultIntent): DeviceState {
  const job: IntentJob = {
    kind: "intent",
    intentId: intent.intentId,
    stage: "started",
    origin: resumeOrigin(intent),
    failure: null,
    resumedStep: intent.nextStep,
  };
  return proceed({ ...state, job }, job);
}

/**
 * The origin of a resumed intent. Only a write found `started` at restart can have torn (FR-125,
 * data-model 3.6), so only a started intent resumes as `resume`. An intent recorded but not
 * started never began to write: it runs as it would have without the crash, and other content it
 * finds is recorded as an edit or create (FR-050). `page` is the origin of a pulled entry's
 * intent; no page is in flight after a restart, so an I/O failure stops none.
 */
function resumeOrigin(intent: VaultIntent): IntentOrigin {
  return intent.started ? "resume" : "page";
}

/**
 * The path read again after a failed expectation. A member arriving from its temporary path has no
 * source in the vault, so its target is read: that is where its expectation can fail.
 */
function sourceOf(intent: VaultIntent): VaultPath {
  if (intent.steps !== null) {
    const step = intent.steps[intent.nextStep];
    if (step !== undefined) return step.state === "at-temporary" ? step.toPath : step.fromPath;
  }
  return intent.path;
}

export function onIntentResult(
  state: DeviceState,
  job: IntentJob,
  value: unknown,
  env: DeviceEnv,
): DeviceState {
  switch (job.stage) {
    case "started":
    case "apply":
      return proceed(state, job);
    case "finish":
      return onApplied(state, job, value as IntentResult, env);
    case "probe":
      return onProbed(state, job, value as ContentHash | null, env);
    case "probe-target":
      return onTargetProbed(state, job, value as ContentHash | null, env);
    case "obstacle":
      return onListedForObstacle(state, job, value as readonly LocalFileInfo[]);
    case "torn-read":
      return onTornRead(state, job, value as Uint8Array | null);
    case "torn-hash":
      return onTornHashed(state, job, value as ContentHash);
    case "torn-stage":
      return onTornStaged(state, job, env);
    default:
      return endJob(state);
  }
}

function onApplied(
  state: DeviceState,
  job: IntentJob,
  result: IntentResult,
  env: DeviceEnv,
): DeviceState {
  const intent = intentOf(state, job.intentId);
  if (intent === null) return endJob(state);
  switch (result.kind) {
    case "applied":
      if (intent.steps !== null) {
        return stepDone(forgetEventsBeforeStep(state, job, intent), job, intent);
      }
      return finish(forgetLeftFile(state, job, intent), intent);
    case "already-applied":
      return intent.steps === null ? finish(state, intent) : stepDone(state, job, intent);
    case "expectation-failed": {
      const probe: IntentJob = { ...job, stage: "probe", failure: result };
      return startJob(state, probe, [{ kind: "vault-hash", path: sourceOf(intent) }]);
    }
    case "failed":
      if (targetOf(intent) === null) return ioFailure(state, intent, job.origin);
      return startJob(state, { ...job, stage: "obstacle" }, [{ kind: "vault-list" }]);
    default:
      void env;
      return result satisfies never;
  }
}

/**
 * An I/O failure leaves the intent recorded, to be tried again on the retry timer. A failure while
 * applying a page stops the page, so the cursor does not pass the entry (FR-049).
 */
function ioFailure(state: DeviceState, intent: VaultIntent, origin: IntentOrigin): DeviceState {
  const retry = state.work.intentRetry.includes(intent.intentId)
    ? state.work.intentRetry
    : [...state.work.intentRetry, intent.intentId];
  let next = changeWork(endJob(state), { intentRetry: retry });
  if (origin === "page" && next.page !== null)
    next = { ...next, page: { ...next.page, aborted: true } };
  return runEffects(next, [
    { kind: "schedule-timer", purpose: "retry", delayMs: toSafeCount(RETRY_DELAY_MS) },
  ]);
}

/**
 * FR-136, FR-002: a write that expected its target absent found it so, and the vault events that
 * had reached the core before the write was emitted describe the vault before it: a file they name
 * at that path had already left it, and the device holds no other file there. A save there named
 * the file that left, so it is dropped: a read now would find the written file. A rename from that
 * path moved the file that left, which the device never recorded, so it becomes a create at the
 * rename's target rather than a move of the written file. Events that arrived later may describe
 * the written file and are left alone, as is every event after a restart (`already-applied`).
 */
function forgetLeftFile(state: DeviceState, job: IntentJob, intent: VaultIntent): DeviceState {
  return forgetEventsOfLeftFile(state, job.eventsBeforeApply ?? 0, intent);
}

/**
 * `forgetLeftFile` for a write applied by another job, such as a cold-start download (FR-071):
 * `before` is how many waiting vault events had reached the core when the write was emitted.
 * `replaced` says the write replaced content the path was checked to hold, which a reconcile does
 * only once that content's offer is acknowledged: events from before it describe that content.
 * `writtenFile` names the file the write is of when the intent's binding does not (a download).
 *
 * FR-136, FR-018, FR-045: a single-file move that found its target empty put its file there just
 * as such a write does: a pulled move, or the move an acknowledgement starts (FR-041). The events
 * that waited at the target describe what stood there before, never the moved file, so they are
 * rewritten the same way (`forgetEventsBeforeMove`).
 *
 * FR-144: a delete of the user's kept for the path while the write or move waited for its retry
 * was received before it ran too, whatever `before` counts, and is marked as sparing the file the
 * step put there (`spareKeptAt`).
 */
export function forgetEventsOfLeftFile(
  state: DeviceState,
  before: number,
  intent: VaultIntent,
  replaced = false,
  writtenFile: FileId | null = null,
): DeviceState {
  if (intent.action === "move") return forgetEventsBeforeMove(state, before, intent);
  if (intent.action !== "write") return state;
  if (intent.expectedTarget !== "absent" && !replaced) return state;
  const at = intent.toPath ?? intent.path;
  const written = writtenFile ?? bindingForIntent(storeOf(state), intent)?.fileId ?? null;
  const foundEmpty = intent.expectedTarget === "absent";
  // A delete kept for the path was received before the write ran: it spares the written file.
  const spared = foundEmpty && written !== null ? spareKeptAt(state, at, written) : state;
  if (before === 0) return spared;
  const overOffered = replaced && !foundEmpty;
  return forgetEventsAt(
    overOffered
      ? forgetBroughtTo(markBehindDroppedRename(spared, before, intent), before, at)
      : spared,
    before,
    at,
    written,
    foundEmpty,
  );
}

/**
 * FR-136, FR-018, FR-045 (delete audit, cases R4 and R5): the device's own move of one file found
 * its target empty and put the file there. The vault events that waited at that path from before
 * the move are about a file that stood there earlier, and are marked exactly as for a write that
 * found its path empty (`forgetEventsAt`): a rename from the path, or of a folder holding it, moved
 * that earlier file and never the moved one, a delete there spares the moved file, and a save
 * there is dropped. Without this a waiting rename moved the file the server had just moved there,
 * and a waiting delete deleted it once the user had renamed it on.
 *
 * Only a move of one file that expected its target absent is covered. A step of a folder-move
 * group is covered by `forgetEventsBeforeStep`, and a move onto identical bytes leaves the file that
 * stood there.
 */
function forgetEventsBeforeMove(
  state: DeviceState,
  before: number,
  intent: VaultIntent,
): DeviceState {
  if (intent.steps !== null || intent.toPath === null) return state;
  if (intent.expectedTarget !== "absent") return state;
  const moved = bindingForIntent(storeOf(state), intent)?.fileId ?? null;
  return moved === null ? state : forgetEventsBeforeArrival(state, before, intent.toPath, moved);
}

/**
 * The same for a step of a folder-move group that found its target empty and put a member there
 * (delete audit, cases R4 and R5): a step inside the vault, and a member's arrival from its
 * temporary path, at its target or back at its source. A step that sends a member out of the vault,
 * one that removes a temporary copy, and a move onto identical bytes put no file at a path. The
 * events before a step are those received before that step, not before the group's first.
 */
function forgetEventsBeforeStep(
  state: DeviceState,
  job: IntentJob,
  intent: VaultIntent,
): DeviceState {
  const step = intent.steps?.[intent.nextStep];
  if (step === undefined || step.expectedTarget !== "absent") return state;
  const arrives = step.state === "at-temporary" || (step.state === "pending" && !isOutbound(step));
  if (!arrives) return state;
  return forgetEventsBeforeArrival(state, job.eventsBeforeApply ?? 0, step.toPath, step.fileId);
}

/** The device's own move put file `moved` at `at`, which it found empty. */
function forgetEventsBeforeArrival(
  state: DeviceState,
  before: number,
  at: VaultPath,
  moved: FileId,
): DeviceState {
  // A delete kept for the target was received before the move ran: it spares the moved file.
  const spared = spareKeptAt(state, at, moved);
  const known = waitingBeforeArrival(spared, before, at);
  return known === 0 ? spared : forgetEventsAt(spared, known, at, moved, true);
}

/**
 * FR-136: how many of the waiting vault events, counted from the first, are known to describe the
 * vault before a move of the device's own put a file at `at`, a path the move found empty.
 *
 * The first `before` had reached the core when the move was handed to the vault, so they do. An
 * event received after that, while the move was in flight, may be the user's act on the moved file
 * itself, and its time of arrival does not say which. What the events say does. A file that a
 * waiting event shows arriving at `at` was not there when the move found the path empty, so it had
 * left again, and the next waiting event that takes a file away from `at` (a delete there, or a
 * rename from it or of a folder holding it) is the one that took it: that event and those before
 * it are from before the move. An arrival is any save at `at` or rename onto it among the first
 * `before`, and after them only a `create` there, which the vault reports for a path that held no
 * file: had the moved file been there, the event would be a change of it.
 *
 * The count ends at the first event at `at` that no such earlier file explains: a delete or a
 * rename from the path with no file shown there, a change, or a rename onto it. That event and
 * every later one may be about the moved file and are left as they are. Content is never compared.
 */
function waitingBeforeArrival(state: DeviceState, before: number, at: VaultPath): number {
  const { paths } = state.settings;
  const holds = (folder: VaultPath): boolean => folder === at || paths.isAncestor(folder, at);
  const early = Math.min(before, state.events.length);
  let known = early;
  // Whether the events so far show a file other than the moved one standing at `at`.
  let stands = false;
  for (let index = 0; index < state.events.length; index++) {
    const event = state.events[index] as PendingEvent;
    const inFlight = index >= early;
    let leaves = false;
    if (event.kind === "rename") {
      if (holds(event.path)) {
        // A file the device left out of its folder's rename did not move with it (`except`).
        if (event.path !== at && (event.except ?? []).includes(at)) continue;
        leaves = true;
      } else if (holds(event.toPath)) {
        // A folder renamed onto a path above `at` may have brought no file to `at` itself.
        if (inFlight) return known;
        stands = event.toPath === at;
        continue;
      } else continue;
    } else if (event.path !== at) continue;
    else if (event.kind === "delete") {
      // The echo of a removal of the device's own says nothing of a file of the user's.
      if (event.own === true) continue;
      leaves = true;
    }
    if (!leaves) {
      // A save at the path. Received in flight, only a `create` shows a file that was not there.
      if (inFlight && event.kind !== "create" && !stands) return known;
      stands = true;
      continue;
    }
    if (inFlight) {
      if (!stands) return known;
      known = index + 1;
    }
    stands = false;
  }
  return known;
}

/**
 * The index among the first `before` waiting events of the last rename that brought a file to `at`
 * (or to a folder holding it), when no later one of them emptied `at` again, else -1.
 */
function renameBroughtTo(state: DeviceState, before: number, at: VaultPath): number {
  const { paths } = state.settings;
  const count = Math.min(before, state.events.length);
  let found = -1;
  for (let index = 0; index < count; index++) {
    const event = state.events[index] as PendingEvent;
    if (event.kind === "rename") {
      if (event.toPath === at || paths.isAncestor(event.toPath, at)) found = index;
      else if (event.path === at || paths.isAncestor(event.path, at)) found = -1;
    } else if (event.kind === "delete" && event.path === at) found = -1;
  }
  return found;
}

/**
 * FR-119, FR-136 (seed 410): the source path of the waiting rename of a file itself that
 * `forgetEventsOfLeftFile` drops because a reconcile download replaced the bytes it brought to
 * `at` (`forgetBroughtTo`), or none. The file bound at that path left it by the user's rename
 * and is no longer there, which the dropped rename was the only record of, so the reconcile records
 * it missing there. Only a reconcile download replaces content its offer was acknowledged for.
 *
 * Seed 913: for a folder's rename, which `forgetBroughtTo` keeps but leaves the file out of, it
 * is the path under the folder's source that the file was moved from. A scan would find that
 * path empty and say the same, unless the device has since written another file there.
 *
 * Seed 426: a rename marked as not moving the file the device holds at its source, because the
 * device wrote that file there after the event arrived (`PendingEvent.wrote`), moved another
 * file, one the device has no binding for at that path. It names no source.
 *
 * Seed 368: unless the rename is also marked with the bound file that did leave the source
 * (`PendingEvent.left`, `markLeftFile`): the device wrote another file where that file had been,
 * and the rename is the only record that it left. Then `left` names that file, which is the one
 * to record missing, and not the file the device holds at the source now.
 */
export function droppedRenameSource(
  state: DeviceState,
  before: number,
  intent: VaultIntent,
): { readonly source: VaultPath; readonly left: FileId | null } | null {
  if (intent.action !== "write" || intent.expectedTarget === "absent") return null;
  return sourceOfRenameTo(state, before, intent.toPath ?? intent.path);
}

/** The source of the waiting rename that `forgetBroughtTo` drops for `at` (`droppedRenameSource`). */
function sourceOfRenameTo(
  state: DeviceState,
  before: number,
  at: VaultPath,
): { readonly source: VaultPath; readonly left: FileId | null } | null {
  if (before === 0) return null;
  const found = renameBroughtTo(state, before, at);
  const rename = found < 0 ? undefined : state.events[found];
  if (rename?.kind !== "rename") return null;
  const source =
    rename.toPath === at
      ? rename.path
      : (`${rename.path}${at.slice(rename.toPath.length)}` as VaultPath);
  if (rename.toPath === at && rename.left !== undefined) return { source, left: rename.left };
  // An earlier waiting rename had brought the file to the source: it is bound where that one left
  // from, and that one is told (`passedOnByDropped`).
  if (renameThatBrought(state, found, source) >= 0) return null;
  const store = storeOf(state);
  const there = holderAt(store, source);
  if (there !== null && rename.wrote?.includes(there.fileId) === true) {
    // Seed 4230: unless another file the device holds is bound there. The device wrote `there` where
    // that file had stood until this rename took it away, and nothing else says it left.
    const moved = holderAt(withoutWritten(store, rename.wrote), source);
    if (moved === null || neverHeld(moved)) return null;
    if (hasMissingItem(store.missing, moved.fileId)) return null;
    if (lastItemOn(store.queue, fileKey(moved.fileId))?.kind === "delete") return null;
    return { source, left: moved.fileId };
  }
  return { source, left: null };
}

/**
 * The index of the waiting rename that brought the file the one at `index` took from `source`, or -1.
 * Seed 2462: none did when the stamp of the one at `index` names the file bound at `source` (data-model
 * 3.11). The earlier rename's bytes were offered and committed there since as that file's.
 */
function renameThatBrought(state: DeviceState, index: number, source: VaultPath): number {
  const local = stampedFrom(state, state.events[index]?.mark, source);
  const bound =
    local !== null &&
    bindingsNaming(storeOf(state).bindings, source).some((b) => isLive(b) && b.local === local);
  return bound ? -1 : renameBroughtTo(state, index, source);
}

/** The file that the waiting renames up to the one at `index` brought to `at`, or null. */
function broughtFile(state: DeviceState, index: number, at: VaultPath): FileId | null {
  const rename = state.events[index];
  if (rename?.kind !== "rename") return null;
  const whole = rename.toPath === at;
  if (whole && rename.left !== undefined) return rename.left;
  const from = whole
    ? rename.path
    : (`${rename.path}${at.slice(rename.toPath.length)}` as VaultPath);
  const earlier = renameThatBrought(state, index, from);
  if (earlier >= 0) return broughtFile(state, earlier, from);
  const holder = holderAt(withoutWritten(storeOf(state), rename.wrote), from);
  return holder === null || neverHeld(holder) ? null : holder.fileId;
}

/**
 * FR-119, FR-136, owner decisions J and AK (seeds 4842 and 5200): the waiting rename `forgetBroughtTo`
 * drops moved on a file an earlier waiting rename had brought to its source. That file is bound
 * where the earlier rename left from, so the dropped rename was the only record that it left the
 * path between. The earlier rename is marked as one whose file left again (`PendingEvent.vacated`),
 * so it is recorded as the user's move of a file that is not there any more, and is reported
 * missing there. The events behind the dropped rename are about what the user put at that path since
 * and never about the moved file, as in `markBehindRenameTo`.
 */
function passedOnByDropped(state: DeviceState, found: number, at: VaultPath): DeviceState {
  const rename = state.events[found];
  if (rename?.kind !== "rename") return state;
  const whole = rename.toPath === at;
  if (whole && rename.left !== undefined) return state;
  const source = whole
    ? rename.path
    : (`${rename.path}${at.slice(rename.toPath.length)}` as VaultPath);
  const earlier = renameThatBrought(state, found, source);
  if (earlier < 0) return state;
  const file = broughtFile(state, earlier, source);
  if (file === null) return state;
  return markBehind(markVacated(state, earlier, source), found, source, file);
}

/**
 * FR-045, FR-119 (seeds 2590, 2152, 2153): the waiting rename that `forgetBroughtTo` drops moved
 * a file away from its source (`droppedRenameSource`), which the reconcile records missing there.
 * The waiting events behind that rename are about what the user put at the source, or under a
 * folder holding it, since: the moved file had left, and its bytes are gone with the download.
 * So a delete at the source after it is marked as never that file's delete (`spares`), and a
 * rename from the source, or of a folder holding it, as never moving that file (`wrote`), as for
 * a file the device put at the path itself (`forgetEventsAt`). Recorded from what stands at the
 * path, they would delete or move the moved file, which the user never asked for.
 */
function markBehindDroppedRename(
  state: DeviceState,
  before: number,
  intent: VaultIntent,
): DeviceState {
  if (droppedRenameSource(state, before, intent) === null) return state;
  return markBehindRenameTo(state, before, intent.toPath ?? intent.path);
}

function markBehindRenameTo(state: DeviceState, before: number, at: VaultPath): DeviceState {
  const dropped = sourceOfRenameTo(state, before, at);
  if (dropped === null) return state;
  const { source } = dropped;
  const file = dropped.left ?? holderAt(storeOf(state), source)?.fileId ?? null;
  if (file === null) return state;
  return markBehind(state, renameBroughtTo(state, before, at), source, file);
}

/** Marks the waiting events behind `found` that name `source` as never about `file`. */
function markBehind(
  state: DeviceState,
  found: number,
  source: VaultPath,
  file: FileId,
): DeviceState {
  const { paths } = state.settings;
  let changed = false;
  const events = state.events.map((event, index) => {
    if (index <= found) return event;
    let marked = event;
    if (event.kind === "delete" && event.path === source) marked = sparing(event, file);
    else if (
      event.kind === "rename" &&
      (event.path === source || paths.isAncestor(event.path, source))
    ) {
      if (event.wrote?.includes(file) !== true) {
        marked = { ...event, wrote: [...(event.wrote ?? []), file] };
      }
    }
    if (marked !== event) changed = true;
    return marked;
  });
  return changed ? keepReceivedBefore(state, { ...state, events }) : state;
}

/**
 * FR-136, FR-071 (seed 630): a reconcile download replaced the bytes at `at` once their offer was
 * acknowledged. A rename among the first `before` waiting events that brought a file to `at` brought
 * those bytes: the server now keeps them as the offer decided (owner decision J), and the path holds
 * the downloaded file. Recording the rename now would bind the renamed file at the downloaded
 * file's path and send that file's bytes as its edit. So the rename no longer moves that file: a
 * rename of the file itself is dropped, and a folder rename leaves it out. The renamed file stays
 * bound where it was, with no local file (FR-119). Only the last such rename counts, and only when
 * no later waiting event from before the write emptied `at` again.
 */
function forgetBroughtTo(state: DeviceState, before: number, at: VaultPath): DeviceState {
  const found = renameBroughtTo(state, before, at);
  if (found < 0) return state;
  const passed = passedOnByDropped(state, found, at);
  const rename = passed.events[found] as Extract<PendingEvent, { kind: "rename" }>;
  const events = passed.events.slice();
  if (rename.toPath === at) events.splice(found, 1);
  else {
    const source = `${rename.path}${at.slice(rename.toPath.length)}` as VaultPath;
    events[found] = { ...rename, except: [...(rename.except ?? []), source] };
  }
  return { ...passed, events };
}

/**
 * FR-068, owner decision J (seed 336): an offer of the bytes read at `at` was committed as the new
 * file `offered`, and a rename that waited when they were read brought them there (`renameBroughtTo`)
 * from a path where the device holds another file. The moved file ends as two server files with
 * the same content, and the local file is the offered one. Recording the rename then would move
 * the first file onto the path the offered file holds, send a move the server refuses, and send
 * the user's later saves of the offered file as edits of the first. So the rename is dropped, as
 * when a reconcile download replaces the bytes (decision AK), and the first file is returned: it
 * stays bound at its path, with no local file there (FR-119). `file` is null when there is no such
 * rename, or it moved no file the device holds, and the events are then as they were.
 */
export function forgetBroughtToOffer(
  state: DeviceState,
  before: number,
  at: VaultPath,
  offered: FileId,
): { readonly state: DeviceState; readonly file: Binding | null } {
  const dropped = sourceOfRenameTo(state, before, at);
  if (dropped === null) {
    // Seed 5092: an earlier waiting rename brought the file to the source of this one. It is bound
    // where that one left from, and that one says so and is kept for it (`passedOnByDropped`).
    const found = renameBroughtTo(state, before, at);
    const brought = found < 0 ? null : broughtFile(state, found, at);
    if (brought === null || brought === offered) return { state, file: null };
    if (passedOnByDropped(state, found, at) === state) return { state, file: null };
    return { state: forgetBroughtTo(state, before, at), file: null };
  }
  const { source, left } = dropped;
  const store = storeOf(state);
  const file = left === null ? holderAt(store, source) : liveBindingOf(store, left);
  if (file === null || file.fileId === offered || neverHeld(file) || file.path !== source) {
    return { state, file: null };
  }
  const marked = markBehindRenameTo(state, before, at);
  return { state: forgetBroughtTo(marked, before, at), file };
}

/**
 * FR-119, owner decision AA (seed 1961): the binding is recorded missing at `at`, with no hold, and
 * every rename among the first `before` waiting events that left `at`, itself or with its folder,
 * arrived after that (`absentAtRename`). The binding had no local file there to move, so it is
 * neither a file the device holds there nor the file such a rename moved. A file found missing
 * only after the rename arrived did move with it (FR-026, FR-044), so it still counts as held, and
 * so does one no waiting rename is said to have moved.
 */
function absentBeforeRenames(
  state: DeviceState,
  binding: Binding,
  before: number,
  at: VaultPath,
): boolean {
  const { paths } = state.settings;
  if (!missingAt(storeOf(state), binding, at)) return false;
  const left = state.events.filter(
    (event, index) =>
      index < before &&
      event.kind === "rename" &&
      (event.path === at || paths.isAncestor(event.path, at)),
  );
  const noted = state.work.absentAtRename ?? [];
  return (
    left.length > 0 &&
    left.every((event) =>
      noted.some((note) => note.path === event.path && note.files.includes(binding.fileId)),
    )
  );
}

/**
 * FR-136: the device put file `written` at `at` after the first `before` waiting vault events had
 * reached the core, by a write or by binding the file it read there. Those events describe the
 * vault before it: a file they name at `at` was an earlier one, unless the device holds another
 * file there. A rename from `at` becomes a create at its target, a save at `at` is dropped, and a
 * delete at `at` is kept as the delete of any file but `written`.
 */
export function forgetEventsAt(
  state: DeviceState,
  before: number,
  at: VaultPath,
  written: FileId | null,
  foundEmpty = false,
): DeviceState {
  if (before === 0) return state;
  const store = storeOf(state);
  const held =
    bindingsNaming(store.bindings, at).some(
      (b) =>
        isLive(b) &&
        b.fileId !== written &&
        !neverHeld(b) &&
        !absentBeforeRenames(state, b, before, at),
    ) || liveCreateAt(heldQueue(store.queue), at) !== null;
  // The last waiting rename that brought a file to the path, when that file had left again
  // before the device put `written` there (`vacatedArrival`).
  const arrival = written === null ? -1 : vacatedArrival(state, before, at, foundEmpty);
  // Every earlier waiting rename that brought a file to the path, whose file left it again too
  // (`earlierVacatedArrivals`, seed 763).
  const earlier = written === null ? [] : earlierVacatedArrivals(state, before, at, arrival);
  if (held) {
    const marked = foundEmpty ? markLeftFile(state, before, at, written) : state;
    const spared = sparingDeletesAt(
      markWrittenSince(marked, before, at, written),
      before,
      at,
      written,
    );
    return earlier.reduce(
      (acc, index) => markVacated(acc, index, at),
      markVacated(spared, arrival, at),
    );
  }
  const events: PendingEvent[] = [];
  state.events.forEach((event, index) => {
    if (earlier.includes(index)) events.push(vacatedAt(event, at));
    else if (written !== null && arrival >= 0 && index >= arrival && index < before) {
      events.push(...sinceArrival(state, index, arrival, before, at, written));
    } else if (index < before && event.kind === "rename" && leftWithFolder(state, event, at)) {
      events.push(...folderLeftFrom(event, at));
    } else if (index >= before || event.path !== at) events.push(event);
    else if (event.kind === "rename") {
      events.push({
        kind: "create",
        path: event.toPath,
        renamedFrom: event.path,
        ...markOf(event),
      });
    }
    // FR-045 (seed 630): a delete there from before then removed an earlier file. Its check reads
    // the vault later: once the user has renamed `written` away it finds the path empty and would
    // delete `written`, which the user never asked for. So the event is marked as not its delete.
    else if (event.kind === "delete") events.push(sparing(event, written));
  });
  return events.length === state.events.length &&
    events.every((event, index) => event === state.events[index])
    ? state
    : keepReceivedBefore(state, { ...state, events });
}

/**
 * The index among the first `before` waiting events of the last rename that brought a file to `at`,
 * itself or with its folder, whatever happened at `at` after it, else -1.
 */
function lastArrivalAt(state: DeviceState, before: number, at: VaultPath): number {
  const { paths } = state.settings;
  const count = Math.min(before, state.events.length);
  for (let index = count - 1; index >= 0; index--) {
    const event = state.events[index] as PendingEvent;
    if (event.kind !== "rename") continue;
    if (event.toPath === at || paths.isAncestor(event.toPath, at)) return index;
  }
  return -1;
}

/**
 * The index of the last rename among the first `before` waiting events that brought a file to
 * `at` (`lastArrivalAt`), when that file had left `at` again before the device put its own file
 * there, else -1. The device knows it had left when it found the path empty (`foundEmpty`), or
 * when a later one of those events emptied the path: a rename from it or of a folder holding
 * it, or a delete there (`renameBroughtTo`). What stood at the path after that, which the device
 * read or replaced, was put there later and is not the file the rename brought.
 */
function vacatedArrival(
  state: DeviceState,
  before: number,
  at: VaultPath,
  foundEmpty: boolean,
): number {
  const last = lastArrivalAt(state, before, at);
  if (last < 0) return -1;
  return foundEmpty || renameBroughtTo(state, before, at) !== last ? last : -1;
}

/**
 * FR-136, FR-119 (seed 763): the indices among the first `before` waiting events of the renames
 * that brought a file to `at`, itself or with its folder, other than the one at `last`, and whose
 * file left `at` again within those same events: a later rename from the path or of a folder
 * holding it, or a delete there. Each is marked as the last one is (`markVacated`). A single
 * rename onto the path with no later emptying event is not among them.
 */
function earlierVacatedArrivals(
  state: DeviceState,
  before: number,
  at: VaultPath,
  last: number,
): number[] {
  const { paths } = state.settings;
  const count = Math.min(before, state.events.length);
  const out: number[] = [];
  for (let index = 0; index < count; index++) {
    const event = state.events[index] as PendingEvent;
    if (index === last || event.kind !== "rename") continue;
    if (event.toPath !== at && !paths.isAncestor(event.toPath, at)) continue;
    for (let later = index + 1; later < count; later++) {
      const next = state.events[later] as PendingEvent;
      const emptied =
        next.kind === "rename"
          ? next.toPath !== at && (next.path === at || paths.isAncestor(next.path, at))
          : next.kind === "delete" && next.path === at;
      if (emptied) {
        out.push(index);
        break;
      }
    }
  }
  return out;
}

function vacatedAt(event: PendingEvent, at: VaultPath): PendingEvent {
  if (event.kind !== "rename" || event.vacated?.includes(at) === true) return event;
  return { ...event, vacated: [...(event.vacated ?? []), at] };
}

/**
 * FR-136, FR-119 (seeds 692 and 913): the waiting rename at `arrival` brought a file to `at`, and
 * that file had left the path again before the device put another file there (`vacatedArrival`).
 * The bytes now at `at` are the device's own write, or the file it bound there, from after the
 * event, and never the content of the file the rename brought. The rename is marked with the path
 * (`PendingEvent.vacated`): it is recorded as the user's move of a file that is no longer where
 * the move put it, which neither holds the path nor takes it from the written file.
 */
function markVacated(state: DeviceState, arrival: number, at: VaultPath): DeviceState {
  const rename = arrival < 0 ? undefined : state.events[arrival];
  if (rename === undefined) return state;
  const marked = vacatedAt(rename, at);
  if (marked === rename) return state;
  const events = state.events.slice();
  events[arrival] = marked;
  return keepReceivedBefore(state, { ...state, events });
}

/**
 * What the waiting event at `index` becomes when it is, or follows, the rename at `arrival` that
 * brought a file to `at` that left again before the device put `written` there
 * (`markVacated`). The events after that rename are about the file it brought, which the device
 * records at `at` when it records the rename, never about `written`: a rename from `at`, or of a
 * folder holding it, moved that file on and is marked as not moving `written`
 * (`PendingEvent.wrote`); a delete at `at` is kept as the delete of any file but `written`; a
 * save at `at` is kept only when such a rename follows it, which its recording then follows
 * (`deferPastRename`), and is dropped otherwise, because a read at `at` now finds `written`.
 */
function sinceArrival(
  state: DeviceState,
  index: number,
  arrival: number,
  before: number,
  at: VaultPath,
  written: FileId,
): PendingEvent[] {
  const { paths } = state.settings;
  const event = state.events[index] as PendingEvent;
  if (index === arrival) return [vacatedAt(event, at)];
  const from = (e: PendingEvent): boolean =>
    e.kind === "rename" && (e.path === at || paths.isAncestor(e.path, at));
  if (event.kind === "rename") {
    if (!from(event)) return [event];
    const marked: PendingEvent =
      event.wrote?.includes(written) === true
        ? event
        : { ...event, wrote: [...(event.wrote ?? []), written] };
    if (event.path === at) return [marked];
    // A file the device knows nothing of is still recorded where the folder took it.
    const movedTo = `${event.toPath}${at.slice(event.path.length)}` as VaultPath;
    return [marked, { kind: "create", path: movedTo, renamedFrom: at }];
  }
  if (event.path !== at) return [event];
  if (event.kind === "delete") return [sparing(event, written)];
  const end = Math.min(before, state.events.length);
  for (let later = index + 1; later < end; later++) {
    const next = state.events[later] as PendingEvent;
    if (from(next)) return [event];
    if (next.kind === "delete" && next.path === at) break;
  }
  return [];
}

/**
 * Data-model 3.10: a waiting event received before a change of selective-sync rules is recorded
 * under the rules the device held, and the device knows such an event by the object it kept
 * (`capabilities.receivedBefore`). A rewritten event is still that event, so the objects it became
 * take its place there: the event marked in place, the create a rename onto the written path
 * became, and the create a folder rename leaves for a file it took along. An event the rewrite
 * dropped leaves the record.
 */
function keepReceivedBefore(before: DeviceState, after: DeviceState): DeviceState {
  const received = before.capabilities.receivedBefore;
  if (received === undefined) return after;
  const old = new Set(before.events);
  const now = new Map<PendingEvent, PendingEvent[]>();
  let at = 0;
  for (const event of before.events) {
    const became: PendingEvent[] = [];
    const next = after.events[at];
    if (next !== undefined && (next === event || (!old.has(next) && rewriteOf(event, next)))) {
      became.push(next);
      at += 1;
      const left = after.events[at];
      if (left !== undefined && !old.has(left) && leftBy(next, left)) {
        became.push(left);
        at += 1;
      }
    }
    now.set(event, became);
  }
  // A rewrite this cannot follow changes nothing in the record.
  if (at !== after.events.length) return after;
  const receivedBefore = received.flatMap((event) => now.get(event) ?? [event]);
  if (
    receivedBefore.length === received.length &&
    receivedBefore.every((e, i) => e === received[i])
  )
    return after;
  return { ...after, capabilities: { ...after.capabilities, receivedBefore } };
}

/** Whether `left` is the create a rewritten folder rename leaves for a file it took along. */
function leftBy(rename: PendingEvent, left: PendingEvent): boolean {
  if (rename.kind !== "rename" || left.kind !== "create") return false;
  const from = left.renamedFrom;
  if (from === undefined || from === rename.path || !from.startsWith(rename.path)) return false;
  return left.path === `${rename.toPath}${from.slice(rename.path.length)}`;
}

/** Whether `next` is what a rewrite of the waiting events made of `event` (`forgetEventsAt`). */
function rewriteOf(event: PendingEvent, next: PendingEvent): boolean {
  if (event.kind === "rename" && next.kind === "create") {
    return next.path === event.toPath && next.renamedFrom === event.path;
  }
  if (event.kind !== next.kind || event.path !== next.path) return false;
  return event.kind !== "rename" || next.kind !== "rename" || event.toPath === next.toPath;
}

function sparing(
  event: Extract<PendingEvent, { kind: "delete" }>,
  written: FileId | null,
): PendingEvent {
  if (written === null || event.spares?.includes(written) === true) return event;
  return { ...event, spares: [...(event.spares ?? []), written] };
}

/**
 * FR-045, FR-136 (seed 731): the device put file `written` at `at` and holds another file there
 * too, whose local file a delete among the first `before` waiting events removed. That delete is
 * the other file's, never `written`'s, and its check, which now finds the bytes the device wrote,
 * must not end it as the delete of a path that was saved again. The event is marked with the file
 * (`PendingEvent.spares`), as a delete is when no other file is held there (`forgetEventsAt`).
 */
function sparingDeletesAt(
  state: DeviceState,
  before: number,
  at: VaultPath,
  written: FileId | null,
): DeviceState {
  if (written === null) return state;
  let changed = false;
  const events = state.events.map((event, index) => {
    if (index >= before || event.kind !== "delete" || event.path !== at) return event;
    const marked = sparing(event, written);
    if (marked !== event) changed = true;
    return marked;
  });
  return changed ? keepReceivedBefore(state, { ...state, events }) : state;
}

/**
 * FR-136, FR-002 (seed 301): the device holds another bound file at `at`, yet its write of file
 * `written` found the path empty: that other file had left, and a rename from `at` among the first
 * `before` waiting events is what moved it. The rename is marked with that file, so it is recorded
 * as a move of the file that left and never of the file written there after the event. Only when
 * exactly one other held binding names the path and no queued create holds it.
 */
function markLeftFile(
  state: DeviceState,
  before: number,
  at: VaultPath,
  written: FileId | null,
): DeviceState {
  const store = storeOf(state);
  if (written === null || liveCreateAt(heldQueue(store.queue), at) !== null) return state;
  const others = bindingsNaming(store.bindings, at).filter(
    (b) =>
      isLive(b) &&
      b.fileId !== written &&
      !neverHeld(b) &&
      b.pending === null &&
      !absentBeforeRenames(state, b, before, at),
  );
  const left = others.length === 1 ? others[0] : undefined;
  if (left === undefined) return state;
  let changed = false;
  const events = state.events.map((event, index) => {
    if (index >= before || event.kind !== "rename" || event.path !== at) return event;
    if (event.left !== undefined) return event;
    changed = true;
    return { ...event, left: left.fileId };
  });
  return changed ? { ...state, events } : state;
}

/**
 * FR-136, FR-018 (seeds 183 and 951): the device put file `written` at `at` after the first
 * `before` waiting vault events had reached the core, and holds another file there too, so those
 * events are kept as they are (`forgetEventsAt`). A rename among them from `at`, or of a folder
 * holding `at`, moved what stood there before: never `written`. Each such rename is marked with
 * the file (`PendingEvent.wrote`), so its recording moves the file the user moved, or the other
 * members of the folder, and records nothing for the file the device wrote.
 */
function markWrittenSince(
  state: DeviceState,
  before: number,
  at: VaultPath,
  written: FileId | null,
): DeviceState {
  if (written === null) return state;
  const { paths } = state.settings;
  let changed = false;
  const events = state.events.map((event, index) => {
    if (index >= before || event.kind !== "rename") return event;
    if (event.path !== at && !paths.isAncestor(event.path, at)) return event;
    if (event.wrote?.includes(written) === true) return event;
    changed = true;
    return { ...event, wrote: [...(event.wrote ?? []), written] };
  });
  return changed ? keepReceivedBefore(state, { ...state, events }) : state;
}

/**
 * The queue items that can stand for a file the device holds. A create a cold-start reconcile
 * froze (`reconciling`, FR-068) holds no path: its content is an offer, and the reconcile works
 * from the files the vault lists (seed 28).
 */
function heldQueue(queue: readonly QueueItem[]): readonly QueueItem[] {
  return queue.filter((item) => item.status !== "reconciling");
}

/** Whether a waiting rename of a folder holding `at` moved the file that left `at` (seed 609). */
function leftWithFolder(
  state: DeviceState,
  rename: Extract<PendingEvent, { kind: "rename" }>,
  at: VaultPath,
): boolean {
  return rename.path !== at && state.settings.paths.isAncestor(rename.path, at);
}

/**
 * The folder rename moved the file that left `at`, which the device never recorded, and every other
 * file under the folder; the written file came after it. So the rename still moves the others but
 * not the file now at `at`, and the file that left is a create where the rename put it.
 */
function folderLeftFrom(
  rename: Extract<PendingEvent, { kind: "rename" }>,
  at: VaultPath,
): PendingEvent[] {
  const movedTo = `${rename.toPath}${at.slice(rename.path.length)}` as VaultPath;
  return [
    { ...rename, except: [...(rename.except ?? []), at] },
    { kind: "create", path: movedTo, renamedFrom: at },
  ];
}

/** The single-file intent is applied: its pending values take effect and the intent goes. */
function finish(state: DeviceState, intent: VaultIntent): DeviceState {
  const store = storeOf(state);
  const draft = new Draft(store);
  draft.removeIntent(intent.intentId);
  const binding = bindingForIntent(store, intent);
  const carried = binding === null ? undefined : carriedWrite(store.intents, intent, binding);
  const recheck: VaultPath[] = [];
  if (binding !== null && carried !== undefined) {
    carryAlong(state, draft, binding, carried, intent.toPath as VaultPath);
  } else if (binding !== null) {
    if (intent.action === "remove") {
      const pending = binding.pending;
      // A delete a fetch found may lie behind the cursor already (seed 1132): the binding then ends
      // here, for no later page need come to end its tombstone.
      putTombstone(draft, {
        ...binding,
        tombstone: true,
        needsCurrent: false,
        pending: null,
        appliedSeq: seqMax(binding.appliedSeq, pending?.appliedSeq ?? binding.appliedSeq),
      });
      draft.removeMissing(binding.fileId);
      draft.removeExclusion(binding.fileId);
      clearOccupied(draft, binding.fileId);
      // Decision AV (2026-11-26): the file is gone on the server, so its refusal items end.
      recheck.push(...clearRefusalsOfDeletedFile(draft, binding.fileId));
      recordGoneBeside(state, draft, binding.fileId, intent.path);
    } else {
      const written = intent.action === "write";
      // FR-125: an entry deferred while a torn write waited for its copy is still to be fetched.
      const later = binding.pending !== null && binding.appliedSeq > binding.pending.appliedSeq;
      const moved = movedIn(binding, written);
      // The device has just put this file's content at the path, by its write or its move: it is
      // the file the local file there holds, after any other binding naming the path (`putHolder`).
      draft.putHolder(later ? { ...moved, needsCurrent: true } : moved);
      // A file written or moved no longer waits at its old path for an occupied target (rule 2a).
      clearOccupied(draft, binding.fileId);
      // Decision H: a pulled move into a folder the rules exclude ends the file's syncing here.
      if (!later && leaveSyncedSet(state, store, draft, binding, moved)) {
        draft.dropStagedIfUnused(intent.contentHash);
        return runEffects(endFinished(state, draft, binding), commitEffect(draft.transaction()));
      }
      if (written) {
        // A path refusal stands until an acknowledged fix of the path (FR-044, decision B2).
        for (const item of blockedOf(store.blocked, binding.fileId)) {
          if (!isPathRefusalItem(item)) draft.removeBlocked(item);
        }
        draft.removeMissing(binding.fileId);
        // The file's real content is now durably in place, so a quarantine, placeholder or
        // exclusion recorded for an earlier revision no longer stands in for it (FR-046, FR-049).
        draft.removeExclusion(binding.fileId);
      }
    }
  }
  draft.dropStagedIfUnused(intent.contentHash);
  return runEffects(
    prependEvents(
      endFinished(state, draft, binding),
      recheck.map((path) => ({ kind: "modify" as const, path })),
    ),
    commitEffect(draft.transaction()),
  );
}

/**
 * FR-119 (seeds 368 and 32): the device has just removed the local file at `at` itself, for the
 * pulled delete of file `removed`, so it knows the path is empty. Another file it holds
 * bound there has no local file either: it left with no event the device could act on. It is
 * recorded missing there, as the startup scan would record it, so a delete event at the path is
 * never taken for its delete and content saved there is a new file (FR-045, decision AA). A file
 * whose leaving a waiting event explains (a delete of the user's there, or a rename from the path
 * or of a folder holding it) is left to that event, as is one whose delete is queued or that an
 * intent is moving.
 */
function recordGoneBeside(state: DeviceState, draft: Draft, removed: FileId, at: VaultPath): void {
  const { paths } = state.settings;
  const explained = (event: PendingEvent): boolean =>
    event.kind === "delete"
      ? event.path === at && event.own !== true
      : event.kind === "rename" && (event.path === at || paths.isAncestor(event.path, at));
  const kept = state.kept.includes(at) && !(state.keptOwn ?? []).includes(at);
  if (kept || state.events.some(explained)) return;
  const queue = draft.queue();
  for (const other of bindingsNaming(draft.bindings(), at)) {
    if (!isLive(other) || other.fileId === removed) continue;
    if (neverHeld(other) || other.pending !== null) continue;
    if (hasMissingItem(draft.missing(), other.fileId)) continue;
    if (lastItemOn(queue, fileKey(other.fileId))?.kind === "delete") continue;
    draft.putMissing({ fileId: other.fileId, path: at, holdId: null });
  }
}

/**
 * Ends the job of a finished intent. A binding that left its path (moved, removed, or out of the
 * synced set) frees that path, so a file that was skipped because a kept local file occupied it,
 * and has an item naming the path (rule 2a), is fetched again once nothing the device keeps is
 * there. Seed 290: the other file's own fetch moved it off the path and nothing retried this one.
 * A path a real local file still occupies keeps its waiting files where they are.
 */
function endFinished(state: DeviceState, draft: Draft, old: Binding | null): DeviceState {
  const ended = endJob(state);
  if (old === null || state.work.fetchFailed.length === 0) return ended;
  const now = draft.binding(old.fileId);
  if (now !== null && isLive(now) && now.canonicalKey === old.canonicalKey) return ended;
  const store = {
    bindings: draft.bindings(),
    queue: draft.queue(),
    blocked: draft.blocked(),
    missing: draft.missing(),
  };
  const paths = state.settings.paths;
  const freed = new Set<FileId>();
  for (const item of store.blocked) {
    if (item.fileId === null || item.targetPath === null) continue;
    if (!ended.work.fetchFailed.includes(item.fileId)) continue;
    if (paths.canonicalKey(item.targetPath) !== old.canonicalKey) continue;
    if (!occupiedBy(store, paths, item.fileId, item.targetPath)) freed.add(item.fileId);
  }
  if (freed.size === 0) return ended;
  return changeWork(ended, { fetchFailed: ended.work.fetchFailed.filter((f) => !freed.has(f)) });
}

// Carrying a torn write along a move (rule 3, data-model 3.6, FR-125).

/** The `awaitingCopy` write of this binding's file, waiting at the binding's path, if any. */
function awaitingWriteOf(
  intents: readonly VaultIntent[],
  binding: Binding,
): VaultIntent | undefined {
  return intents.find((i) => i.path === binding.path && awaitsCopyOf(i, binding));
}

/** The `awaitingCopy` write a `move` intent carries along, if it is such a move. */
function carriedWrite(
  intents: readonly VaultIntent[],
  intent: VaultIntent,
  binding: Binding,
): VaultIntent | undefined {
  if (intent.action !== "move" || intent.toPath === null) return undefined;
  return awaitingWriteOf(intents, binding);
}

/**
 * Rule 3 for a file whose kept local content is a torn write's bytes, waiting for its conflict copy:
 * the bytes are carried along the move with a `move` intent that expects them. The binding keeps
 * the write's pending values, which the move does not take: only its path follows the file when
 * the move is applied. Returns null when the file has no such write, so it is not carried.
 */
export function carryTornWrite(
  state: DeviceState,
  draft: Draft,
  binding: Binding,
  to: VaultPath,
  local: ContentHash,
): DeviceState | null {
  if (binding.pending === null || awaitingWriteOf(draft.intents(), binding) === undefined) {
    return null;
  }
  const intent: VaultIntent = {
    intentId: nextIntentId({ ...draft.base, intents: draft.intents() }),
    action: "move",
    fileId: binding.fileId,
    path: binding.path,
    toPath: to,
    contentHash: null,
    expectedSource: local,
    expectedTarget: "absent",
    started: false,
    awaitingCopy: false,
    waiting: false,
    steps: null,
    nextStep: toSafeCount(0),
  };
  draft.putIntent(intent);
  draft.putBinding(binding);
  return startIntent(state, draft, intent.intentId, "page");
}

/**
 * The torn bytes are at `to`. The same commit moves the binding there and updates the waiting
 * write's path and its pending path (data-model 3.6), so the write finishes at `to` once its copy
 * is acknowledged. The file stays `needsCurrent` for the entry that moved it.
 */
function carryAlong(
  state: DeviceState,
  draft: Draft,
  binding: Binding,
  write: VaultIntent,
  to: VaultPath,
): void {
  const pending = binding.pending as NonNullable<Binding["pending"]>;
  const canonicalKey = state.settings.paths.canonicalKey(to);
  draft.putIntent({ ...write, path: to, toPath: null });
  draft.putBinding({
    ...binding,
    path: to,
    canonicalKey,
    needsCurrent: true,
    pending: { ...pending, path: to, canonicalKey },
  });
  clearOccupied(draft, binding.fileId);
}

/** True when this intent is a move carrying a torn write along. */
function carries(store: DeviceStoreSnapshot, intent: VaultIntent): boolean {
  const binding = bindingForIntent(store, intent);
  return binding !== null && carriedWrite(store.intents, intent, binding) !== undefined;
}

/**
 * A move carrying a torn write failed. The bytes stay where they are, with their write and its
 * pending values, which finish there once the copy is acknowledged; the file stays `needsCurrent`,
 * so the entry that moved it is fetched again afterwards.
 */
function carryFailed(state: DeviceState, intent: VaultIntent): DeviceState {
  const draft = new Draft(storeOf(state));
  draft.removeIntent(intent.intentId);
  return runEffects(endJob(state), commitEffect(draft.transaction()));
}

/** One step of a group move is applied. `nextStep` advances durably (data-model 3.6). */
function stepDone(state: DeviceState, job: IntentJob, intent: VaultIntent): DeviceState {
  // A member back at its source from a temporary path, or whose temporary copy was discarded, is
  // deferred, not moved (section 5.5).
  const steps = (intent.steps ?? []).map((step, index) =>
    index === intent.nextStep && step.state !== "deferred"
      ? {
          ...step,
          state: isMoveBack(step) || isDiscard(step) ? ("deferred" as const) : ("done" as const),
        }
      : step,
  );
  return nextStep(state, job, intent, steps, new Draft(storeOf(state)));
}

/**
 * A step still to apply: a pending step, a member's arrival from its temporary path, or the removal
 * of a temporary copy.
 */
function runnable(step: GroupMoveStep): boolean {
  return step.state === "pending" || step.state === "at-temporary" || isDiscard(step);
}

/** Advances past the current step and commits; ends the group when no step is left. */
function nextStep(
  state: DeviceState,
  job: IntentJob,
  intent: VaultIntent,
  steps: readonly GroupMoveStep[],
  draft: Draft,
): DeviceState {
  let index = intent.nextStep + 1;
  while (index < steps.length && !runnable(steps[index] as GroupMoveStep)) index++;
  if (index >= steps.length) return finishGroup(state, intent, steps, draft);
  return applyStep(state, job, { ...intent, steps, nextStep: toSafeCount(index) }, draft);
}

/** Commits the group as it now stands and applies the step `nextStep` names. */
function applyStep(
  state: DeviceState,
  job: IntentJob,
  intent: VaultIntent,
  draft: Draft,
): DeviceState {
  draft.putIntent(intent);
  // Each step has its own count: the events received before it was handed to the vault, as they
  // are after an earlier step rewrote some (`forgetEventsBeforeStep`).
  const apply: IntentJob = {
    ...job,
    stage: "finish",
    failure: null,
    eventsBeforeApply: state.events.length,
  };
  return startJob(state, apply, [
    ...commitEffect(draft.transaction()),
    { kind: "vault-apply", intent },
  ]);
}

/**
 * Ends a group. A member whose every step is done takes its pending values. A deferred member that
 * still holds pending values waits, with the others, in a new `waiting` group (section 5.5).
 */
function finishGroup(
  state: DeviceState,
  intent: VaultIntent,
  steps: readonly GroupMoveStep[],
  draft: Draft,
): DeviceState {
  draft.removeIntent(intent.intentId);
  const waiting: GroupMoveStep[] = [];
  for (const file of groupFiles(steps)) {
    const binding = draft.binding(file);
    if (binding === null || binding.pending === null) continue;
    const own = steps.filter((step) => step.fileId === file);
    if (own.every((step) => step.state === "done")) {
      const moved = movedIn(binding, false);
      // The group's steps moved this member's file to its path (`putHolder`).
      draft.putHolder(moved);
      clearOccupied(draft, file);
      // Decision H: a member moved into a folder the rules exclude leaves the synced set here.
      leaveSyncedSet(state, storeOf(state), draft, binding, moved);
      continue;
    }
    const pending = binding.pending;
    draft.putBinding({ ...binding, appliedSeq: seqMax(binding.appliedSeq, pending.appliedSeq) });
    const index = (own[0] as GroupMoveStep).memberIndex;
    waiting.push(waitingStep(file, binding.path, pending.path, binding.baseHash, index));
  }
  if (waiting.length > 0) {
    const id = nextIntentId({ ...storeOf(state), intents: draft.intents() });
    draft.putIntent(waitingIntent(id, waiting));
  }
  return runEffects(endJob(state), commitEffect(draft.transaction()));
}

/** A recordable change found at `path`, recorded before anything else (FR-050). */
function recordAt(kind: PendingEvent["kind"], path: VaultPath): PendingEvent {
  return kind === "delete" ? { kind, path } : { kind: kind as "create" | "modify", path };
}

/**
 * A write to a new path of a file with no local copy: it expected nothing at the old path and puts
 * its bytes only at the new one. Content found at the old path after a restart was never this
 * write's, so it is no torn write (FR-125): copying it would send the user's own file as a copy of
 * the server's file, and finishing the write afterwards would remove it.
 */
function foundBesideWrite(intent: VaultIntent): boolean {
  return intent.toPath !== null && intent.expectedSource === "absent";
}

/** The source of a failed expectation has been read again, so the failure can be placed. */
function onProbed(
  state: DeviceState,
  job: IntentJob,
  source: ContentHash | null,
  env: DeviceEnv,
): DeviceState {
  const intent = intentOf(state, job.intentId);
  if (intent === null) return endJob(state);
  const landing = source === null ? null : resumedLanding(job, intent);
  if (landing !== null && source !== null && source !== landing.from) {
    const read: IntentJob = { ...job, stage: "probe-target", source };
    return startJob(state, read, [{ kind: "vault-hash", path: landing.at }]);
  }
  return placeFailure(state, job, intent, source, env);
}

/**
 * Where a resumed move, or the arrival of a write at a new path, may have put its file before the
 * crash, with the bytes it took from its source and those it put there (data-model 3.6; seed 1739).
 * Null for anything else: an intent not found started, a later step of a resumed group, a step
 * through a temporary path, a target that was not expected absent, and an expected absent source.
 */
function resumedLanding(
  job: IntentJob,
  intent: VaultIntent,
): { readonly at: VaultPath; readonly from: ContentHash; readonly hash: ContentHash } | null {
  if (job.origin !== "resume" || job.resumedStep !== intent.nextStep) return null;
  if (intent.steps !== null) {
    const step = intent.steps[intent.nextStep];
    if (step === undefined || step.state !== "pending" || step.temporaryPath !== null) return null;
    if (step.expectedTarget !== "absent" || step.expectedSource === "absent") return null;
    return { at: step.toPath, from: step.expectedSource, hash: step.expectedSource };
  }
  if (intent.toPath === null || intent.toPath === intent.path) return null;
  if (intent.expectedTarget !== "absent" || intent.expectedSource === "absent") return null;
  const hash = intent.action === "move" ? intent.expectedSource : intent.contentHash;
  if (hash === null) return null;
  return { at: intent.toPath, from: intent.expectedSource, hash };
}

/**
 * FR-125, data-model 3.6 (seed 1739): a resumed move found other content at its source. When its
 * target, expected absent, holds exactly the bytes the move puts there, the move had landed before
 * the crash, and what stands at the source came there while the device was down: it is a file of its
 * own, which the startup scan finds, and the moved file is bound where the move put it. The same test
 * tells a move whose source is gone (`already-applied`). Otherwise the failure is placed as before.
 */
function onTargetProbed(
  state: DeviceState,
  job: IntentJob,
  target: ContentHash | null,
  env: DeviceEnv,
): DeviceState {
  const intent = intentOf(state, job.intentId);
  if (intent === null) return endJob(state);
  const { source = null, ...rest } = job;
  const landing = resumedLanding(job, intent);
  if (landing !== null && target === landing.hash) {
    return intent.steps === null ? finish(state, intent) : stepDone(state, rest, intent);
  }
  return placeFailure(state, rest, intent, source, env);
}

/**
 * FR-045 with FR-125 (user-choices seed 1400): a write found started at restart found other bytes at a path the
 * rules exclude by now. They may be the user's save there, made under the rule, so they are no conflict copy
 * to send: they stay as the user's own file, and the write's file is one the device holds nothing of.
 * Torn bytes are never taken for that file's content either: once the rules include the path they are a
 * new file's, and the server's file is fetched beside them. Null where the rules sync the path.
 */
function keptUnderRuleAtWrite(state: DeviceState, intent: VaultIntent): DeviceState | null {
  if (!excludedByRules(state, intent.path)) return null;
  const store = storeOf(state);
  const draft = new Draft(store);
  draft.removeIntent(intent.intentId);
  const binding = bindingForIntent(store, intent);
  if (binding !== null) {
    const to = intent.toPath !== null && isSyncedPath(state, intent.toPath) ? intent.toPath : null;
    const path = to ?? binding.path;
    draft.putBinding({
      ...deferred(binding),
      path,
      canonicalKey: state.settings.paths.canonicalKey(path),
      heldContentSeq: 0n as Seq,
      lastAck: null,
    });
  }
  return runEffects(endJob(state), commitEffect(draft.transaction()));
}

/** A failed expectation whose source, and for a resumed move its target, has been read. */
function placeFailure(
  state: DeviceState,
  job: IntentJob,
  intent: VaultIntent,
  source: ContentHash | null,
  env: DeviceEnv,
): DeviceState {
  if (intent.steps !== null) return groupFailure(state, job, intent, source, env);
  const store = storeOf(state);
  if (carries(store, intent)) return carryFailed(state, intent);
  if (
    job.origin === "resume" &&
    intent.action === "write" &&
    source !== null &&
    source !== intent.expectedSource &&
    source !== intent.contentHash &&
    !foundBesideWrite(intent)
  ) {
    const kept = keptUnderRuleAtWrite(state, intent);
    if (kept !== null) return kept;
    // FR-125: a write found started at restart found bytes matching neither side. They are
    // never recorded as an edit or create, and never overwritten: they are staged, and the intent
    // waits, as an unacknowledged edit, for the conflict copy that preserves them.
    const read: IntentJob = { ...job, stage: "torn-read", failure: null };
    return startJob(state, read, [{ kind: "vault-read", path: intent.path }]);
  }
  const binding = bindingForIntent(store, intent);
  const draft = new Draft(store);
  draft.removeIntent(intent.intentId);
  let next = endJob(state);
  const events: PendingEvent[] = [];
  const notices: PlannedDeviceEffect[] = [];
  if (binding !== null) {
    const fresh = binding.lastAck === null && binding.heldContentSeq === 0n;
    if (job.origin === "resume" && source !== null && foundBesideWrite(intent)) {
      // The write ends and the file waits to be fetched again. The file at the old path was put
      // there since: a never-held file has none there, so it is recorded as a new one, and whether
      // it is a missing file returning is the startup scan's to say (decision F2).
      draft.putBinding(deferred(binding));
      if (fresh) events.push(recordAt("create", intent.path));
      next = waitsForPull(next, binding.fileId);
    } else if (intent.action === "write" && intent.expectedSource === "absent" && fresh) {
      // A new file's path holds a local file this device has not recorded: record it, and leave
      // the server's file to be fetched once the path is free (rule 2a).
      draft.putBinding({ ...deferred(binding), heldContentSeq: 0n as Seq, lastAck: null });
      events.push(recordAt("create", intent.toPath ?? intent.path));
      // Rule 2a (seed 329): the file is bound at its old path and a file the device keeps stands
      // at its server path. It reports why it is not there, as a file held once would.
      if (
        intent.toPath !== null &&
        occupiedBy(store, state.settings.paths, binding.fileId, intent.toPath)
      ) {
        notices.push(...recordOccupied(draft, binding, intent.toPath));
      }
      // Bound where the write was aimed, the file keeps no item from an older path (seed 50).
      clearOccupiedElsewhere(draft, binding.fileId, binding.path);
      next = waitsForPull(next, binding.fileId);
    } else if (source === null && intent.expectedSource !== "absent") {
      // FR-144: the file left its source before the step ran.
      const [taken, wasKept] = takeKept(next, intent.path);
      next = taken;
      if (wasKept) {
        draft.putBinding({ ...binding, pending: null });
        queueDelete(draft, env, { kind: "file", binding: { ...binding, pending: null } }, false);
      } else {
        draft.putBinding(deferred(binding));
        draft.putMissing({ fileId: binding.fileId, path: binding.path, holdId: null });
      }
    } else if ((source ?? "absent") === intent.expectedSource && intent.toPath !== null) {
      // The source is as expected (absent too, for a missing file fetched to its new path), so
      // the target is occupied by content the device must keep. A file the device holds stays at
      // its path with a blocked item naming the occupied target (rule 2a, FR-049, owner decision
      // of 2026-11-22).
      draft.putBinding(deferred(binding));
      events.push(recordAt("create", intent.toPath));
      if (!fresh) notices.push(...recordOccupied(draft, binding, intent.toPath));
      next = waitsForPull(next, binding.fileId);
    } else if (source !== null && intent.toPath !== null && leftUnderRule(state, intent, binding)) {
      // User-choices seeds 590 and 213: the user saved at a path the rules exclude, so the bytes are
      // recorded nowhere and no later step would move the file. They stay, as the user's own file under
      // the rule (decisions H and M), and the server's file is fetched where the server has it.
      draft.removeExclusion(binding.fileId);
      draft.putBinding({
        ...deferred(binding),
        path: intent.toPath,
        canonicalKey: state.settings.paths.canonicalKey(intent.toPath),
        heldContentSeq: 0n as Seq,
        lastAck: null,
      });
    } else {
      draft.putBinding(deferred(binding));
      events.push(recordAt("modify", intent.path));
    }
  }
  return runEffects(prependEvents(next, events), [
    ...commitEffect(draft.transaction()),
    ...notices,
  ]);
}

/**
 * A move to a synced path found other bytes than it expected at a path the rules exclude: the user saved
 * there under the rule, and the device records nothing of it. No operation of the file is queued, and no
 * torn bytes wait for their copy.
 */
function leftUnderRule(state: DeviceState, intent: VaultIntent, binding: Binding): boolean {
  const store = storeOf(state);
  return (
    intent.action === "move" &&
    intent.toPath !== null &&
    binding.path === intent.path &&
    itemsOnKey(store.queue, fileKey(binding.fileId)).length === 0 &&
    !awaitsCopyAt(store, intent.path) &&
    excludedByRules(state, intent.path) &&
    isSyncedPath(state, intent.toPath)
  );
}

/**
 * The file's target path is taken by a local file the device keeps, and that file may stay there
 * after its own create is acknowledged (a move of it refused as `path-collision`, FR-044). Fetching
 * again at once would find the path taken again, so the file waits, marked `needsCurrent`, for the
 * next pull or retry, as a fetch blocked by a local obstacle does (rule 2a, FR-049, FR-050).
 */
function waitsForPull(state: DeviceState, file: Binding["fileId"]): DeviceState {
  return state.work.fetchFailed.includes(file)
    ? state
    : changeWork(state, { fetchFailed: [...state.work.fetchFailed, file] });
}

/**
 * True when another file the device holds is bound at `target`. A file whose delete is held on the
 * server is not one (it has no local file), and a local file only queued or refused as a create is
 * left to the waiting group as before.
 */
function heldByOther(
  state: DeviceState,
  draft: Draft,
  file: GroupMoveStep["fileId"],
  target: VaultPath,
): boolean {
  const key = state.settings.paths.canonicalKey(target);
  const missing = draft.missing();
  return bindingsAtKey(draft.bindings(), key).some(
    (b) => isLive(b) && b.fileId !== file && !neverHeld(b) && !deleteHeld({ missing }, b),
  );
}

function groupFailure(
  state: DeviceState,
  job: IntentJob,
  intent: VaultIntent,
  source: ContentHash | null,
  env: DeviceEnv,
): DeviceState {
  const steps = [...(intent.steps ?? [])];
  const step = steps[intent.nextStep];
  if (step === undefined) return endJob(state);
  if (step.state === "at-temporary") return arrivalFailure(state, job, intent, source);
  if (isDiscard(step)) {
    // Removing a temporary copy expects nothing in the vault: the member stays deferred.
    steps[intent.nextStep] = { ...step, state: "deferred" };
    return nextStep(state, { ...job, failure: null }, intent, steps, new Draft(storeOf(state)));
  }
  const draft = new Draft(storeOf(state));
  let next: DeviceState = state;
  const events: PendingEvent[] = [];
  const notices: PlannedDeviceEffect[] = [];
  const binding = draft.binding(step.fileId);
  const expected = step.expectedSource;
  deferMember(steps, step.fileId);
  if (source === null && expected !== "absent") {
    // FR-144: a member whose file is absent leaves the group, and never waits for it.
    const [taken, wasKept] = takeKept(next, step.fromPath);
    next = taken;
    if (binding !== null) {
      if (wasKept) {
        const plain = { ...binding, pending: null };
        draft.putBinding(plain);
        queueDelete(draft, env, { kind: "file", binding: plain }, false);
      } else {
        draft.putBinding(deferred(binding));
        draft.putMissing({ fileId: binding.fileId, path: binding.path, holdId: null });
      }
    }
  } else {
    // The differing content is recorded, and the member waits at its current path together with
    // every member whose target depends on that path (section 5.5).
    events.push(recordAt(source === expected ? "create" : "modify", unexpectedAt(step, source)));
    if (binding !== null && source !== expected) {
      draft.putBinding({ ...binding, needsCurrent: true });
    }
    deferDependents(steps, [step.fromPath], state.settings.paths);
    // Rule 2a (FR-049, owner decision of 2026-11-22; seeds 102, 415): the target holds a file the
    // device keeps, so this member alone stays at its path, marked needsCurrent, with a blocked item
    // naming the occupied target, and waits for the path to be free, as a single file's entry does.
    // It leaves the group: with no pending values it is not part of the waiting group either.
    // Any file at a target outside the synced set is one the device keeps (decision H; seed 4896): it
    // is never recorded, so no acknowledgement ever frees the path.
    if (
      binding !== null &&
      source === expected &&
      (heldByOther(state, draft, step.fileId, step.toPath) || !isSyncedPath(state, step.toPath))
    ) {
      const fresh = binding.lastAck === null && binding.heldContentSeq === 0n;
      draft.putBinding(
        fresh ? { ...deferred(binding), heldContentSeq: 0n as Seq } : deferred(binding),
      );
      if (!fresh) notices.push(...recordOccupied(draft, binding, step.toPath));
      next = waitsForPull(next, step.fileId);
    }
  }
  const withEvents = planEffects(prependEvents(next, events), notices);
  return nextStep(withEvents, { ...job, failure: null }, intent, steps, draft);
}

/** Where a failed step found content the device must keep: its target when its source matched. */
function unexpectedAt(step: GroupMoveStep, source: ContentHash | null): VaultPath {
  return source === step.expectedSource ? step.toPath : step.fromPath;
}

/** Marks every step of a member deferred, so none of them runs. */
function deferMember(steps: GroupMoveStep[], file: GroupMoveStep["fileId"]): void {
  steps.forEach((s, index) => {
    if (s.fileId === file && s.state !== "done") steps[index] = { ...s, state: "deferred" };
  });
}

/**
 * A member arriving from its temporary path failed. If its target is taken, the content there is
 * recorded and the member moves back to its source, then waits. If its source is taken too, or its
 * copy is gone, the server holds the content: the temporary copy is discarded and the member leaves
 * the group, marked `needsCurrent` to be fetched again (section 5.5).
 */
function arrivalFailure(
  state: DeviceState,
  job: IntentJob,
  intent: VaultIntent,
  found: ContentHash | null,
): DeviceState {
  const steps = [...(intent.steps ?? [])];
  const index = intent.nextStep;
  const step = steps[index] as GroupMoveStep;
  const draft = new Draft(storeOf(state));
  const binding = draft.binding(step.fileId);
  if (found === null || isMoveBack(step)) {
    // The discard step is committed with the binding, so a crash at any point resumes it.
    steps[index] = { ...step, state: "discard" };
    if (binding !== null) draft.putBinding(refetched(state, draft, steps, binding));
    // Whatever now fills the source is recorded for the file the device holds there, never for
    // this member. A source another member of the group moved onto needs no recording.
    const events: PendingEvent[] =
      found === null || claimedByOther(state, draft, steps, step.fileId, step.fromPath)
        ? []
        : [recordAt("create", step.fromPath)];
    return applyStep(prependEvents(state, events), job, { ...intent, steps }, draft);
  }
  steps[index] = { ...step, toPath: step.fromPath };
  deferDependents(steps, [step.fromPath], state.settings.paths);
  const next = prependEvents(state, [recordAt("create", step.toPath)]);
  return applyStep(next, job, { ...intent, steps }, draft);
}

/**
 * True when another live binding holds `path` once the group ends: a member whose steps all run
 * holds its target, and any other file holds the path it is at now.
 */
function claimedByOther(
  state: DeviceState,
  draft: Draft,
  steps: readonly GroupMoveStep[],
  file: GroupMoveStep["fileId"],
  path: VaultPath,
): boolean {
  const paths = state.settings.paths;
  return draft.bindings().some((b) => {
    if (!isLive(b) || b.fileId === file) return false;
    const own = steps.filter((s) => s.fileId === b.fileId);
    const arrives =
      b.pending !== null &&
      own.length > 0 &&
      own.every((s) => s.state !== "deferred" && !isDiscard(s) && !isMoveBack(s));
    return paths.sameKey(arrives && b.pending !== null ? b.pending.path : b.path, path);
  });
}

/**
 * A member whose temporary copy is discarded holds no content in the vault. Its binding takes the
 * server's path, or keeps its source when another file holds that path, and is marked
 * `needsCurrent` as holding no content of its own (`lastAck` null, `heldContentSeq` 0). So whatever
 * file the user has at that path is recorded as that file's create and never as this member's edit,
 * and the member is fetched once the path is free, as for rule 2a.
 */
function refetched(
  state: DeviceState,
  draft: Draft,
  steps: readonly GroupMoveStep[],
  binding: Binding,
): Binding {
  const pending = binding.pending;
  const claimed = (p: VaultPath) => claimedByOther(state, draft, steps, binding.fileId, p);
  const toServer = pending !== null && (!claimed(pending.path) || claimed(binding.path));
  return {
    ...binding,
    base: pending?.base ?? binding.base,
    baseHash: pending?.baseHash ?? binding.baseHash,
    path: toServer ? pending.path : binding.path,
    canonicalKey: toServer ? pending.canonicalKey : binding.canonicalKey,
    appliedSeq: seqMax(binding.appliedSeq, pending?.appliedSeq ?? binding.appliedSeq),
    heldContentSeq: 0n as Seq,
    lastAck: null,
    needsCurrent: true,
    pending: null,
  };
}

/** The path a write or move puts a file at, or null for an intent that only removes. */
function targetOf(intent: VaultIntent): VaultPath | null {
  if (intent.steps !== null) {
    // Leaving for a temporary path outside the vault, or discarding a temporary copy, puts nothing
    // in the vault.
    const step = intent.steps[intent.nextStep];
    return step === undefined || isOutbound(step) || isDiscard(step) ? null : step.toPath;
  }
  if (intent.action === "write") return intent.toPath ?? intent.path;
  if (intent.action === "move") return intent.toPath;
  return null;
}

/**
 * Rule 6: a local file at an ancestor or descendant of the target blocks the write. The device keeps
 * that file, records a blocked item for the server's file, marks it `needsCurrent` and advances
 * (FR-049). Any other I/O failure leaves the intent to be retried.
 */
function onListedForObstacle(
  state: DeviceState,
  job: IntentJob,
  files: readonly LocalFileInfo[],
): DeviceState {
  const intent = intentOf(state, job.intentId);
  if (intent === null) return endJob(state);
  const target = targetOf(intent);
  if (target === null || obstacleFor(state, files, target) === null) {
    return ioFailure(state, intent, job.origin);
  }
  const store = storeOf(state);
  if (carries(store, intent)) return carryFailed(state, intent);
  const draft = new Draft(store);
  const file =
    intent.steps !== null
      ? (intent.steps[intent.nextStep]?.fileId ?? null)
      : (bindingForIntent(store, intent)?.fileId ?? null);
  const binding = file === null ? null : draft.binding(file);
  draft.putBlocked({
    path: target,
    reason: "local-obstacle",
    fileId: file,
    operationId: null,
    contentHash: null,
    targetPath: null,
  });
  const notice = {
    kind: "notify-user" as const,
    code: "blocked-item",
    detail: { path: target, file, reason: "local-obstacle" },
  };
  if (intent.steps !== null) {
    // The member keeps its source and leaves the group, so members whose targets depend on that
    // source wait. A member out at its temporary path first returns to its source.
    const steps = [...intent.steps];
    const step = steps[intent.nextStep] as GroupMoveStep;
    const back = step.state === "at-temporary" && !isMoveBack(step);
    if (isMoveBack(step)) {
      // Its source is blocked too: the temporary copy is discarded, as for an occupied source.
      steps[intent.nextStep] = { ...step, state: "discard" };
      if (binding !== null) draft.putBinding(refetched(state, draft, steps, binding));
      // The notice goes first: the next apply is the effect whose result the job receives.
      const noticed = planEffects(state, [notice]);
      return applyStep(noticed, { ...job, failure: null }, { ...intent, steps }, draft);
    }
    if (binding !== null) draft.putBinding(deferred(binding));
    if (back) steps[intent.nextStep] = { ...step, toPath: step.fromPath };
    else deferMember(steps, step.fileId);
    deferDependents(steps, [step.fromPath], state.settings.paths);
    const noticed = planEffects(state, [notice]);
    return back
      ? applyStep(noticed, { ...job, failure: null }, { ...intent, steps }, draft)
      : nextStep(noticed, { ...job, failure: null }, intent, steps, draft);
  }
  draft.removeIntent(intent.intentId);
  if (binding !== null) {
    const fresh = binding.lastAck === null && binding.heldContentSeq === 0n;
    draft.putBinding(
      fresh ? { ...deferred(binding), heldContentSeq: 0n as Seq } : deferred(binding),
    );
  }
  // The obstacle is still there, so fetching again now would block again: the file waits for the
  // next pull, as a failed fetch does, and the run does not spin (review P7-M2, FR-066).
  const ended = file === null ? endJob(state) : waitsForPull(endJob(state), file);
  return runEffects(ended, [...commitEffect(draft.transaction()), notice]);
}

/** A listed local file at an ancestor or descendant of `target`, if any. */
export function obstacleFor(
  state: DeviceState,
  files: readonly LocalFileInfo[],
  target: VaultPath,
): VaultPath | null {
  const { paths } = state.settings;
  for (const file of files) {
    if (paths.isAncestor(file.path, target) || paths.isAncestor(target, file.path)) {
      return file.path;
    }
  }
  return null;
}

// Torn writes (FR-125).

/** The torn bytes are read. Nothing there now leaves the intent to be resumed as it stands. */
function onTornRead(state: DeviceState, job: IntentJob, bytes: Uint8Array | null): DeviceState {
  if (bytes === null) return endJob(state);
  const next: IntentJob = { ...job, stage: "torn-hash", torn: { bytes, hash: null } };
  return startJob(state, next, [{ kind: "hash-content", bytes }]);
}

function onTornHashed(state: DeviceState, job: IntentJob, hash: ContentHash): DeviceState {
  const intent = intentOf(state, job.intentId);
  const bytes = job.torn?.bytes;
  if (intent === null || bytes === undefined) return endJob(state);
  // Content that now matches a side is no torn write: the intent is resumed as it stands.
  if (hash === intent.expectedSource || hash === intent.contentHash) return endJob(state);
  const next: IntentJob = { ...job, stage: "torn-stage", torn: { bytes, hash } };
  return startJob(state, next, [{ kind: "stage-content", hash, bytes }]);
}

/**
 * The torn bytes are durable under their hash. One commit queues the conflict copy that preserves
 * them and sets `awaitingCopy` (data-model 3.6).
 */
function onTornStaged(state: DeviceState, job: IntentJob, env: DeviceEnv): DeviceState {
  const store = storeOf(state);
  const intent = intentOf(state, job.intentId);
  const torn = job.torn;
  if (intent === null || torn === undefined || torn.hash === null) return endJob(state);
  const draft = new Draft(store);
  const binding = bindingForIntent(store, intent);
  if (binding !== null && movedInHolds(store, binding, intent.path)) {
    // Seed 708: the user moved another file the device holds onto the path after this write began,
    // and the device recorded that move. The bytes at the path are that file's, never torn bytes of
    // this write, so no copy is made of them, and the write is not resumed, which would replace them
    // (the resumed write expects exactly the bytes it found). The write ends and the file waits,
    // marked needsCurrent and never held, for the path to be free (owner decision B, rule 2a).
    return endedOrDeferred(state, draft, intent, binding);
  }
  if (binding !== null && createCarries(store, intent.path, torn.hash)) {
    // Seed 980: the bytes are the content of a create the user queued at the path, so they are
    // already accounted for and no copy is made. They are the user's unsent file, so the write is
    // not resumed either: resumed over them it would replace them with the other file's content
    // (owner rule: never overwrite unsent user content, 2026-11-28). The write ends and the file
    // waits, marked needsCurrent and never held, as in the moved-in case above; the create keeps
    // the path and is sent as it is.
    return endedOrDeferred(state, draft, intent, binding);
  }
  const fresh = binding !== null && binding.lastAck === null && binding.heldContentSeq === 0n;
  if (binding !== null && fresh && !isSyncedPath(state, intent.path)) {
    // Decision BP with I: the rules exclude the path by now, so what the user put there is not
    // synced, and nothing of a file the device never held is written there. The file waits, and is
    // recorded as excluded when it is fetched.
    return endedOrDeferred(state, draft, intent, binding);
  }
  draft.putIntent({ ...intent, awaitingCopy: true });
  if (binding !== null) {
    const base = fresh ? (binding.pending?.base ?? binding.base) : binding.base;
    draft.putItem(tornCopyItem(env, store, binding.fileId, base, torn.hash, torn.bytes.length));
  }
  return runEffects(endJob(state), commitEffect(draft.transaction()));
}

/**
 * A write that ends without being applied (the two deferral branches of `onTornStaged`). The file
 * waits as a file never held, for a pull to fetch it, unless a pulled delete of it was applied
 * while the write waited and no later entry of it has been (`deleteSeenAt` stands at `appliedSeq`):
 * the server's file is gone, so the binding ends as a tombstone, with no local write and no request.
 */
function endedOrDeferred(
  state: DeviceState,
  draft: Draft,
  intent: VaultIntent,
  binding: Binding,
): DeviceState {
  draft.removeIntent(intent.intentId);
  if (binding.deleteSeenAt === undefined || binding.deleteSeenAt < binding.appliedSeq) {
    draft.putBinding(deferred(binding));
    return runEffects(
      waitsForPull(endJob(state), binding.fileId),
      commitEffect(draft.transaction()),
    );
  }
  const recheck = putTombstone(
    draft,
    { ...binding, tombstone: true, needsCurrent: false, pending: null },
    true,
  );
  draft.removeMissing(binding.fileId);
  return runEffects(
    prependEvents(
      endJob(state),
      recheck.map((path) => ({ kind: "modify" as const, path })),
    ),
    commitEffect(draft.transaction()),
  );
}

/**
 * True when another file the device holds stands at `path` by a recorded user move: of the live
 * bindings there other than the write's own `binding`, the one that holds the path
 * (`holderAt`) is held, not marked to be fetched, has no delete queued as its newest operation,
 * and carries a local write order, which the device stamps only when it records a file onto a path
 * another live binding names (`Draft.putHolder`). The write's own binding names the path from the
 * start, so the stamp is a move recorded after the write began. A move recorded before it leaves
 * the path's bytes as the write's expected source, so the write finds no torn bytes. Bytes are
 * never compared.
 */
function movedInHolds(store: DeviceStoreSnapshot, binding: Binding, path: VaultPath): boolean {
  const named = bindingsNaming(store.bindings, path);
  const others = named.filter((b) => b.fileId !== binding.fileId);
  const holder = holderAt({ ...store, bindings: others }, path);
  return (
    holder !== null &&
    holder.path === path &&
    holder.pending === null &&
    holder.localOrder !== undefined &&
    !neverHeld(holder) &&
    lastItemOn(store.queue, fileKey(holder.fileId))?.kind !== "delete"
  );
}

/**
 * True when a live create of this device queued at `path` carries exactly the bytes with `hash`
 * as its newest content. A save the user made there that differs is not carried, so its bytes are
 * still copied (FR-125).
 */
function createCarries(store: DeviceStoreSnapshot, path: VaultPath, hash: ContentHash): boolean {
  const create = liveCreateAt(store.queue, path);
  return (
    create !== null && latestLocalHash(store.queue, createKey(create.operationId), null) === hash
  );
}

function tornCopyItem(
  env: DeviceEnv,
  store: DeviceStoreSnapshot,
  file: Binding["fileId"],
  base: Binding["base"],
  hash: ContentHash,
  size: number,
): QueueItem {
  return {
    operationId: newOperationId(env),
    position: nextPosition(store),
    kind: "conflict-copy",
    status: "recorded",
    target: { kind: "file", file },
    base,
    contentHash: hash,
    contentSize: toByteSize(size),
    deviceVersionHash: null,
    deviceVersionSize: null,
    derivedFromHash: null,
    derivedFromPath: null,
    staleRounds: toSafeCount(0),
    movedOutOfSyncedSet: false,
    fromQueuedOperation: false,
  };
}

/**
 * FR-125: called when a conflict copy is acknowledged. When it is the copy an `awaitingCopy` write
 * of the same file waits for, the intent now expects the path to hold those torn bytes and is
 * resumed from its own staged content, and the local file is not adopted as the copy: the copy
 * arrives as its own file with the next pull. Returns whether it was that copy. A path whose
 * content is to be read again is added to `recheck`.
 */
export function tornCopyAcknowledged(
  state: DeviceState,
  draft: Draft,
  item: QueueItem,
  recheck: VaultPath[],
): boolean {
  const target = item.target;
  if (item.kind !== "conflict-copy" || target.kind !== "file" || item.contentHash === null) {
    return false;
  }
  const binding = draft.binding(target.file);
  if (binding === null || !isLive(binding)) return false;
  const intent = draft
    .intents()
    .find((i) =>
      binding.pending === null
        ? i.awaitingCopy && i.action === "write" && i.fileId === binding.fileId
        : awaitsCopyOf(i, binding),
    );
  if (intent === undefined) return false;
  if (intent.path !== binding.path) {
    // The user moved the file, and the torn bytes with it, away from the path the write is at
    // (seeds 3979, 5899): nothing is left there to finish, so the wait ends and the copy is
    // decided as any other. The file stays marked for its current content. What the user saved
    // in it while the wait kept it from being recorded is read now.
    draft.removeIntent(intent.intentId);
    recheck.push(binding.path);
    draft.putBinding(deferred(binding));
    return false;
  }
  if (binding.pending === null) {
    // The file no longer carries the write's pending values (the user deleted it meanwhile, seed
    // 978): nothing is left to finish, so the wait ends and nothing is written.
    draft.removeIntent(intent.intentId);
    return true;
  }
  if (
    binding.lastAck === null &&
    binding.heldContentSeq === 0n &&
    !isSyncedPath(state, intent.path)
  ) {
    // Decision BP with I: the rules came to exclude the path while the write waited, so the write
    // of a file the device never held is not finished over what stands there.
    draft.removeIntent(intent.intentId);
    if (binding.deleteSeenAt === undefined || binding.deleteSeenAt < binding.appliedSeq) {
      draft.putBinding(deferred(binding));
    } else {
      const ended = { ...binding, tombstone: true, needsCurrent: false, pending: null };
      putTombstone(draft, ended, true);
    }
    return true;
  }
  draft.putIntent({ ...intent, awaitingCopy: false, expectedSource: item.contentHash });
  return true;
}
