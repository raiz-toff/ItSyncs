/**
 * The status a device reports (FR-104, FR-107, FR-119).
 *
 * `deviceStatus` evaluates the state, in this order:
 * - **error** when syncing stopped (Table R stop reactions) or the device waits on the server's
 *   owner (`device-suspended`, `sync-unavailable`);
 * - **offline** when the server cannot be reached;
 * - **syncing** while work is in progress: a request, an effect, a job, a page, a vault event or a
 *   recorded intent not yet finished, a queued operation not yet acknowledged, a file whose
 *   current revision is still to fetch, or any action of machine-interface section 5.3 due now;
 * - **error** when blocked, held or missing items wait for the user, or when nothing is left to do
 *   and the latest pull still did not show the cursor at the head in the current epoch;
 * - **synced** otherwise. So *synced* needs an empty queue, no blocked, held or missing item, and a
 *   latest pull that showed the cursor at the head in the current epoch (`DeviceSyncState.lastPull`).
 *
 * The core emits codes, never text (Principle X). An *error* always carries a `nextStep` code
 * saying what to do; the other states carry none.
 *
 * `reportStatus` emits `report-status` whenever the evaluated status differs from the one last
 * reported. It only plans the effect while the lane is idle, with no job, nothing in the outbox
 * and nothing in flight, so it never stands between a job's effect and its result.
 */
import { type StatusDetail, toSafeCount, type UserMessageCode } from "@obsidockd/protocol";
import { deviceReport, isLive, planEffects } from "./core.js";
import { nextAction, nextActionFacts, resumableIntent } from "./next-action.js";
import { heldBackByRules } from "./pull/fetch-current.js";
import { countThat, rowsThat } from "./row-index.js";
import type { DeviceState, StopReason } from "./state.js";
import { BINDINGS, QUEUE } from "./tables.js";
import { fetchWaitsForUser } from "./user-choices.js";

export type DeviceStatusState = "synced" | "syncing" | "offline" | "error";

export interface DeviceStatus {
  readonly state: DeviceStatusState;
  readonly detail: StatusDetail;
}

/** What the user should do, for each *error* (FR-107). Codes only; the client words them. */
export const STATUS_NEXT_STEPS = {
  "stop-update": "update-app",
  "stop-pair-again": "pair-again",
  "stop-report": "report-problem",
  "device-suspended": "ask-owner-to-confirm-device",
  "sync-unavailable": "wait-for-owner",
  "waiting-other": "wait-and-retry",
  blocked: "resolve-blocked-items",
  held: "review-held-items",
  missing: "review-missing-items",
  "not-at-head": "check-server",
} as const satisfies Readonly<Record<string, UserMessageCode>>;

function stopStep(reason: StopReason): UserMessageCode {
  return STATUS_NEXT_STEPS[reason];
}

function waitStep(code: string): UserMessageCode {
  if (code === "device-suspended" || code === "sync-unavailable") return STATUS_NEXT_STEPS[code];
  return STATUS_NEXT_STEPS["waiting-other"];
}

/** True while the device has work in progress or due (FR-107 *syncing*). */
export function workInProgress(state: DeviceState): boolean {
  if (state.phase.kind === "cold-start" || state.phase.kind === "booting") return true;
  if (state.awaiting !== null || state.inFlight !== null || state.outbox.length > 0) return true;
  if (state.job !== null || state.page !== null || state.folder !== null) return true;
  if (state.pendingResponse !== null || state.events.length > 0 || state.kept.length > 0) {
    return true;
  }
  const store = state.store;
  if (store === null) return true;
  const work = state.work;
  if (work.scanDue || work.retryTimerDue || work.pullOnResume) return true;
  if (work.intentRetry.length > 0 || work.fetchFailed.length > 0) return true;
  if (work.uploads.length > 0 || work.resolveRetry.length > 0) return true;
  // A recorded intent still to apply, or one waiting for a copy or a group.
  // A `remove-held` intent waits for the user's choice, which the held item reports instead.
  if (store.intents.some((i) => i.action !== "remove-held") || resumableIntent(state) !== null) {
    return true;
  }
  // A queued operation the server has not acknowledged, whatever it waits for now.
  if (countThat(store.queue, QUEUE, "unblocked") > 0) return true;
  if (store.state.outstanding !== null || store.state.firstPullPending) return true;
  for (const binding of rowsThat(store.bindings, BINDINGS, "needsCurrent")) {
    // A missing file whose own move is refused, or that the rules exclude, is fetched once the user
    // fixes the path or changes the rules, so it waits for the user and its items say so (FR-119).
    if (!isLive(binding) || heldBackByRules(store, binding)) continue;
    if (!fetchWaitsForUser(store, binding.fileId)) return true;
  }
  return nextAction(nextActionFacts(state)).kind !== "idle";
}

