/**
 * The capabilities response (wire-protocol section 7, FR-093, FR-094).
 *
 * The server states its current protocol version, its previous version or that none exists, its
 * transfer chunk size, and that it is single-host: exactly one active server per vault, with no
 * replication, failover or multi-primary behaviour (FR-093).
 *
 * A capabilities request is how a device learns which version to send at (FR-088, SP-176), so it
 * is answered whatever version it states and needs no token: the answer names nothing about any
 * vault or device. It is stated at the request's version when the server supports it, else at the
 * current version. It carries the epoch of the machine's phase, as every answer does.
 */
import type { CapabilitiesResponse, EpochId, VersionRegistry } from "@obsidockd/protocol";
import {
  chunkSizeOf,
  type DownloadManyLimits,
  downloadManyOf,
  type InlineContentLimits,
  inlineContentOf,
} from "./config.js";
import type { PlannedServerEffect } from "./effects.js";
import type { StepContext } from "./pipeline.js";
import type { ReadRequest } from "./request-pipeline.js";

/** The protocol versions a capabilities response states (FR-087, FR-094). */
export interface CapabilityVersions {
  readonly current: number;
  /** Null until a second protocol version has shipped (FR-087, SP-297). */
  readonly previous: number | null;
}

/**
 * The seam for the version registry. Today the server's versions are the ones its
 * `VersionRegistry` supports: the highest is current and the next lower one, when it exists, is
 * previous (FR-087). Version handling in `versions.ts` may supply these instead; nothing else in
 * this module needs to change.
 */
export function capabilityVersionsOf(registry: VersionRegistry): CapabilityVersions {
  const supported = [...registry.supportedVersions()].sort((a, b) => b - a);
  const [current, previous] = supported;
  if (current === undefined) throw new RangeError("a server supports at least one version");
  return { current, previous: previous ?? null };
}

export interface CapabilitiesInput {
  /** The version the request stated, or null when it stated none that could be read. */
  readonly requestedVersion: number | null;
  readonly versions: CapabilityVersions;
  readonly epoch: EpochId;
  /** The largest slice one transfer carries (FR-101). */
  readonly chunkSize: number;
  /** Stated only by a server that takes content inside a push. */
  readonly inlineContent?: InlineContentLimits | null;
  /** Stated only by a server that answers many contents at once. */
  readonly downloadMany?: DownloadManyLimits | null;
}

/** The answer to a capabilities request (FR-094). */
export function capabilitiesResponse(input: CapabilitiesInput): CapabilitiesResponse {
  const { current, previous } = input.versions;
  const requested = input.requestedVersion;
  const stated = requested !== null && (requested === current || requested === previous);
  return {
    version: stated ? requested : current,
    epoch: input.epoch,
    currentVersion: current,
    previousVersion: previous,
    chunkSize: input.chunkSize,
    singleHost: true,
    ...(input.inlineContent == null ? {} : { inlineContent: { ...input.inlineContent } }),
    ...(input.downloadMany == null ? {} : { downloadMany: { ...input.downloadMany } }),
  };
}

/** The `send` that answers a capabilities request, from the machine's own policies. */
export function answerCapabilities(request: ReadRequest, ctx: StepContext): PlannedServerEffect {
  const version = request.stage1.version;
  const capabilities = capabilitiesResponse({
    requestedVersion: version.kind === "value" ? version.value : null,
    versions: capabilityVersionsOf(ctx.config.versions),
    epoch: ctx.epoch,
    chunkSize: chunkSizeOf(ctx.config),
    inlineContent: inlineContentOf(ctx.config),
    downloadMany: downloadManyOf(ctx.config),
  });
  return {
    kind: "send",
    message: { to: "capabilities", connection: request.connection, capabilities },
  };
}
