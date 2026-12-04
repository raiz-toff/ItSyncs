/**
 * Fetching the server's current revision of a file marked `needsCurrent` (FR-049, FR-051).
 *
 * A file is fetched once no unacknowledged edit, no local obstacle and no unresolved hold remains.
 * The download is verified with `hash-content` before it is staged, written through a `write`
 * intent that checks the local file still holds what was compared, and any blocked item for the
 * file is cleared when the write lands.
 */
import {
  type Binding,
  type BlockedItem,
  type ContentHash,
  type FileId,
  type QueueItem,
  type Seq,
  toSafeCount,
  type VaultIntent,
} from "@obsidockd/protocol";
import {
  bindingOf,
  changeWork,
  commitEffect,
  endJob,
  isLive,
  nextIntentId,
  prependEvents,
  runEffects,
  startJob,
  storeOf,
} from "../core.js";
import { Draft } from "../mirror.js";
import { fileKey, itemsOnKey, queuedCreateAt } from "../queue/base-resolution.js";
import {
  deleteHeld,
  holderAt,
  intentPaths,
  isPathRefusalItem,
  isSyncedPath,
  missingAt,
} from "../queue/record.js";
import { rowsThat } from "../row-index.js";
import { RETRY_DELAY_MS } from "../settings.js";
import type { DeviceState, FetchJob } from "../state.js";
import {
  BINDINGS,
  bindingsAtKey,
  blockedOf,
  exclusionOf,
  hasMissingItem,
  missingOf,
} from "../tables.js";
import { keptUnderRule, leftBehind, tornWriteWaits, unsafeServerPath } from "./apply-entry.js";
import {
  currentDownload,
  downloadEffect,
  expectedHash,
  nextAttempt,
  onDownloadResponse,
} from "./download.js";
import { neverHeld, startIntent } from "./intents.js";
import { excludedByRules, pulledIntoExclusion } from "./leave-synced-set.js";
import { clearOccupied, occupiedBy, recordOccupied } from "./occupied.js";
import { pulledExclusion } from "./released.js";
import { putTombstone } from "./tombstone.js";

/** Blocked items a fetch exists to clear, so they never hold it back (FR-049). */
const FETCH_CLEARS: readonly string[] = ["verification-failed", "local-obstacle"];

function seqMax(a: Seq, b: Seq): Seq {
  return a > b ? a : b;
}

/**
 * True when another file the device holds is the one at this binding's path (`holderAt`): two live
 * bindings name the path, and the bytes there are the other file's, never this file's (rule 2a).
 */
function displaced(store: ReturnType<typeof storeOf>, binding: Binding): boolean {
  const holder = holderAt(store, binding.path);
  if (holder === null || holder.fileId === binding.fileId || neverHeld(holder)) return false;
  return !neverHeld(binding) || !refusedAndMissing(store, holder);
}

/**
 * The held file has no local file (a missing item, no hold), and the server refused its path: the
 * server holds another file there, and nothing local stands there. So it keeps no never-held file
 * waiting (seeds 2524, 2803). Nor does one the server has moved into a folder the rules exclude, which
 * stays bound at its old path (decision H; user-choices seed 960), nor one the server has at another
 * path that a kept file occupies (rule 2a; user-choices seed 1430). The fetch still reads the path before it writes, and a file found there
 * is kept (rule 2a). A missing file the server has at the path still holds it (FR-119).
 *
 * This is about waiting alone, so only for a file never held. Of two held files naming the path, the
 * bytes there are still the holder's, missing or not: the other is never read or written as if it
 * stood there (decision Q).
 */
function refusedAndMissing(store: ReturnType<typeof storeOf>, holder: Binding): boolean {
  const moved = exclusionOf(store.exclusions, holder.fileId);
  return (
    missingAt(store, holder, holder.path) &&
    ((moved?.kind === "excluded" && moved.path !== holder.path) ||
      blockedOf(store.blocked, holder.fileId).some(
        (b) =>
          b.path === holder.path &&
          (isPathRefusalItem(b) || (b.targetPath !== null && b.targetPath !== holder.path)),
      ))
  );
}

