/**
 * Entering a cold-start reconcile (FR-063, FR-065, FR-068, machine-interface section 5.6).
 *
 * **Triggers.** A device reconciles on first pairing, when its store reports `lost` because a
 * logical store or its `storeStamp` record is missing or the stamps disagree, when a store holds no
 * epoch, when an unfinished reconcile is found at start, on the Table R rejections whose reaction is
 * a reconcile, on `base-unknown` and `operation-id-reused` outcomes, and when a page or response
 * shows positions the device cannot have followed (FR-048). Each trigger only sets the phase. The
 * durable entry happens in the first idle step, because it draws the cold-start ID from `env`.
 *
 * **Recording the cold-start ID** is one `device-commit` (data-model 3.6 and 3.7):
 * - the cold-start ID, durably recorded before begin is sent (FR-062);
 * - every queued create, edit, merge and conflict copy whose bytes are still staged becomes a
 *   frozen offer marked as coming from a queued operation, and the item moves to `reconciling`, so
 *   it is never retried and its bytes stay staged (FR-068, SP-137, SP-138);
 * - queued deletes, moves and folder moves are discarded unsent (FR-068, SP-139, SP-140);
 * - every intent, including each `awaiting-copy` and `waiting` one, is removed and its pending
 *   values dropped. The local files stay as they are and the reconcile offers their content;
 * - the old bindings and the blocked, missing and exclusion records that named them are removed,
 *   because the manifest replaces them. Held items stay, so a held item decided under the epoch
 *   this reconcile begins under is not offered again (FR-138);
 * - a file the device holds at a path its rules exclude leaves an unconfirmed record of its local
 *   copy (`keepExcludedCopies`), because nothing in that folder is offered;
 * - the outstanding request is dropped, which ends the FR-043 retry duty.
 *
 * A store that is lost is created again with a new `storeStamp`, and nothing from before survives.
 * The local files are still there, so the reconcile offers them (FR-063). A trigger that fires while
 * a reconcile is already recorded starts it again with a new cold-start ID, keeping the frozen
 * offers, so queued content is never dropped by a restart.
 */
import {
  type ColdStartId,
  type ColdStartProgress,
  type ContentHash,
  coldStartIdFromBytes,
  type DeviceEnv,
  type DeviceStoreSnapshot,
  type DeviceSyncState,
  type EpochId,
  type FrozenOffer,
  type KeptCopy,
  type QueueItem,
  toCounter,
  type VaultPath,
} from "@obsidockd/protocol";
import { bindingOf, isLive, neverHeld, newOperationId, runEffects } from "../core.js";
import { EMPTY_LINE } from "../list.js";
import { Draft } from "../mirror.js";
import { pulledExclusion } from "../pull/released.js";
import { localPathOfCreate } from "../queue/base-resolution.js";
import { withOfferedCopies } from "../queue/record.js";
import type { ColdStartCause, DeviceState, ReconcileWork } from "../state.js";
import { hasMissingItem, queuedItem } from "../tables.js";
import { excludedAhead } from "./common.js";

export const FRESH_RECONCILE: ReconcileWork = {
  recorded: false,
  signedEpoch: null,
  paused: false,
  timerDue: false,
  listed: null,
  compared: 0,
  candidates: EMPTY_LINE,
  offer: null,
  tried: [],
};

/** The queue kinds whose content a reconcile offers (FR-068). */
const CONTENT_KINDS: readonly QueueItem["kind"][] = ["create", "edit", "merge", "conflict-copy"];

/**
 * Sets the cold-start phase. Work in progress is abandoned: the outstanding response, the page and
 * any job. A late response for the old request no longer matches and is ignored (FR-014, SP-151).
 */
export function enterColdStart(state: DeviceState, cause: ColdStartCause): DeviceState {
  // A restart keeps the signed epoch the last entry began under, for `recordColdStart`.
  const signedEpoch = state.phase.kind === "cold-start" ? state.phase.work.signedEpoch : null;
  return {
    ...state,
    job: null,
    page: null,
    folder: null,
    awaiting: null,
    pendingResponse: null,
    phase: { kind: "cold-start", cause, work: { ...FRESH_RECONCILE, signedEpoch } },
  };
}

export function freshProgress(
  coldStartId: ColdStartId,
  frozenOffers: readonly FrozenOffer[],
): ColdStartProgress {
  return {
    coldStartId,
    beganUnder: null,
    lineage: null,
    snapshot: null,
    seen: null,
    manifestPage: null,
    decidedOffers: [],
    frozenOffers,
  };
}

