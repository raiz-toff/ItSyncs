/**
 * Held-item and missing-item choices (machine-interface section 5.7, FR-074, FR-119, FR-134,
 * FR-138).
 *
 * | Item    | Choice              | Effect                                                         |
 * |---------|---------------------|----------------------------------------------------------------|
 * | held    | `keep`              | Nothing changes                                                |
 * | held    | `remove-local-copy` | `confirm-held` first; `held` in the current epoch commits a    |
 * |         |                     | `remove-held` intent checking the item's `contentHash`         |
 * | missing | `keep`              | Nothing changes                                                |
 * | missing | `download-again`    | Refused while `holdId` names an unresolved hold, or while a     |
 * |         |                     | refusal of the file's own move stands; otherwise the file is   |
 * |         |                     | marked `needsCurrent`, and the item clears when written        |
 *
 * - No choice ever sends a delete or move. The only request a choice causes is `confirm-held`.
 * - A `not-held` answer, or a file whose content changed before the intent ran, keeps the file,
 *   clears the item and records the file as a new local file (FR-074, FR-138).
 * - No answer removes nothing: a rejection or an answer under another epoch drops the choices it
 *   was asked for, and the items stay held. A lost connection asks again.
 * - With no answer the device tells the user (`notify-user` `held-item`, reason
 *   `not-confirmed`), once per choice: a retry that fails again tells nothing more.
 * - Pending choices and the list of removals to apply are volatile. A `remove-held` intent found
 *   after a restart is never resumed: the file stays held if it is there, and the item clears if it
 *   is gone (data-model 3.6).
 * - A choice that arrives during a cold-start reconcile waits until the first pull after the
 *   reconcile has been accepted.
 * - A `download-again` choice of a file with unsent saves is carried out once they are sent: their
 *   acknowledgement does not end it, and neither does a restart (`DeviceSyncState.downloadAgain`).
 * - A `download-again` choice is not offered while the server's refusal of the file's own move stands
 *   (owner ruling of 2026-12-01): only a fix of the path ends the refusal (FR-044), and until then
 *   nothing is fetched. The blocked item at the path says what to do, and a choice that arrives
 *   anyway tells the user so (`missing-item`, reason `move-refused`) and changes nothing.
 * - A `download-again` choice waits until the lane is idle, which is before the next event, page
 *   entry or request: its commit is made from the store as it then is, and never ends the job that
 *   applies an entry or records a save. Any other choice only notes what to do, and is noted at once.
 */
import {
  type ConfirmHeldRequest,
  type ConfirmHeldResponse,
  type ContentHash,
  type DeviceStoreSnapshot,
  type FileId,
  type IntentResult,
  type MissingItem,
  type MissingItemChoice,
  type OperationId,
  type QueueItem,
  type SafeCount,
  toCounter,
  toSafeCount,
  type VaultIntent,
  type VaultPath,
} from "@obsidockd/protocol";
import { withWork, workOf } from "./cold-start/common.js";
import { chooseAllHeld } from "./cold-start/held-items.js";
import {
  bindingOf,
  changeWork,
  commitEffect,
  endJob,
  envelope,
  followWith,
  ignored,
  isLive,
  nextIntentId,
  planEffects,
  prependEvents,
  runEffects,
  startJob,
  storeOf,
} from "./core.js";
import type { PlannedDeviceEffect } from "./effects.js";
import type { UserChoice } from "./inputs.js";
import { filterLine } from "./list.js";
import { Draft } from "./mirror.js";
import { localPathOfCreate } from "./queue/base-resolution.js";
import { isPathRefusalItem, keptCopyAt } from "./queue/record.js";
import type { DeviceState, HeldChoice, HeldRemovalJob, PendingEvent } from "./state.js";
import { blockedOf, exclusionOf, hasMissingItem, heldAt, missingOf, queuedItem } from "./tables.js";

function heldChoices(state: DeviceState): readonly HeldChoice[] {
  return state.work.heldChoices ?? [];
}

function heldRemovals(state: DeviceState): readonly SafeCount[] {
  return state.work.heldRemovals ?? [];
}

