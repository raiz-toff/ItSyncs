/**
 * FR-030 in the ledger (seed 428, high-sequence, 78 actions, device C). The device's edit of F ends
 * as conflict copy G: the device moves the user's local file to G's path and binds G there, then
 * fetches F at F's own path. The ledger keeps the adopted copy under F's logical file, so that
 * logical file now stands at two paths on the device. A save in the adopted copy is G's work; it
 * says nothing about where F's own file is. In the seed the user then moved F's own file while the
 * device was down and saved in the adopted copy; the device created the moved file where it found
 * it, and the ledger no longer had the logical file there.
 *
 * Kept as before: a save in the adopted copy still continues the logical file and still goes to G;
 * with F's own file not on the device the adopted copy is where the logical file is; a copy the
 * user moved elsewhere, and a file the device moved with no acknowledged copy behind it, move the
 * path with a save as before.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContentHash, VaultPath } from "@obsidockd/protocol";
import { A, C1, C2, C3, C4, F, file, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const COPY = path("notes/a-copy.md");
const Q = path("notes/q.md");

function clauses(w: World): string[] {
  return w.ledger.identity.findings.map((finding) => finding.clause);
}

function save(w: World, at: VaultPath, hash: ContentHash, from: ContentHash): void {
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: from,
    priorLocalHash: from,
  });
}

/** A saves C2 over F at P and queues it as an edit of F. */
function editOfF(w: World): void {
  save(w, P, C2, C1);
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("O2"),
    contentHash: C2,
    target: { file: F },
  });
}

/** A's conflict copy O2 of C2, committed as G at COPY and acknowledged. */
function copied(w: World): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("O2"),
    kind: "conflict-copy",
    file: F,
    path: null,
    base: R1,
    contentHash: C2,
  });
  w.commit({ op: "O2", rev: "RG", kind: "conflict-copy", hash: C2, file: G, path: COPY });
  w.decide(A, "O2", "conflict-copy", "conflict-copy", {
    base: R1,
    hash: C2,
    revisions: [rev("RG")],
  });
  w.acknowledge(A, "O2", "conflict-copy", rev("RG"), C2);
}

/** FR-030: the device moves the user's file to the copy's path. */
function adopt(w: World): void {
  w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: COPY, contentHash: C2 });
}

/** The device fetches F's current revision and writes it at F's own path. */
function fetchOwn(w: World): void {
  w.ledger.recordDelivery({ device: A, file: F, revision: R1, path: P });
  w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C1 });
}

function adoptedWithOwn(): World {
  const w = new World();
  editOfF(w);
  copied(w);
  adopt(w);
  fetchOwn(w);
  return w;
}

function logicalOfF(w: World) {
  const logical = w.ledger.identity.linkOf(F);
  assert.ok(logical !== null);
  return logical;
}

test("FR-030 (seed 428): a save in the adopted copy leaves the logical file's own file where it is", () => {
  const w = adoptedWithOwn();
  assert.equal(w.ledger.identity.pathOf(logicalOfF(w), A), P);
  save(w, COPY, C3, C2);
  assert.equal(w.ledger.identity.pathOf(logicalOfF(w), A), P);
  assert.deepEqual(clauses(w), []);
});

test("FR-030 (seed 428): the own file the user moved is still found where the user put it after a save in the adopted copy", () => {
  const w = adoptedWithOwn();
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
  save(w, COPY, C3, C2);
  assert.equal(w.ledger.identity.pathOf(logicalOfF(w), A), Q);
  // The device finds the moved file at Q and sends it from there.
  w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C1 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OQ"),
    kind: "reconcile-offer",
    file: null,
    path: Q,
    base: null,
    contentHash: C1,
  });
  assert.deepEqual(clauses(w), []);
});

test("kept: a save in the adopted copy continues the logical file and goes to the copy file", () => {
  const w = adoptedWithOwn();
  save(w, COPY, C3, C2);
  assert.equal(w.ledger.identity.occupant(A, COPY)?.logical, logicalOfF(w));
  w.ledger.recordVaultRead({ device: A, path: COPY, contentHash: C3 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: G,
    path: null,
    base: rev("RG"),
    contentHash: C3,
  });
  assert.deepEqual(clauses(w), []);
});

test("kept: with the logical file's own file not on the device, the adopted copy is where it is", () => {
  const w = new World();
  editOfF(w);
  copied(w);
  adopt(w);
  save(w, COPY, C3, C2);
  assert.equal(w.ledger.identity.pathOf(logicalOfF(w), A), COPY);
});

test("kept: a save in a copy the user moved elsewhere moves the path as before", () => {
  const w = adoptedWithOwn();
  w.ledger.recordUserMove({ device: A, fromPath: COPY, toPath: Q, leavesSyncedSet: false });
  save(w, Q, C3, C2);
  assert.equal(w.ledger.identity.pathOf(logicalOfF(w), A), Q);
});

test("kept: a save in a file the device moved with no acknowledged copy behind it moves the path as before", () => {
  const w = new World();
  editOfF(w);
  adopt(w);
  fetchOwn(w);
  save(w, COPY, C3, C2);
  assert.equal(w.ledger.identity.pathOf(logicalOfF(w), A), COPY);
});

test("kept: a save in the logical file's own file moves nothing either way", () => {
  const w = adoptedWithOwn();
  save(w, COPY, C3, C2);
  save(w, P, C4, C1);
  assert.equal(w.ledger.identity.pathOf(logicalOfF(w), A), P);
  assert.equal(w.ledger.identity.occupant(A, P)?.logical, logicalOfF(w));
});
