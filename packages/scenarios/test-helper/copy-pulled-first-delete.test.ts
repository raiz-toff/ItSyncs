/**
 * Decision C left open, settled 2026-11-22 as option A2: B pulls copy G, made by A's conflict copy
 * of C2, before its own conflict copy of C2 comes back `already-present` naming G (FR-030). While
 * B's copy is outstanding, B's user saves C5 and deletes the file, so the save and the delete are
 * queued behind the copy and go to G. The file the pull wrote at G's path is not the user's; it is
 * removed only once G's delete commits (INV-3). The end state equals the acknowledgement-first
 * order: G deleted everywhere, F holding C3 at its path on B, no stray file, and nothing reported.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { BASELINE_PATH } from "#src/baseline.js";
import { copyPulledFirst } from "./copy-pulled-first.js";

const C3 = "content three";
const C5 = "content five";
const F: string = BASELINE_PATH;

test("FR-030, FR-143, INV-3: a copy pulled before the device's own copy names it, whose delete is queued, is deleted with no stray file", () => {
  const world = copyPulledFirst();
  world.deviceB.edit(F, C5);
  world.deviceB.remove(F);
  world.settle();

  const ledger = world.run.ledger;
  const sentByB = ledger.log.sent.filter((sent) => sent.device === "B");
  const copyFromB = sentByB.find((sent) => sent.kind === "conflict-copy");
  assert.ok(copyFromB !== undefined, "B pushed a conflict copy");
  world.expect.outcome(copyFromB.operationId, "already-present");
  const truth = world.truth();
  const b = truth.devices.find((device) => device.device === "B");
  assert.ok(b !== undefined);
  assert.deepEqual(
    b.files.map((file) => file.path),
    [F],
    "B holds only F: the pulled copy's local file is gone",
  );
  world.expect.serverFile(F).toHold(C3);
  world.expect.deviceFile("B", F).toHold(C3);
  // Nothing is reported for B, whose leftover is removed only after G's delete entry reached it,
  // nor for A, which made G, adopted its own local file as G, and removed that file when G's delete
  // entry reached it (docs/repros/adopted-copy-deleted-elsewhere.mjs).
  const violations = world.finish().violations;
  assert.deepEqual(
    violations.map((v) => `${v.invariant} ${v.message}`),
    [],
  );
});
