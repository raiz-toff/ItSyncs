/**
 * Pull triggers and timers (FR-057, FR-123).
 *
 * A pull is due on start, after any retry FR-043 requires, on regaining the network, when the user
 * returns to the app, after a push finishes, after a page that states more entries remain, and when
 * the periodic timer fires. That timer runs for 270,000 ms of active time and restarts when a pull
 * is sent (see `sendPull`). The device core has no clock, so the driver that performs
 * `schedule-timer` stops the periodic timer while the operating system has suspended the app and
 * starts it again, with the active time it had left, when the suspension ends (machine-interface,
 * SP-328). Should a periodic timer reach the device while it is suspended anyway, it does not count,
 * and the pull it would have caused is due on resume, so no stretch of active time longer than the
 * interval passes without a pull.
 *
 * A check (FR-123) is one pull and every continuation that follows it. The periodic timer and a
 * return to the app start one; `finishPage` makes each continuation due as soon as the previous
 * page is processed, and the action order sends it before any other request. So while hints do
 * not arrive, a change committed at the server reaches the device within 270,000 ms of active
 * time. The reply timer of FR-145 is separate: suspension neither stops nor delays it here.
 */

import { changeWork } from "./core.js";
import type { DeviceTimerPurpose } from "./effects.js";
import type { AppState } from "./inputs.js";
import type { DeviceState, VolatileWork } from "./state.js";

/** The work an app-state change makes due. */
export function appStateWork(state: DeviceState, appState: AppState): Partial<VolatileWork> {
  switch (appState) {
    case "returned-to-app":
    case "network-regained":
      // FR-123: returning to the app makes a check due immediately. That check covers a pull
      // the timer left due on resume, so a later `resumed` adds none.
      return { pullDue: true, suspended: false, offline: false, pullOnResume: false };
    case "resumed":
      return state.work.pullOnResume
        ? { pullDue: true, suspended: false, pullOnResume: false }
        : { suspended: false };
    case "suspended":
      return { suspended: true };
    case "background":
      return {};
    default:
      return appState satisfies never;
  }
}

/** The work a timer makes due. */
export function timerWork(state: DeviceState, purpose: DeviceTimerPurpose): Partial<VolatileWork> {
  if (purpose === "periodic-pull") {
    // Time while suspended does not count, so the pull waits for the app to resume.
    return state.work.suspended ? { pullOnResume: true } : { pullDue: true };
  }
  return {
    deferredRetryDue: true,
    intentRetry: [],
    uploadWaiting: false,
    fetchFailed: [],
    resolveRetry: [],
    waitingGroupRetryDue: true,
    offline: false,
  };
}

export function onTimerWork(state: DeviceState, purpose: DeviceTimerPurpose): DeviceState {
  return changeWork(state, timerWork(state, purpose));
}
