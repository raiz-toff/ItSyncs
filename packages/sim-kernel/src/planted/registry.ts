/**
 * The planted-fault framework (simulation-kernel section 6, FR-111).
 *
 * A planted fault is a wrapper around a real machine, placed where the machine meets the driver and
 * its doubles. It can change an input before the machine sees it (a response, a double's result, a
 * timer), change an effect after the machine emits it and before the driver performs it (a request,
 * a commit), swallow either, or hand the machine an input of its own making. It changes no code in
 * any production package, so a production build has no way to switch one on.
 *
 * The wrapper keeps its own state inside the machine state, beside the real machine's state, so it
 * is lost on a crash exactly as the machine's is, and a twin run (INV-9), which shares the wrapper,
 * starts from the same state. It exposes the real machine's `phase`, the one thing the kernel reads
 * from a machine's state.
 *
 * Each fault has a scripted schedule that always triggers it and the invariants it must break.
 * `runPlantedFault` runs that schedule with the fault, or with the real machines, and returns the run's
 * result, so a test can show the fault reports exactly its invariants and the same schedule passes
 * without it. The `sim planted` command (T253) builds on the same registry.
 */

import { type DeviceEffect, type DeviceInput, deviceMachine } from "@obsidockd/device-core";
import type { DeviceEnv, Machine, MachineConfig, ServerEnv, Step } from "@obsidockd/protocol";
import type { ScriptedMergePolicyOptions } from "@obsidockd/protocol/testing";
import { type ServerEffect, type ServerInput, serverMachine } from "@obsidockd/server-core";
import type { DeviceMachine, ServerMachine } from "../driver.js";
import { faultSetupFromPlan } from "../faults/catalogue.js";
import type { InvariantId } from "../invariants/index.js";
import {
  type DeviceMergeDouble,
  type PlantedFaultId,
  type RunResult,
  ScriptedRun,
  type ScriptedRunOptions,
  type ScriptedSchedule,
  type ServerStoreCommitWrapper,
  type ViolationKind,
} from "../run.js";

// The wrapper.

/** The state of a wrapped machine: the real machine's state and the wrapper's own. */
export interface PlantedState<Inner, Own> {
  /** The real machine's phase, which the kernel reads to see whether a node has stopped. */
  readonly phase: unknown;
  readonly inner: Inner;
  readonly planted: Own;
}

/**
 * What the wrapper does with one input. `input` is what the real machine is given instead, or null
 * to swallow it. `emit` are effects of the wrapper's own, such as a write it held back, emitted
 * before anything the real machine emits for `input`.
 */
export interface InputDecision<Input, Effect, Own> {
  readonly planted: Own;
  readonly input: Input | null;
  readonly emit?: readonly Effect[];
}

/**
 * What the wrapper does with the effects one step of the real machine emitted. `effects` replaces
 * them. Each input in `feed` is then handed to the real machine at once, in order, as when the
 * wrapper answers a swallowed effect itself, and what those steps emit passes through here again.
 */
export interface EffectDecision<Input, Effect, Own> {
  readonly planted: Own;
  readonly effects: readonly Effect[];
  readonly feed?: readonly Input[];
}

/** One planted fault's behaviour at the boundary of one kind of machine. */
export interface PlantedHooks<Inner, Input, Effect, Env, Own> {
  /** The wrapper's state when the machine starts, after every crash too. */
  readonly initial: Own;
  /** Sees every input before the real machine does. Defaults to passing it on unchanged. */
  readonly input?: (
    planted: Own,
    input: Input,
    inner: Inner,
    env: Env,
  ) => InputDecision<Input, Effect, Own>;
  /** Sees every effect the real machine emits. Defaults to passing them on unchanged. */
  readonly effects?: (
    planted: Own,
    effects: readonly Effect[],
    inner: Inner,
    env: Env,
  ) => EffectDecision<Input, Effect, Own>;
}

/** Inputs the wrapper may hand the real machine in one step before it is treated as a bug. */
const MAX_FEED_ROUNDS = 64;

/** Thrown when a planted fault's hooks misbehave, which is always a bug in the fault. */
export class PlantedFaultError extends Error {
  override readonly name = "PlantedFaultError";
}

