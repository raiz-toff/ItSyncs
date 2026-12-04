/**
 * Decision F with two local files of one logical file (seed 2619, device C). One stands at Q, and
 * the other at P. While the device is down the user moves the one at Q to X and deletes it there,
 * and saves the one at P. Nothing of the moved file is left, so the file at P, which nothing moved,
 * stays the logical file's, and its edit traces. Still split off: a moved file that still stands
 * where the user put it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { A, C1, C2, F, op, P, path, rev, World } from "./invariant-fixtures.js";

const Q = path("daily/a.md");
const X = path("inbox.md");

function shape(ends: "deleted" | "stands"): World {
  const w = new World();
  w.commit({ op: "OB", rev: "R2", kind: "move", hash: C1, path: Q });
  w.ledger.recordDelivery({ device: A, file: F, revision: rev("R2"), path: Q });
  w.ledger.recordLocalWrite({ device: A, path: Q, contentHash: C1 });
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
  w.ledger.recordUserMove({ device: A, fromPath: Q, toPath: X, leavesSyncedSet: false });
  if (ends === "deleted") w.ledger.recordUserDelete({ device: A, path: X, localHash: C1 });
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
  return w;
}

test("the moved file was deleted, so the file at the other path stays the logical file's", () => {
  const w = shape("deleted");
  assert.equal(w.ledger.identity.occupant(A, P)?.logical, w.ledger.identity.linkOf(F));
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: F,
    path: P,
    base: rev("R2"),
    contentHash: C2,
  });
  assert.deepEqual(
    w.ledger.identity.findings.map((f) => f.clause),
    [],
  );
});

test("near miss: the moved file still stands where the user put it, and is the new one", () => {
  const w = shape("stands");
  assert.notEqual(w.ledger.identity.occupant(A, X)?.logical, w.ledger.identity.linkOf(F));
  assert.equal(w.ledger.identity.occupant(A, P)?.logical, w.ledger.identity.linkOf(F));
});

test("near miss: a lone local file moved unseen is still the new one where it is", () => {
  const w = new World();
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: X, leavesSyncedSet: false });
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
  assert.notEqual(w.ledger.identity.occupant(A, X)?.logical, w.ledger.identity.linkOf(F));
});
