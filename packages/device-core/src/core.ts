/**
 * Shared helpers: planning and settling effects, and reading the mirror.
 *
 * A handler never builds an effect list by hand. It plans effects into the outbox, and `settle`,
 * the single exit of every step, sends the next one when nothing is in flight. The device runs one
 * lane, so a durable effect always leaves alone and the next effect waits for its result (M3).
 */
import {
  type Binding,
  type DeviceEnv,
  type DeviceReport,
  type DeviceStoreSnapshot,
  type DeviceTransaction,
  type FileId,
  type OperationId,
  operationIdFromBytes,
  type SafeCount,
  type SequencedEnvelope,
  type SequencedKind,
  type Step,
  toSafeCount,
  type VaultIntent,
  type VaultPath,
} from "@obsidockd/protocol";
import type { DeviceEffect, NotImplemented, PlannedDeviceEffect } from "./effects.js";
import { shadowLeaving } from "./identity/shadow.js";
import { asRowChanges } from "./row-changes.js";
import { countThat, isInOrder } from "./row-index.js";
import { REPLY_TIMEOUT_MS, retryDelayMs } from "./settings.js";
import type {
  DeviceState,
  FollowUp,
  IgnoredReason,
  Job,
  PendingEvent,
  ReplyGuard,
  StepNote,
  VolatileWork,
} from "./state.js";
import { bindingOfFile, bindingsNaming, QUEUE } from "./tables.js";

/** Adds effects to the end of the outbox. Nothing leaves until `settle` allows it. */
export function planEffects(
  state: DeviceState,
  effects: readonly PlannedDeviceEffect[],
): DeviceState {
  return { ...state, outbox: [...state.outbox, ...effects] };
}

/**
 * FR-145: what the reply timer guards once `head`, the effect leaving with `id`, has left. Null
 * for an effect that waits for no reply.
 */
function guardOf(head: PlannedDeviceEffect, id: number): ReplyGuard | null {
  if (head.kind === "send") {
    return { kind: "request", counter: head.request.nonce.counter, effect: id };
  }
  if (head.kind === "transfer") return { kind: "transfer", effect: id };
  if (head.kind === "send-capabilities") return { kind: "capabilities", effect: id };
  return null;
}

/**
 * The effect as it leaves. A `send` or `transfer` carries the reply timeout, so the driver starts
 * the reply timer as the request leaves (FR-145). A retry timer waits longer after consecutive
 * reply-timer expiries.
 */
function leaving(state: DeviceState, head: PlannedDeviceEffect, id: number): DeviceEffect {
  if (head.kind === "send" || head.kind === "transfer" || head.kind === "send-capabilities") {
    return { ...head, id, replyTimeoutMs: toSafeCount(REPLY_TIMEOUT_MS) } as DeviceEffect;
  }
  if (head.kind === "schedule-timer" && head.purpose === "retry" && state.reply.expiries > 1) {
    return { ...head, id, delayMs: toSafeCount(retryDelayMs(state.reply.expiries)) };
  }
  if (head.kind === "device-commit") {
    return { kind: head.kind, id, transaction: asRowChanges(state.store, head.transaction) };
  }
  return { ...head, id } as DeviceEffect;
}

/** Rule M3. One effect is in flight at a time, so a durable effect always leaves alone. */
export function settle(before: DeviceState): Step<DeviceState, DeviceEffect> {
  const planned = before.outbox[0];
  if (planned === undefined || before.inFlight !== null) return { state: before, effects: [] };
  const [state, head] = shadowLeaving(before, planned);
  const id = state.nextEffectId;
  const guards = guardOf(head, id);
  const next: DeviceState = {
    ...state,
    nextEffectId: id + 1,
    outbox: state.outbox.slice(1),
    inFlight: {
      id,
      kind: head.kind,
      transaction: head.kind === "device-commit" ? head.transaction : null,
      staged: head.kind === "stage-content" ? head.hash : null,
    },
    reply: guards === null ? state.reply : { guards, expiries: state.reply.expiries },
  };
  return { state: next, effects: [leaving(state, head, id)] };
}

export function noted(state: DeviceState, note: StepNote): DeviceState {
  return { ...state, lastNote: note };
}

export function ignored(state: DeviceState, reason: IgnoredReason): DeviceState {
  return noted(state, { note: "ignored", reason });
}

export function markedUnbuilt(state: DeviceState, detail: NotImplemented): DeviceState {
  return noted(state, { note: "not-implemented", detail });
}

export function changeWork(state: DeviceState, change: Partial<VolatileWork>): DeviceState {
  return { ...state, work: { ...state.work, ...change } };
}

/** Starts a job with its first effects. */
export function startJob(
  state: DeviceState,
  job: Job,
  effects: readonly PlannedDeviceEffect[],
): DeviceState {
  return planEffects({ ...state, job }, effects);
}

