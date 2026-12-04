/**
 * The proof that each planted fault is detected (simulation-kernel section 6, FR-111, FR-112).
 *
 * By script, each fault must:
 * 1. report its declared invariants and no other,
 * 2. report the seed,
 * 3. replay to the same invariant and step: its run's decision log, run again with the fault,
 *    fails the same invariant at the same step with the same trace digest,
 * 4. pass without the fault: the same schedule with the real machines and doubles violates nothing.
 *
 * Under the random workload, without its script, each fault must be found within the first 200
 * seeds of its profile. A seed finds the fault when its run with the fault violates a declared
 * invariant that the same seed's run without the fault does not violate, so a seed that fails for
 * a reason of its own never counts as a detection.
 *
 * This module holds the pure parts: the scripted proof, the profile and seeds each fault is
 * searched under, the detection rule, and an in-process search. `sim planted` runs the random
 * search on its worker pool with the same rule.
 */

import type { InvariantId } from "../invariants/index.js";
import { profileForSeed, type RandomProfileId } from "../profiles.js";
import { fingerprintOf } from "../replay.js";
import type { PlantedFaultId, RunResult, ViolationKind } from "../run.js";
import { type RandomRunOptions, runSeedReport } from "../run-seed.js";
import { type PlantedFault, reportedKinds, runPlantedFault } from "./registry.js";

// The scripted proof.

export interface ScriptedProof {
  readonly fault: PlantedFaultId;
  readonly declared: readonly InvariantId[];
  /** Every kind the faulted run reported, sorted. */
  readonly reported: readonly ViolationKind[];
  /** Declared invariants the run did not report. */
  readonly missing: readonly InvariantId[];
  /** Kinds the run reported that the fault does not declare. */
  readonly undeclared: readonly ViolationKind[];
  /** The seed the result reports, and whether it is the schedule's. */
  readonly seed: number;
  readonly seedReported: boolean;
  /** The first violation's invariant and step, or null when the run violated nothing. */
  readonly first: { readonly invariant: ViolationKind; readonly step: number } | null;
  /** Whether the replay of the decision log reached the same invariant, step and trace. */
  readonly replayed: boolean;
  /** How the replay differed, one sentence each. */
  readonly replayMismatches: readonly string[];
  /** Whether the same schedule passed without the fault. */
  readonly cleanPassed: boolean;
  /** What the run without the fault violated, if anything. */
  readonly cleanViolations: readonly ViolationKind[];
  /** All four duties hold. */
  readonly passed: boolean;
}

/** The scripted proof of one fault: run, replay and run without the fault. */
export function proveScripted(fault: PlantedFault): ScriptedProof {
  const result = runPlantedFault(fault);
  const reported = reportedKinds(result);
  const declared = fault.invariants;
  const missing = declared.filter((invariant) => !reported.includes(invariant));
  const undeclared = reported.filter((kind) => !(declared as readonly string[]).includes(kind));
  const expectedSeed = fault.schedule.seed ?? 1;
  const fingerprint = fingerprintOf(result, { planted: fault.id });

  const replayMismatches: string[] = [];
  if (fingerprint === null || result.decisionLog === undefined) {
    replayMismatches.push("the faulted run failed nothing, so it has no decision log to replay");
  } else {
    const again = runPlantedFault(fault, { schedule: result.decisionLog });
    const observed = fingerprintOf(again, { planted: fault.id });
    if (observed === null) {
      replayMismatches.push(
        `the replay violated nothing, where ${fingerprint.invariant} was expected`,
      );
    } else {
      if (observed.invariant !== fingerprint.invariant) {
        replayMismatches.push(
          `the replay first violated ${observed.invariant}, not ${fingerprint.invariant}`,
        );
      }
      if (observed.step !== fingerprint.step) {
        replayMismatches.push(
          `the replay first violated at step ${observed.step}, not step ${fingerprint.step}`,
        );
      }
    }
    if (again.traceDigest !== result.traceDigest) {
      replayMismatches.push(`the replay's trace digest ${again.traceDigest} differs`);
    }
  }

  const clean = runPlantedFault(fault, { fault: false });
  const cleanViolations = reportedKinds(clean);
  const cleanPassed = clean.status === "passed" && cleanViolations.length === 0;
  const seedReported = result.seed === expectedSeed;
  return {
    fault: fault.id,
    declared,
    reported,
    missing,
    undeclared,
    seed: result.seed,
    seedReported,
    first:
      fingerprint === null ? null : { invariant: fingerprint.invariant, step: fingerprint.step },
    replayed: replayMismatches.length === 0,
    replayMismatches,
    cleanPassed,
    cleanViolations,
    passed:
      result.status === "failed" &&
      missing.length === 0 &&
      undeclared.length === 0 &&
      seedReported &&
      replayMismatches.length === 0 &&
      cleanPassed,
  };
}

// The random search.

