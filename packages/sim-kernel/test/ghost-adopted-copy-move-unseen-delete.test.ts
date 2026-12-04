/**
 * FR-030 with rule G9 and owner decisions C and F (seed 1573): after a conflict copy took the
 * device's local file over as copy G, the device fetches the original F again, so one logical file
 * stands at two paths of the device. The user moves G's file to X, the device takes the move in
 * and goes down, and the user deletes the file at X while it is down: the device never takes that
 * delete in, so for the device G's file is still bound at X, missing, and the delete asks nothing
 * of it. A later move of F's file from P is of the other local file, so the move of G to X is still
 * to be sent once F's move was carried out.
 *
 * Still reported: the same once the device took the delete in (the existing near miss in
 * `ghost-adopted-copy-move-beside-original`); the later move made from X, where G's file was bound;
 * a move of G to a path the user never moved it to; a move of G sent again.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { FileId, RevisionId, VaultPath } from "@obsidockd/protocol";
import { A, B, C1, C2, C3, F, file, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const Q = path("notes/a-copy.md");
const X = path("notes/x.md");
const Y = path("todo.md");
const Z = path("daily/z.md");
const RG1 = rev("RG1");

/** A's C2 ends as copy G at Q; A moves its file there and fetches F's current C3 at P. */
function adopted(): World {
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
  w.decide(A, "O3", "conflict-copy", "conflict-copy", { base: R1, hash: C2, revisions: [RG1] });
  w.acknowledge(A, "O3", "conflict-copy", RG1, C2);
  w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: Q, contentHash: C2 });
  w.ledger.recordDelivery({ device: A, file: F, revision: rev("R2"), path: P });
  w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C3 });
  return w;
}

function userMove(w: World, fromPath: VaultPath, toPath: VaultPath): void {
  w.ledger.recordUserMove({ device: A, fromPath, toPath, leavesSyncedSet: false });
}

function sendMove(w: World, id: string, of: FileId, base: RevisionId, to: VaultPath): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op(id),
    kind: "move",
    file: of,
    path: to,
    base,
    contentHash: null,
  });
}

function carriedOut(w: World, id: string, of: FileId, base: RevisionId, to: VaultPath): void {
  sendMove(w, id, of, base, to);
  const hash = of === F ? C3 : C2;
  w.commit({ op: id, rev: `R-${id}`, kind: "move", hash, file: of, path: to });
}

/**
 * The user moves G's file from Q to X and the device queues the move; it goes down, the user
 * deletes the file at X, and, as `seen` says, the device takes that delete in or never does.
 */
function movedThenDeleted(seen: boolean): World {
  const w = adopted();
  userMove(w, Q, X);
  w.ledger.recordPathOperationQueued({ device: A, files: [G], queued: [], kind: "move" });
  w.ledger.judgeUnobserved(A);
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.recordUserDelete({ device: A, path: X, localHash: C2 });
  w.ledger.recordDeviceRestart(A);
  if (seen) {
    w.ledger.recordPathOperationQueued({ device: A, files: [G], queued: [], kind: "delete" });
  }
  w.ledger.judgeUnobserved(A);
  return w;
}

const clauses = (w: World): string[] => w.ledger.identity.findings.map((f) => f.clause);
const REPORTED = ["G4:no-provenance"];

describe("decisions C and F, G9: a copy's file whose delete the device never took in stood where it was", () => {
  test("seed 1573 shape: the original's later move is carried out first, then the copy's is sent", () => {
    const w = movedThenDeleted(false);
    userMove(w, P, Y);
    carriedOut(w, "MF", F, rev("R2"), Y);
    sendMove(w, "MG", G, RG1, X);
    assert.deepEqual(clauses(w), []);
  });

  test("near miss: the device took the delete in", () => {
    const w = movedThenDeleted(true);
    userMove(w, P, Y);
    carriedOut(w, "MF", F, rev("R2"), Y);
    sendMove(w, "MG", G, RG1, X);
    assert.deepEqual(clauses(w), REPORTED);
  });

  test("near miss: the later move was made from X, where the copy's file was bound", () => {
    const w = movedThenDeleted(false);
    w.ledger.recordUserSave({
      device: A,
      path: X,
      contentHash: C1,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    userMove(w, X, Y);
    carriedOut(w, "MF", F, rev("R2"), Y);
    sendMove(w, "MG", G, RG1, X);
    assert.deepEqual(clauses(w), REPORTED);
  });

  test("near miss: the device sends the copy to a path the user never moved it to", () => {
    const w = movedThenDeleted(false);
    userMove(w, P, Y);
    carriedOut(w, "MF", F, rev("R2"), Y);
    sendMove(w, "MG", G, RG1, Z);
    assert.deepEqual(clauses(w), REPORTED);
  });

  test("near miss: the copy's move is sent again once the server has it", () => {
    const w = movedThenDeleted(false);
    userMove(w, P, Y);
    carriedOut(w, "MF", F, rev("R2"), Y);
    carriedOut(w, "MG", G, RG1, X);
    sendMove(w, "MG2", G, rev("R-MG"), X);
    assert.deepEqual(clauses(w), REPORTED);
  });
});
