/**
 * Matching responses and reacting to rejections (FR-014, FR-016, machine-interface section 5.4).
 *
 * A response is matched to the outstanding request by `requestCounter` alone, and any other
 * response is ignored, so a late, duplicated or forged response changes nothing (FR-014). A
 * rejection never touches local files or the queue: an edit stays queued with its operation ID
 * whatever the server refuses (FR-016, FR-042), except as FR-068 directs when a reconcile starts.
 *
 * Every Table R rejection has one of three reactions, in every phase that can send:
 * - **stop**: `version-unsupported`, `not-authorized`, `envelope-unsupported`,
 *   `cold-start-violation` and `identity-conflict` with reason `superseded-lineage` stop syncing,
 *   keep files and queue, and tell the user what to do;
 * - **wait**: `device-suspended` and `sync-unavailable` wait and retry with no reconcile. A
 *   reconcile already in progress pauses in place and asks again after the retry timer;
 * - **reconcile**: `epoch-mismatch`, `nonce-regressed`, `cursor-expired`, `cursor-regressed` and
 *   `cursor-outside-history` (whose reconcile waits for the hold to end, because the server answers
 *   `sync-unavailable` until then) start a cold-start reconcile, or start one in progress again
 *   with a new cold-start ID; `identity-conflict` with reason `unverified-value` does the same but
 *   treats the local sync state as lost, so begin names no lineage (FR-060, FR-065).
 * `request-duplicate` is ignored and the device continues under FR-043 (FR-059).
 */
import {
  deviceReaction,
  type IdentityConflictReason,
  type Rejection,
  type Response,
} from "@obsidockd/protocol";
import { changeWork, endJob, followWith, ignored, runEffects } from "./core.js";
import type { DeviceState, IgnoredReason } from "./state.js";
import { sendingAt, versionAfterUnsupported } from "./versions.js";

/** Why a response is not for the outstanding request, or null when it is. */
export function unmatchedReason(state: DeviceState, response: unknown): IgnoredReason | null {
  if (typeof response !== "object" || response === null) return "malformed-input";
  const counter = (response as Response).requestCounter;
  if (state.awaiting === null || counter !== state.awaiting.counter) return "unmatched-response";
  return null;
}

function identityReason(rejection: Rejection): IdentityConflictReason | null {
  if (rejection.code !== "identity-conflict") return null;
  const reason = rejection.reason;
  return reason === "unverified-value" || reason === "superseded-lineage" ? reason : null;
}

/**
 * Table R's reaction to a rejected transfer (FR-095). A transfer passes the same checks as a
 * sequenced request, so a rejection that stops syncing or starts a reconcile does that here too:
 * the job ends and `reactToRejection` takes over. Retrying the transfer would be refused the same
 * way for ever, and during a reconcile no sequenced request is sent meanwhile to learn of the
 * change. Returns null for a rejection whose reaction is to wait, or that is not known, so the
 * caller keeps its own retry.
 */
export function reactToTransferRejection(
  state: DeviceState,
  rejection: Rejection,
): DeviceState | null {
  const reaction = deviceReaction(rejection.code, identityReason(rejection));
  if (reaction === null || reaction === "wait-retry" || reaction === "ignore-continue") return null;
  return reactToRejection(endJob(state), rejection);
}

/**
 * Applies Table R's reaction to a matched rejection. The outstanding push stays durable, so the next
 * push request retries it with the same operation IDs (FR-043).
 */
export function reactToRejection(state: DeviceState, rejection: Rejection): DeviceState {
  const reaction = deviceReaction(rejection.code, identityReason(rejection));
  if (reaction === null) return ignored(state, "unknown-rejection");
  const switched = retryAtListedVersion(state, rejection);
  if (switched !== null) return switched;
  const settled: DeviceState = { ...state, awaiting: null, lastError: rejection.code };
  switch (reaction) {
    case "stop-update":
    case "stop-pair-again":
    case "stop-report":
      // Stop syncing, keep files and queue, and tell the user what to do.
      return runEffects({ ...settled, phase: { kind: "stopped", reason: reaction } }, [
        {
          kind: "notify-user",
          code: reaction,
          detail: { path: null, file: null, reason: rejection.code },
        },
      ]);
    case "wait-retry":
      // No reconcile yet. A reconcile in progress keeps its place and asks again after the
      // retry timer, so its progress is not lost while the server is held or suspended.
      if (settled.phase.kind === "cold-start") {
        return {
          ...settled,
          phase: {
            ...settled.phase,
            work: { ...settled.phase.work, paused: true, timerDue: true },
          },
        };
      }
      // Outside a reconcile the retry timer is armed too. Nothing else is sure to wake the device:
      // the periodic timer restarts only when a pull is sent, so a waiting push would never be
      // retried, and the device would stay behind after the owner acted (Table R checks 3 and 6).
      return {
        ...settled,
        phase: { kind: "waiting", code: rejection.code },
        work: { ...settled.work, retryTimerDue: true },
      };
    case "cold-start":
      return followWith(settled, { kind: "cold-start", cause: "rejected" });
    case "cold-start-after-hold":
      return followWith(settled, { kind: "cold-start", cause: "rejected-after-hold" });
    case "cold-start-no-lineage":
      return followWith(settled, { kind: "cold-start", cause: "rejected-unverified" });
    case "ignore-continue":
      // FR-059: `request-duplicate` is ignored, and the device continues under FR-043.
      return changeWork({ ...settled, lastError: state.lastError }, {});
    default:
      return reaction satisfies never;
  }
}

/**
 * FR-088: a `version-unsupported` rejection names the versions the server supports, and a device
 * that supports one of them must use it. The device switches to the highest such version and
 * continues as after `request-duplicate`, so the refused request is sent again at that version
 * with the same operation IDs (FR-043). Null when the device supports none of them, or when the
 * best is the version just refused, so the stop reaction applies (SP-175).
 */
function retryAtListedVersion(state: DeviceState, rejection: Rejection): DeviceState | null {
  const { settings } = state;
  const version = versionAfterUnsupported(
    settings.supportedVersions,
    settings.protocolVersion,
    rejection,
  );
  if (version === null) return null;
  return changeWork({ ...state, awaiting: null, settings: sendingAt(settings, version) }, {});
}
