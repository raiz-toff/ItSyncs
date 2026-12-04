/**
 * Owner decision F (2026-11-22) with a file passing through (seed 119, crash-heavy, 47 actions,
 * device C). While the device is down the user deletes the file at P, moves another file H from Q
 * onto P and back to Q, and later saves a new file at P. For the device H never moved, so P simply
 * lost its file: the new file continues the deleted one, as decision F says, and the device may
 * send it as an edit of F. The checker follows what the device saw, not the last file to pass.
 *
 * Still reported: the same edit when the device took in the delete of F before it went down.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContentHash } from "@obsidockd/protocol";
import type { UserSave } from "../src/ghost/ledger.js";
import { A, C1, C2, C3, F, op, P, path, R1, World } from "./invariant-fixtures.js";

const Q = path("archive/q.md");

function crash(w: World): void {
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
}

function restart(w: World): void {
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
}

function saveNew(w: World, at: typeof P, hash: ContentHash): UserSave {
  return w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: null,
    priorLocalHash: null,
  });
}

/** A reads the new file at P and sends it as an edit of F, which commits. */
function editOfF(w: World): string[] {
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C3 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: F,
    path: P,
    base: R1,
    contentHash: C3,
  });
  return w.ledger.identity.findings.map((f) => f.clause);
}

test("decision F: a new file saved where the deleted file was continues it, though another file passed through while down", () => {
  const w = new World();
  saveNew(w, Q, C2);
  crash(w);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  w.ledger.recordUserMove({ device: A, fromPath: Q, toPath: P, leavesSyncedSet: false });
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
  restart(w);
  saveNew(w, P, C3);
  assert.deepEqual(editOfF(w), []);
});

test("still reported: the same edit when the delete was taken in before the crash", () => {
  const w = new World();
  saveNew(w, Q, C2);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  w.ledger.recordPathOperationQueued({ device: A, files: [F], queued: [], kind: "delete" });
  crash(w);
  w.ledger.recordUserMove({ device: A, fromPath: Q, toPath: P, leavesSyncedSet: false });
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
  restart(w);
  saveNew(w, P, C3);
  assert.deepEqual(editOfF(w), ["G3:conflicting-link"]);
});

// INV-11 reads a continuing save as derived from what the device last saw at the path (seeds 100,
// 119, 135 at full length): the deleted file's bytes, never those of the file that passed through.
test("decision F: the continuing save records the deleted file's leaving, not the passing file's", () => {
  const w = new World();
  saveNew(w, Q, C2);
  crash(w);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  w.ledger.recordUserMove({ device: A, fromPath: Q, toPath: P, leavesSyncedSet: false });
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
  restart(w);
  const save = saveNew(w, P, C3);
  const left = w.ledger.identity.continuedFrom(save.version);
  assert.equal(left?.contentHash, C1);
  assert.equal(left?.logical, w.ledger.identity.linkOf(F));
});

test("unchanged: with no file passing through, the continuing save records the deleted file's leaving", () => {
  const w = new World();
  crash(w);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  restart(w);
  const save = saveNew(w, P, C3);
  assert.equal(w.ledger.identity.continuedFrom(save.version)?.contentHash, C1);
});

test("unchanged: a save at a path whose delete the device took in continues nothing", () => {
  const w = new World();
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  w.ledger.recordPathOperationQueued({ device: A, files: [F], queued: [], kind: "delete" });
  crash(w);
  restart(w);
  const save = saveNew(w, P, C3);
  assert.equal(w.ledger.identity.continuedFrom(save.version), null);
});
