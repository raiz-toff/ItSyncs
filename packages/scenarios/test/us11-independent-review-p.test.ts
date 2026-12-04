/**
 * User Story 11, planted faults added by the independent review (T255): the faults for INV-6 to
 * INV-12 (SP-265 to SP-270, SP-289, SP-303, SP-330) fail the run on their invariant and report the
 * seed.
 *
 * How each state is made.
 * - A planted fault is a wrapper around a real machine or double (simulation-kernel section 6). The
 *   world takes it with the `planted` option, which also gives the world the fault's seed, devices,
 *   fault types and merge scripts, and starts from an empty world, as the fault's schedule does.
 * - "The kernel runs" is the fault's own scripted schedule, applied step by step as world actions,
 *   then the run's heal, settle and every invariant (`world.finish`).
 * - The run's violations are declared after it finished, so a declared violation does not stop the
 *   run before the quiescence checks. The assertions read the kernel's run result, the true state
 *   and the ghost ledger.
 * - `reuse-sequence` (SP-265) rewrites one commit onto the sequence before it, and its wrapper
 *   around the store double accepts it in place of the entry held there, in the same epoch.
 * - `discard-device-version` (SP-269) and `unserialised-owner-action` (SP-303) also break the
 *   invariants their contract entry declares beside the named one (INV-1, INV-2 and INV-7, and
 *   INV-3); each scenario checks the named invariant and that nothing undeclared was reported.
 */
import {
  type InvariantId,
  type PlantedFaultId,
  plantedFault,
  type RunResult,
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
  "SP-265",
  "a planted fault that issues a sequence twice within an unrestored epoch fails the run on INV-6",
  (world) => {
    const result = runFault(world, "reuse-sequence");
    world.expect.that("one sequence was committed twice in the same epoch", (_truth, ledger) => {
      const commits = ledger.log.commits;
      return commits.some((commit, i) =>
        commits
          .slice(0, i)
          .some(
            (earlier) =>
              earlier.seq === commit.seq &&
              earlier.epoch === commit.epoch &&
              earlier.generation === commit.generation,
          ),
      );
    });
    expectFailedOn(world, "reuse-sequence", result, "INV-6");
  },
  planted("reuse-sequence"),
);

scenario(
  "SP-266",
  "a planted fault that clears an edit from the queue on a timeout fails the run on INV-7",
  (world) => {
    const result = runFault(world, "clear-on-timeout");
    expectFailedOn(world, "clear-on-timeout", result, "INV-7");
  },
  planted("clear-on-timeout"),
);

scenario(
  "SP-267",
  "a planted fault that records the nonce of a rejected request fails the run on INV-8",
  (world) => {
    const result = runFault(world, "record-rejected-nonce");
    world.expect.that("the server rejected a request", (_truth, ledger) => {
      return ledger.log.rejections.length > 0;
    });
    expectFailedOn(world, "record-rejected-nonce", result, "INV-8");
  },
  planted("record-rejected-nonce"),
);

scenario(
  "SP-268",
  "a planted fault that orders two operations by device timestamp fails the run on INV-9",
  (world) => {
    const result = runFault(world, "order-by-device-time");
    expectFailedOn(world, "order-by-device-time", result, "INV-9");
  },
  planted("order-by-device-time"),
);

scenario(
  "SP-269",
  "a planted fault that discards the device's version in a conflict copy fails the run on INV-10",
  (world) => {
    const result = runFault(world, "discard-device-version");
    world.expect.that("the server committed a conflict copy", (truth) => {
      return truth.server.journal.some((entry) => entry.kind === "conflict-copy");
    });
    expectFailedOn(world, "discard-device-version", result, "INV-10");
  },
  planted("discard-device-version"),
);

scenario(
  "SP-270",
  "a planted fault that bases a later edit on a move's result fails the run on INV-11",
  (world) => {
    const result = runFault(world, "base-from-move-result");
    expectFailedOn(world, "base-from-move-result", result, "INV-11");
  },
  planted("base-from-move-result"),
);

scenario(
  "SP-289",
  "a planted fault that sends an edit of C1 on a base holding C3 to a deleted file fails on INV-11",
  (world) => {
    const result = runFault(world, "stale-base-revive");
    world.expect.that("the edit was revived on the deleted file", (truth) => {
      return truth.server.operationRecords.some((record) => record.outcome === "revived");
    });
    expectFailedOn(world, "stale-base-revive", result, "INV-11");
  },
  planted("stale-base-revive"),
);

scenario(
  "SP-303",
  "a planted fault that lets an owner's Accept delete on stale facts fails the run on INV-12",
  (world) => {
    const result = runFault(world, "unserialised-owner-action");
    expectFailedOn(world, "unserialised-owner-action", result, "INV-12");
  },
  planted("unserialised-owner-action"),
);

scenario(
  "SP-330",
  "a planted fault that discards a file's latest version during a recovery fails the run on INV-7",
  (world) => {
    const result = runFault(world, "lose-latest-on-recovery");
    expectFailedOn(world, "lose-latest-on-recovery", result, "INV-7");
  },
  planted("lose-latest-on-recovery"),
);