/** True while a choice must wait for the first pull after a reconcile (section 5.7). */
function mustWait(state: DeviceState): boolean {
  return state.phase.kind === "cold-start" || state.store?.state.firstPullPending === true;
}

/** A `user-choice` input, in a phase that can act on it. */
export function onUserChoice(state: DeviceState, choice: UserChoice): DeviceState {
  if (typeof choice !== "object" || choice === null) return ignored(state, "malformed-input");
  if (choice.item === "excluded-folder") {
    if (choice.choice !== "drop-unsent" || typeof choice.folder !== "string") {
      return ignored(state, "malformed-input");
    }
    return changeWork(state, { deferredChoices: [...(state.work.deferredChoices ?? []), choice] });
  }
  // `keep` is always available and changes nothing (FR-134).
  if (choice.choice === "keep") return state;
  if (state.store === null) return ignored(state, "not-ready");
  if (mustWait(state) || choice.item === "missing" || choice.item === "kept-copy") {
    return changeWork(state, { deferredChoices: [...(state.work.deferredChoices ?? []), choice] });
  }
  return carryOutChoice(state, choice);
}

/** True when an `excluded-folder` choice is waiting for an idle lane (running or cold-start). */
export function hasExcludedFolderChoices(state: DeviceState): boolean {
  return (
    state.store !== null &&
    (state.work.deferredChoices ?? []).some((choice) => choice.item === "excluded-folder")
  );
}

/** Carries out waiting `excluded-folder` choices, one commit at a time. */
export function runExcludedFolderChoices(state: DeviceState): DeviceState {
  const choices = state.work.deferredChoices ?? [];
  const index = choices.findIndex((choice) => choice.item === "excluded-folder");
  if (index < 0) return state;
  const choice = choices[index];
  if (choice === undefined || choice.item !== "excluded-folder") return state;
  const remaining = [...choices.slice(0, index), ...choices.slice(index + 1)];
  const next = changeWork(state, { deferredChoices: remaining });
  return dropUnsentInFolder(next, choice.folder);
}

/**
 * Choices held back: by a reconcile, until its first pull has been accepted, or until the lane is
 * idle. Called only while it is.
 */
export function deferredChoicesDue(state: DeviceState): boolean {
  return (state.work.deferredChoices ?? []).length > 0 && !mustWait(state);
}

export function runDeferredChoices(state: DeviceState): DeviceState {
  let next = changeWork(state, { deferredChoices: [] });
  const choices = state.work.deferredChoices ?? [];
  for (const [index, choice] of choices.entries()) {
    next = carryOutChoice(next, choice);
    // A choice that commits is made from the store as it is. The next one waits for that commit.
    if (next.inFlight !== null || next.outbox.length > 0) {
      return changeWork(next, { deferredChoices: choices.slice(index + 1) });
    }
  }
  return next;
}

function carryOutChoice(state: DeviceState, choice: UserChoice): DeviceState {
  switch (choice.item) {
    case "held":
      return choice.choice === "remove-local-copy"
        ? chooseRemoval(state, choice.path)
        : ignored(state, "malformed-input");
    case "missing":
      return choice.choice === "download-again"
        ? downloadAgain(state, choice.file)
        : ignored(state, "malformed-input");
    case "kept-copy":
      return choice.choice === "send"
        ? sendKeptCopy(state, choice.path)
        : ignored(state, "malformed-input");
    case "all-held":
      return chooseAllHeld(state, choice.choice, chooseRemoval);
    case "excluded-folder":
      return choice.choice === "drop-unsent"
        ? dropUnsentInFolder(state, choice.folder)
        : ignored(state, "malformed-input");
    default:
      return ignored(state, "malformed-input");
  }
}

function queueItemPath(store: DeviceStoreSnapshot, item: QueueItem): VaultPath | null {
  const target = item.target;
  if (target.kind === "path") return localPathOfCreate(store.queue, item) ?? target.path;
  if (target.kind === "file") {
    const frozen = store.state.coldStart?.frozenOffers.find(
      (o) => o.hash === item.contentHash || o.hash === item.deviceVersionHash,
    );
    return bindingOf(store, target.file)?.path ?? item.lastPath ?? frozen?.path ?? null;
  }
  if (target.kind === "queued") {
    const create = queuedItem(store.queue, target.operationId);
    return create === undefined ? null : (localPathOfCreate(store.queue, create) ?? null);
  }
  return null;
}

