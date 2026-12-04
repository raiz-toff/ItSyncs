/**
 * T251: the planted faults that break INV-7, INV-8 and INV-9. Each fault's scripted schedule
 * reports exactly its declared invariant and the seed, and the same schedule passes without it.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { DEVICE_FAULTS } from "#src/planted/device-faults.js";
import { reportedKinds, runPlantedFault } from "#src/planted/registry.js";

describe("T251 device faults", () => {
  for (const fault of DEVICE_FAULTS) {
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

  test("clear-on-timeout loses the unacknowledged edit, and lose-latest-on-recovery the latest", () => {
    const [timeout, recovery] = DEVICE_FAULTS;
    assert.ok(timeout && recovery);
    assert.match(runPlantedFault(timeout).violations[0]?.message ?? "", /unacknowledged-lost/);
    const latest = runPlantedFault(recovery).violations.map((v) => v.message.split(":")[0]);
    assert.ok(latest.includes("latest-at-quiescence"), latest.join(", "));
  });
});
