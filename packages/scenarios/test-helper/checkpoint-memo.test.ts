/**
 * The checkpoint memo changes how much a checkpoint reads and checks, never what it finds (T262).
 *
 * The same schedule runs twice, with the memo and with every checkpoint reading all true state and
 * running every check afresh. It covers a seeded vault, user edits, creates and a folder move, a
 * device whose planted fault sends a delete the user never asked for (which breaks INV-3), a device
 * that loses its state and reconciles, and a server that comes back from an old copy. Both runs must record the same violations, at the same steps and in the same
 * order, and end in the same state.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { toSeq, utf8Encode, type VaultPath } from "@obsidockd/protocol";
import {
  type DeviceMachine,
  plantedFault,
  type RunResult,
  ScriptedRun,
} from "@obsidockd/sim-kernel";
import { seedBaseline } from "#src/baseline.js";
import { seedSyncedFiles } from "#src/vault-seed.js";

const path = (value: string) => value as VaultPath;

function runSchedule(checkpointMemo: boolean): { result: RunResult; run: ScriptedRun } {
  // A device that turns each bound file a scan misses into a delete the user never asked for.
  const deviceMachine = plantedFault("missing-becomes-delete").device?.() as DeviceMachine;
  const run = new ScriptedRun({
    deferDeviceStart: true,
    checkpointMemo,
    twin: false,
    deviceMachine,
  });
  seedBaseline(run);
  run.apply({ kind: "crash", node: "A" });
  run.apply({ kind: "crash", node: "B" });
  seedSyncedFiles(run, {
    count: 30,
    path: (index) => `seeded/${String(index).padStart(2, "0")}.md`,
    content: (index) => `seeded note ${index}`,
    devices: ["A", "B"],
  });
  run.apply({ kind: "restart", node: "A" });
  run.apply({ kind: "restart", node: "B" });
  run.apply({ kind: "settle" });
  for (let index = 1; index <= 4; index += 1) {
    run.apply({
      kind: "save",
      device: "A",
      path: path(`seeded/0${index}.md`),
      content: utf8Encode(`edited ${index}`),
      derived: "local",
    });
    run.apply({
      kind: "save",
      device: "B",
      path: path(`fresh/${index}.md`),
      content: utf8Encode(`fresh ${index}`),
      derived: "none",
    });
  }
  run.apply({ kind: "settle" });
  run.apply({
    kind: "move",
    device: "B",
    fromPath: path("fresh"),
    toPath: path("moved"),
    folder: true,
  });
  run.apply({ kind: "settle" });
  // The user deletes a file on A while A is down, so the planted fault sends a delete for another.
  run.apply({ kind: "crash", node: "A" });
  run.apply({ kind: "delete", device: "A", path: path("seeded/10.md") });
  run.apply({ kind: "restart", node: "A" });
  run.apply({ kind: "settle" });
  run.apply({ kind: "wipe-device", device: "A" });
  run.apply({ kind: "restart", node: "A" });
  run.apply({ kind: "settle" });
  // The server comes back from its copy at the baseline, losing everything since.
  run.apply({ kind: "rollback-server", toSeq: toSeq(100n) });
  run.apply({ kind: "settle" });
  return { result: run.finish(), run };
}

test("checkpoints find the same violations, at the same steps, with and without the memo", () => {
  const { result: remembered, run: rememberedRun } = runSchedule(true);
  const { result: fresh, run: freshRun } = runSchedule(false);
  assert.ok(remembered.violations.length > 0, "the schedule must break an invariant");
  assert.deepEqual(remembered.violations, fresh.violations);
  assert.equal(remembered.finalStateDigest, fresh.finalStateDigest);
  assert.equal(remembered.steps, fresh.steps);
  assert.equal(remembered.traceDigest, fresh.traceDigest);
  // What the kernel saw the doubles do, read in full or from what changed, is the same record.
  assert.deepEqual(rememberedRun.ledger.log, freshRun.ledger.log);
});