/** Wraps a real machine in a planted fault's hooks. */
export function plantedMachine<Inner, Input, Effect, Env, Own>(
  inner: Machine<Inner, Input, Effect, Env>,
  hooks: PlantedHooks<Inner, Input, Effect, Env, Own>,
): Machine<PlantedState<Inner, Own>, Input, Effect, Env> {
  const wrap = (state: Inner, planted: Own): PlantedState<Inner, Own> => ({
    phase: (state as { readonly phase?: unknown } | null)?.phase,
    inner: state,
    planted,
  });
  return {
    start(config: MachineConfig): PlantedState<Inner, Own> {
      return wrap(inner.start(config), hooks.initial);
    },
    step(state, input, env): Step<PlantedState<Inner, Own>, Effect> {
      let planted = state.planted;
      let current = state.inner;
      let given: Input | null = input;
      const out: Effect[] = [];
      if (hooks.input !== undefined) {
        const decision = hooks.input(planted, input, current, env);
        planted = decision.planted;
        given = decision.input;
        out.push(...(decision.emit ?? []));
      }
      if (given === null) return { state: wrap(current, planted), effects: out };
      const pending: Input[] = [given];
      for (let round = 0; pending.length > 0; round++) {
        if (round >= MAX_FEED_ROUNDS) {
          throw new PlantedFaultError(
            `a planted fault fed its machine ${round} inputs in one step`,
          );
        }
        const next = pending.shift() as Input;
        const step = inner.step(current, next, env);
        current = step.state;
        if (hooks.effects === undefined) {
          out.push(...step.effects);
          continue;
        }
        const decision = hooks.effects(planted, step.effects, current, env);
        planted = decision.planted;
        out.push(...decision.effects);
        pending.push(...(decision.feed ?? []));
      }
      return { state: wrap(current, planted), effects: out };
    },
  };
}

/** The real server machine's state, as a wrapper sees it. */
export type ServerInner = Parameters<typeof serverMachine.step>[0];
/** The real device machine's state, as a wrapper sees it. */
export type DeviceInner = Parameters<typeof deviceMachine.step>[0];

export type ServerHooks<Own> = PlantedHooks<ServerInner, ServerInput, ServerEffect, ServerEnv, Own>;
export type DeviceHooks<Own> = PlantedHooks<DeviceInner, DeviceInput, DeviceEffect, DeviceEnv, Own>;

/** The real server machine with a planted fault around it. */
export function plantedServer<Own>(hooks: ServerHooks<Own>): ServerMachine {
  return plantedMachine(serverMachine, hooks) as unknown as ServerMachine;
}

/** The real device machine with a planted fault around it. */
export function plantedDevice<Own>(hooks: DeviceHooks<Own>): DeviceMachine {
  return plantedMachine(deviceMachine, hooks) as unknown as DeviceMachine;
}

/**
 * The first ID a wrapper gives an effect of its own making. The real machines count their effect
 * IDs from 1 in each incarnation, so this range never meets theirs.
 */
export const PLANTED_EFFECT_ID_BASE = 2 ** 40;

// The registry.

/** Run options a planted fault's schedule needs that a schedule cannot state, as plain data. */
export interface PlantedRunOptions {
  readonly merge?: ScriptedMergePolicyOptions;
  readonly serverMerge?: ScriptedMergePolicyOptions;
  readonly mergeOracle?: ScriptedMergePolicyOptions;
}

/** One planted fault (simulation-kernel section 6). */
export interface PlantedFault {
  readonly id: PlantedFaultId;
  /**
   * The invariants the fault must break, and the only ones it may report. The first is the one the
   * contract's table names for it; any other is one the fault breaks inherently (section 6).
   */
  readonly invariants: readonly InvariantId[];
  /** Why the fault inherently breaks each invariant after the first, one line each. */
  readonly alsoBreaks?: Readonly<Partial<Record<InvariantId, string>>>;
  /** The scenario that proves it, such as `SP-215`, or `kernel test`. */
  readonly test: string;
  /** What the wrapper does, in the words of the contract. */
  readonly mechanism: string;
  /** A schedule that always triggers the fault. */
  readonly schedule: ScriptedSchedule;
  readonly runOptions?: PlantedRunOptions;
  /** The wrapped server machine, when the fault sits at the server's boundary. */
  readonly server?: () => ServerMachine;
  /** The wrapped device machine, when the fault sits at a device's boundary. */
  readonly device?: () => DeviceMachine;
  /** The wrapper around the server store double's commit, when the fault sits at that double. */
  readonly store?: () => ServerStoreCommitWrapper;
  /** The wrapper around the devices' merge double, when the fault sits at that double. */
  readonly deviceMerge?: () => (policy: DeviceMergeDouble) => DeviceMergeDouble;
}

