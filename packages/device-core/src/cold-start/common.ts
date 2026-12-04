/**
 * Helpers every step of a cold-start reconcile shares: its durable progress, its volatile work,
 * the envelope of a cold-start request and sending one (FR-013, FR-014, FR-058).
 */
import {
  type Binding,
  type ColdStartProgress,
  type ContentHash,
  type DecidedOffer,
  type JournalPosition,
  type OperationId,
  type Response,
  type SequencedEnvelope,
  type SequencedRequest,
  toCounter,
  toSafeCount,
  type VaultPath,
} from "@obsidockd/protocol";
import { commitEffect, deviceReport, isLive, runEffects, storeOf } from "../core.js";
import type { PlannedDeviceEffect } from "../effects.js";
import { EMPTY_SHELF, type Shelf, shelve, shelved } from "../identity/shelf.js";
import { Draft } from "../mirror.js";
import { RETRY_DELAY_MS } from "../settings.js";
import type { DeviceState, ReconcileWork } from "../state.js";
import { bindingsAtKey } from "../tables.js";

/** Outcomes that preserve the offered content on the server, so the local file may be replaced. */
export const PRESERVING_OUTCOMES: readonly string[] = [
  "already-present",
  "matched-history",
  "conflict-copy",
  "committed",
];

export function progressOf(state: DeviceState): ColdStartProgress {
  const progress = storeOf(state).state.coldStart;
  if (progress === null) throw new Error("no cold-start reconcile is recorded");
  return progress;
}

export function workOf(state: DeviceState): ReconcileWork {
  if (state.phase.kind !== "cold-start") throw new Error("not in a cold-start reconcile");
  return state.phase.work;
}

export function withWork(state: DeviceState, change: Partial<ReconcileWork>): DeviceState {
  if (state.phase.kind !== "cold-start") return state;
  return { ...state, phase: { ...state.phase, work: { ...state.phase.work, ...change } } };
}

/**
 * FR-045, FR-066: the rules changed and the reconcile has not read them since. It reads them before
 * its next step, and a step of several effects that is about to write or send content ends for it.
 */
export function rulesAheadDue(state: DeviceState): boolean {
  if (state.phase.kind !== "cold-start") return false;
  const { stale, ahead } = state.capabilities;
  return stale && (ahead === undefined || (ahead.due && !ahead.reading));
}

/** The rules read during this reconcile, after a change of them, exclude the path (FR-066). */
export function excludedAhead(state: DeviceState, path: VaultPath): boolean {
  const rules = state.capabilities.ahead?.rules ?? null;
  return rules !== null && !state.settings.capabilities.inSelectiveSync(rules, path);
}

/** Stops sending until the retry timer fires. Nothing durable changes. */
export function pause(state: DeviceState): DeviceState {
  return withWork({ ...state, job: null, awaiting: null }, { paused: true, timerDue: true });
}

export function retryTimer(): PlannedDeviceEffect {
  return { kind: "schedule-timer", purpose: "retry", delayMs: toSafeCount(RETRY_DELAY_MS) };
}

/** The higher of two positions. A position under another epoch replaces the older one. */
export function later(
  a: JournalPosition | null,
  b: JournalPosition | null,
): JournalPosition | null {
  if (a === null) return b;
  if (b === null) return a;
  if (a.epoch !== b.epoch) return b;
  return b.seq > a.seq ? b : a;
}

type Decided = ColdStartProgress["decidedOffers"];

/** The decided offers of each list by path, as `row-index.ts` keeps the index of a table. */
const decidedAtPath = new WeakMap<Decided, Shelf<VaultPath, Decided>>();

function shelveDecided(
  shelf: Shelf<VaultPath, Decided>,
  offer: DecidedOffer,
): Shelf<VaultPath, Decided> {
  return shelve(shelf, offer.path, [...(shelved(shelf, offer.path) ?? []), offer]);
}

function indexOfDecided(list: Decided): Shelf<VaultPath, Decided> {
  const known = decidedAtPath.get(list);
  if (known !== undefined) return known;
  let shelf: Shelf<VaultPath, Decided> = EMPTY_SHELF;
  for (const offer of list) shelf = shelveDecided(shelf, offer);
  decidedAtPath.set(list, shelf);
  return shelf;
}

/** The decided offers with one more. */
export function withDecided(list: Decided, offer: DecidedOffer): Decided {
  const next = list.concat(offer);
  decidedAtPath.set(next, shelveDecided(indexOfDecided(list), offer));
  return next;
}

/** The decisions of offers of `hash` at `path`, in the order they were made. */
export function decisionsOf(list: Decided, path: VaultPath, hash: ContentHash): Decided {
  return (shelved(indexOfDecided(list), path) ?? []).filter((d) => d.hash === hash);
}

export function decidedOutcome(
  progress: ColdStartProgress,
  path: VaultPath,
  hash: ContentHash,
): string | null {
  return decisionsOf(progress.decidedOffers, path, hash)[0]?.outcome ?? null;
}

/**
 * FR-017, FR-075: a response under another epoch than the one the reconcile began under means the
 * server's history changed, so the reconcile starts again.
 */
export function epochChanged(state: DeviceState, response: Response): boolean {
  const began = storeOf(state).state.coldStart?.beganUnder ?? null;
  return began !== null && response.epoch !== began;
}

/** The live binding whose canonical key equals the key of `path`, preferring the same spelling. */
export function bindingAtKey(state: DeviceState, path: VaultPath): Binding | null {
  const key = state.settings.paths.canonicalKey(path);
  let found: Binding | null = null;
  for (const binding of bindingsAtKey(storeOf(state).bindings, key)) {
    if (!isLive(binding)) continue;
    if (found === null || binding.path === path) found = binding;
  }
  return found;
}

/**
 * The envelope of a cold-start request. Begin carries the epoch and lineage the device last held,
 * or none when its state is lost. Every later request carries what begin issued. No cold-start
 * request declares a cursor or seen position: checks 8 and 10 skip them, and the reconcile ends by
 * saving the manifest's snapshot as the cursor (FR-061, FR-072).
 */
export function coldEnvelope(
  state: DeviceState,
  kind: "cold-start-begin" | "manifest" | "offer",
): SequencedEnvelope {
  const sync = storeOf(state).state;
  const progress = progressOf(state);
  const begun = kind !== "cold-start-begin";
  return {
    version: state.settings.protocolVersion,
    kind,
    vault: state.settings.vault,
    epoch: begun ? workOf(state).signedEpoch : sync.epoch,
    nonce: {
      lineage: begun ? progress.lineage : sync.lineage,
      counter: toCounter(sync.counter + 1n),
    },
    cursor: null,
    seen: null,
    report: deviceReport(state),
  };
}

/** Commits the counter and the outstanding request, then sends (FR-058, FR-014). */
export function sendColdStart(
  state: DeviceState,
  request: SequencedRequest,
  operationIds: readonly OperationId[] = [],
): DeviceState {
  const store = storeOf(state);
  const draft = new Draft(store);
  const counter = request.nonce.counter;
  draft.setState({
    ...draft.state,
    counter,
    outstanding: {
      counter,
      kind: request.kind,
      operationIds: [...operationIds],
    },
  });
  return runEffects(
    { ...state, awaiting: { counter, kind: request.kind }, pendingResponse: null },
    [...commitEffect(draft.transaction()), { kind: "send", request }],
  );
}