/**
 * Drops unsent content operations, frozen reconcile offers, waiting create/modify events, and
 * orphaned upload hashes targeting paths inside `folder`. Never touches local files on disk or an
 * operation already on the wire (`store.state.outstanding`).
 */
function dropUnsentInFolder(state: DeviceState, folder: VaultPath): DeviceState {
  const store = storeOf(state);
  const { paths } = state.settings;
  const inFolder = (at: VaultPath): boolean =>
    paths.sameKey(folder, at) || paths.isAncestor(folder, at);
  // Protect operations of a request currently on the wire in this live runtime (`state.awaiting`).
  // When paused/offline/restarted (`state.awaiting === null`), dropping an operation from a stored
  // unacknowledged push batch clears `outstanding` so remaining items send under a fresh key.
  const onWire =
    state.awaiting !== null
      ? new Set(store.state.outstanding?.operationIds ?? [])
      : new Set<string>();
  const draft = new Draft(store);
  const droppedOps = new Set<string>();
  const droppedHashes = new Set<ContentHash>();

  for (const item of store.queue) {
    if (onWire.has(item.operationId)) continue;
    if (
      item.kind !== "create" &&
      item.kind !== "edit" &&
      item.kind !== "merge" &&
      item.kind !== "conflict-copy"
    ) {
      continue;
    }
    const at = queueItemPath(store, item);
    if (at === null || !inFolder(at)) continue;
    droppedOps.add(item.operationId);
    draft.removeItem(item.operationId);
    if (item.contentHash !== null) droppedHashes.add(item.contentHash);
    if (item.deviceVersionHash !== null) droppedHashes.add(item.deviceVersionHash);
  }
  // Also drop dependent items whose target `queued` create was just dropped.
  for (const item of store.queue) {
    if (droppedOps.has(item.operationId) || onWire.has(item.operationId)) continue;
    if (item.target.kind === "queued" && droppedOps.has(item.target.operationId)) {
      droppedOps.add(item.operationId);
      draft.removeItem(item.operationId);
      if (item.contentHash !== null) droppedHashes.add(item.contentHash);
      if (item.deviceVersionHash !== null) droppedHashes.add(item.deviceVersionHash);
    }
  }

  const prevOutstanding = store.state.outstanding;
  const resetStartOps: OperationId[] = [];
  if (
    prevOutstanding !== null &&
    state.awaiting === null &&
    prevOutstanding.operationIds.some((id) => droppedOps.has(id))
  ) {
    for (const id of prevOutstanding.operationIds) {
      if (droppedOps.has(id)) continue;
      const kept = store.queue.find((q) => q.operationId === id);
      if (kept !== undefined && kept.status === "sent") {
        draft.putItem({ ...kept, status: "recorded" });
      }
      resetStartOps.push(id);
    }
    draft.setState({ ...draft.state, outstanding: null });
  }

  let next = state;
  const cold = draft.state.coldStart;
  if (cold !== null) {
    const keptFrozen = cold.frozenOffers.filter((offer) => {
      if (onWire.has(offer.operationId) || !inFolder(offer.path)) return true;
      droppedHashes.add(offer.hash);
      return false;
    });
    if (keptFrozen.length !== cold.frozenOffers.length) {
      draft.setState({ ...draft.state, coldStart: { ...cold, frozenOffers: keptFrozen } });
    }
  }

  if (next.phase.kind === "cold-start") {
    const rw = workOf(next);
    const candidates = filterLine(rw.candidates, (at) => !inFolder(at));
    const parked = rw.parked?.filter((offer) => !inFolder(offer.path));
    const dropCurrentOffer =
      rw.offer !== null && inFolder(rw.offer.path) && !onWire.has(rw.offer.operationId);
    if (dropCurrentOffer && rw.offer !== null) droppedHashes.add(rw.offer.hash);
    next = withWork(next, {
      candidates,
      ...(parked === undefined ? {} : { parked }),
      ...(dropCurrentOffer ? { offer: null } : {}),
    });
  }

  for (const hash of droppedHashes) draft.dropStagedIfUnused(hash);

  const stillNeeded = new Set<ContentHash>();
  for (const item of draft.queue()) {
    if (item.contentHash !== null) stillNeeded.add(item.contentHash);
    if (item.deviceVersionHash !== null) stillNeeded.add(item.deviceVersionHash);
  }
  for (const offer of draft.state.coldStart?.frozenOffers ?? []) stillNeeded.add(offer.hash);
  if (next.phase.kind === "cold-start" && workOf(next).offer !== null) {
    stillNeeded.add((workOf(next).offer as { readonly hash: ContentHash }).hash);
  }

  const uploads = next.work.uploads.filter(
    (hash) => !droppedHashes.has(hash) || stillNeeded.has(hash),
  );
  const startOpsSet = new Set(next.work.startOps.filter((id) => !droppedOps.has(id)));
  for (const id of resetStartOps) startOpsSet.add(id);
  const startOps = [...startOpsSet];
  const keepEvent = (event: PendingEvent): boolean =>
    (event.kind !== "create" && event.kind !== "modify") || !inFolder(event.path);
  const events = next.events.filter(keepEvent);
  const receivedBefore = next.capabilities.receivedBefore?.filter((e) => events.includes(e));
  next = {
    ...changeWork(next, {
      uploads,
      startOps,
      ...(uploads.length === 0 ? { uploadWaiting: false } : {}),
    }),
    events,
    capabilities:
      receivedBefore === undefined ? next.capabilities : { ...next.capabilities, receivedBefore },
  };
  return runEffects(next, commitEffect(draft.transaction()));
}

