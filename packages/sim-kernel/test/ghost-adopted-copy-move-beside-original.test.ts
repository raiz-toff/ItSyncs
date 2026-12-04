/**
 * FR-030 with rule G9 (seeds 1232, 1503, 2173): after a conflict copy took the device's local file
 * over as copy G, the device fetches the original F again, so one logical file stands at two paths
 * of the device. The user's move of one of them is not a later move of the other: the move of G is
 * still to be sent after a move of F, made later, was carried out, and the other way round.
 *
 * Still reported: a move of F to where the user put G's file; an older rename of G's file sent after
 * a newer one was carried out, whatever server file that named; a move of G sent again; a move of a
 * file that had left the device, or that the later move replaced.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { FileId, RevisionId, VaultPath } from "@obsidockd/protocol";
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

const clauses = (w: World): string[] => w.ledger.identity.findings.map((f) => f.clause);
const REPORTED = ["G4:no-provenance"];

describe("FR-030, G9: a move of the adopted copy and a move of the original are of two local files", () => {
  test("seed 1232 shape: the original's later move is carried out first, then the copy's is sent", () => {
    const w = adopted();
    userMove(w, Q, X);
    userMove(w, P, Y);
    carriedOut(w, "MF", F, rev("R2"), Y);
    carriedOut(w, "MG", G, RG1, X);
    assert.deepEqual(clauses(w), []);
  });

  test("seed 1503 shape: the copy's file was renamed several times, each sent in order", () => {
    const w = adopted();
    userMove(w, Q, X);
    userMove(w, X, Z);
    userMove(w, P, Y);
    carriedOut(w, "MF", F, rev("R2"), Y);
    carriedOut(w, "MG1", G, RG1, X);
    carriedOut(w, "MG2", G, rev("R-MG1"), Z);
    assert.deepEqual(clauses(w), []);
  });

  test("the copy's file was written by a pulled edit of G between the two moves", () => {
    const w = adopted();
    userMove(w, Q, X);
    w.ledger.recordLocalWrite({ device: A, path: X, contentHash: C4 });
    userMove(w, P, Y);
    carriedOut(w, "MF", F, rev("R2"), Y);
    carriedOut(w, "MG", G, RG1, X);
    assert.deepEqual(clauses(w), []);
  });

  test("near miss: the device sends the original to where the user put the copy's file", () => {
    const w = adopted();
    userMove(w, Q, X);
    userMove(w, P, Y);
    carriedOut(w, "MF", F, rev("R2"), Y);
    sendMove(w, "MF2", F, rev("R-MF"), X);
    assert.deepEqual(clauses(w), REPORTED);
  });

  test("near miss: an older rename of the copy's file after its newer one was carried out", () => {
    const w = adopted();
    userMove(w, Q, X);
    userMove(w, X, Z);
    carriedOut(w, "MG2", G, RG1, Z);
    sendMove(w, "MG1", G, rev("R-MG2"), X);
    assert.deepEqual(clauses(w), REPORTED);
  });

  test("near miss: the newer rename of the same local file was carried out for the original", () => {
    const w = adopted();
    userMove(w, Q, X);
    userMove(w, X, Z);
    carriedOut(w, "MF", F, rev("R2"), Z);
    sendMove(w, "MG", G, RG1, X);
    assert.deepEqual(clauses(w), REPORTED);
  });

  test("near miss: the copy's move is sent again once the server has it", () => {
    const w = adopted();
    userMove(w, Q, X);
    userMove(w, P, Y);
    carriedOut(w, "MG", G, RG1, X);
    carriedOut(w, "MF", F, rev("R2"), Y);
    sendMove(w, "MG2", G, rev("R-MG"), X);
    assert.deepEqual(clauses(w), REPORTED);
  });

  test("near miss: the user deleted the copy's file before moving the original", () => {
    const w = adopted();
    userMove(w, Q, X);
    w.ledger.recordUserDelete({ device: A, path: X, localHash: C2 });
    userMove(w, P, Y);
    carriedOut(w, "MF", F, rev("R2"), Y);
    sendMove(w, "MG", G, RG1, X);
    assert.deepEqual(clauses(w), REPORTED);
  });

  test("near miss: the device removed the copy's file before the user moved the original", () => {
    const w = adopted();
    userMove(w, Q, X);
    w.ledger.recordLocalRemoval(A, X);
    userMove(w, P, Y);
    carriedOut(w, "MF", F, rev("R2"), Y);
    sendMove(w, "MG", G, RG1, X);
    assert.deepEqual(clauses(w), REPORTED);
  });

  test("near miss: the user moved the original onto the copy's file and then on", () => {
    const w = adopted();
    userMove(w, Q, X);
    userMove(w, P, X);
    userMove(w, X, Y);
    carriedOut(w, "MF", F, rev("R2"), Y);
    sendMove(w, "MG", G, RG1, X);
    assert.deepEqual(clauses(w), REPORTED);
  });
});
