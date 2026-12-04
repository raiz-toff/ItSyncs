/**
 * Decision F2 behind a conflict copy, with a delete (seed 3701, device B). Device A has a queued edit
 * of F at P. While A is down the user takes F's local file from P and moves synced file B onto it, so
 * after the restart the file at P continues F (decision F2). The user deletes it there. The queued
 * edit ends as conflict copy G, and the delete, queued behind it, follows the copy (decision G). It
 * traces to the user's delete at P, as a delete of a save made at P would.
 *
 * Still reported: the same delete of G when A took the delete and the move in, so the file at P is
 * file B; when the user deleted another file; when the user deleted nothing; and a second one.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkInv3 } from "#src/invariants/journal.js";
import { A, B, C1, C2, C3, F, file, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const Q = path("notes/b.md");
const Z = path("daily/z.md");
const FB = file("FB");
const G = file("G");
const COPY = path("notes/a-copy.md");
const RG = rev("RG");

interface Shape {
  /** Whether A was down while the user moved file B onto P. */
  readonly down?: boolean;
  readonly deleted?: "at-path" | "another" | "nothing";
}

function deletedBehindEdit(shape: Shape = {}): World {
  const { down = true, deleted = "at-path" } = shape;
  const w = new World();
  w.commit({ op: "OB", rev: "RB", kind: "create", hash: C3, file: FB, path: Q });
  for (const device of [A, B]) w.ledger.recordSeedFile({ device, path: Q, contentHash: C3 });
  w.syncDevices();
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OF"),
    contentHash: C2,
    target: { file: F },
  });
  if (down) {
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.judgeUnobserved(A);
  }
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Z, leavesSyncedSet: false });
  w.ledger.recordUserMove({ device: A, fromPath: Q, toPath: P, leavesSyncedSet: false });
  if (down) {
    w.ledger.recordDeviceRestart(A);
    w.ledger.judgeUnobserved(A);
  }
  if (deleted === "at-path") w.ledger.recordUserDelete({ device: A, path: P, localHash: C3 });
  if (deleted === "another") w.ledger.recordUserDelete({ device: A, path: Z, localHash: C2 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OC"),
    kind: "conflict-copy",
    file: F,
    path: null,
    base: R1,
    contentHash: C2,
  });
  w.commit({ op: "OC", rev: "RG", kind: "conflict-copy", hash: C2, file: G, path: COPY });
  w.acknowledge(A, "OC", "conflict-copy", RG, C2);
  return w;
}

function deleteOfG(w: World, id = "OD"): string[] {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op(id),
    kind: "delete",
    file: G,
    path: COPY,
    base: RG,
    contentHash: null,
  });
  return w.ledger.identity.findings
    .map((finding) => finding.clause)
    .filter((clause) => clause === "G4:unrequested-delete");
}

describe("decisions F2 and G: the delete of a file moved unseen onto the path follows the copy", () => {
  test("the user's delete at the path explains the delete of the copy, and its commit", () => {
    const w = deletedBehindEdit();
    assert.deepEqual(deleteOfG(w), []);
    w.commit({
      op: "OD",
      rev: "RG2",
      kind: "delete",
      hash: C2,
      file: G,
      path: COPY,
      state: "deleted",
    });
    assert.deepEqual(
      checkInv3(w.state, w.ledger).map((f) => f.clause),
      [],
    );
  });

  test("still reported: the device took the moves in, so the file at the path is the other file", () => {
    assert.deepEqual(deleteOfG(deletedBehindEdit({ down: false })), ["G4:unrequested-delete"]);
  });

  test("still reported: the user deleted the moved-away file, a new one for the device", () => {
    assert.deepEqual(deleteOfG(deletedBehindEdit({ deleted: "another" })), [
      "G4:unrequested-delete",
    ]);
  });

  test("still reported: the user deleted nothing", () => {
    assert.deepEqual(deleteOfG(deletedBehindEdit({ deleted: "nothing" })), [
      "G4:unrequested-delete",
    ]);
  });

  test("still reported: a second delete for one ask", () => {
    const w = deletedBehindEdit();
    deleteOfG(w);
    assert.deepEqual(deleteOfG(w, "OD2"), ["G4:unrequested-delete"]);
  });
});
