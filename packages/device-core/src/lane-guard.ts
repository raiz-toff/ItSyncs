/**
 * The guard of the lane's place (machine-interface M3, FR-049).
 *
 * The invariant: only the result of the effect in flight, and idle work, change the job, the page
 * being applied and the folder move being collected. Every other input may only note what is due. A
 * page counts an entry as taken when its job starts, so a job that another input ended would leave
 * the rest of its entry unapplied and the cursor would pass it: the device would say it is synced
 * and stay different for ever. A job that records a save would lose the save in the same way.
 *
 * An input that breaks this is a device defect, handled as a spinning machine is (`spin-guard.ts`):
 * the device stops before the cursor moves, keeps its files and queue as they are, records the code
 * `machine-lane-broken` as its last error and tells the user. A restart pulls the page again.
 */
import { runEffects } from "./core.js";
import type { DeviceState } from "./state.js";

export const LANE_BROKEN = "machine-lane-broken";

/** True for the same job, which an arriving event may have marked (`readOvertaken`). */
function sameJob(before: DeviceState["job"], after: DeviceState["job"]): boolean {
  if (after === before) return true;
  if (before?.kind !== "record" || after?.kind !== "record") return false;
  return before.stage === "read" && after.stage === "read" && after.plan === before.plan;
}

/**
 * True when the handling of one input, before any idle work, left the lane's place alone or was the
 * handling of a result: the effect that was in flight no longer is, or the lane was idle.
 */
export function keepsLane(before: DeviceState, after: DeviceState): boolean {
  if (after.page !== before.page || after.folder !== before.folder) {
    return before.inFlight !== null && after.inFlight === null;
  }
  if (before.inFlight === null || after.inFlight !== before.inFlight) return true;
  return sameJob(before.job, after.job);
}

/** The state after one input, or the state before it stopped when the input broke the lane. */
export function guardLane(before: DeviceState, after: DeviceState): DeviceState {
  if (keepsLane(before, after)) return after;
  return runEffects(
    {
      ...before,
      outbox: [],
      lastError: LANE_BROKEN,
      phase: { kind: "stopped", reason: "stop-report" },
    },
    [
      {
        kind: "notify-user",
        code: "stop-report",
        detail: { path: null, file: null, reason: LANE_BROKEN },
      },
    ],
  );
}
