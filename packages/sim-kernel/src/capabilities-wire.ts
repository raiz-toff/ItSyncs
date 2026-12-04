/**
 * The capabilities exchange as the run's wire record shows it (FR-094, wire-protocol section 7).
 *
 * A capabilities request is neither a sequenced request nor a response, so it has records of its
 * own: the request a device sent, the answer the server sent, and the answer as it reached the
 * device. Scenario assertions read them to see that a device asked and what the server stated.
 */
import type { CapabilitiesRequest, CapabilitiesResponse, DeviceId } from "@obsidockd/protocol";

export type CapabilitiesWireRecord =
  | {
      readonly event: "capabilities-request-sent";
      readonly at: number;
      readonly device: DeviceId;
      readonly request: CapabilitiesRequest;
    }
  | {
      readonly event: "capabilities-sent";
      readonly at: number;
      /** The device the connection belonged to, or null for a connection that has gone. */
      readonly device: DeviceId | null;
      readonly capabilities: CapabilitiesResponse;
    }
  | {
      readonly event: "capabilities-arrived";
      readonly at: number;
      readonly device: DeviceId;
      readonly capabilities: CapabilitiesResponse;
    };

export const capabilitiesRecord = {
  requested: (
    at: number,
    device: DeviceId,
    request: CapabilitiesRequest,
  ): CapabilitiesWireRecord => ({
    event: "capabilities-request-sent",
    at,
    device,
    request,
  }),
  sent: (
    at: number,
    device: DeviceId | null,
    capabilities: CapabilitiesResponse,
  ): CapabilitiesWireRecord => ({ event: "capabilities-sent", at, device, capabilities }),
  arrived: (
    at: number,
    device: DeviceId,
    capabilities: CapabilitiesResponse,
  ): CapabilitiesWireRecord => ({ event: "capabilities-arrived", at, device, capabilities }),
};