/**
 * True when the server gave the held file at this binding's path that path after the last entry of
 * this file the device applied, and nothing local has changed the held file since (no queued
 * operation, no pending write, no blocked item). The server holds no two live files at one path, so
 * it no longer holds this file there: a never-held file bound at that path is not waiting for it
 * (owner decision B), and its fetch places it where the server holds it (`placeDisplaced`). Seed
 * 459: a file re-bound as never held at its old local path after its copy took the user's delete.
 *
 * The same holds, whatever the two positions, when the held file is also in step with the server
 * (not `needsCurrent`): every entry up to the cursor is applied in order, so an entry that took the
 * held file from this path would have moved it, marked it or left it an item. The server then holds
 * the held file here as of the cursor, and this file somewhere else. Seed 270: a file bound again
 * as never held at the path the user moved it from (owner decision C), which the server had left
 * and where the user had since created another file.
 *
 * And the same holds when the file the server gave the path to since is another one the device never
 * held, which waits here itself (`serverGaveSince`; seed 1738): whatever stands here is the user's.
 */
function placedSince(store: ReturnType<typeof storeOf>, binding: Binding): boolean {
  const holder = holderAt(store, binding.path);
  if (holder === null || holder.fileId === binding.fileId || neverHeld(holder)) return false;
  if (serverGaveSince(store, binding)) return true;
  return (
    (heldThereAt(holder) > binding.appliedSeq || !holder.needsCurrent) &&
    holder.pending === null &&
    itemsOnKey(store.queue, fileKey(holder.fileId)).length === 0 &&
    blockedOf(store.blocked, holder.fileId).length === 0
  );
}

/**
 * Another file the device never held is bound at this binding's path, where the server has it
 * (`localPathOnly` unset), by an entry after the last one of this file the device applied.
 */
function serverGaveSince(store: ReturnType<typeof storeOf>, binding: Binding): boolean {
  return bindingsAtKey(store.bindings, binding.canonicalKey).some(
    (b) =>
      b.fileId !== binding.fileId &&
      b.path === binding.path &&
      isLive(b) &&
      neverHeld(b) &&
      b.localPathOnly !== true &&
      b.appliedSeq > binding.appliedSeq,
  );
}

/**
 * The latest journal position at which the device knows the server held this file at its binding's
 * path: the last entry of it the device applied, or the last change of it the server acknowledged,
 * whose result gave the path the binding follows (FR-041). A file the device created itself has
 * only the second (seed 320: a file created at the path a never-held file was bound at again).
 */
export function heldThereAt(holder: Binding): Seq {
  const acknowledged = holder.lastAck?.seq ?? null;
  return acknowledged === null ? holder.appliedSeq : seqMax(holder.appliedSeq, acknowledged);
}

/**
 * The device holds this file at a path the server refused, the user's, and only its path differs
 * (FR-044). A pulled edit is written there like any other (rule 6b), so content marked to be fetched
 * is too, at the path the user chose (`onStaged`; seed 2750). Only while the local file still holds the
 * content the device knows (`onLocal`): saves withheld by the refusal are never written over.
 */
function refusedHere(store: ReturnType<typeof storeOf>, binding: Binding): boolean {
  return (
    !neverHeld(binding) &&
    blockedOf(store.blocked, binding.fileId).some(
      (b) => b.path === binding.path && isPathRefusalItem(b),
    ) &&
    !hasMissingItem(store.missing, binding.fileId)
  );
}

/**
 * A file never held, bound where only the user's file stood (`localPathOnly`), at a path the rules exclude
 * by now: what stands there is the user's and is never recorded, so it is no reason to wait. The server
 * holds the file elsewhere, and its answer says where (user-choices seed 821).
 */
function placedByUserUnderRule(state: DeviceState, binding: Binding): boolean {
  return (
    neverHeld(binding) && binding.localPathOnly === true && excludedByRules(state, binding.path)
  );
}

