/**
 * Change hints (FR-102, FR-103, FR-122).
 *
 * A hint only marks a pull as due. It changes no file, queue item, cursor or epoch, so losing,
 * duplicating or reordering hints can only change when the device pulls, never what it holds. The
 * pull itself goes out as soon as no other sequenced request is outstanding: `pull` comes before
 * every other request in the action order of machine-interface section 5.3 except a push retry,
 * so once the response to the outstanding request is handled, the next request is the pull. Local
 * work in progress (recording a vault event, applying a page, a transfer) finishes first, because
 * the device runs one lane. A hint during a reconcile is ignored: the reconcile ends with a pull.
 */
import { changeWork } from "../core.js";
import type { DeviceState } from "../state.js";

export function onHintWork(state: DeviceState): DeviceState {
  return changeWork(state, { pullDue: true });
}
