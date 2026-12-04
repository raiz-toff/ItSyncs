/**
 * T252: the planted faults that break INV-10, INV-11 and INV-12. Each fault's scripted schedule
 * reports its declared invariants and the seed, and the same schedule passes without the fault.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { DECISION_FAULTS, DISCARD_DEVICE_VERSION } from "#src/planted/decision-faults.js";
import { reportedKinds, runPlantedFault } from "#src/planted/registry.js";

describe("T252 decision faults", () => {
  for (const fault of DECISION_FAULTS) {
    if (fault === DISCARD_DEVICE_VERSION) continue;
    test(`${fault.id} reports exactly ${fault.invariants.join(" and ")} (${fault.test})`, () => {
      const result = runPlantedFault(fault);
      assert.equal(result.status, "failed");
      assert.deepEqual(reportedKinds(result), [...fault.invariants].sort());
      assert.equal(result.seed, fault.schedule.seed ?? 1, "the result reports the seed");
      assert.ok(result.decisionLog, "the failed run keeps its decision log");
    });
  }

  /*
   * Open (reported to the orchestrator): the device version a conflict copy discards was
   * acknowledged by the `conflict-copy` outcome and is the device's latest version of the file,
   * so INV-2 (and its G5 rule, since the copy's bytes are not the operation's) and INV-7 fail
   * beside INV-10, and the device's copy differs from the server's (INV-1). The test pins them.
   */
  test("discard-device-version reports INV-10, with INV-1, INV-2 and INV-7 beside it", () => {
    const result = runPlantedFault(DISCARD_DEVICE_VERSION);
    assert.deepEqual(reportedKinds(result), ["INV-1", "INV-10", "INV-2", "INV-7"]);
    assert.ok(
      result.violations.some((violation) => violation.message.startsWith("diverged-version")),
    );
  });

  for (const fault of DECISION_FAULTS) {
    test(`${fault.id}: the same schedule passes without the fault`, () => {
      const result = runPlantedFault(fault, { fault: false });
      assert.deepEqual(result.violations, []);
      assert.equal(result.status, "passed");
    });
  }
});