export function emptySnapshot(state: DeviceSyncState): DeviceStoreSnapshot {
  return {
    state,
    bindings: [],
    queue: [],
    staged: [],
    blocked: [],
    held: [],
    missing: [],
    exclusions: [],
    intents: [],
  };
}

/** Where a queued content operation's file is now, or null when nothing says. */
function pathOf(store: DeviceStoreSnapshot, item: QueueItem): VaultPath | null {
  const target = item.target;
  if (target.kind === "path") return localPathOfCreate(store.queue, item);
  if (target.kind === "file") return bindingOf(store, target.file)?.path ?? item.lastPath ?? null;
  if (target.kind === "queued") {
    const create = queuedItem(store.queue, target.operationId);
    return create === undefined ? null : localPathOfCreate(store.queue, create);
  }
  return null;
}

/**
 * FR-068: the content of every queued content operation that is still staged, as frozen offers. A
 * merge contributes its device version and its merged content (data-model 3.7).
 */
export function freezeQueue(
  store: DeviceStoreSnapshot,
  env: DeviceEnv,
  already: readonly FrozenOffer[],
): FrozenOffer[] {
  const staged = new Set(store.staged.map((s) => s.contentHash));
  const out: FrozenOffer[] = [...already];
  const has = (path: VaultPath, hash: ContentHash): boolean =>
    out.some((o) => o.path === path && o.hash === hash);
  for (const item of store.queue) {
    if (item.status === "reconciling" || !CONTENT_KINDS.includes(item.kind)) continue;
    const path = pathOf(store, item);
    if (path === null) continue;
    for (const hash of [item.deviceVersionHash, item.contentHash]) {
      if (hash === null || !staged.has(hash) || has(path, hash)) continue;
      out.push({ operationId: newOperationId(env), path, hash, fromQueuedOperation: true });
    }
  }
  return out;
}

/**
 * FR-045, owner ruling of 2026-12-01 (seed 3676): the files the device holds at paths its rules
 * exclude, as unconfirmed records of their local copies (`KeptCopy`). The reconcile drops their
 * bindings, offers nothing in an excluded folder (FR-066) and learns of no deleted file from the
 * manifest. So the untouched copy of a file the server deleted, whose delete this device never
 * pulled, was sent as a new file once the rules included the folder, and the deleted file came back
 * for every device. With the record it stays and is not sent, as when the delete is pulled
 * (`endPulledExclusion`). In a folder the rules include the copy is offered, and Table K row 6
 * decides the same.
 *
 * `epoch` is the epoch the device held the files in. A file recorded missing has no local copy
 * (FR-119), and one the device never held has none of the device's.
 */
function keepExcludedCopies(state: DeviceState, draft: Draft, epoch: EpochId | null): void {
  if (epoch === null) return;
  const store = draft.base;
  const { capabilities } = state.settings;
  const rules = state.capabilities.rules;
  const found: KeptCopy[] = [];
  for (const binding of store.bindings) {
    if (!isLive(binding) || neverHeld(binding) || hasMissingItem(store.missing, binding.fileId))
      continue;
    const excluded =
      (rules !== null && !capabilities.inSelectiveSync(rules, binding.path)) ||
      excludedAhead(state, binding.path);
    if (!excluded) continue;
    const { fileId: file, path, baseHash: contentHash } = binding;
    found.push({ file, path, contentHash, told: false, unconfirmed: epoch });
  }
  if (found.length === 0) return;
  // An earlier record of the file, or of another file's copy at the path, gives way.
  const files = new Set(found.map((copy) => copy.file));
  const paths = new Set(found.map((copy) => copy.path));
  draft.endKeptCopies((copy) => files.has(copy.file) || paths.has(copy.path));
  draft.setState({ ...draft.state, keptCopies: [...(draft.state.keptCopies ?? []), ...found] });
}

/**
 * The durable entry into the reconcile, run once per trigger. A resumed reconcile records nothing.
 * `noLineage` is the reaction to `identity-conflict` with reason `unverified-value`: the local sync
 * state is treated as lost, so begin names no lineage and the request carries no epoch or
 * position (Table R row 4a).
 */
