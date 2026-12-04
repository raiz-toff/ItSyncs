/**
 * Queued creates whose local file a scan found absent (FR-042, FR-045, FR-119, FR-136; owner
 * decisions F of 2026-11-22 and X of 2026-11-23).
 *
 * The fact is durable: `QueueItem.foundAbsent` on the create's own queue item, written in the
 * scan's commit, or in the commit of a delete event's check under an excluded folder (decision AC). The create is still sent, and the file its acknowledgement binds is a missing
 * item. A folder rename does not carry it, a delete event at its path deletes nothing of it, and
 * any content that appears at its path later (a save, a create event, a rename onto it, or a file
 * a scan finds) is a new file. Nothing clears the mark (decision AH of 2026-11-24).
 */
import type { DeviceTransaction, QueueItem } from "@obsidockd/protocol";
import { rowsThat } from "../row-index.js";
import type { AbsentCreate, DeviceState } from "../state.js";
import { QUEUE } from "../tables.js";
import { localPathOfCreate } from "./base-resolution.js";

/**
 * A scan found no local file at this queued create's path. `create` is the item as the store holds it now.
 */
export function createFoundAbsent(_state: DeviceState, create: QueueItem): boolean {
  return create.foundAbsent === true;
}

/** The commits planned or on their way to the store: the mirror follows when each returns. */
function commitsUnderWay(state: DeviceState): DeviceTransaction[] {
  const out: DeviceTransaction[] = [];
  if (state.inFlight !== null && state.inFlight.transaction !== null) {
    out.push(state.inFlight.transaction);
  }
  for (const effect of state.outbox) {
    if (effect.kind === "device-commit") out.push(effect.transaction);
  }
  return out;
}

/**
 * The creates recorded absent, each with its path: those the store holds marked, and those a
 * commit still under way marks. Nothing takes a create out of this list (decision AH).
 */
export function absentCreatesOf(state: DeviceState): AbsentCreate[] {
  const store = state.store;
  if (store === null) return [];
  const marked = new Set<QueueItem["operationId"]>();
  for (const item of rowsThat(store.queue, QUEUE, "absent")) marked.add(item.operationId);
  for (const tx of commitsUnderWay(state)) {
    for (const item of tx.putQueue ?? []) {
      if (item.foundAbsent === true) marked.add(item.operationId);
    }
  }
  if (marked.size === 0) return [];
  const out: AbsentCreate[] = [];
  for (const item of store.queue) {
    if (!marked.has(item.operationId)) continue;
    const path = localPathOfCreate(store.queue, item);
    if (path !== null) out.push({ operationId: item.operationId, path });
  }
  return out;
}
