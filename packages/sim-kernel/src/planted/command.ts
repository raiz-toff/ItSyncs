/**
 * `sim planted` (simulation-kernel sections 1 and 6, FR-111, FR-112): proves each planted fault is
 * detected, by its script and under the random workload.
 *
 * A fault counts as detected when its scripted proof holds (`proveScripted`) and a seed among the
 * first 200 of its profile finds it (`detectedInvariants`: a declared invariant its run with the
 * fault violates and the same seed's run without the fault does not). An invariant counts as
 * covered when a detected fault is the contract's fault for it, the first it declares. The last
 * line is `planted: X of 16 detected, Y of 12 invariants covered`, with the true counts.
 *
 * The random search runs on the worker pool `sim run` uses. Seeds go out in rounds, a few seeds of
 * every fault not yet found in each, so the search ends early for a fault found early, and each
 * seed's run without a fault is shared by every fault of its profile.
 */

import { INVARIANT_IDS, type InvariantId } from "../invariants/types.js";
import type { RandomProfileId } from "../profiles.js";
import { PLANTED_FAULT_IDS, type PlantedFaultId, type ViolationKind } from "../run.js";
import type { RandomRunOptions } from "../run-seed.js";
import type { PoolOptions, WorkerOutcome, WorkerTask } from "../worker.js";
import { PLANTED_REGISTRY } from "./index.js";
import {
  detectedInvariants,
  PLANTED_PROFILES,
  PLANTED_SEED_BUDGET,
  profileSeeds,
  proveScripted,
  type ScriptedProof,
} from "./prove.js";

export interface PlantedCommandOptions {
  /** Seeds of each fault's profile to search. Defaults to the contract's 200. */
  readonly seeds?: number;
  /** Ends each seed's chaos phase after this many workload actions, for a shortened run. */
  readonly maxActions?: number;
  readonly workers: number;
  readonly taskTimeoutMs?: number;
  /** Only these faults. Defaults to every fault the contract names. */
  readonly faults?: readonly PlantedFaultId[];
  /** Seeds of each fault sent out in one round. Defaults to 4. */
  readonly round?: number;
  /** Extra options for every random run. Tests only. */
  readonly runOptions?: RandomRunOptions;
}

export interface PlantedCommandIo {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  readonly runPool: (
    tasks: readonly WorkerTask[],
    options: PoolOptions,
  ) => Promise<WorkerOutcome[]>;
}

/** What the search learnt about one fault. */
export interface FaultReport {
  readonly fault: PlantedFaultId;
  readonly built: boolean;
  readonly scripted: ScriptedProof | null;
  readonly profile: RandomProfileId;
  /** The seed that found it, its index among the profile's seeds, and what it found. */
  readonly found: {
    readonly seed: number;
    readonly after: number;
    readonly invariants: readonly InvariantId[];
  } | null;
  /** How many seeds were searched with the fault. */
  readonly searched: number;
  /** Seeds whose run with or without the fault timed out or threw, so they could not count. */
  readonly unusable: readonly string[];
  readonly detected: boolean;
}

export interface PlantedSummary {
  readonly faults: readonly FaultReport[];
  readonly detected: number;
  readonly total: number;
  readonly covered: number;
  readonly invariants: number;
}

function kinds(outcome: WorkerOutcome | undefined): readonly ViolationKind[] | null {
  if (outcome?.kind !== "ran") return null;
  return [...new Set(outcome.violations.map((violation) => violation.invariant))].sort();
}

function describeUnusable(outcome: WorkerOutcome | undefined, what: string): string | null {
  if (outcome === undefined || outcome.kind === "ran") return null;
  switch (outcome.kind) {
    case "timeout":
      return `seed ${outcome.seed} ${what} timed out after ${outcome.limitMs / 1000} s`;
    case "skipped":
      return `seed ${outcome.seed} ${what} was skipped: ${outcome.reason}`;
    default:
      return `seed ${outcome.seed} ${what} threw: ${outcome.message.split("\n")[0]}`;
  }
}

interface SearchState {
  readonly fault: PlantedFaultId;
  readonly declared: readonly InvariantId[];
  readonly profile: RandomProfileId;
  readonly seeds: readonly number[];
  next: number;
  found: FaultReport["found"];
  readonly unusable: string[];
}