/** Starts a job that emits these effects in order and then runs `follow`. */
export function runEffects(
  state: DeviceState,
  effects: readonly PlannedDeviceEffect[],
  follow: FollowUp = { kind: "none" },
): DeviceState {
  if (effects.length === 0) return follow.kind === "none" ? state : followWith(state, follow);
  return startJob(state, { kind: "effects", follow }, effects);
}

/** Runs `follow` as soon as the lane is idle, with no effect before it. */
export function followWith(state: DeviceState, follow: FollowUp): DeviceState {
  return { ...state, job: { kind: "effects", follow } };
}

/** One `device-commit`, skipped when the transaction changes nothing. */
export function commitEffect(tx: DeviceTransaction): PlannedDeviceEffect[] {
  return Object.keys(tx).length === 0 ? [] : [{ kind: "device-commit", transaction: tx }];
}

export function endJob(state: DeviceState): DeviceState {
  return { ...state, job: null };
}

/** Puts events at the front of the list, so they are processed before anything already waiting. */
export function prependEvents(state: DeviceState, events: readonly PendingEvent[]): DeviceState {
  if (events.length === 0) return state;
  return { ...state, events: [...events, ...state.events] };
}

export function storeOf(state: DeviceState): DeviceStoreSnapshot {
  if (state.store === null) throw new Error("the store has not been loaded");
  return state.store;
}

// Reading the mirror.

export function isLive(binding: Binding): boolean {
  return binding.tombstone !== true;
}

/**
 * A binding for a file the device was told about and has never written locally (rule 2a). The
 * path it names is where the file will go, and a local file there is not this file.
 */
export function neverHeld(binding: Binding): boolean {
  return binding.needsCurrent && binding.lastAck === null && binding.heldContentSeq === 0n;
}

export function bindingOf(store: DeviceStoreSnapshot, file: FileId): Binding | null {
  return bindingOfFile(store.bindings, file) ?? null;
}

export function liveBindingOf(store: DeviceStoreSnapshot, file: FileId): Binding | null {
  const binding = bindingOf(store, file);
  return binding !== null && isLive(binding) ? binding : null;
}

/**
 * The live binding that names `path` as the file's local path (FR-130). While an outcome moves a
 * local file to a new binding, the binding with pending values wins.
 */
export function bindingAt(bindings: readonly Binding[], path: VaultPath): Binding | null {
  let found: Binding | null = null;
  for (const binding of bindingsNaming(bindings, path)) {
    if (!isLive(binding)) continue;
    if (found === null || (found.pending === null && binding.pending !== null)) found = binding;
  }
  return found;
}

/**
 * The binding a single-file intent belongs to: its file's, while the file still carries pending
 * values at the intent's source. The path may say that the step is no longer the file's, as when
 * the user moved the file away meanwhile. It never names another file.
 */
export function bindingForIntent(
  store: Pick<DeviceStoreSnapshot, "bindings">,
  intent: VaultIntent,
): Binding | null {
  const { fileId } = intent;
  if (fileId === undefined || fileId === null) return null;
  const binding = bindingOfFile(store.bindings, fileId);
  if (binding === undefined || !isLive(binding) || binding.pending === null) return null;
  return binding.path === intent.path ? binding : null;
}

export function nextPosition(store: DeviceStoreSnapshot): SafeCount {
  if (isInOrder(store.queue, QUEUE)) {
    return toSafeCount((store.queue[store.queue.length - 1]?.position ?? -1) + 1);
  }
  let max = -1;
  for (const item of store.queue) max = Math.max(max, item.position);
  return toSafeCount(max + 1);
}

export function nextIntentId(store: DeviceStoreSnapshot): SafeCount {
  let max = 0;
  for (const intent of store.intents) max = Math.max(max, intent.intentId);
  return toSafeCount(max + 1);
}

/** FR-019: at least 128 random bits from `env`. */
export function newOperationId(env: DeviceEnv): OperationId {
  return operationIdFromBytes(env.random(16));
}

/** FR-104: every sequenced request reports the device's counts. */
export function deviceReport(state: DeviceState): DeviceReport {
  const store = storeOf(state);
  return {
    queueLength: countThat(store.queue, QUEUE, "unblocked"),
    blockedCount: store.blocked.length,
    heldCount: store.held.length,
    missingCount: store.missing.length,
    lastErrorCode: state.lastError,
    protocolVersion: state.settings.protocolVersion,
    softwareVersion: state.settings.softwareVersion,
  };
}

/** The envelope every sequenced request carries (FR-013). */
export function envelope(
  state: DeviceState,
  kind: SequencedKind,
  counter: DeviceStoreSnapshot["state"]["counter"],
): SequencedEnvelope {
  const sync = storeOf(state).state;
  return {
    version: state.settings.protocolVersion,
    kind,
    vault: state.settings.vault,
    epoch: sync.epoch,
    nonce: { lineage: sync.lineage, counter },
    cursor: sync.cursor,
    seen: sync.seen,
    report: deviceReport(state),
  };
}
