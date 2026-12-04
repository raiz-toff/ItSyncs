/**
 * The INV-9 twin (simulation-kernel sections 3 and 5): a second run that changes only the device
 * clocks must give the same journal, outcomes and final state.
 *
 * The twin's clocks come from one more skew source, `twin-clock`, added on top of whatever the run
 * itself has, such as the `clock-skew` fault. It draws nothing: each device's skew follows from its
 * name alone, so the twin is still a pure function of the run's configuration (K1). Each device is
 * years ahead, years behind, or runs backwards, so every clock reads differently from the run's.
 * Virtual time is never skewed, so the twin dispatches the same events as long as no outcome
 * depends on a device clock (FR-008).
 */

import type { FaultRegistration, FaultSetup } from "./faults/registry.js";
import type { TrueState } from "./invariants/index.js";
import type { NodeId } from "./network.js";

/** The registry ID of the twin's clock source. */
export const TWIN_CLOCK_FAULT_ID = "twin-clock";

const YEAR_MS = 365.25 * 24 * 60 * 60 * 1000;

/** How far each kind of twin clock is set, in whole milliseconds. */
export const TWIN_CLOCK_OFFSETS_MS = {
  ahead: 7 * YEAR_MS,
  behind: -9 * YEAR_MS,
  backwards: 3 * YEAR_MS,
} as const;

/** Which twin clock a device has: from its name, so the choice draws nothing. */
export function twinClockKind(device: NodeId): keyof typeof TWIN_CLOCK_OFFSETS_MS {
  let sum = 0;
  for (let index = 0; index < device.length; index++) sum += device.charCodeAt(index);
  return (["ahead", "behind", "backwards"] as const)[sum % 3] as keyof typeof TWIN_CLOCK_OFFSETS_MS;
}

/**
 * The twin's clock source as a fault registration, so it reaches the device clocks through the same
 * hook as `clock-skew` (`FaultHooks.clock`). A clock that runs backwards reads its offset time at the
 * device's first reading and falls by one millisecond for every millisecond of virtual time after.
 */
export function twinClockFault(): FaultRegistration {
  return {
    id: TWIN_CLOCK_FAULT_ID,
    install: ({ clock }) => {
      const firstReading = new Map<NodeId, number>();
      clock.addSkew({
        id: TWIN_CLOCK_FAULT_ID,
        skewMs: (device, virtualMs) => {
          const kind = twinClockKind(device);
          const offset = TWIN_CLOCK_OFFSETS_MS[kind];
          if (kind !== "backwards") return offset;
          const since = firstReading.get(device) ?? virtualMs;
          firstReading.set(device, since);
          return offset - 2 * (virtualMs - since);
        },
      });
    },
  };
}

/** A fault setup with the twin's clock source registered and enabled after everything else. */
export function withTwinClock(setup: FaultSetup | undefined): FaultSetup {
  return {
    registrations: [...(setup?.registrations ?? []), twinClockFault()],
    enabled: [...(setup?.enabled ?? []), TWIN_CLOCK_FAULT_ID],
  };
}

/**
 * Where a twin's final state differs from the run's, or null when it does not. `text` must give two
 * equal values the same text. The journal and the outcomes are named first, because INV-9 names them.
 */
export function twinDivergence(
  run: TrueState,
  twin: TrueState,
  text: (value: unknown) => string,
): string | null {
  const parts: readonly (readonly [string, (state: TrueState) => unknown])[] = [
    ["the journal", (state) => state.server.journal],
    ["the operation outcomes", (state) => state.server.operationRecords],
    ["the server's revisions", (state) => state.server.revisions],
    ["the server's plain files", (state) => state.server.plainFiles],
    ["the server's state", (state) => state.server],
    ...run.devices.map(
      (device, index) =>
        [`device ${device.device}'s state`, (state: TrueState) => state.devices[index]] as const,
    ),
    ["the final state", (state) => state],
  ];
  for (const [name, part] of parts) {
    if (text(part(run)) !== text(part(twin))) {
      return `a twin run that changed only device clocks gave a different result in ${name}`;
    }
  }
  return null;
}
