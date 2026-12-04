/**
 * The planted faults (simulation-kernel section 6): every fault, the registry by ID, and a run of
 * one fault's scripted schedule. `sim planted` (T253) and the scenario tests build on these.
 */

import type { PlantedFaultId, RunResult } from "../run.js";
import { CONVERGENCE_FAULTS } from "./convergence-faults.js";
import { DECISION_FAULTS } from "./decision-faults.js";
import { DEVICE_FAULTS } from "./device-faults.js";
import { JOURNAL_FAULTS } from "./journal-faults.js";
import {
  type PlantedFault,
  PlantedFaultError,
  plantedRegistry,
  type RunPlantedOptions,
  runPlantedFault,
} from "./registry.js";

export {
  type DeviceHooks,
  type DeviceInner,
  type EffectDecision,
  type InputDecision,
  PLANTED_EFFECT_ID_BASE,
  type PlantedFault,
  PlantedFaultError,
  type PlantedHooks,
  type PlantedRunOptions,
  type PlantedState,
  plantedDevice,
  plantedMachine,
  plantedRegistry,
  plantedRunOptions,
  plantedServer,
  type RunPlantedOptions,
  reportedKinds,
  runPlantedFault,
  type ServerHooks,
  type ServerInner,
} from "./registry.js";

/** Every planted fault built so far, in the contract's order within each group. */
export const PLANTED_FAULTS: readonly PlantedFault[] = [
  ...CONVERGENCE_FAULTS,
  ...JOURNAL_FAULTS,
  ...DEVICE_FAULTS,
  ...DECISION_FAULTS,
];

/** The planted faults by ID. */
export const PLANTED_REGISTRY: ReadonlyMap<PlantedFaultId, PlantedFault> =
  plantedRegistry(PLANTED_FAULTS);

/** One planted fault: its declared invariants, mechanism and scripted schedule. */
export function plantedFault(id: PlantedFaultId): PlantedFault {
  const fault = PLANTED_REGISTRY.get(id);
  if (fault === undefined) throw new PlantedFaultError(`no planted fault ${id} is built`);
  return fault;
}

/**
 * Runs one fault's scripted schedule, or another schedule such as a failed run's decision log,
 * with the fault (the default) or without it, and returns the run's result and its violations.
 */
export function runPlanted(id: PlantedFaultId, options: RunPlantedOptions = {}): RunResult {
  return runPlantedFault(plantedFault(id), options);
}
