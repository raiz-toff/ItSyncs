/**
 * T253: the proof that each planted fault is detected (simulation-kernel section 6, FR-111,
 * FR-112), with the kernel tests for `seen-not-durable` and `ignore-history-check`, the faults no
 * scenario covers.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { main } from "#src/cli.js";
import { PLANTED_FAULTS, plantedFault, runPlanted } from "#src/planted/index.js";
import { REUSE_SEQUENCE_BASE } from "#src/planted/journal-faults.js";
import {
  detectedInvariants,
  PLANTED_PROFILES,
  PLANTED_SEED_BUDGET,
  profileSeeds,
  proveScripted,
  searchRandom,
} from "#src/planted/prove.js";
import { PLANTED_FAULT_IDS, ScriptedRun } from "#src/run.js";

describe("the scripted proof", () => {
  for (const id of ["seen-not-durable", "ignore-history-check"] as const) {
    test(`${id}: reports only its declared invariants and the seed, replays, and passes without the fault`, () => {
      const fault = plantedFault(id);
      const proof = proveScripted(fault);
      assert.deepEqual(proof.missing, []);
      assert.deepEqual(proof.undeclared, []);
      assert.deepEqual([...proof.reported].sort(), [...fault.invariants].sort());
      assert.equal(proof.seed, 1);
      assert.ok(proof.seedReported);
      assert.deepEqual(proof.replayMismatches, []);
      assert.ok(proof.first !== null && fault.invariants.includes(proof.first.invariant as never));
      assert.ok(proof.cleanPassed);
      assert.ok(proof.passed);
    });
  }

  test("ignore-history-check is reported as a device that stays apart from the server (INV-1)", () => {
    const result = runPlanted("ignore-history-check");
    assert.ok(result.violations.length > 0);
    assert.ok(result.violations.every((violation) => violation.invariant === "INV-1"));
  });

  test("seen-not-durable is reported through INV-2's rollback holder", () => {
    const result = runPlanted("seen-not-durable");
    const clauses = result.violations.map((violation) => violation.message.split(":")[0]);
    assert.ok(clauses.includes("rollback-holder"), clauses.join(", "));
  });

  test("every built fault passes its scripted proof", () => {
    for (const fault of PLANTED_FAULTS) {
      const proof = proveScripted(fault);
      assert.ok(proof.passed, `${fault.id}: ${JSON.stringify(proof)}`);
    }
  });

  test("a proof notices a fault that reports an invariant it does not declare", () => {
    const fault = plantedFault("seen-not-durable");
    const proof = proveScripted({ ...fault, invariants: ["INV-2"] });
    assert.deepEqual(proof.undeclared, ["INV-7"]);
    assert.equal(proof.passed, false);
  });

  test("reuse-sequence's web edit names the revision its web create committed", () => {
    const fault = plantedFault("reuse-sequence");
    const run = new ScriptedRun({ devices: ["A", "B"], twin: false });
    // The steps up to the web create.
    for (const step of fault.schedule.steps.slice(0, 5)) run.apply(step);
    const g = [...run.serverTables().files.values()].find((file) => file.path === "notes/g.md");
    assert.equal(g?.latestRevision, REUSE_SEQUENCE_BASE);
    const result = runPlanted("reuse-sequence");
    assert.ok(result.violations.some((violation) => /sequence-order/.test(violation.message)));
  });
});

describe("the random search", () => {
  test("each fault is searched under one profile, among the first 200 of that profile's seeds", () => {
    assert.equal(PLANTED_SEED_BUDGET, 200);
    assert.deepEqual(Object.keys(PLANTED_PROFILES).sort(), [...PLANTED_FAULT_IDS].sort());
    const restore = profileSeeds("restore", 200);
    assert.equal(restore.length, 200);
    assert.deepEqual(restore.slice(0, 3), [7, 17, 27]);
    assert.deepEqual(profileSeeds("mixed", 6), [0, 1, 2, 3, 10, 11]);
  });

  test("a seed finds a fault only with a declared invariant the seed without the fault does not break", () => {
    assert.deepEqual(detectedInvariants(["INV-1"], ["INV-1", "INV-2"], ["INV-2"]), ["INV-1"]);
    assert.deepEqual(detectedInvariants(["INV-2"], ["INV-2", "INV-7"], ["INV-2", "INV-7"]), []);
    assert.deepEqual(detectedInvariants(["INV-6"], ["no-quiescence"], []), []);
  });

  test("ignore-history-check is found by the restore profile's random workload, without its script", () => {
    const search = searchRandom(plantedFault("ignore-history-check"), { seeds: 2, maxActions: 10 });
    assert.equal(search.profile, "restore");
    assert.equal(search.foundAt, 17);
    const last = search.verdicts.at(-1);
    assert.deepEqual(last?.detected, ["INV-1"]);
    assert.ok(!last?.withoutFault.includes("INV-1"));
  });

  test("seen-not-durable runs under the restore profile's random workload with its wrapper", () => {
    const search = searchRandom(plantedFault("seen-not-durable"), { seeds: 1, maxActions: 5 });
    assert.equal(search.profile, "restore");
    assert.equal(search.verdicts.length, 1);
    assert.equal(search.verdicts[0]?.seed, 7);
  });
});

describe("sim planted", () => {
  test("prints each fault's verdict and the true counts", async () => {
    const out: string[] = [];
    const code = await main(
      [
        "planted",
        "--fault",
        "reuse-sequence",
        "--seeds",
        "1",
        "--max-actions",
        "3",
        "--workers",
        "1",
      ],
      { out: (line) => out.push(line), err: () => {} },
    );
    assert.equal(code, 0);
    assert.ok(
      out.some((line) => /^detected reuse-sequence \[INV-6\]/.test(line)),
      out.join("\n"),
    );
    assert.equal(out.at(-1), "planted: 1 of 16 detected, 1 of 12 invariants covered");
  });

  test("refuses a fault the contract does not name", async () => {
    const err: string[] = [];
    const code = await main(["planted", "--fault", "no-such-fault"], {
      out: () => {},
      err: (line) => err.push(line),
    });
    assert.equal(code, 2);
    assert.match(err.join("\n"), /no planted fault "no-such-fault"/);
  });
});