/** The user sends the local copy of a deleted file after all: its path is read as a new file's. */
function sendKeptCopy(state: DeviceState, path: VaultPath): DeviceState {
  const store = storeOf(state);
  if (keptCopyAt(store, path) === undefined) return ignored(state, "choice-not-offered");
  const draft = new Draft(store);
  draft.endKeptCopies((copy) => copy.path === path);
  return runEffects(
    prependEvents(state, [{ kind: "create", path }]),
    commitEffect(draft.transaction()),
  );
}

/** Adds a `remove-local-copy` choice for the held item at `path`, to be confirmed first. */
export function chooseRemoval(state: DeviceState, path: VaultPath): DeviceState {
  const held = heldAt(storeOf(state).held, path);
  if (held === undefined) return ignored(state, "choice-not-offered");
  const pending = heldChoices(state);
  if (pending.some((c) => c.path === path && c.contentHash === held.contentHash)) return state;
  const choice: HeldChoice = { path, contentHash: held.contentHash, sent: false };
  return changeWork(state, { heldChoices: [...pending, choice], confirmHeldDue: true });
}

/**
 * The choices the user is offered for a missing item (FR-134). `download-again` is offered unless the
 * item's hold is unresolved, the server's refusal of the file's own move stands (`moveRefused`), or the
 * server holds the file where the device's rules exclude it, so the device could not write it (decision
 * H: the record of that stands beside the item).
 */
export function missingItemChoices(
  store: Pick<DeviceStoreSnapshot, "blocked" | "exclusions">,
  item: MissingItem,
): readonly MissingItemChoice[] {
  return item.holdId === null && notOffered(store, item.fileId) === null
    ? ["keep", "download-again"]
    : ["keep"];
}

/** Why a missing file with no hold is not offered `download-again`, or null when it is. */
function notOffered(
  store: Pick<DeviceStoreSnapshot, "blocked" | "exclusions">,
  file: FileId,
): "move-refused" | "excluded" | null {
  if (moveRefused(store, file)) return "move-refused";
  return exclusionOf(store.exclusions, file)?.kind === "excluded" ? "excluded" : null;
}

