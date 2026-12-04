/**
 * Rule 2a for held files that wait for each other (FR-049, FR-054, owner decision of 2026-11-30;
 * seed 461). Each file of a cycle waits at its own path, with a rule 2a item, for the path the next
 * one is bound at and stands at, so neither the fetch nor a pulled entry ever finds a path free. No
 * file outside the cycle is in the way and nothing local is unsent, so the files change paths as the
 * members of a pulled folder move do: one group, through a temporary path. Only the paths change.
 * Each file stays `needsCurrent`, and its content is fetched where it then is.
 */
import type { Binding, DeviceStoreSnapshot, VaultIntent, VaultPath } from "@obsidockd/protocol";
import { bindingOf, endJob, isLive, neverHeld, nextIntentId, storeOf } from "../core.js";
import { Draft } from "../mirror.js";
import { seqMax } from "../push/bind.js";
import { fileKey, itemsOnKey } from "../queue/base-resolution.js";
import { holderAt, intentPaths, isSyncedPath } from "../queue/record.js";
import type { DeviceState } from "../state.js";
import { bindingsNaming, blockedOf, hasMissingItem } from "../tables.js";
import { type MoveMember, planGroup, waitingIntent } from "./group-steps.js";
import { startIntent } from "./intents.js";

interface Waiting {
  readonly binding: Binding;
  readonly toPath: VaultPath;
}

/** The path this file waits for, when only rule 2a keeps it from being fetched there. */
function waitsFor(state: DeviceState, binding: Binding): VaultPath | null {
  const store = storeOf(state);
  if (!isLive(binding) || neverHeld(binding) || !binding.needsCurrent) return null;
  if (binding.pending !== null || binding.leftover !== undefined) return null;
  if (binding.localPathOnly === true) return null;
  if (itemsOnKey(store.queue, fileKey(binding.fileId)).length > 0) return null;
  if (hasMissingItem(store.missing, binding.fileId)) return null;
  if (holderAt(store, binding.path)?.fileId !== binding.fileId) return null;
  const items = blockedOf(store.blocked, binding.fileId);
  const [item] = items;
  if (item === undefined || items.length > 1 || item.operationId !== null) return null;
  const to = item.targetPath;
  if (to === null || item.path !== binding.path) return null;
  return isSyncedPath(state, binding.path) && isSyncedPath(state, to) ? to : null;
}

/** The file bound at `path`, when it stands there and nothing else names the path. */
function soleHolder(store: DeviceStoreSnapshot, path: VaultPath): Binding | null {
  const there = bindingsNaming(store.bindings, path).filter((b) => isLive(b) && !neverHeld(b));
  return there.length === 1 ? (there[0] as Binding) : null;
}

/**
 * The first cycle of waiting held files, or null. An open intent or group at one of its paths, a
 * queued item of one of its files, and any file that is not itself waiting in the cycle break it.
 */
export function waitingCycle(state: DeviceState): Waiting[] | null {
  if (state.store === null) return null;
  const store = state.store;
  for (const item of store.blocked) {
    if (item.fileId === null || item.targetPath === null) continue;
    const start = bindingOf(store, item.fileId);
    if (start === null) continue;
    const cycle: Waiting[] = [];
    let at: Binding | null = start;
    while (at !== null && !cycle.some((w) => w.binding === at)) {
      const toPath: VaultPath | null = waitsFor(state, at);
      if (toPath === null) break;
      cycle.push({ binding: at, toPath });
      at = soleHolder(store, toPath);
    }
    // Only a chain that closes on the file it began with: one that leads into a cycle is not in it.
    if (at !== start || cycle.length < 2) continue;
    const touched = new Set(cycle.map((w) => w.binding.path));
    const busy = (intent: VaultIntent) =>
      (intent.steps !== null && !intent.waiting) || intentPaths(intent).some((p) => touched.has(p));
    if (!store.intents.some(busy)) return cycle;
  }
  return null;
}

/** Records the cycle as one group intent and starts it. Each step expects the acknowledged bytes. */
export function startWaitingCycle(state: DeviceState, cycle: readonly Waiting[]): DeviceState {
  const store = storeOf(state);
  const draft = new Draft(store);
  const seq = cycle.map((w) => w.binding.appliedSeq).reduce(seqMax);
  const members = cycle.map(
    ({ binding, toPath }, index): MoveMember => ({
      fileId: binding.fileId,
      fromPath: binding.path,
      toPath,
      expectedSource: binding.baseHash,
      expectedTarget: "absent",
      unacked: false,
      seq,
      index,
    }),
  );
  const { paths } = state.settings;
  const plan = planGroup(members, paths);
  const intent: VaultIntent = {
    ...waitingIntent(nextIntentId(store), plan.steps),
    waiting: false,
  };
  draft.putIntent(intent);
  for (const { binding, toPath } of cycle) {
    const { base, baseHash, heldContentSeq, appliedSeq } = binding;
    const canonicalKey = paths.canonicalKey(toPath);
    draft.putBinding({
      ...binding,
      pending: { base, baseHash, heldContentSeq, appliedSeq, path: toPath, canonicalKey },
    });
  }
  return startIntent(endJob(state), draft, intent.intentId, "fetch");
}
