/**
 * Asking the server for its capabilities (FR-088, FR-094, wire-protocol section 7).
 *
 * The spec does not say when a device asks. The reading taken here changes no traffic of a device
 * that supports one protocol version: only a device that supports more than one asks, because only
 * it has a choice to make. It asks once per run of its machine, before its first sequenced request,
 * and sends no sequenced request until the answer is in, since it does not yet know which version
 * to use. The answer decides the version (`decideFromCapabilities`); when the two sides share none,
 * the device stops as it does for `version-unsupported` (FR-088, SP-175).
 *
 * A capabilities request is not a sequenced request: it carries no counter and no token, so the
 * one-outstanding-request rule of FR-014 does not cover it. It carries the reply timeout of FR-145
 * like any request, so one that is never answered times out into the lost-connection path, and
 * the device asks again after the retry wait. A transport failure does the same. None of this is
 * durable: after a restart the device asks again.
 */
import type { CapabilitiesResponse } from "@obsidockd/protocol";
import { ignored, runEffects } from "./core.js";
import type { DeviceInput } from "./inputs.js";
import type { DeviceState, ServerCapabilitiesState } from "./state.js";
import { decideFromCapabilities, sendingAt } from "./versions.js";

/**
 * Whether this device reads the server's capabilities at all: with several versions, or when it
 * may send contents in batches, which only the server's own word allows.
 */
export function asksForCapabilities(state: DeviceState): boolean {
  return state.settings.supportedVersions.length > 1 || state.settings.batching;
}

const isLimit = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/** What the server said of batches, read strictly: anything else than two positive limits is nothing. */
function batchesOf(
  state: DeviceState,
  capabilities: CapabilitiesResponse,
): Omit<Extract<ServerCapabilitiesState, { kind: "known" }>, "kind"> {
  if (!state.settings.batching) return {};
  const { inlineContent: inline, downloadMany: many } = capabilities;
  return {
    ...(inline != null && isLimit(inline.maxContentBytes) && isLimit(inline.maxRequestBytes)
      ? {
          inlineContent: {
            maxContentBytes: inline.maxContentBytes,
            maxRequestBytes: inline.maxRequestBytes,
          },
        }
      : {}),
    ...(many != null && isLimit(many.maxContents) && isLimit(many.maxBytes)
      ? { downloadMany: { maxContents: many.maxContents, maxBytes: many.maxBytes } }
      : {}),
  };
}

/** The server's limit for content inside a push, or null when none may be sent. */
export function inlineContentLimits(
  state: DeviceState,
): { readonly maxContentBytes: number; readonly maxRequestBytes: number } | null {
  const known = state.serverCapabilities;
  return known?.kind === "known" ? (known.inlineContent ?? null) : null;
}

/** The server's limit for a download of many contents, or null when each is asked for alone. */
export function downloadManyLimits(
  state: DeviceState,
): { readonly maxContents: number; readonly maxBytes: number } | null {
  const known = state.serverCapabilities;
  return known?.kind === "known" ? (known.downloadMany ?? null) : null;
}

function withCapabilities(state: DeviceState, next: ServerCapabilitiesState | null): DeviceState {
  return { ...state, serverCapabilities: next };
}

/** Plans the capabilities request, stated at the version the device would send at now. */
function ask(state: DeviceState): DeviceState {
  return runEffects(withCapabilities(state, { kind: "asking" }), [
    {
      kind: "send-capabilities",
      request: { kind: "capabilities", version: state.settings.protocolVersion },
    },
  ]);
}

/** Whether the device could send a sequenced request now, were it not for the capabilities. */
function couldSend(state: DeviceState): boolean {
  if (state.awaiting !== null || state.work.offline) return false;
  const phase = state.phase;
  // A reconcile records its cold-start ID first (FR-062, FR-068): that is local work.
  if (phase.kind === "cold-start") return phase.work.recorded && !phase.work.paused;
  return phase.kind === "running";
}

/** Acts on the server's answer: the version to send at, or a stop when none is shared. */
function decide(state: DeviceState, capabilities: CapabilitiesResponse): DeviceState {
  const known = withCapabilities(state, { kind: "known", ...batchesOf(state, capabilities) });
  const decision = decideFromCapabilities(state.settings, capabilities);
  if (decision.kind === "send-at") {
    return { ...known, settings: sendingAt(state.settings, decision.version) };
  }
  // FR-088: no shared version. Stop syncing, keep files and queue, and tell the user to update,
  // exactly as for a `version-unsupported` rejection naming no version the device supports.
  const code = "version-unsupported";
  return runEffects(
    {
      ...known,
      awaiting: null,
      lastError: code,
      phase: { kind: "stopped", reason: "stop-update" },
    },
    [
      {
        kind: "notify-user",
        code: "stop-update",
        detail: { path: null, file: null, reason: code },
      },
    ],
  );
}

/**
 * The capabilities work due while the lane is idle, called just before the device would choose a
 * sequenced request. Returns null when there is none, so the device goes on; the state unchanged
 * while the answer is awaited, so the device sends no sequenced request meanwhile; or the state
 * with the request planned, or with the answer acted on.
 */
export function capabilitiesWork(state: DeviceState): DeviceState | null {
  if (!asksForCapabilities(state)) return null;
  const current = state.serverCapabilities ?? null;
  switch (current?.kind) {
    case "known":
      return null;
    case "answered":
      return decide(state, current.capabilities);
    case "asking":
      return state;
    case undefined:
      // Offline, paused or waiting for a response: nothing would be sent now anyway, and the
      // work after this point must still run (a paused reconcile arms its retry timer there).
      return couldSend(state) ? ask(state) : null;
    default:
      return current satisfies never;
  }
}

function isVersion(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isCapabilities(value: unknown): value is CapabilitiesResponse {
  if (typeof value !== "object" || value === null) return false;
  const { currentVersion, previousVersion } = value as Partial<CapabilitiesResponse>;
  return isVersion(currentVersion) && (previousVersion === null || isVersion(previousVersion));
}

/**
 * The `capabilities` input. An answer is taken only while the device is asking; any other is
 * ignored. A taken answer disarms the reply timer and ends the back-off (FR-145), and is acted on
 * once the lane is idle, so it never cuts into a job in progress.
 */
export function onCapabilities(
  state: DeviceState,
  input: Extract<DeviceInput, { kind: "capabilities" }>,
): DeviceState {
  const phase = state.phase.kind;
  if (phase === "created") return ignored(state, "not-started");
  if (phase === "booting") return ignored(state, "not-ready");
  if (phase === "stopped") return ignored(state, "stopped");
  if (state.serverCapabilities?.kind !== "asking") return ignored(state, "unmatched-response");
  const capabilities: unknown = input.capabilities;
  if (!isCapabilities(capabilities)) return ignored(state, "malformed-input");
  const guards = state.reply.guards?.kind === "capabilities" ? null : state.reply.guards;
  return {
    ...withCapabilities(state, { kind: "answered", capabilities }),
    reply: { guards, expiries: 0 },
  };
}

/**
 * The capabilities request is lost, by a transport failure or its reply timer: the device has no
 * answer, so it asks again before its next sequenced request, after the retry wait the lost
 * connection arms.
 */
export function capabilitiesLost(state: DeviceState): DeviceState {
  return state.serverCapabilities?.kind === "asking" ? withCapabilities(state, null) : state;
}

/** Whether a reply timer guarding this capabilities request is still meaningful. */
export function awaitingCapabilities(state: DeviceState): boolean {
  return state.serverCapabilities?.kind === "asking";
}