/** The missing file's fetch waits for the user, who fixes the path or changes the rules. */
export function fetchWaitsForUser(
  store: Pick<DeviceStoreSnapshot, "blocked" | "exclusions" | "missing">,
  file: FileId,
): boolean {
  return hasMissingItem(store.missing, file) && notOffered(store, file) !== null;
}

/**
 * The server refused the file's own move for its path and no fix has been acknowledged since (FR-044):
 * the device keeps the file at the path the user chose, so it has no path to write it at.
 */
function moveRefused(store: Pick<DeviceStoreSnapshot, "blocked">, file: FileId): boolean {
  return blockedOf(store.blocked, file).some(isPathRefusalItem);
}

/**
 * Where it is offered (`missingItemChoices`), the file is fetched as any file marked `needsCurrent`,
 * and the write clears the missing item.
 */
function downloadAgain(state: DeviceState, file: FileId): DeviceState {
  const store = storeOf(state);
  const item = missingOf(store.missing, file);
  if (item === undefined) return ignored(state, "choice-not-offered");
  if (!missingItemChoices(store, item).includes("download-again")) {
    const refused = ignored(state, "choice-not-offered");
    if (item.holdId !== null) return refused;
    return runEffects(refused, [
      {
        kind: "notify-user",
        code: "missing-item",
        detail: { path: item.path, file, reason: notOffered(store, file) },
      },
    ]);
  }
  const binding = bindingOf(store, file);
  if (binding === null || !isLive(binding)) return ignored(state, "choice-not-offered");
  const fetchFailed = state.work.fetchFailed.filter((f) => f !== file);
  const next = changeWork(state, { fetchFailed });
  const chosen = store.state.downloadAgain?.includes(file) === true;
  if (binding.needsCurrent && chosen) return next;
  const draft = new Draft(store);
  if (!binding.needsCurrent) draft.putBinding({ ...binding, needsCurrent: true });
  draft.putDownloadAgain(file);
  return runEffects(next, commitEffect(draft.transaction()));
}

// Confirming with the server (FR-138).

/** Section 5.3 step 9: a pending `remove-local-copy` choice has not been asked about yet. */
export function confirmHeldApplies(state: DeviceState): boolean {
  return state.store !== null && heldChoices(state).some((c) => !c.sent);
}

/** Commits the counter and the outstanding request, then sends `confirm-held` (FR-058). */
export function sendConfirmHeld(state: DeviceState): DeviceState {
  const store = storeOf(state);
  const choices = heldChoices(state);
  const hashes = [...new Set(choices.map((c) => c.contentHash))];
  if (hashes.length === 0) return changeWork(state, { confirmHeldDue: false });
  const counter = toCounter(store.state.counter + 1n);
  const request: ConfirmHeldRequest = {
    ...envelope(state, "confirm-held", counter),
    kind: "confirm-held",
    hashes,
  };
  const draft = new Draft(store);
  draft.setState({
    ...draft.state,
    counter,
    outstanding: { counter, kind: "confirm-held", operationIds: [] },
  });
  const sent = changeWork(state, {
    heldChoices: choices.map((c) => ({ ...c, sent: true })),
    confirmHeldDue: false,
  });
  return runEffects(
    { ...sent, awaiting: { counter, kind: "confirm-held" }, pendingResponse: null },
    [...commitEffect(draft.transaction()), { kind: "send", request }],
  );
}

/**
 * The `confirm-held` request is lost, so the choices are asked about again (FR-042, FR-145). The
 * user is told once that the removal is not confirmed; the notice waits for an idle lane, because
 * a lost connection can arrive while a job is running.
 */
export function confirmHeldLost(state: DeviceState): DeviceState {
  const choices = heldChoices(state);
  if (!choices.some((c) => c.sent)) return state;
  return changeWork(state, {
    heldChoices: choices.map((c) =>
      c.sent ? { ...c, sent: false, notice: c.notice ?? "due" } : c,
    ),
    confirmHeldDue: true,
  });
}