/** True when nothing local holds this file back from taking the server's current revision. */
export function canFetch(state: DeviceState, binding: Binding): boolean {
  const store = storeOf(state);
  if (!isLive(binding) || !binding.needsCurrent || binding.pending !== null) return false;
  if (state.work.fetchFailed.includes(binding.fileId)) return false;
  // A refused move (status `blocked`) of a file the device never held withholds nothing: it was sent
  // after the file was revived and has no local file to keep (seed 102). The fetch checks the local
  // file at the path before it writes (`onLocal`). A refused move of a held file still holds it.
  const held = !neverHeld(binding);
  const waiting = (item: QueueItem) =>
    (held && !refusedHere(store, binding)) ||
    item.status !== "blocked" ||
    (item.kind !== "move" && item.kind !== "folder-move");
  if (itemsOnKey(store.queue, fileKey(binding.fileId)).some(waiting)) return false;
  // A missing item whose hold is unresolved: `delete-safety` owns that choice.
  if (deleteHeld(store, binding)) return false;
  // A refusal item (`targetPath` null) withholds the device's own local file; a never-held file has none.
  if (
    blockedOf(store.blocked, binding.fileId).some(
      (b) =>
        !FETCH_CLEARS.includes(b.reason) &&
        (held || b.targetPath !== null) &&
        !(held && refusedHere(store, binding) && isPathRefusalItem(b)),
    )
  ) {
    return false;
  }
  if (store.intents.some((i) => intentPaths(i).includes(binding.path))) return false;
  // Owner decision B: a never-held file waits while a file the device holds stands at its path.
  // Decision AR: not one whose path is only where the user's file stood (`localPathOnly`): the
  // server holds it elsewhere, and `placeDisplaced` writes it there.
  if (
    neverHeld(binding) &&
    binding.localPathOnly !== true &&
    displaced(store, binding) &&
    !placedSince(store, binding)
  ) {
    return false;
  }
  // Decision H: a missing file moved into a folder the rules exclude is not fetched there.
  if (missingAndExcluded(store, binding)) return false;
  if (heldBackByRules(store, binding)) return false;
  // Rule 2a: a file waiting for a path that a local file the device keeps occupies is fetched once
  // that path is free, so it is downloaded once and not again on every sync (FR-049).
  const paths = state.settings.paths;
  const waits = (b: BlockedItem) =>
    b.targetPath !== null && occupiedBy(store, paths, binding.fileId, b.targetPath);
  if (blockedOf(store.blocked, binding.fileId).some(waits)) return false;
  return true;
}

/**
 * Rule 1c with decision H (2026-11-22): the file is missing and another device moved it into a
 * folder this device excludes, so the device records an exclusion for it and fetches nothing. Once
 * the file returns, its missing item ends and the fetch moves it there (`leaveSyncedSet`).
 */
function missingAndExcluded(store: ReturnType<typeof storeOf>, binding: Binding): boolean {
  return (
    missingOf(store.missing, binding.fileId)?.holdId === null &&
    exclusionOf(store.exclusions, binding.fileId)?.kind === "excluded"
  );
}

/** Rule 5: a file never held that is recorded as excluded where it is bound waits for the rules alone. */
export function heldBackByRules(
  store: Pick<ReturnType<typeof storeOf>, "exclusions">,
  binding: Binding,
): boolean {
  const record = exclusionOf(store.exclusions, binding.fileId);
  return neverHeld(binding) && record?.kind === "excluded" && record.path === binding.path;
}

export function fetchCandidate(state: DeviceState): FileId | null {
  for (const binding of rowsThat(storeOf(state).bindings, BINDINGS, "needsCurrent")) {
    if (canFetch(state, binding)) return binding.fileId;
  }
  return null;
}

export function startFetch(state: DeviceState, file: FileId): DeviceState {
  const binding = bindingOf(storeOf(state), file);
  if (binding === null) return state;
  const job: FetchJob = { kind: "fetch", stage: "local", file };
  return startJob(state, job, [{ kind: "vault-hash", path: binding.path }]);
}

function skip(state: DeviceState, file: FileId): DeviceState {
  return changeWork(endJob(state), { fetchFailed: [...state.work.fetchFailed, file] });
}

