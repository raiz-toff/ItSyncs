/**
 * Rebuilding a fault setup from plain data (FR-112). A decision log records a run's faults as a
 * `FaultPlan`: each type's registry ID and the options its factory was given. A replay turns that
 * plan back into registrations through a catalogue of factories, so a run with faults replays.
 */

import { type FaultCatalogue, type FaultFactory, kernelFaultCatalogue } from "../profiles.js";
import {
  type DeviceCloneOptions,
  type DeviceStateLossOptions,
  deviceCloneFault,
  deviceStateLossFault,
  type FlushDelayOptions,
  flushDelayFault,
  type LiveConnectionDownOptions,
  liveConnectionDownFault,
} from "./device-faults.js";
import {
  type FaultPlan,
  type FaultRegistration,
  FaultRegistryError,
  type FaultSetup,
} from "./registry.js";
import {
  type RestoreOlderJournalOptions,
  rebuildJournalFault,
  restartGapCollideFault,
  restoreOlderJournalFault,
  type ServerStateFaultOptions,
  secretLossFault,
} from "./restore-faults.js";

/**
 * Every fault type the kernel registers, by ID: the random-run catalogue followed by the device and
 * restore families, then `extra`. An ID in `extra` replaces the kernel's own factory, so a later
 * feature's fault types replay when its factories are passed here.
 */
export function replayFaultCatalogue(
  extra: Iterable<readonly [string, FaultFactory]> = [],
): FaultCatalogue {
  const families: readonly (readonly [string, FaultFactory])[] = [
    ["restore-older-journal", (o) => restoreOlderJournalFault(o as RestoreOlderJournalOptions)],
    ["rebuild-journal", (o) => rebuildJournalFault(o as ServerStateFaultOptions)],
    ["device-state-loss", (o) => deviceStateLossFault(o as DeviceStateLossOptions)],
    ["device-clone", (o) => deviceCloneFault(o as DeviceCloneOptions)],
    ["flush-delay", (o) => flushDelayFault(o as FlushDelayOptions)],
    ["secret-loss", (o) => secretLossFault(o as ServerStateFaultOptions)],
    ["live-connection-down", (o) => liveConnectionDownFault(o as LiveConnectionDownOptions)],
    ["restart-gap-collide", () => restartGapCollideFault()],
  ];
  const catalogue = new Map(kernelFaultCatalogue());
  for (const [id, factory] of families) if (!catalogue.has(id)) catalogue.set(id, factory);
  for (const [id, factory] of extra) catalogue.set(id, factory);
  return catalogue;
}

/**
 * The fault setup a plan describes, built through the catalogue, with the plan attached so the
 * run's own decision log records it again. Throws when the plan cannot be rebuilt faithfully.
 */
export function faultSetupFromPlan(
  plan: FaultPlan,
  catalogue: FaultCatalogue = replayFaultCatalogue(),
): FaultSetup {
  if (plan.unrecorded === true) {
    throw new FaultRegistryError(
      `the faults ${plan.enabled.join(", ")} were built without a plan, so their options are unknown and the run cannot be rebuilt`,
    );
  }
  const registrations: FaultRegistration[] = plan.types.map((entry) => {
    const factory = catalogue.get(entry.id);
    if (factory === undefined) {
      throw new FaultRegistryError(`no catalogue factory builds fault ${entry.id}`);
    }
    const registration = factory(entry.options);
    if (registration.id !== entry.id) {
      throw new FaultRegistryError(
        `the catalogue entry ${entry.id} builds fault ${registration.id}`,
      );
    }
    return registration;
  });
  return { registrations, enabled: [...plan.enabled], plan };
}

/** A plan in which every listed type is registered and enabled, in the order given. */
export function enabledFaultPlan(
  types: readonly { readonly id: string; readonly options?: object }[],
): FaultPlan {
  return {
    types: types.map((entry) =>
      entry.options === undefined ? { id: entry.id } : { id: entry.id, options: entry.options },
    ),
    enabled: types.map((entry) => entry.id),
  };
}

/**
 * What a decision log records of a run's faults: the setup's own plan, or, when enabled types were
 * built without one, their IDs marked `unrecorded` so a replay refuses rather than drops them. A
 * setup with nothing enabled changes nothing about a run (SP-221), so it records nothing.
 */
export function faultPlanOf(setup: FaultSetup | undefined): FaultPlan | undefined {
  if (setup === undefined) return undefined;
  if (setup.plan !== undefined) return setup.plan;
  const enabled = setup.enabled ?? [];
  if (enabled.length === 0) return undefined;
  return {
    types: setup.registrations.map((registration) => ({ id: registration.id })),
    enabled: [...enabled],
    unrecorded: true,
  };
}