/** The notice that a removal could not be confirmed, so nothing was removed (FR-138). */
function notConfirmedNotice(state: DeviceState, choice: HeldChoice): PlannedDeviceEffect {
  const held = state.store?.held.find((h) => h.path === choice.path);
  return {
    kind: "notify-user",
    code: "held-item",
    detail: { path: choice.path, file: held?.fileId ?? null, reason: "not-confirmed" },
  };
}

/** True when a lost request left a notice to give, which is given while the lane is idle. */
export function heldNoticesDue(state: DeviceState): boolean {
  return heldChoices(state).some((c) => c.notice === "due");
}

/** Gives every due notice. Called only while the lane is idle, so it stands between no job. */
export function giveHeldNotices(state: DeviceState): DeviceState {
  const choices = heldChoices(state);
  const due = choices.filter((c) => c.notice === "due");
  const given = changeWork(state, {
    heldChoices: choices.map((c) => (c.notice === "due" ? { ...c, notice: "given" as const } : c)),
  });
  return runEffects(
    given,
    due.map((c) => notConfirmedNotice(state, c)),
  );
}

/** The asked choices are settled by an answer; those still pending stay. */
function forgetAskedChoices(state: DeviceState): DeviceState {
  const choices = heldChoices(state);
  if (!choices.some((c) => c.sent)) return state;
  return changeWork(state, { heldChoices: choices.filter((c) => !c.sent) });
}

/**
 * A rejection is no answer: the choices it would have answered are dropped, and the items stay
 * held (FR-138). Choices made since the request was sent stay pending. The user is told about each
 * dropped choice not told already. Called only while a response is handled, with the lane idle.
 */
export function dropAskedChoices(state: DeviceState): DeviceState {
  const untold = heldChoices(state).filter((c) => c.sent && c.notice !== "given");
  return planEffects(
    forgetAskedChoices(state),
    untold.map((c) => notConfirmedNotice(state, c)),
  );
}

function removeHeldIntent(
  id: SafeCount,
  file: FileId | null,
  path: VaultPath,
  hash: ContentHash,
): VaultIntent {
  return {
    intentId: id,
    action: "remove-held",
    // Durably set in the commit that records it, which comes before the only write.
    started: true,
    awaitingCopy: false,
    waiting: false,
    steps: null,
    nextStep: toSafeCount(0),
    fileId: file,
    path,
    toPath: null,
    contentHash: hash,
    expectedSource: hash,
    expectedTarget: "absent",
  };
}

/**
 * The server's answer. Under the current epoch, each asked choice whose item still holds the asked
 * hash is decided in one commit: `held` records a `remove-held` intent, `not-held` clears the item
 * and records the file as new. A hash the answer omits is no answer for it.
 */
export function handleHeldConfirmation(
  state: DeviceState,
  response: ConfirmHeldResponse,
): DeviceState {
  const store = storeOf(state);
  const sync = store.state;
  const settled: DeviceState = { ...state, awaiting: null };
  // FR-017, FR-138: only an answer in the current epoch confirms anything.
  if (sync.epoch === null || response.epoch !== sync.epoch.epoch) {
    return ignored({ ...dropAskedChoices(settled), lastError: "epoch-differs" }, "epoch-differs");
  }
  // FR-048: a seen position below the durable one in the same epoch means the history changed.
  if (
    sync.seen !== null &&
    response.seen.epoch === sync.seen.epoch &&
    response.seen.seq < sync.seen.seq
  ) {
    return followWith(dropAskedChoices(settled), { kind: "cold-start", cause: "positions" });
  }
  const raised =
    sync.seen === null ||
    response.seen.epoch !== sync.seen.epoch ||
    response.seen.seq > sync.seen.seq;
  const draft = new Draft(store);
  draft.setState({
    ...sync,
    ...(raised ? { seen: response.seen } : {}),
    ...(sync.outstanding?.kind === "confirm-held" ? { outstanding: null } : {}),
  });
  const answers = new Map(response.results.map((r) => [r.hash, r.state]));
  const events: PendingEvent[] = [];
  const removals: SafeCount[] = [];
  const notices: PlannedDeviceEffect[] = [];
  let id = nextIntentId(store);
  for (const choice of heldChoices(state)) {
    if (!choice.sent) continue;
    const answer = answers.get(choice.contentHash);
    const held = heldAt(draft.held(), choice.path);
    if (held === undefined || held.contentHash !== choice.contentHash) continue;
    if (answer === undefined) {
      // No answer for this hash: nothing is removed, and the user is told (FR-138).
      if (choice.notice !== "given") notices.push(notConfirmedNotice(state, choice));
      continue;
    }
    if (answer === "held") {
      if (draft.intents().some((i) => i.action === "remove-held" && i.path === choice.path)) {
        continue;
      }
      draft.putIntent(removeHeldIntent(id, held.fileId, choice.path, choice.contentHash));
      removals.push(id);
      id = toSafeCount(id + 1);
    } else {
      // FR-138: the server does not hold it, so the file is kept as a new local file.
      draft.removeHeld(choice.path);
      events.push({ kind: "create", path: choice.path });
    }
  }
  const next = changeWork(prependEvents(forgetAskedChoices(settled), events), {
    heldRemovals: [...heldRemovals(state), ...removals],
  });
  return runEffects(next, [...notices, ...commitEffect(draft.transaction())]);
}