function onLocal(
  state: DeviceState,
  job: Extract<FetchJob, { stage: "local" }>,
  local: ContentHash | null,
): DeviceState {
  const store = storeOf(state);
  const binding = bindingOf(store, job.file);
  if (binding === null || !isLive(binding)) return endJob(state);
  const missing = hasMissingItem(store.missing, job.file);
  // Bytes another file holds at this path are not this file's: it has no local file here.
  const away =
    local !== null && (displaced(store, binding) || placedByUserUnderRule(state, binding));
  const free = local === binding.baseHash && !neverHeld(binding) && !away;
  // A refused file whose local content is not the one the device knows keeps it, as before.
  if (!free && refusedHere(store, binding)) return skip(state, job.file);
  const absent =
    away || (local === null && (!missing || neverHeld(binding) || binding.needsCurrent));
  // Owner ruling of 2026-12-01: the user's work under a rule holds the file back nowhere but where it lies.
  // Where the server has the file now, and so whether it left the folder, only the fetch says.
  if (free || absent || leavesWork(state, binding, local)) {
    const download = currentDownload(job.file);
    const next: FetchJob = {
      kind: "fetch",
      stage: "download",
      file: job.file,
      local: away ? null : local,
      download,
      bytes: null,
    };
    return startJob(state, next, [downloadEffect(state, download)]);
  }
  // Rule 5 (user-choices seeds 770 and 821): a file never held, whose path the rules exclude by now, is
  // not fetched there, and the user's file at the path is never recorded, so nothing would end the wait.
  // It is recorded as excluded, which says so, and is fetched once the rules include the path.
  if (
    neverHeld(binding) &&
    binding.localPathOnly !== true &&
    excludedByRules(state, binding.path)
  ) {
    const draft = new Draft(store);
    const told = { revision: binding.base, hash: binding.baseHash };
    draft.putExclusion(pulledExclusion(job.file, binding.path, "excluded", told));
    return runEffects(endJob(state), commitEffect(draft.transaction()));
  }
  // The local file holds content the server has not acknowledged. It is recorded first, and the
  // fetch waits until that change is acknowledged.
  const foreign = neverHeld(binding) || queuedCreateAt(store.queue, binding.path) !== null;
  return prependEvents(skip(state, job.file), [
    { kind: foreign ? "create" : "modify", path: binding.path },
  ]);
}

type Downloading = Extract<FetchJob, { stage: "download" | "verify" | "stage" }>;

function onTransfer(state: DeviceState, job: Downloading, value: unknown): DeviceState {
  const step = onDownloadResponse(job.download, value as never);
  switch (step.kind) {
    case "abort":
      return runEffects(skip(state, job.file), [
        { kind: "schedule-timer", purpose: "retry", delayMs: toSafeCount(RETRY_DELAY_MS) },
      ]);
    case "failed":
      return retryOrGiveUp(state, job);
    case "more":
      return startJob(state, { ...job, download: step.download }, [
        downloadEffect(state, step.download),
      ]);
    case "complete": {
      const current = step.download.current;
      if (current !== null && current.state === "deleted") return removeDeleted(state, job);
      return startJob(
        state,
        { ...job, stage: "verify", download: step.download, bytes: step.bytes },
        [{ kind: "hash-content", bytes: step.bytes }],
      );
    }
    default:
      return step satisfies never;
  }
}

function retryOrGiveUp(state: DeviceState, job: Downloading): DeviceState {
  const next = nextAttempt(job.download);
  if (next !== null) {
    return startJob(state, { ...job, stage: "download", download: next, bytes: null }, [
      downloadEffect(state, next),
    ]);
  }
  const store = storeOf(state);
  const binding = bindingOf(store, job.file);
  if (binding === null) return endJob(state);
  const draft = new Draft(store);
  draft.putBlocked({
    path: binding.path,
    reason: "verification-failed",
    fileId: job.file,
    operationId: null,
    contentHash: null,
    targetPath: null,
  });
  return runEffects({ ...skip(state, job.file), lastError: "verification-failed" }, [
    ...commitEffect(draft.transaction()),
    {
      kind: "notify-user",
      code: "blocked-item",
      detail: { path: binding.path, file: job.file, reason: "verification-failed" },
    },
  ]);
}

/** What the fetch read at the file's path is the user's work under a rule, which no pulled change moves. */
function leavesWork(state: DeviceState, binding: Binding, local: ContentHash | null): boolean {
  return (
    !neverHeld(binding) && keptUnderRule(state, binding, local, tornWriteWaits(state, binding))
  );
}

