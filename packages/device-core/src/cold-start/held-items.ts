/**
 * Held items during a cold-start reconcile (FR-074, FR-138, data-model 3.5).
 *
 * A held item is a local file whose content the server deleted or moved away. The device keeps it,
 * reports it in every request's `heldCount`, and never sends or deletes it on its own. Outside a
 * reconcile, a held file whose content changes becomes a new local file and its item is cleared
 * (`queue/record.ts`, SP-135). Inside a reconcile:
 * - a held item recorded under the epoch this reconcile began under, whose file still holds
 *   `HeldItem.contentHash`, is not offered again (FR-066);
 * - a held item recorded under any other epoch is offered again, because the server it was decided
 *   against may no longer hold that history (FR-138);
 * - a held file whose content changed is a new local file and is offered (FR-074);
 * - a `held-local` outcome records the item with the epoch the reconcile began under, and any other
 *   decision about that path and content clears it.
 *
 * The single bulk action (FR-118). Whenever the device is running, past the first pull after any
 * reconcile, and its held items differ from those the last bulk request named, it asks once
 * through `HeldItemChoices` (`request-held-choice`, scope `all-held`) naming every held item.
 * Asking changes nothing. Only the user's `all-held` choice acts, and only on the items that
 * request named and that still hold the content named: `keep` changes nothing, and
 * `remove-local-copy` becomes one choice per item, each confirmed by the server and removed by its
 * own `remove-held` intent checking that item's hash (`user-choices.ts`). Nothing sends a delete.
 */
import type {
  ContentHash,
  EpochId,
  HeldItem,
  HeldItemChoice,
  VaultPath,
} from "@obsidockd/protocol";
import { changeWork, runEffects } from "../core.js";
import type { Draft } from "../mirror.js";
import type { DeviceState } from "../state.js";
import { heldAt } from "../tables.js";

/** True when the file at `path` holding `hash` stays held and is not offered (FR-066, FR-138). */
export function heldKeeps(
  held: readonly HeldItem[],
  path: VaultPath,
  hash: ContentHash,
  beganUnder: EpochId | null,
): boolean {
  const item = heldAt(held, path);
  return item?.contentHash === hash && beganUnder !== null && item.epoch === beganUnder;
}

/** A `held-local` outcome: the file is kept and reported, recorded under the deciding epoch. */
export function recordHeld(
  draft: Draft,
  path: VaultPath,
  contentHash: ContentHash,
  epoch: EpochId,
): void {
  draft.putHeld({ path, contentHash, fileId: null, epoch });
}

/**
 * Any decision other than `held-local` about the file at `path` ends its held item: the content is
 * now bound, preserved on the server, or refused and blocked (FR-074).
 */
export function releaseHeld(draft: Draft, path: VaultPath): void {
  draft.removeHeld(path);
}

// The single bulk action (FR-118).

function sameItems(a: readonly HeldItem[], b: readonly HeldItem[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  return a.every((item) => heldAt(b, item.path)?.contentHash === item.contentHash);
}

/** True when the held items differ from those the last bulk request named. */
export function bulkOfferDue(state: DeviceState): boolean {
  const store = state.store;
  if (store === null || state.phase.kind !== "running" || store.state.firstPullPending) {
    return false;
  }
  return !sameItems(store.held, state.work.bulkOffered ?? []);
}

/** Asks once about every held item. With none, nothing is asked. */
export function offerBulkChoice(state: DeviceState): DeviceState {
  const items = state.store?.held ?? [];
  const offered = changeWork(state, { bulkOffered: items });
  if (items.length === 0) return offered;
  return runEffects(offered, [
    { kind: "request-held-choice", request: { scope: "all-held", items } },
  ]);
}

/**
 * The user's bulk choice. `keep` changes nothing. `remove-local-copy` is carried out for each item
 * the last bulk request named that is still held with the same content, one at a time through
 * `choose`, so each item gets its own confirmation and its own hash-checked intent.
 */
export function chooseAllHeld(
  state: DeviceState,
  choice: HeldItemChoice,
  choose: (state: DeviceState, path: VaultPath) => DeviceState,
): DeviceState {
  if (choice !== "remove-local-copy") return state;
  const held = state.store?.held ?? [];
  let next = state;
  for (const item of state.work.bulkOffered ?? []) {
    const still = heldAt(held, item.path)?.contentHash === item.contentHash;
    if (still) next = choose(next, item.path);
  }
  return next;
}
