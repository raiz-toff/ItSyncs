/**
 * The real device, except that every reconcile offer comes back `path-rejected`, as from a server
 * whose path interface refuses every path. A file the device holds when it reconciles is kept as a
 * blocked item and never reaches the server, so the helper's own tests can rely on content no
 * machine synced being found at quiescence.
 */
import { deviceMachine } from "@obsidockd/device-core";
import type { Response } from "@obsidockd/protocol";
import type { DeviceMachine } from "@obsidockd/sim-kernel";

export const offersRefusedDevice: DeviceMachine = {
  start: (config) => deviceMachine.start(config),
  step(state, input, env) {
    const device = state as Parameters<typeof deviceMachine.step>[0];
    const offer = device.phase.kind === "cold-start" ? device.phase.work.offer : null;
    if (input.kind !== "response" || device.awaiting?.kind !== "offer" || offer === null) {
      return deviceMachine.step(device, input, env);
    }
    const response = input.response;
    const refused: Response = {
      kind: "offer-result",
      version: response.version,
      epoch: response.epoch,
      signedEpoch: response.signedEpoch,
      requestCounter: response.requestCounter,
      results: [{ operationId: offer.operationId, outcome: "path-rejected", reason: "scripted" }],
      seen: device.store?.state.coldStart?.snapshot ?? (null as never),
    };
    return deviceMachine.step(device, { kind: "response", response: refused }, env);
  },
};