/** The server's current revision is a delete: the journaled delete is applied (INV-3). */
function removeDeleted(state: DeviceState, job: Downloading): DeviceState {
  const store = storeOf(state);
  const binding = bindingOf(store, job.file);
  if (binding === null) return endJob(state);
  const draft = new Draft(store);
  // Decision M (seed 5759), as for a pulled delete: the user's work under the rule stays, and the file ends.
  if (job.local === null || leavesWork(state, binding, job.local)) {
    const recheck = putTombstone(
      draft,
      { ...binding, tombstone: true, needsCurrent: false, pending: null },
      true,
    );
    draft.removeMissing(job.file);
    // Content at a path a refusal item stood for was not recorded (decision AV).
    return runEffects(
      prependEvents(
        endJob(state),
        recheck.map((path) => ({ kind: "modify" as const, path })),
      ),
      commitEffect(draft.transaction()),
    );
  }
  const intent: VaultIntent = {
    intentId: nextIntentId(store),
    action: "remove",
    started: false,
    awaitingCopy: false,
    waiting: false,
    steps: null,
    nextStep: toSafeCount(0),
    fileId: binding.fileId,
    path: binding.path,
    toPath: null,
    contentHash: null,
    expectedSource: job.local,
    expectedTarget: "absent",
  };
  draft.putIntent(intent);
  draft.putBinding({
    ...binding,
    pending: {
      base: binding.base,
      baseHash: binding.baseHash,
      heldContentSeq: binding.heldContentSeq,
      appliedSeq: binding.appliedSeq,
      path: binding.path,
      canonicalKey: binding.canonicalKey,
    },
  });
  return startIntent(endJob(state), draft, intent.intentId, "fetch");
}

function onVerified(state: DeviceState, job: Downloading, hash: ContentHash): DeviceState {
  if (job.bytes === null || hash !== expectedHash(job.download)) return retryOrGiveUp(state, job);
  return startJob(state, { ...job, stage: "stage" }, [
    { kind: "stage-content", hash, bytes: job.bytes },
  ]);
}

function onStaged(state: DeviceState, job: Downloading): DeviceState {
  const store = storeOf(state);
  const binding = bindingOf(store, job.file);
  const current = job.download.current;
  if (binding === null || current === null) return endJob(state);
  const hash = expectedHash(job.download) as ContentHash;
  const draft = new Draft(store);
  // Content read as the current revision is at least as new as the seen position.
  const held = seqMax(binding.heldContentSeq, store.state.seen?.seq ?? binding.heldContentSeq);
  // S1: nothing is written or moved to a current path the device must not hold. The file is
  // recorded as excluded there and the local file stays where it is (`excludedCurrent`).
  const unsafe = unsafeServerPath(state, current.path);
  if (unsafe !== null) return excludedCurrent(state, job, binding, current, hash, unsafe);
  // Decision H: a file held at a synced path whose server path is now excluded moves there.
  const refused = refusedHere(store, binding);
  if (leavesWork(state, binding, job.local)) {
    if (!isSyncedPath(state, current.path))
      return excludedCurrent(state, job, binding, current, hash);
    draft.dropStagedIfUnused(hash);
    draft.putBinding(leftBehind(state, binding, current.path, binding.appliedSeq));
    return runEffects(endJob(state), commitEffect(draft.transaction()));
  }
  if (!refused && pulledIntoExclusion(state, binding.path, current.path)) {
    return fetchedIntoExclusion(state, job, binding, current, hash, held);
  }
  // Rule 5 (seed 821) and owner decision I: nothing is written where the rules exclude.
  if (
    !refused &&
    !isSyncedPath(state, current.path) &&
    (current.path !== binding.path || neverHeld(binding))
  ) {
    return excludedCurrent(state, job, binding, current, hash);
  }
  if (job.local === null && (displaced(store, binding) || placedByUserUnderRule(state, binding))) {
    return placeDisplaced(state, job, binding, current, hash, held);
  }
  const toPath = current.path !== binding.path && !refused ? current.path : null;
  if (toPath === null && job.local === hash) {
    // The local file just read at the path holds exactly the current content (`putHolder`).
    draft.putHolder({
      ...binding,
      base: current.revision,
      baseHash: hash,
      heldContentSeq: held,
      needsCurrent: false,
    });
    for (const item of store.blocked) {
      if (item.fileId === job.file && !(refused && isPathRefusalItem(item))) {
        draft.removeBlocked(item);
      }
    }
    draft.removeMissing(job.file);
    draft.dropStagedIfUnused(hash);
    return runEffects(endJob(state), commitEffect(draft.transaction()));
  }
  const source = job.local ?? "absent";
  const intent: VaultIntent = {
    intentId: nextIntentId(store),
    action: "write",
    started: false,
    awaitingCopy: false,
    waiting: false,
    steps: null,
    nextStep: toSafeCount(0),
    fileId: binding.fileId,
    path: binding.path,
    toPath,
    contentHash: hash,
    expectedSource: source,
    expectedTarget: toPath === null ? source : "absent",
  };
  const path = toPath ?? binding.path;
  draft.putIntent(intent);
  draft.putBinding({
    ...binding,
    pending: {
      base: current.revision,
      baseHash: hash,
      heldContentSeq: held,
      appliedSeq: binding.appliedSeq,
      path,
      canonicalKey: state.settings.paths.canonicalKey(path),
    },
  });
  return startIntent(endJob(state), draft, intent.intentId, "fetch");
}

