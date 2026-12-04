/**
 * Registering the synthetic previous protocol version for the N-1 scenarios (wire-protocol
 * section 2, research R-15). Version 0 lives in the kernel's test code and no shipped package
 * imports it. A world that needs it says so through `WorldOptions.protocol`.
 */
import { type DeviceId, defaultVersionRegistry } from "@obsidockd/protocol";
import type { RunProtocol } from "@obsidockd/sim-kernel";
import { VERSION_ZERO_WIRE, versionZeroRegistry } from "@obsidockd/sim-kernel/testing/version-zero";

export { VERSION_ZERO } from "@obsidockd/sim-kernel/testing/version-zero";

/**
 * Each device named here supports exactly the versions given, and a device not named supports
 * version 1. The server supports version 0 as the previous version and version 1 as the current
 * one, or, with `server: "current-only"`, keeps the shipped registry of version 1 alone. Either way
 * the wire can carry version 0.
 */
export function versionZero(
  deviceVersions: Readonly<Record<DeviceId, readonly number[]>>,
  server: "previous-and-current" | "current-only" = "previous-and-current",
): RunProtocol {
  return {
    registry: server === "current-only" ? defaultVersionRegistry() : versionZeroRegistry(),
    wires: [VERSION_ZERO_WIRE],
    deviceVersions,
  };
}