/** True when the latest pull showed the cursor at the head in the current epoch (FR-107). */
export function lastPullAtHead(state: DeviceState): boolean {
  const sync = state.store?.state;
  const last = sync?.lastPull;
  return last?.atHead === true && sync?.epoch?.epoch === last.epoch;
}

function detailOf(state: DeviceState, nextStep: UserMessageCode | null): StatusDetail {
  if (state.store === null) {
    const zero = toSafeCount(0);
    return {
      queueLength: zero,
      blockedCount: zero,
      heldCount: zero,
      missingCount: zero,
      lastErrorCode: state.lastError,
      nextStep,
    };
  }
  // FR-104: the same counts every sequenced request reports.
  const report = deviceReport(state);
  return {
    queueLength: toSafeCount(report.queueLength),
    blockedCount: toSafeCount(report.blockedCount),
    heldCount: toSafeCount(report.heldCount),
    missingCount: toSafeCount(report.missingCount),
    lastErrorCode: report.lastErrorCode,
    nextStep,
  };
}

/** The status the device is in now (FR-107). */
export function deviceStatus(state: DeviceState): DeviceStatus {
  const status = (s: DeviceStatusState, nextStep: UserMessageCode | null = null): DeviceStatus => ({
    state: s,
    detail: detailOf(state, nextStep),
  });
  const phase = state.phase;
  if (phase.kind === "stopped") return status("error", stopStep(phase.reason));
  if (phase.kind === "waiting") return status("error", waitStep(phase.code));
  if (state.work.offline) return status("offline");
  if (workInProgress(state)) return status("syncing");
  const store = state.store;
  if (store === null) return status("syncing");
  if (store.blocked.length > 0 || store.queue.length > 0) {
    return status("error", STATUS_NEXT_STEPS.blocked);
  }
  if (store.held.length > 0) return status("error", STATUS_NEXT_STEPS.held);
  if (store.missing.length > 0) return status("error", STATUS_NEXT_STEPS.missing);
  if (!lastPullAtHead(state)) return status("error", STATUS_NEXT_STEPS["not-at-head"]);
  return status("synced");
}

function sameStatus(a: DeviceStatus, b: DeviceStatus): boolean {
  const x = a.detail;
  const y = b.detail;
  return (
    a.state === b.state &&
    x.queueLength === y.queueLength &&
    x.blockedCount === y.blockedCount &&
    x.heldCount === y.heldCount &&
    x.missingCount === y.missingCount &&
    x.lastErrorCode === y.lastErrorCode &&
    x.nextStep === y.nextStep
  );
}

/** True when the lane is idle: no job, nothing planned and nothing in flight. */
function laneIdle(state: DeviceState): boolean {
  return state.inFlight === null && state.outbox.length === 0 && state.job === null;
}

/**
 * Plans `report-status` when the status changed since the last report. Nothing is reported before
 * the store is loaded, because the counts are not known yet.
 */
export function reportStatus(state: DeviceState): DeviceState {
  if (state.phase.kind === "created" || state.phase.kind === "booting") return state;
  if (state.store === null || !laneIdle(state)) return state;
  const now = deviceStatus(state);
  const last = state.reported ?? null;
  if (last !== null && sameStatus(last, now)) return state;
  return planEffects({ ...state, reported: now }, [
    { kind: "report-status", state: now.state, detail: now.detail },
  ]);
}