/**
 * Rule 5 with decision H for a fetch (owner decision of 2026-11-22, FR-049, seed 821): the server
 * holds the file's current revision inside a folder the device excludes, and the device holds the
 * file at a path it syncs. The local bytes move there through a `move` intent that checks them, and
 * the commit that finishes it ends the file's syncing (`leaveSyncedSet`); nothing downloaded is
 * written. A target a local file occupies fails the move's expectation, which keeps the file where
 * it is with a rule 2a item naming the target. With no bytes of its own here, the device moves
 * nothing. A file it reports missing keeps its binding and missing item (FR-119), with the
 * exclusion recorded at the server's path so it is not fetched there. Any other absent file (one it
 * never held, one whose path another held file took, or one whose bytes left as a conflict copy)
 * gives way to the exclusion: the device holds nothing of it.
 */
function fetchedIntoExclusion(
  state: DeviceState,
  job: Downloading,
  binding: Binding,
  current: NonNullable<Downloading["download"]["current"]>,
  hash: ContentHash,
  held: Seq,
): DeviceState {
  const store = storeOf(state);
  const draft = new Draft(store);
  draft.dropStagedIfUnused(hash);
  if (job.local !== null && !neverHeld(binding)) {
    const same = job.local === hash;
    const intent: VaultIntent = {
      intentId: nextIntentId(store),
      action: "move",
      started: false,
      awaitingCopy: false,
      waiting: false,
      steps: null,
      nextStep: toSafeCount(0),
      fileId: binding.fileId,
      path: binding.path,
      toPath: current.path,
      contentHash: null,
      expectedSource: job.local,
      expectedTarget: "absent",
    };
    draft.putIntent(intent);
    draft.putBinding({
      ...binding,
      pending: {
        base: same ? current.revision : binding.base,
        baseHash: binding.baseHash,
        heldContentSeq: same ? held : binding.heldContentSeq,
        appliedSeq: binding.appliedSeq,
        path: current.path,
        canonicalKey: state.settings.paths.canonicalKey(current.path),
      },
    });
    return startIntent(endJob(state), draft, intent.intentId, "fetch");
  }
  // The record stands for a server file the device does not hold there (owner decision I).
  draft.putExclusion(
    pulledExclusion(job.file, current.path, "excluded", { revision: current.revision, hash }),
  );
  // A missing file keeps its binding and item (FR-119); otherwise the device holds nothing of it.
  if (!hasMissingItem(store.missing, binding.fileId) || neverHeld(binding)) {
    draft.removeBinding(binding.fileId);
    clearOccupied(draft, binding.fileId);
  }
  return runEffects(endJob(state), commitEffect(draft.transaction()));
}

/**
 * Rule 5 for a fetch (FR-049, FR-055, seed 821): the server holds the file's current revision inside
 * a folder the device excludes. As for a pulled entry, nothing is written there and the local file
 * stays where it is; the file is recorded as excluded at the server's path. It is not fetched again
 * on every sync: a rule that includes the folder again starts a rescan.
 */
