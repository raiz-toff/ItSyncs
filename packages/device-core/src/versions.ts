/**
 * Choosing the protocol version a device sends at (FR-086, FR-088, FR-094).
 *
 * A device knows the versions its own software supports. It sends at the highest of them until it
 * learns what the server supports. The server's capabilities name its current version and its
 * previous one, if any, and a `version-unsupported` rejection names every version the server
 * supports. Either way the device then sends at the highest version both sides support. When the
 * two share none, the device stops syncing, keeps its files and queue and tells the user to update
 * (FR-016, SP-175).
 */
import {
  type CapabilitiesResponse,
  PROTOCOL_VERSION_CURRENT,
  type Rejection,
} from "@obsidockd/protocol";

/** The versions a device supports when its configuration names none: the current one. */
export const DEFAULT_DEVICE_VERSIONS: readonly number[] = [PROTOCOL_VERSION_CURRENT];

/**
 * The versions a device supports, lowest first, without repeats. An empty list, or a version that
 * is not a non-negative safe integer, is a set-up mistake and throws `RangeError`.
 */
export function deviceVersions(configured: readonly number[] | undefined): readonly number[] {
  if (configured === undefined) return DEFAULT_DEVICE_VERSIONS;
  if (configured.length === 0) throw new RangeError("a device supports at least one version");
  for (const version of configured) {
    if (!Number.isSafeInteger(version) || version < 0) {
      throw new RangeError("a protocol version is a non-negative safe integer");
    }
  }
  return [...new Set(configured)].sort((a, b) => a - b);
}

/** The version a device sends at before it knows the server's: the highest it supports. */
export function initialVersion(supported: readonly number[]): number {
  const highest = supported.at(-1);
  if (highest === undefined) throw new RangeError("a device supports at least one version");
  return highest;
}

/** The versions a capabilities response says the server supports, lowest first (FR-094). */
export function serverVersions(capabilities: CapabilitiesResponse): readonly number[] {
  const { currentVersion, previousVersion } = capabilities;
  return previousVersion === null || previousVersion === currentVersion
    ? [currentVersion]
    : [Math.min(previousVersion, currentVersion), Math.max(previousVersion, currentVersion)];
}

/** The highest version both lists hold, or null when they share none. */
export function highestCommon(device: readonly number[], server: readonly number[]): number | null {
  let best: number | null = null;
  for (const version of device) {
    if (server.includes(version) && (best === null || version > best)) best = version;
  }
  return best;
}

/**
 * The version to send at after reading the server's capabilities: the highest both support, or
 * null when they share none (FR-088, FR-094).
 */
export function versionFromCapabilities(
  supported: readonly number[],
  capabilities: CapabilitiesResponse,
): number | null {
  return highestCommon(supported, serverVersions(capabilities));
}

/**
 * The version to retry at after a `version-unsupported` rejection of a request sent at `refused`:
 * the highest listed version the device supports (FR-088: a device that supports a listed version
 * must use it). Null when the device supports none of them, when the rejection names none, or when
 * the best choice is the refused version itself, so a device never retries the same version.
 */
export function versionAfterUnsupported(
  supported: readonly number[],
  refused: number,
  rejection: Rejection,
): number | null {
  if (rejection.code !== "version-unsupported") return null;
  const listed = rejection.supportedVersions ?? [];
  const chosen = highestCommon(supported, listed);
  return chosen === null || chosen === refused ? null : chosen;
}

/** The part of the device's settings that version selection reads and changes. */
export interface VersionSettings {
  /** The versions the device supports, lowest first. */
  readonly supportedVersions: readonly number[];
  /** The version the device sends at now. */
  readonly protocolVersion: number;
}

/** What reading the server's capabilities decides. */
export type CapabilitiesDecision =
  /** Send at this version from now on (it may be the version already in use). */
  | { readonly kind: "send-at"; readonly version: number }
  /** The two sides share no version: stop syncing and tell the user to update (FR-088). */
  | { readonly kind: "update-needed"; readonly serverVersions: readonly number[] };

/** Reads a capabilities response against the device's own versions (FR-094, SP-176). */
export function decideFromCapabilities(
  settings: VersionSettings,
  capabilities: CapabilitiesResponse,
): CapabilitiesDecision {
  const version = versionFromCapabilities(settings.supportedVersions, capabilities);
  return version === null
    ? { kind: "update-needed", serverVersions: serverVersions(capabilities) }
    : { kind: "send-at", version };
}

/** The settings with the version the device sends at changed. */
export function sendingAt<S extends VersionSettings>(settings: S, version: number): S {
  return settings.protocolVersion === version
    ? settings
    : { ...settings, protocolVersion: version };
}
