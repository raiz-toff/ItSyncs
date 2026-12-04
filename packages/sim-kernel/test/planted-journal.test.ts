/**
 * T250 and T253: the planted faults that break INV-3, INV-4, INV-5 and INV-6. Each fault's scripted schedule
 * reports exactly its declared invariant and the seed, and the same schedule passes without it.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { PLANTED_REGISTRY } from "#src/planted/index.js";
import { JOURNAL_FAULTS } from "#src/planted/journal-faults.js";
import { reportedKinds, runPlantedFault } from "#src/planted/registry.js";

describe("T250 journal faults", () => {
  for (const fault of JOURNAL_FAULTS) {
    test(`${fault.id} reports exactly ${fault.invariants.join(" and ")} (${fault.test})`, () => {
      const result = runPlantedFault(fault);
      assert.equal(result.status, "failed");
      assert.deepEqual(reportedKinds(result), [...fault.invariants].sort());
      assert.equal(result.seed, fault.schedule.seed ?? 1, "the result reports the seed");
      assert.ok(result.decisionLog, "the failed run keeps its decision log");
    });

    test(`${fault.id}: the same schedule passes without the fault`, () => {
      const result = runPlantedFault(fault, { fault: false });
      assert.deepEqual(result.violations, []);
      assert.equal(result.status, "passed");
    });
  }

  test("missing-becomes-delete is reported through the user's delete check (G4)", () => {
    const fault = JOURNAL_FAULTS.find((candidate) => candidate.id === "missing-becomes-delete");
    assert.ok(fault);
    const result = runPlantedFault(fault);
    assert.match(result.violations[0]?.message ?? "", /unrequested-delete/);
  });

  test("reuse-sequence issues a sequence twice within one unrestored epoch (SP-265)", () => {
    assert.equal(PLANTED_REGISTRY.has("reuse-sequence"), true);
    const fault = JOURNAL_FAULTS.find((candidate) => candidate.id === "reuse-sequence");
    assert.ok(fault?.store, "the fault wraps the store double, which accepts the reused sequence");
    const result = runPlantedFault(fault);
    assert.match(
      result.violations[0]?.message ?? "",
      /^sequence-order: sequence 1 was issued after 1/,
    );
  });
});
