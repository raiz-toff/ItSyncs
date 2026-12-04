/**
 * INV-11 `base-content` for a removed file that was itself moved onto a vacated path (seed 34 at
 * 265 actions, device A; seed 774). While the device is down, file F's path P is emptied and another
 * file B is moved onto it (decision F2), so B's version at P continues F. The user then deletes
 * that file and saves a new one at P, which continues the deleted file in turn (decision F). The
 * device sends the new file as an edit of F on the content it last saw of F, which the server holds.
 * The removed file's content is read through the move onto the vacated path, not as its own bytes.
 *
 * Still reported: the same edit on a base holding other content, and a removed file whose
 * predecessor reached the server, which holds its own bytes.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContentHash, RevisionId } from "@obsidockd/protocol";
import { checkInv11 } from "#src/invariants/device.js";
import { A, C1, C2, C3, C4, F, file, h, op, P, path, rev, World } from "./invariant-fixtures.js";

const Q = path("notes/b.md");
const FB = file("FB");
const C5 = h("c5");
const C6 = h("c6");

function saveNew(w: World, hash: ContentHash): void {
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: hash,
    derivedFromHash: null,
    priorLocalHash: null,
  });
}

/**
 * F leaves P unobserved, B (holding C3) is moved onto P, the user deletes that file and saves a new
 * one holding C4, all while the device is down. After it starts, the device sends C4 as an edit of F
 * on `base`, and the server commits it.
 */
function movedOntoThenDeleted(base: RevisionId, extra?: (w: World) => void): World {
  const w = new World();
  w.commit({ op: "OB", rev: "RB", kind: "create", hash: C3, file: FB, path: Q });
  for (const device of [A, w.dev("B").device]) {
    w.ledger.recordSeedFile({ device, path: Q, contentHash: C3 });
  }
  w.syncDevices();
  extra?.(w);
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  w.ledger.recordUserMove({ device: A, fromPath: Q, toPath: P, leavesSyncedSet: false });
  // The user saves over the moved file; the next crash discards that save, and the file the disk
  // holds is the moved one with the saved bytes (seed 34).
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C5,
    derivedFromHash: C3,
    priorLocalHash: C3,
  });
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C5 });
  saveNew(w, C4);
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C4 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: F,
    path: P,
    base,
    contentHash: C4,
  });
  w.commit({ op: "OE", rev: "RE", kind: "edit", hash: C4 });
  w.decide(A, "OE", "edit", "committed", { base, hash: C4, revisions: [rev("RE")] });
  return w;
}

function clauses(w: World): string[] {
  return checkInv11(w.state, w.ledger).map((finding) => finding.clause);
}

test("a new file saved after the file moved onto a vacated path was deleted is an edit of the content the server holds", () => {
  const w = movedOntoThenDeleted(rev("R1"));
  assert.deepEqual(clauses(w), []);
});

test("near miss: that edit on a base holding other content is reported", () => {
  const w = movedOntoThenDeleted(rev("R2"), (x) => x.edit("B", "OBX", "R2", C6, rev("R1"), C1));
  assert.deepEqual(clauses(w), ["base-content"]);
});

test("near miss: a file that left P, not moved onto it, holds its own bytes", () => {
  // The deleted file was saved at P, not moved there, and the server holds the edit it was sent as:
  // its content is its own, so an edit on the base holding it is clean and on the older base is not.
  const w = new World();
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  saveNew(w, C2);
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OM"),
    kind: "edit",
    file: F,
    path: P,
    base: rev("R1"),
    contentHash: C2,
  });
  w.commit({ op: "OM", rev: "R2", kind: "edit", hash: C2 });
  w.decide(A, "OM", "edit", "committed", { base: rev("R1"), hash: C2, revisions: [rev("R2")] });
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
  saveNew(w, C3);
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C3 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: F,
    path: P,
    base: rev("R1"),
    contentHash: C3,
  });
  w.commit({ op: "OE", rev: "RE", kind: "edit", hash: C3 });
  w.decide(A, "OE", "edit", "committed", { base: rev("R1"), hash: C3, revisions: [rev("RE")] });
  assert.deepEqual(clauses(w), ["base-content"]);
});

test("near miss: when the moved file's bytes reached the server as an edit of F, the removed content is those bytes", () => {
  // B's file, moved onto the vacated P, was sent as an edit of F and committed (decision F2). The
  // user then deletes it and saves a new file, which the device sends on the revision holding C3.
  const w = new World();
  w.commit({ op: "OB", rev: "RB", kind: "create", hash: C3, file: FB, path: Q });
  for (const device of [A, w.dev("B").device]) {
    w.ledger.recordSeedFile({ device, path: Q, contentHash: C3 });
  }
  w.syncDevices();
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  w.ledger.recordUserMove({ device: A, fromPath: Q, toPath: P, leavesSyncedSet: false });
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C3 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OM"),
    kind: "edit",
    file: F,
    path: P,
    base: rev("R1"),
    contentHash: C3,
  });
  w.commit({ op: "OM", rev: "R2", kind: "edit", hash: C3 });
  w.decide(A, "OM", "edit", "committed", { base: rev("R1"), hash: C3, revisions: [rev("R2")] });
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C3 });
  saveNew(w, C4);
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C4 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: F,
    path: P,
    base: rev("R2"),
    contentHash: C4,
  });
  w.commit({ op: "OE", rev: "RE", kind: "edit", hash: C4 });
  w.decide(A, "OE", "edit", "committed", { base: rev("R2"), hash: C4, revisions: [rev("RE")] });
  assert.deepEqual(clauses(w), []);
});
