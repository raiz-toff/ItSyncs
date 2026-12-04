/**
 * A transaction as it leaves for the store. The machine builds and keeps each transaction whole; what
 * the store holds already of two lists that grow with the vault is left out: the decisions of a
 * reconcile, and the steps of a folder move. So neither is written again with every file.
 *
 * What the store holds is what the mirror holds, because one commit is under way at a time. An entry is
 * the same when it is the very object, which nothing ever changes in place.
 */
import {
  type DecidedOffer,
  type DeviceStoreSnapshot,
  type DeviceTransaction,
  type IntentStepRow,
  toSafeCount,
  type VaultIntent,
} from "@obsidockd/protocol";
import { rowOf } from "./row-index.js";
import { INTENTS } from "./tables.js";

function decidedHeld(
  store: DeviceStoreSnapshot,
  tx: DeviceTransaction,
): Pick<DeviceTransaction, "state" | "keepDecided"> {
  const { state } = tx;
  const held: readonly DecidedOffer[] = store.state.coldStart?.decidedOffers ?? [];
  if (state === undefined || state.coldStart === null || held.length === 0) return {};
  const { decidedOffers } = state.coldStart;
  let same = 0;
  if (decidedOffers === held) same = held.length;
  else while (same < held.length && decidedOffers[same] === held[same]) same += 1;
  if (same === 0) return {};
  const coldStart = { ...state.coldStart, decidedOffers: decidedOffers.slice(same) };
  return { state: { ...state, coldStart }, keepDecided: toSafeCount(same) };
}

/** The steps of `intent` that are not those of `before`, when it keeps the others. */
function changedSteps(before: VaultIntent, intent: VaultIntent): IntentStepRow[] | null {
  const held = before.steps ?? [];
  const steps = intent.steps ?? [];
  if (steps.length === 0 || steps.length !== held.length) return null;
  const changed: IntentStepRow[] = [];
  for (const [index, step] of steps.entries()) {
    if (step === held[index]) continue;
    changed.push({ intentId: intent.intentId, index: toSafeCount(index), step });
  }
  return changed.length === steps.length ? null : changed;
}

function stepsHeld(
  store: DeviceStoreSnapshot,
  tx: DeviceTransaction,
): Pick<DeviceTransaction, "putIntents" | "keepSteps" | "putSteps"> {
  const keepSteps: VaultIntent["intentId"][] = [];
  const putSteps: IntentStepRow[] = [];
  const putIntents = (tx.putIntents ?? []).map((intent) => {
    const before = rowOf(store.intents, INTENTS, intent.intentId);
    const changed = before === null ? null : changedSteps(before, intent);
    if (changed === null) return intent;
    keepSteps.push(intent.intentId);
    putSteps.push(...changed);
    return { ...intent, steps: [] };
  });
  if (keepSteps.length === 0) return {};
  return { putIntents, keepSteps, ...(putSteps.length === 0 ? {} : { putSteps }) };
}

/** The same commit, for a store that holds what `store` does. */
export function asRowChanges(
  store: DeviceStoreSnapshot | null,
  tx: DeviceTransaction,
): DeviceTransaction {
  if (store === null) return tx;
  return { ...tx, ...decidedHeld(store, tx), ...stepsHeld(store, tx) };
}
