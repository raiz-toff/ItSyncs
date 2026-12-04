/**
 * T249: the planted faults that break INV-1 and INV-2. Each fault's scripted schedule reports its
 * declared invariants and the seed, and the same schedule passes without the fault.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { CONVERGENCE_FAULTS, SEEN_NOT_DURABLE } from "#src/planted/convergence-faults.js";
import { reportedKinds, runPlantedFault } from "#src/planted/registry.js";

describe("T249 convergence faults", () => {
  for (const fault of CONVERGENCE_FAULTS) {
    if (fault === SEEN_NOT_DURABLE) continue;
    test(`${fault.id} reports exactly ${fault.invariants.join(" and ")} (${fault.test})`, () => {
      const result = runPlantedFault(fault);
      assert.equal(result.status, "failed");
      assert.deepEqual(reportedKinds(result), [...fault.invariants].sort());
      assert.equal(result.seed, fault.schedule.seed ?? 1, "the result reports the seed");
      assert.ok(result.decisionLog, "the failed run keeps its decision log");
    });
  }

  /*
   * Open (reported to the orchestrator): the acknowledged version the restored server lost is
   * also the device's latest version of the file, so INV-7's latest-version clause fails beside
   * INV-2's rollback-holder clause. Releasing the holder needs a user save or delete of that file
   * on that device, which also ends the latest-version duty, so no schedule found reports INV-2
   * alone. The test pins both, so any change in what the fault reports is seen.
   */
  test("seen-not-durable reports INV-2, and INV-7's latest-version clause beside it", () => {
    const result = runPlantedFault(SEEN_NOT_DURABLE);
    assert.deepEqual(reportedKinds(result), ["INV-2", "INV-7"]);
    const clauses = result.violations.map((violation) => violation.message.split(":")[0]);
    assert.deepEqual(clauses.sort(), ["latest-at-quiescence", "rollback-holder"]);
    assert.equal(result.seed, 1);
  });

  for (const fault of CONVERGENCE_FAULTS) {
    test(`${fault.id}: the same schedule passes without the fault`, () => {
      const result = runPlantedFault(fault, { fault: false });
      assert.deepEqual(result.violations, []);
      assert.equal(result.status, "passed");
    });
  }
});
