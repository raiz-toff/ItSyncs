/**
 * User Story 10, planted faults and replay (T254): a failing seed replays to the same invariant and
 * step and is recorded in the regression suite (SP-210), and the planted faults for INV-1 to INV-5
 * (SP-215 to SP-219) fail the run on their invariant and report the seed.
 *
 * How each state is made.
 * - A planted fault is a wrapper around a real machine or double (simulation-kernel section 6). The
 *   world takes it with the `planted` option, which also gives the world the fault's seed, devices,
 *   fault types and merge scripts, and starts from an empty world, as the fault's schedule does.
 * - "The kernel runs" is the fault's own scripted schedule, applied step by step as world actions,
 *   then the run's heal, settle and every invariant (`world.finish`).
 * - The run's violations are declared after it finished, so a declared violation does not stop the
 *   run before the quiescence checks. The assertions read the kernel's run result.
 * - SP-210's failing seed is SP-215's: seed 1 with `skip-journal-entry`. Its replay is the failed
 *   run's decision log run again with the same fault. The regression suite records it as the
 *   `seeds.json` entry and the regression schedule the fix adds (simulation-kernel section 7).
 *
 * Not here (reported to the orchestrator):
 * - SP-212 and SP-220 read `sim-report.json` from a final `sim run` of the whole budget, which does
 *   not exist in this branch: the full run takes hours, and several budget seeds fail for reasons of
 *   their own today.
 */
import {
  fingerprintOf,
  type InvariantId,
  type PlantedFaultId,
  parseRegressionSchedule,
  parseRegressionSeeds,
  plantedFault,
  type RunResult,
  regressionScheduleText,
  regressionSeedOf,
  runPlanted,
} from "@obsidockd/sim-kernel";
import { scenario } from "#src/scenario.js";
import type { World } from "#src/world.js";

/** Runs the fault's schedule as world actions to the end, and declares what the run violated. */
function runFault(world: World, id: PlantedFaultId): RunResult {
  world.runSteps(plantedFault(id).schedule.steps);
  const result = world.finish();
  for (const kind of new Set(result.violations.map((violation) => violation.invariant))) {
    world.expect.violation(kind);
  }
  return result;
}

/** The run failed on the invariant, reports the seed, and reported only what the fault declares. */
function expectFailedOn(
  world: World,
  id: PlantedFaultId,
  result: RunResult,
  invariant: InvariantId,
): void {
  const fault = plantedFault(id);
  world.expect.that(`the run fails on ${invariant}`, () => {
    return (
      result.status === "failed" &&
      result.violations.some((violation) => violation.invariant === invariant)
    );
  });
  world.expect.that(`the run reports seed ${fault.schedule.seed ?? 1}`, () => {
    return result.seed === (fault.schedule.seed ?? 1);
  });
  world.expect.that(`${id} reports only the invariants it declares`, () => {
    return result.violations.every((violation) =>
      (fault.invariants as readonly string[]).includes(violation.invariant),
    );
  });
}

const planted = (id: PlantedFaultId) => ({ world: { baseline: false, planted: id } });

scenario(
  "SP-210",
  "a failing seed replays to the same invariant and step, and the regression suite records it",
  (world) => {
    const id = "skip-journal-entry";
    const result = runFault(world, id);
    const fingerprint = fingerprintOf(result, { planted: id });
    const log = result.decisionLog;
    world.expect.that("the seed fails an invariant and keeps its decision log", () => {
      return fingerprint !== null && fingerprint.invariant === "INV-1" && log !== undefined;
    });
    if (fingerprint === null || log === undefined) return;

    const replayed = runPlanted(id, { schedule: log });
    const again = fingerprintOf(replayed, { planted: id });
    world.expect.that(
      `the replay fails ${fingerprint.invariant} at step ${fingerprint.step} again`,
      () => {
        return (
          again !== null &&
          again.invariant === fingerprint.invariant &&
          again.step === fingerprint.step &&
          again.seed === fingerprint.seed &&
          replayed.traceDigest === result.traceDigest
        );
      },
    );

    const seeds = parseRegressionSeeds(JSON.stringify([regressionSeedOf(fingerprint)]));
    world.expect.that("seeds.json records the seed, its fault and the invariant it failed", () => {
      const entry = seeds[0];
      return (
        seeds.length === 1 &&
        entry?.seed === fingerprint.seed &&
        entry.profile === fingerprint.profile &&
        entry.planted === id &&
        entry.invariant === "INV-1"
      );
    });
    const schedule = parseRegressionSchedule(
      "skip-journal-entry",
      regressionScheduleText(fingerprint.invariant, log),
    );
    const recorded = runPlanted(id, { schedule: schedule.schedule });
    world.expect.that(
      "the recorded regression schedule fails the same invariant at the same step",
      () => {
        const observed = fingerprintOf(recorded, { planted: id });
        return (
          schedule.invariant === "INV-1" &&
          observed?.invariant === fingerprint.invariant &&
          observed.step === fingerprint.step
        );
      },
    );
  },
  planted("skip-journal-entry"),
);

scenario(
  "SP-215",
  "a planted fault that makes a device skip one journal entry fails the run on INV-1",
  (world) => {
    const result = runFault(world, "skip-journal-entry");
    expectFailedOn(world, "skip-journal-entry", result, "INV-1");
  },
  planted("skip-journal-entry"),
);

scenario(
  "SP-216",
  "a result sent before the entry is flushed, then a server crash, fails the run on INV-2",
  (world) => {
    const result = runFault(world, "ack-before-flush");
    world.expect.that("the server crashed after the result was sent", (_truth, ledger) => {
      return ledger.log.serverStarts.length > 1;
    });
    expectFailedOn(world, "ack-before-flush", result, "INV-2");
  },
  planted("ack-before-flush"),
);

scenario(
  "SP-217",
  "a planted fault that turns a missing local file into a delete fails the run on INV-3",
  (world) => {
    const result = runFault(world, "missing-becomes-delete");
    expectFailedOn(world, "missing-becomes-delete", result, "INV-3");
  },
  planted("missing-becomes-delete"),
);

scenario(
  "SP-218",
  "a planted fault that commits merged content the validator rejects fails the run on INV-4",
  (world) => {
    const result = runFault(world, "accept-invalid-merge");
    expectFailedOn(world, "accept-invalid-merge", result, "INV-4");
  },
  planted("accept-invalid-merge"),
);

scenario(
  "SP-219",
  "a planted fault that ignores the operation record on retry fails the run on INV-5",
  (world) => {
    const result = runFault(world, "ignore-operation-record");
    world.expect.wire("A retried its committed edit", (wire) => {
      const pushes = wire.filter(
        (record) =>
          record.event === "request-sent" &&
          record.device === "A" &&
          record.request.kind === "push",
      );
      return pushes.length >= 3;
    });
    expectFailedOn(world, "ignore-operation-record", result, "INV-5");
  },
  planted("ignore-operation-record"),
);
