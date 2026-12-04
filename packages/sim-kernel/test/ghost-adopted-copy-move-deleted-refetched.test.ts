/**
 * FR-030 with rule G9 (user-choices seed 819, device C): a conflict copy took the device's local file
 * over as copy G. The user moves G's file to X and deletes it there, and the device takes both in but
 * cannot send them yet. The server moves the original F to X and the device writes F there, and the
 * user moves that file on. F's move is sent first: it is of the other local file, so G's move to X, and
 * its delete behind it, are still to be sent.
 *
 * Still reported: the same when the device wrote nothing at X after the delete, when the
 * later move starts elsewhere (the near miss of `ghost-adopted-copy-move-unseen-delete`), and when
 * G's move is sent again.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { FileId, RevisionId, VaultPath } from "@obsidockd/protocol";
import { A, B, C1, C2, C3, F, file, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const Q = path("notes/a-copy.md");
const X = path("notes/x.md");
const Y = path("todo.md");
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

interface Shape {
  /** The device writes F's file at X after the delete. */
  readonly written?: boolean;
  /** Where the later move starts. */
  readonly from?: VaultPath;
  readonly again?: boolean;
}

function run(shape: Shape): string[] {
  const { written = true, from = X, again = false } = shape;
  const w = adopted();
  userMove(w, Q, X);
  w.ledger.recordPathOperationQueued({ device: A, files: [G], queued: [], kind: "move" });
  w.ledger.judgeUnobserved(A);
  w.ledger.recordUserDelete({ device: A, path: X, localHash: C2 });
  w.ledger.recordPathOperationQueued({ device: A, files: [G], queued: [], kind: "delete" });
  w.ledger.judgeUnobserved(A);
  w.ledger.recordDelivery({ device: A, file: F, revision: rev("R2"), path: X });
  if (written) {
    w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: X, contentHash: C3 });
    w.ledger.recordLocalWrite({ device: A, path: X, contentHash: C3 });
  }
  userMove(w, from, Y);
  carriedOut(w, "MF", F, rev("R2"), Y);
  if (again) carriedOut(w, "MG", G, RG1, X);
  sendMove(w, again ? "MG2" : "MG", G, again ? rev("R-MG") : RG1, X);
  return w.ledger.identity.findings.map((f) => f.clause);
}

const REPORTED = ["G4:no-provenance"];

describe("G9: the original fetched where the deleted copy was is another local file", () => {
  test("seed 819: the original's later move is carried out first, then the copy's is sent", () => {
    assert.deepEqual(run({}), []);
  });

  test("near miss: the device wrote nothing there after the delete", () => {
    assert.deepEqual(run({ written: false }), REPORTED);
  });

  test("near miss: the later move starts elsewhere", () => {
    assert.deepEqual(run({ from: P, written: false }), REPORTED);
  });

  test("near miss: the copy's move is sent again once the server has it", () => {
    assert.deepEqual(run({ again: true }), REPORTED);
  });
});