function excludedCurrent(
  state: DeviceState,
  job: Downloading,
  binding: Binding,
  current: NonNullable<Downloading["download"]["current"]>,
  hash: ContentHash,
  kind: "excluded" | "quarantine" = "excluded",
): DeviceState {
  const draft = new Draft(storeOf(state));
  // The record stands for a server file the device does not hold there (owner decision I).
  draft.putExclusion(
    pulledExclusion(job.file, current.path, kind, { revision: current.revision, hash }),
  );
  if (neverHeld(binding)) {
    // A file held nothing of leaves no binding, as a pulled entry's rule 5 leaves it.
    draft.removeBinding(job.file);
    clearOccupied(draft, job.file);
  } else {
    draft.putBinding({ ...binding, needsCurrent: false });
  }
  draft.dropStagedIfUnused(hash);
  return runEffects(endJob(state), commitEffect(draft.transaction()));
}

/**
 * A file whose path another held file took (`displaced`) is written where the server holds it, as a
 * new local file there, and its binding moves there; the other file's local file is never touched.
 * When the server holds it at that same taken path, it waits there with an item naming the path,
 * fetched again once the path is free (rule 2a, FR-049).
 */
function placeDisplaced(
  state: DeviceState,
  job: Downloading,
  binding: Binding,
  current: NonNullable<Downloading["download"]["current"]>,
  hash: ContentHash,
  held: Seq,
): DeviceState {
  const store = storeOf(state);
  const draft = new Draft(store);
  const canonicalKey = state.settings.paths.canonicalKey(current.path);
  if (canonicalKey === binding.canonicalKey) {
    draft.dropStagedIfUnused(hash);
    const notices = recordOccupied(draft, binding, binding.path);
    // Owner decision Q: the bytes at the path are the other file's, so this file holds no
    // content here. It is marked so, and waits for the path without being downloaded again.
    if (!neverHeld(binding)) {
      draft.putBinding({
        ...binding,
        needsCurrent: true,
        lastAck: null,
        heldContentSeq: 0n as Seq,
      });
    }
    return runEffects(skip(state, job.file), [...commitEffect(draft.transaction()), ...notices]);
  }
  // The path now comes from the server (decision AR), so the local-only mark ends. The file has no
  // local file yet at that path (`neverHeld`), whatever content of it stood elsewhere before: a
  // local file found there is another file, recorded as its own and never as this file's edit, and
  // this file waits for the path (rule 2a; seed 1110).
  const { localPathOnly: _local, ...rest } = binding;
  const placed: Binding = {
    ...rest,
    path: current.path,
    canonicalKey,
    needsCurrent: true,
    lastAck: null,
    heldContentSeq: 0n as Seq,
  };
  if (occupiedBy(store, state.settings.paths, binding.fileId, current.path)) {
    draft.dropStagedIfUnused(hash);
    draft.removeMissing(job.file);
    draft.putBinding(placed);
    return runEffects(skip(state, job.file), commitEffect(draft.transaction()));
  }
  const intent: VaultIntent = {
    intentId: nextIntentId(store),
    action: "write",
    started: false,
    awaitingCopy: false,
    waiting: false,
    steps: null,
    nextStep: toSafeCount(0),
    fileId: binding.fileId,
    path: current.path,
    toPath: null,
    contentHash: hash,
    expectedSource: "absent",
    expectedTarget: "absent",
  };
  draft.putIntent(intent);
  draft.putBinding({
    ...placed,
    pending: {
      base: current.revision,
      baseHash: hash,
      heldContentSeq: held,
      appliedSeq: binding.appliedSeq,
      path: current.path,
      canonicalKey,
    },
  });
  draft.removeMissing(job.file);
  return startIntent(endJob(state), draft, intent.intentId, "fetch");
}

export function onFetchResult(state: DeviceState, job: FetchJob, value: unknown): DeviceState {
  switch (job.stage) {
    case "local":
      return onLocal(state, job, value as ContentHash | null);
    case "download":
      return onTransfer(state, job, value);
    case "verify":
      return onVerified(state, job, value as ContentHash);
    case "stage":
      return onStaged(state, job);
    default:
      return endJob(state);
  }
}