/** The wrappers a planted fault puts in a run: around a machine, or around the store double. */
export interface PlantedWrappers {
  readonly serverMachine?: ServerMachine;
  readonly deviceMachine?: DeviceMachine;
  readonly serverStoreCommit?: ServerStoreCommitWrapper;
  readonly deviceMergePolicy?: (policy: DeviceMergeDouble) => DeviceMergeDouble;
}

/** A fresh set of a fault's wrappers, for one run. Random runs and scripted runs both use these. */
export function plantedWrappers(fault: PlantedFault): PlantedWrappers {
  const server = fault.server?.();
  const device = fault.device?.();
  const store = fault.store?.();
  const merge = fault.deviceMerge?.();
  return {
    ...(merge === undefined ? {} : { deviceMergePolicy: merge }),
    ...(server === undefined ? {} : { serverMachine: server }),
    ...(device === undefined ? {} : { deviceMachine: device }),
    ...(store === undefined ? {} : { serverStoreCommit: store }),
  };
}

/**
 * Checks a set of faults and indexes them by ID: each ID at most once, each fault wrapping some
 * machine and declaring at least one invariant.
 */
export function plantedRegistry(
  faults: readonly PlantedFault[],
): ReadonlyMap<PlantedFaultId, PlantedFault> {
  const registry = new Map<PlantedFaultId, PlantedFault>();
  for (const fault of faults) {
    if (registry.has(fault.id)) throw new PlantedFaultError(`${fault.id} is registered twice`);
    if (fault.server === undefined && fault.device === undefined && fault.store === undefined) {
      throw new PlantedFaultError(`${fault.id} wraps no machine`);
    }
    if (fault.invariants.length === 0) {
      throw new PlantedFaultError(`${fault.id} declares no invariant`);
    }
    registry.set(fault.id, fault);
  }
  return registry;
}

export interface RunPlantedOptions {
  /** Whether the fault's wrappers are in place. Defaults to true. */
  readonly fault?: boolean;
  /** Another schedule to run, such as a failed run's decision log. Defaults to the fault's own. */
  readonly schedule?: ScriptedSchedule;
  readonly captureTrace?: boolean;
}

/**
 * The run options of a planted fault's run. With the fault, the wrapped machines; without it, the
 * real ones. Both run the INV-9 twin, which a wrapper allows because its state lives in the
 * machine state.
 */
export function plantedRunOptions(
  fault: PlantedFault,
  schedule: ScriptedSchedule,
  options: { readonly fault?: boolean; readonly captureTrace?: boolean } = {},
): ScriptedRunOptions {
  const wrappers = options.fault !== false ? plantedWrappers(fault) : {};
  return {
    ...(schedule.seed === undefined ? {} : { seed: schedule.seed }),
    ...(schedule.devices === undefined ? {} : { devices: schedule.devices }),
    ...(schedule.deferDeviceStart === true ? { deferDeviceStart: true } : {}),
    ...(schedule.faults === undefined ? {} : { faults: faultSetupFromPlan(schedule.faults) }),
    ...(options.captureTrace === true ? { captureTrace: true } : {}),
    ...(fault.runOptions ?? {}),
    ...wrappers,
    twin: true,
  };
}

/**
 * Runs a planted fault's scripted schedule, or another schedule, with or without the fault, to the
 * end: heal, settle and every invariant. The schedule's `declared` kinds stop the run early, as in
 * `runScripted`; the fault's own schedule declares none, so every violation is reported.
 */
export function runPlantedFault(fault: PlantedFault, options: RunPlantedOptions = {}): RunResult {
  const schedule = options.schedule ?? fault.schedule;
  const run = new ScriptedRun(plantedRunOptions(fault, schedule, options));
  for (const kind of schedule.declared ?? []) run.haltOn(kind);
  for (const step of schedule.steps) run.apply(step);
  return run.finish();
}

/** The distinct kinds a run reported, sorted. */
export function reportedKinds(result: RunResult): readonly ViolationKind[] {
  return [...new Set(result.violations.map((violation) => violation.invariant))].sort();
}