/** The random search of every given fault, in rounds on the worker pool. */
async function searchAll(
  states: readonly SearchState[],
  options: PlantedCommandOptions,
  io: PlantedCommandIo,
): Promise<void> {
  const runOptions: RandomRunOptions = {
    ...(options.maxActions === undefined ? {} : { maxActions: options.maxActions }),
    ...options.runOptions,
  };
  const round = Math.max(1, options.round ?? 4);
  const baselines = new Map<string, WorkerOutcome>();
  const pool: PoolOptions = {
    workers: options.workers,
    ...(options.taskTimeoutMs === undefined ? {} : { taskTimeoutMs: options.taskTimeoutMs }),
  };
  for (;;) {
    const open = states.filter((state) => state.found === null && state.next < state.seeds.length);
    if (open.length === 0) return;
    const batches = open.map((state) => {
      const seeds = state.seeds.slice(state.next, state.next + round);
      return { state, seeds, first: state.next };
    });
    const tasks: WorkerTask[] = [];
    /** For each task, where its outcome goes: a fault's seed, or a profile's seed run alone. */
    const slots: { readonly into: Map<string, WorkerOutcome>; readonly key: string }[] = [];
    const faulted = new Map<string, WorkerOutcome>();
    const wanted = new Set<string>();
    for (const { state, seeds } of batches) {
      for (const seed of seeds) {
        tasks.push({
          kind: "seed",
          seed,
          profile: state.profile,
          source: "budget",
          options: runOptions,
          planted: state.fault,
        });
        slots.push({ into: faulted, key: `${state.fault}/${seed}` });
        const key = `${state.profile}/${seed}`;
        if (baselines.has(key) || wanted.has(key)) continue;
        wanted.add(key);
        tasks.push({
          kind: "seed",
          seed,
          profile: state.profile,
          source: "budget",
          options: runOptions,
        });
        slots.push({ into: baselines, key });
      }
    }
    const outcomes = await io.runPool(tasks, pool);
    for (const [index, slot] of slots.entries()) {
      slot.into.set(slot.key, outcomes[index] as WorkerOutcome);
    }
    for (const { state, seeds, first } of batches) {
      for (const [offset, seed] of seeds.entries()) {
        const withFault = faulted.get(`${state.fault}/${seed}`);
        const without = baselines.get(`${state.profile}/${seed}`);
        const notes = [
          describeUnusable(withFault, `with ${state.fault}`),
          describeUnusable(without, "without a fault"),
        ].filter((note): note is string => note !== null);
        state.unusable.push(...notes);
        const a = kinds(withFault);
        const b = kinds(without);
        if (a === null || b === null) continue;
        const invariants = detectedInvariants(state.declared, a, b);
        if (invariants.length > 0) {
          state.found = { seed, after: first + offset + 1, invariants };
          break;
        }
      }
      state.next = first + seeds.length;
    }
    for (const { state } of batches) {
      io.out(
        state.found === null
          ? `  ${state.fault}: ${state.next} of ${state.seeds.length} ${state.profile} seeds searched, not found yet`
          : `  ${state.fault}: found by seed ${state.found.seed} (${state.found.after} of ${state.seeds.length} ${state.profile} seeds)`,
      );
    }
  }
}

function scriptedLine(proof: ScriptedProof | null): string {
  if (proof === null) return "not built";
  if (proof.passed) return `ok (${proof.first?.invariant} at step ${proof.first?.step})`;
  const why: string[] = [];
  if (proof.missing.length > 0) why.push(`did not report ${proof.missing.join(", ")}`);
  if (proof.undeclared.length > 0) why.push(`also reported ${proof.undeclared.join(", ")}`);
  if (!proof.seedReported) why.push(`reported seed ${proof.seed}`);
  why.push(...proof.replayMismatches);
  if (!proof.cleanPassed) why.push(`failed without the fault: ${proof.cleanViolations.join(", ")}`);
  return `FAILED (${why.join("; ")})`;
}

/** Runs the proof and prints one line per fault and the summary. */
export async function runPlantedCommand(
  options: PlantedCommandOptions,
  io: PlantedCommandIo,
): Promise<PlantedSummary> {
  const ids = options.faults ?? PLANTED_FAULT_IDS;
  const budget = options.seeds ?? PLANTED_SEED_BUDGET;
  io.out(
    `sim planted: ${ids.length} faults, scripted, then the first ${budget} seeds of each fault's profile on ${options.workers} workers${options.maxActions === undefined ? "" : ` (shortened: at most ${options.maxActions} actions a seed)`}`,
  );

  const proofs = new Map<PlantedFaultId, ScriptedProof | null>();
  for (const id of ids) {
    const fault = PLANTED_REGISTRY.get(id);
    const proof = fault === undefined ? null : proveScripted(fault);
    proofs.set(id, proof);
    io.out(`  ${id}: scripted ${scriptedLine(proof)}`);
  }

  const states: SearchState[] = ids.flatMap((id) => {
    const fault = PLANTED_REGISTRY.get(id);
    if (fault === undefined) return [];
    const profile = PLANTED_PROFILES[id];
    return [
      {
        fault: id,
        declared: fault.invariants,
        profile,
        seeds: profileSeeds(profile, budget),
        next: 0,
        found: null,
        unusable: [],
      },
    ];
  });
  await searchAll(states, options, io);

  const reports: FaultReport[] = ids.map((id) => {
    const fault = PLANTED_REGISTRY.get(id);
    const proof = proofs.get(id) ?? null;
    const state = states.find((candidate) => candidate.fault === id);
    const found = state?.found ?? null;
    return {
      fault: id,
      built: fault !== undefined,
      scripted: proof,
      profile: PLANTED_PROFILES[id],
      found,
      searched: state?.next ?? 0,
      unusable: state?.unusable ?? [],
      detected: proof?.passed === true && found !== null,
    };
  });

  for (const report of reports) {
    const declared = PLANTED_REGISTRY.get(report.fault)?.invariants.join(", ") ?? "none";
    const random =
      report.found === null
        ? `not found in ${report.searched} ${report.profile} seeds`
        : `seed ${report.found.seed} (${report.found.after} of ${budget} ${report.profile} seeds, ${report.found.invariants.join(", ")})`;
    io.out(
      `${report.detected ? "detected" : "MISSED  "} ${report.fault} [${declared}]: scripted ${scriptedLine(report.scripted)}; random ${random}`,
    );
    for (const note of report.unusable) io.err(`  ${report.fault}: ${note}`);
  }

  const covered = new Set<InvariantId>();
  for (const report of reports) {
    const primary = PLANTED_REGISTRY.get(report.fault)?.invariants[0];
    if (report.detected && primary !== undefined) covered.add(primary);
  }
  const detected = reports.filter((report) => report.detected).length;
  const summary: PlantedSummary = {
    faults: reports,
    detected,
    total: PLANTED_FAULT_IDS.length,
    covered: covered.size,
    invariants: INVARIANT_IDS.length,
  };
  io.out(
    `planted: ${summary.detected} of ${summary.total} detected, ${summary.covered} of ${summary.invariants} invariants covered`,
  );
  return summary;
}
