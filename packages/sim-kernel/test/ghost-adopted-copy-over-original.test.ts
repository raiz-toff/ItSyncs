/**
 * Decision F2 with FR-030 (seed 5031, mixed, device B): the device's edit of F ended as conflict copy G,
 * adopted at Q, and F's own file was written at P: one logical file at both paths. While the device is
 * down the user deletes the file at P, saves the adopted copy at Q and moves it onto P. The device
 * binds P to F and finds other bytes there, so it sends them as an edit of F. Still reported: the
 * device took the delete in, and the user did not delete the file at P.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  A,
  B,
  C1,
  C2,
  C3,
  C4,
  F,
  file,
  op,
  P,
  path,
  R1,
  rev,
  World,
} from "./invariant-fixtures.js";

const G = file("G");
const Q = path("notes/a-copy.md");

interface Options {
  readonly deleteTakenIn?: boolean;
  readonly deleted?: boolean;
}

function run({ deleteTakenIn = false, deleted = true }: Options = {}): string[] {
  const w = new World();
  w.userEdit(A, "O2", C2, R1, C1);
  w.edit(B, "OB", "R2", C3, R1, C1);
  w.decide(A, "O2", "edit", "stale", { base: R1, hash: C2 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("O3"),
    kind: "conflict-copy",
    file: F,
    path: null,
    base: R1,
    contentHash: C2,
  });
  w.commit({ op: "O3", rev: "RG1", kind: "conflict-copy", hash: C2, file: G, path: Q });
  w.acknowledge(A, "O3", "conflict-copy", rev("RG1"), C2);
  w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: Q, contentHash: C2 });
  w.ledger.recordDelivery({ device: A, file: F, revision: rev("R2"), path: P });
  w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C3 });
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
  if (deleted) w.ledger.recordUserDelete({ device: A, path: P, localHash: C3 });
  else w.ledger.recordLocalRemoval(A, P);
  if (deleteTakenIn) {
    w.ledger.recordPathOperationQueued({ device: A, kind: "delete", files: [F], queued: [] });
  }
  w.ledger.recordUserSave({
    device: A,
    path: Q,
    contentHash: C4,
    derivedFromHash: C2,
    priorLocalHash: C2,
  });
  w.ledger.recordUserMove({ device: A, fromPath: Q, toPath: P, leavesSyncedSet: false });
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C4 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: F,
    path: null,
    base: rev("R2"),
    contentHash: C4,
  });
  return w.ledger.identity.findings.filter((f) => f.message.includes("OE")).map((f) => f.clause);
}

test("seed 5031: the adopted copy moved onto its original's path is the original's edit", () => {
  assert.deepEqual(run(), []);
});

for (const [name, options] of [
  ["the device took the delete in", { deleteTakenIn: true }],
  ["the user did not delete the file at the path", { deleted: false }],
] as [string, Options][]) {
  test(`still reported: ${name}`, () => {
    assert.deepEqual(run(options), ["G3:conflicting-link"]);
  });
}
