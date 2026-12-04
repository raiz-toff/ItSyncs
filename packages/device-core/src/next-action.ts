/**
 * What the device does next when it is idle (machine-interface section 5.3).
 *
 * The order is the contract's. `nextAction` only chooses, from facts the machine reads off its
 * mirror of durable state and its volatile work. Carrying an action out belongs to the machine.
 */
import type { DeviceStoreSnapshot, VaultIntent } from "@obsidockd/protocol";
import { fetchCandidate } from "./pull/fetch-current.js";
import { waitingCycle } from "./pull/waiting-cycle.js";
import { pushBatch } from "./push/send.js";
import { staleCandidate } from "./push/stale-rounds.js";
import type { DeviceState } from "./state.js";
import { confirmHeldApplies } from "./user-choices.js";

/** Every action, in the contract's order of priority. */
export const NEXT_ACTION_ORDER = [
  "resume-intent",
  "first-pull",
  "retry-push",
  "pull",
  "send-queued",
  "upload-missing",
  "resolve-stale",
  "fetch-current",
  "confirm-held",
  "send-report",
] as const;

export type NextActionKind = (typeof NEXT_ACTION_ORDER)[number];

export type NextAction =
  | { readonly kind: NextActionKind }
  /** A sequenced request is in flight, so nothing else may be sent yet (FR-014). */
  | { readonly kind: "await-response" }
  | { readonly kind: "idle" };

/** One fact per action, each stating that the action applies now. */
export type NextActionFacts = { readonly [K in NextActionKind]: boolean } & {
  readonly awaitingResponse: boolean;
};

/**
 * Picks the first action that applies. Only `resume-intent` is local, so it alone runs while a
 * response is awaited. While `first-pull` applies, nothing after it can be chosen (FR-120).
 */
export function nextAction(facts: NextActionFacts): NextAction {
  if (facts["resume-intent"]) return { kind: "resume-intent" };
  if (facts.awaitingResponse) return { kind: "await-response" };
  for (const kind of NEXT_ACTION_ORDER) {
    if (facts[kind]) return { kind };
  }
  return { kind: "idle" };
}

/**
 * The intent to resume first: any recorded intent that is not `awaiting-copy`, `waiting` or
 * `remove-held`, in intent order, unless its last application failed and its retry is not due.
 */
export function resumableIntent(state: DeviceState): VaultIntent | null {
  if (state.store === null) return null;
  for (const intent of state.store.intents) {
    if (intent.awaitingCopy || intent.waiting || intent.action === "remove-held") continue;
    if (state.work.intentRetry.includes(intent.intentId)) continue;
    return intent;
  }
  return null;
}

/** True when the snapshot holds operations that must be retried first after a restart (FR-043). */
export function hasRetryAtStart(snapshot: DeviceStoreSnapshot): boolean {
  return snapshot.queue.some((item) => retriedAtStart(item.status));
}

/** Every operation queued or possibly sent when the app started is retried before a pull. */
export function retriedAtStart(status: DeviceStoreSnapshot["queue"][number]["status"]): boolean {
  return status === "recorded" || status === "frozen" || status === "sent" || status === "deferred";
}

/** The facts for the current state. A device that cannot reach the server sends nothing. */
export function nextActionFacts(state: DeviceState): NextActionFacts {
  const store = state.store;
  const work = state.work;
  const online = !work.offline;
  const outstandingPush = store?.state.outstanding?.kind === "push";
  const startRetry = work.startOps.length > 0 && pushBatch(state, "start", 1).length > 0;
  return {
    awaitingResponse: state.awaiting !== null,
    "resume-intent": resumableIntent(state) !== null,
    "first-pull": online && store?.state.firstPullPending === true,
    "retry-push": online && store !== null && (outstandingPush || startRetry),
    pull: online && work.pullDue,
    "send-queued": online && store !== null && pushBatch(state, "queued", 1).length > 0,
    "upload-missing": online && work.uploads.length > 0 && !work.uploadWaiting,
    "resolve-stale": online && staleCandidate(state) !== null,
    // Files that wait for each other's paths change paths first, so that they can be fetched.
    "fetch-current":
      online && store !== null && (fetchCandidate(state) !== null || waitingCycle(state) !== null),
    "confirm-held": online && confirmHeldApplies(state),
    "send-report": false,
  };
}