export function recordColdStart(state: DeviceState, env: DeviceEnv): DeviceState {
  if (state.phase.kind !== "cold-start") return state;
  const { cause, work } = state.phase;
  const marked: DeviceState = {
    ...state,
    phase: { ...state.phase, work: { ...FRESH_RECONCILE, recorded: true } },
  };
  const coldStartId = coldStartIdFromBytes(env.random(16));
  if (state.store === null) {
    // FR-063: the store is lost or was never created. It is created again with a new stamp.
    const sync: DeviceSyncState = {
      storeStamp: env.random(16),
      epoch: null,
      lineage: null,
      counter: toCounter(0n),
      cursor: null,
      seen: null,
      outstanding: null,
      lastPull: null,
      firstPullPending: false,
      coldStart: freshProgress(coldStartId, []),
    };
    return runEffects({ ...marked, store: emptySnapshot(sync) }, [
      { kind: "device-commit", transaction: { state: sync } },
    ]);
  }
  const store = state.store;
  const existing = store.state.coldStart;
  if (existing !== null && cause === "resume") {
    const resumeDraft = new Draft(store);
    keepExcludedCopies(state, resumeDraft, existing.beganUnder ?? store.state.epoch?.epoch ?? null);
    const rules = state.capabilities.rules;
    const removedExcluded = new Set<string>();
    for (const binding of store.bindings) {
      if (!isLive(binding) || !neverHeld(binding)) continue;
      const excluded =
        (rules !== null && !state.settings.capabilities.inSelectiveSync(rules, binding.path)) ||
        excludedAhead(state, binding.path);
      if (!excluded) continue;
      resumeDraft.putExclusion(
        pulledExclusion(binding.fileId, binding.path, "excluded", {
          revision: binding.base,
          hash: binding.baseHash,
        }),
      );
      resumeDraft.removeBinding(binding.fileId);
      removedExcluded.add(binding.fileId);
    }
    if (removedExcluded.size > 0) {
      for (const intent of store.intents) {
        if (
          intent.fileId !== undefined &&
          intent.fileId !== null &&
          removedExcluded.has(intent.fileId)
        ) {
          resumeDraft.removeIntent(intent.intentId);
          resumeDraft.dropStagedIfUnused(intent.contentHash);
        }
      }
    }
    return resumeDraft.isEmpty()
      ? marked
      : runEffects(marked, [{ kind: "device-commit", transaction: resumeDraft.transaction() }]);
  }
  const draft = new Draft(store);
  const frozen = freezeQueue(store, env, existing?.frozenOffers ?? []);
  for (const item of store.queue) {
    if (item.status === "reconciling") continue;
    if (CONTENT_KINDS.includes(item.kind)) draft.putItem({ ...item, status: "reconciling" });
    else draft.removeItem(item.operationId);
  }
  for (const intent of store.intents) draft.removeIntent(intent.intentId);
  for (const binding of store.bindings) draft.removeBinding(binding.fileId);
  for (const item of store.blocked) draft.removeBlocked(item);
  for (const item of store.missing) draft.removeMissing(item.fileId);
  for (const item of store.exclusions) draft.removeExclusion(item.fileId);
  // The bindings of a reconcile that starts again are the manifest's, made under its epoch.
  const unverified = cause === "rejected-unverified";
  const heldUnder = existing === null ? (store.state.epoch?.epoch ?? null) : existing.beganUnder;
  if (!unverified) keepExcludedCopies(state, draft, heldUnder);
  // The exclusion records end, and the records of the device's own copies end with them. So do the
  // missing items, and the choices to download one again.
  const {
    excludedCopies: _copies,
    downloadAgain: _again,
    followedMissing: _followed,
    presentOverHold: _present,
    ...sync
  } = draft.state;
  // A restart names the lineage this device was issued last, which the server still holds current.
  const lineage = unverified ? null : (existing?.lineage ?? sync.lineage);
  const epoch = unverified ? null : (work.signedEpoch ?? sync.epoch);
  // FR-073: a reconcile that begins ends every offered-copy record; its offers are made again.
  draft.setState(
    withOfferedCopies(
      {
        ...sync,
        epoch,
        lineage,
        ...(unverified ? { cursor: null, seen: null } : {}),
        outstanding: null,
        firstPullPending: false,
        coldStart: freshProgress(coldStartId, frozen),
      },
      [],
    ),
  );
  return runEffects(marked, [{ kind: "device-commit", transaction: draft.transaction() }]);
}

/** True when the store holds a reconcile that has not finished. */
export function reconcileOpen(store: DeviceStoreSnapshot | null): boolean {
  return store !== null && store.state.coldStart !== null;
}