/** How many seeds of its profile each fault must be found within (section 6). */
export const PLANTED_SEED_BUDGET = 200;

/**
 * The profile each fault is searched under: the profile whose faults and chaos actions make the
 * situation the fault needs, such as a server crash for `ack-before-flush` or a restored server
 * for `seen-not-durable`.
 */
export const PLANTED_PROFILES: Readonly<Record<PlantedFaultId, RandomProfileId>> = {
  "skip-journal-entry": "mixed",
  "ignore-history-check": "restore",
  "ack-before-flush": "crash-heavy",
  "seen-not-durable": "restore",
  "missing-becomes-delete": "crash-heavy",
  "accept-invalid-merge": "mixed",
  "ignore-operation-record": "mixed",
  "reuse-sequence": "mixed",
  "clear-on-timeout": "mixed",
  "lose-latest-on-recovery": "recovery",
  "record-rejected-nonce": "recovery",
  "order-by-device-time": "mixed",
  "discard-device-version": "mixed",
  "base-from-move-result": "mixed",
  "stale-base-revive": "mixed",
  "unserialised-owner-action": "mixed",
};

/** The first `count` seeds, from 0 upwards, whose last digit picks this profile (section 3). */
export function profileSeeds(profile: RandomProfileId, count: number): readonly number[] {
  const seeds: number[] = [];
  for (let seed = 0; seeds.length < count && seed <= 0xffff_ffff; seed++) {
    if (profileForSeed(seed) === profile) seeds.push(seed);
    // A profile no last digit picks has no seeds.
    if (seed >= 9 && seeds.length === 0) return seeds;
  }
  return seeds;
}

/**
 * The declared invariants a seed's run with the fault violated and its run without the fault did
 * not. A non-empty list is a detection.
 */
export function detectedInvariants(
  declared: readonly InvariantId[],
  withFault: readonly ViolationKind[],
  withoutFault: readonly ViolationKind[],
): readonly InvariantId[] {
  return declared.filter(
    (invariant) => withFault.includes(invariant) && !withoutFault.includes(invariant),
  );
}

export interface SeedVerdict {
  readonly seed: number;
  readonly withFault: readonly ViolationKind[];
  readonly withoutFault: readonly ViolationKind[];
  readonly detected: readonly InvariantId[];
  /** Why a run of the seed could not count, such as a kernel error. Such a seed detects nothing. */
  readonly unusable?: string;
}

export interface RandomSearch {
  readonly fault: PlantedFaultId;
  readonly profile: RandomProfileId;
  /** The seeds run, in order, each with and without the fault, up to the first detection. */
  readonly verdicts: readonly SeedVerdict[];
  /** The first seed that found the fault, or null when none of the budget did. */
  readonly foundAt: number | null;
  /** Its index among the profile's seeds, counting from 1. */
  readonly foundAfter: number | null;
}

export interface RandomSearchOptions extends RandomRunOptions {
  /** How many of the profile's seeds to search. Defaults to the contract's 200. */
  readonly seeds?: number;
}

/** The kinds a run reported, or the message of the error it threw. */
function kindsOrError(
  run: () => { readonly result: RunResult },
): readonly ViolationKind[] | string {
  try {
    return reportedKinds(run().result);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/**
 * Searches a fault's profile seeds in order, in this thread, until one finds it. Each seed runs
 * twice, with and without the fault, each with its INV-9 twin. `sim planted` runs the same rule on
 * its worker pool.
 */
export function searchRandom(fault: PlantedFault, options: RandomSearchOptions = {}): RandomSearch {
  const { seeds: count = PLANTED_SEED_BUDGET, ...runOptions } = options;
  const profile = PLANTED_PROFILES[fault.id];
  const verdicts: SeedVerdict[] = [];
  const seeds = profileSeeds(profile, count);
  for (const [index, seed] of seeds.entries()) {
    const withFault = kindsOrError(() =>
      runSeedReport({ seed, profile, planted: fault.id }, runOptions),
    );
    const withoutFault = kindsOrError(() => runSeedReport({ seed, profile }, runOptions));
    if (typeof withFault === "string" || typeof withoutFault === "string") {
      const unusable =
        typeof withFault === "string"
          ? `with the fault: ${withFault}`
          : `without the fault: ${withoutFault}`;
      verdicts.push({
        seed,
        withFault: typeof withFault === "string" ? [] : withFault,
        withoutFault: typeof withoutFault === "string" ? [] : withoutFault,
        detected: [],
        unusable,
      });
      continue;
    }
    const detected = detectedInvariants(fault.invariants, withFault, withoutFault);
    verdicts.push({ seed, withFault, withoutFault, detected });
    if (detected.length > 0) {
      return { fault: fault.id, profile, verdicts, foundAt: seed, foundAfter: index + 1 };
    }
  }
  return { fault: fault.id, profile, verdicts, foundAt: null, foundAfter: null };
}
