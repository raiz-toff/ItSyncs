/**
 * The iteration guard of the machine's idle loop (machine-interface M7).
 *
 * Idle work runs until the machine waits on an effect or has nothing left to do. A loop that is
 * still changing state after the limit is spinning: no effect it waits on can ever end it. That is
 * a device defect, never a state to go on from silently, so the device stops syncing, keeps its
 * files and queue as they are, records the code `machine-spinning` as its last error, and tells the
 * user to report it, as for any `stop-report` reaction. A restart starts the machine afresh.
 *
 * Only steps that get nowhere count. Waiting vault events are recorded one a step when the rules
 * changed behind them (`recordReceivedBefore`), and many of those may need no effect, as the saves of
 * a folder the rules exclude. A step that leaves fewer events waiting than ever before in the run has
 * got somewhere, and there are only so many. A loop that takes events and puts them back has not.
 */
import type { DeviceEnv } from "@obsidockd/protocol";
import { runEffects } from "./core.js";
import type { DeviceState } from "./state.js";

/** How many idle steps in a row may get nowhere before the loop counts as spinning. */
export const IDLE_STEP_LIMIT = 10_000;

export const SPINNING = "machine-spinning";

/** Runs `work` until the machine waits or is quiet, and stops the device if it never is. */
export function advanceWithin(
  state: DeviceState,
  env: DeviceEnv,
  work: (state: DeviceState, env: DeviceEnv) => DeviceState,
  limit = IDLE_STEP_LIMIT,
): DeviceState {
  let current = state;
  let fewest = state.events.length;
  for (let step = 0; step < limit; step++) {
    if (current.inFlight !== null || current.outbox.length > 0) return current;
    const next = work(current, env);
    if (next === current) return current;
    current = next;
    if (current.events.length >= fewest) continue;
    fewest = current.events.length;
    step = -1;
  }
  return stopSpinning(current);
}

function stopSpinning(state: DeviceState): DeviceState {
  return runEffects(
    { ...state, lastError: SPINNING, phase: { kind: "stopped", reason: "stop-report" } },
    [
      {
        kind: "notify-user",
        code: "stop-report",
        detail: { path: null, file: null, reason: SPINNING },
      },
    ],
  );
}