// Applying `remove-held` intents.

/** The next `remove-held` intent committed since start, still recorded. */
export function nextHeldRemoval(state: DeviceState): VaultIntent | null {
  const store = state.store;
  if (store === null) return null;
  for (const id of heldRemovals(state)) {
    const intent = store.intents.find((i) => i.intentId === id && i.action === "remove-held");
    if (intent !== undefined) return intent;
  }
  return null;
}

/** A `remove-held` intent left by an earlier run, which is checked and never resumed. */
export function staleHeldRemoval(state: DeviceState): VaultIntent | null {
  const store = state.store;
  if (store === null) return null;
  const ours = heldRemovals(state);
  return (
    store.intents.find((i) => i.action === "remove-held" && !ours.includes(i.intentId)) ?? null
  );
}

export function startHeldRemoval(state: DeviceState, intent: VaultIntent): DeviceState {
  const job: HeldRemovalJob = {
    kind: "held-removal",
    stage: "apply",
    intentId: intent.intentId,
    eventsBeforeApply: state.events.length,
  };
  return startJob(state, job, [{ kind: "vault-apply", intent }]);
}

export function checkStaleRemoval(state: DeviceState, intent: VaultIntent): DeviceState {
  const job: HeldRemovalJob = { kind: "held-removal", stage: "check", intentId: intent.intentId };
  return startJob(state, job, [{ kind: "vault-hash", path: intent.path }]);
}

export function onHeldRemovalResult(
  state: DeviceState,
  job: HeldRemovalJob,
  value: unknown,
): DeviceState {
  const store = storeOf(state);
  const intent = store.intents.find((i) => i.intentId === job.intentId);
  const removals = heldRemovals(state).filter((id) => id !== job.intentId);
  const ended = changeWork(endJob(state), { heldRemovals: removals });
  if (intent === undefined) return ended;
  const draft = new Draft(store);
  draft.removeIntent(intent.intentId);
  const held = heldAt(draft.held(), intent.path);
  const ownItem = held !== undefined && held.contentHash === intent.contentHash;
  const events: PendingEvent[] = [];
  if (job.stage === "check") {
    // Never resumed: the confirmation may no longer stand (data-model 3.6, FR-138).
    if (value === null && ownItem) draft.removeHeld(intent.path);
    return runEffects(ended, commitEffect(draft.transaction()));
  }
  const result = value as IntentResult;
  switch (result?.kind) {
    case "applied":
    case "already-applied":
      if (ownItem) draft.removeHeld(intent.path);
      break;
    case "expectation-failed":
      // FR-074, FR-134: the content changed, so the file stays and becomes a new local file.
      if (ownItem) draft.removeHeld(intent.path);
      events.push({ kind: "create", path: intent.path });
      break;
    default:
      // A failed removal removes nothing, and the item stays held. It is not tried again, because
      // only a confirmation obtained for this attempt may remove the file.
      break;
  }
  return runEffects(prependEvents(ended, events), commitEffect(draft.transaction()));
}
