/**
 * SP-371, FR-142: a scenario can land a disk edit inside the next plain-file step at a path, after
 * the step has checked the file and before it replaces it. The edit is a step of the schedule, so
 * the run replays, and the ledger records the disk change when it lands, so the server's later
 * commit of those bytes, here by the startup disk check after a crash, is explained (G5) and the run
 * passes.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256ContentHash, utf8Encode, type VaultPath } from "@obsidockd/protocol";
import { SERVER_NODE } from "#src/network.js";
import { runScripted, SCRIPTED_VAULT, ScriptedRun } from "#src/run.js";

const N = "n.md" as VaultPath;
const LANDED = utf8Encode("landed mid-step");

function landedRun(): ScriptedRun {
  const run = new ScriptedRun({ devices: ["A"] });
  run.apply({ kind: "save", device: "A", path: N, content: utf8Encode("one"), derived: "none" });
  run.apply({ kind: "settle" });
  run.serverStore.landEditAfterCheck(SCRIPTED_VAULT, N, LANDED);
  run.apply({ kind: "save", device: "A", path: N, content: utf8Encode("two"), derived: "local" });
  run.apply({ kind: "settle" });
  return run;
}

test("SP-371: an edit landing inside a plain-file step survives and is recorded as a disk change", () => {
  const run = landedRun();
  assert.deepEqual(run.serverStore.userRead(SCRIPTED_VAULT, N), LANDED, "the landed edit survives");
  const hash = sha256ContentHash(LANDED);
  assert.ok(
    run.ledger.log.diskMutations.some(
      (mutation) =>
        mutation.path === N && mutation.disk.kind === "file" && mutation.disk.contentHash === hash,
    ),
    "the ledger records the landed edit as a disk change",
  );
  // The server's startup disk check decides the landed edit.
  run.apply({ kind: "crash", node: SERVER_NODE });
  run.apply({ kind: "restart", node: SERVER_NODE });
  run.apply({ kind: "settle" });
  const result = run.finish();
  assert.equal(result.status, "passed", JSON.stringify(result.status === "passed" ? null : result));
});

test("SP-371: the landed edit is a schedule step, so the run replays the same way", () => {
  const run = landedRun();
  run.apply({ kind: "crash", node: SERVER_NODE });
  run.apply({ kind: "restart", node: SERVER_NODE });
  run.apply({ kind: "settle" });
  const schedule = run.schedule();
  assert.ok(
    schedule.steps.some((step) => step.kind === "seed" && step.method === "landEditAfterCheck"),
  );
  run.finish();
  assert.equal(runScripted(schedule).status, "passed");
});
