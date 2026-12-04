/**
 * FR-030 through a continued file (seed 1649, device A). A local file of logical file L stood at X
 * through an exclusion and, once the folder is included again, is queued as a create (decision I).
 * The user saves it, the device queues the save behind the create, and the user moves the file to
 * Y, a move the device records against the queued create. The create commits as server file G,
 * which the ledger makes the local file's own from then on: the move that took it from X is G's
 * logical file's, and so is the user's next save at Y. The queued save is answered with a
 * conflict copy H of G, so the device's local file is H: the queued move to Y and the later save
 * follow H, as behind any conflict copy.
 *
 * Still reported: a move of H to a path the user never moved the file to, the move sent again once
 * the server has it, an edit of H carrying the version G started from, and an edit of H carrying
 * another device's save.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, DeviceId, RevisionId, VaultPath } from "@obsidockd/protocol";
import { A, B, C1, C2, C3, C4, F, file, h, op, P, path, rev, World } from "./invariant-fixtures.js";

const X = path("archive/a.md");
const Y = path("notes/c.md");
const Z = path("notes/z.md");
const MOVED = path("notes/b.md");
const COPY = path("archive/a-RH.md");
const G = file("G");
const H = file("H");
const C5 = h("c5");

const clauses = (w: World) => w.ledger.identity.findings.map((finding) => finding.clause);

function save(w: World, at: VaultPath, hash: ContentHash, prior: ContentHash): void {
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: prior,
    priorLocalHash: prior,
  });
}

/**
 * F's local copy is taken to X under A's rule, the server file moves on, the rule ends, and A
 * queues the local file as a create with C1. The user saves C3, queued behind it, and moves the
 * file to Y. The create commits as G at X; the user saves C4 at Y. C3 is answered with a
 * conflict copy H of G, acknowledged.
 */
function copiedAfterMove(): World {
  const w = new World();
  const rule = w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "archive/" });
  w.commit({ op: "OM", rev: "RM", kind: "move", hash: C1, path: X });
  w.ledger.recordDelivery({ device: A, file: F, revision: rev("RM"), path: X });
  w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: X, contentHash: C1 });
  w.commit({ op: "OE", rev: "RE", kind: "edit", hash: C2, path: X });
  w.commit({ op: "OW", rev: "RW", kind: "move", hash: C2, path: MOVED });
  w.ledger.endCause(rule);
  w.ledger.recordVaultRead({ device: A, path: X, contentHash: C1 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OC"),
    contentHash: C1,
    target: { path: X },
  });
  save(w, X, C3, C1);
  w.ledger.recordVaultRead({ device: A, path: X, contentHash: C3 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OS1"),
    contentHash: C3,
    target: { queued: op("OC") },
  });
  w.ledger.recordUserMove({ device: A, fromPath: X, toPath: Y, leavesSyncedSet: false });
  w.ledger.recordPathOperationQueued({
    device: A,
    files: [],
    queued: [op("OC")],
    kind: "move",
    toPaths: [Y],
  });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OC"),
    kind: "create",
    file: null,
    path: X,
    base: null,
    contentHash: C1,
  });
  w.commit({ op: "OC", rev: "RG", kind: "create", hash: C1, file: G, path: X });
  w.decide(A, "OC", "create", "committed", { file: G, path: X, hash: C1, revisions: [rev("RG")] });
  w.acknowledge(A, "OC", "committed", rev("RG"), C1);
  save(w, Y, C4, C3);
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OS1"),
    kind: "conflict-copy",
    file: G,
    path: null,
    base: rev("RG"),
    contentHash: C3,
  });
  w.commit({
    op: "OS1",
    rev: "RH",
    kind: "conflict-copy",
    hash: C3,
    file: H,
    path: COPY,
    conflictCopyOf: G,
  });
  w.decide(A, "OS1", "conflict-copy", "conflict-copy", {
    base: rev("RG"),
    hash: C3,
    file: G,
    path: COPY,
    revisions: [rev("RH")],
  });
  w.acknowledge(A, "OS1", "conflict-copy", rev("RH"), C3);
  return w;
}

function moveOfCopy(w: World, id: string, to: VaultPath, base: RevisionId = rev("RH")): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op(id),
    kind: "move",
    file: H,
    path: to,
    base,
    contentHash: null,
  });
}

function editOfCopy(w: World, hash: ContentHash, device: DeviceId = A): void {
  w.ledger.recordOperationSent({
    device,
    operationId: op("OE"),
    kind: "edit",
    file: H,
    path: null,
    base: rev("RH"),
    contentHash: hash,
  });
}

describe("FR-030 through a continued file: the moves and saves of the copied local file follow the copy", () => {
  test("seed 1649: the user's move of the local file, queued behind the copied save, moves the copy", () => {
    const w = copiedAfterMove();
    assert.deepEqual(clauses(w), []);
    moveOfCopy(w, "OMH", Y);
    assert.deepEqual(clauses(w), []);
  });

  test("seed 1649: the user's save made in that local file after the commit is the copy's edit", () => {
    const w = copiedAfterMove();
    w.ledger.recordVaultRead({ device: A, path: Y, contentHash: C4 });
    editOfCopy(w, C4);
    assert.deepEqual(clauses(w), []);
  });

  test("near miss: the copy is moved to a path the user never moved the file to", () => {
    const w = copiedAfterMove();
    moveOfCopy(w, "OMH", Z);
    assert.deepEqual(clauses(w), ["G4:no-provenance"]);
  });

  test("near miss: the copy's move is sent again once the server has it", () => {
    const w = copiedAfterMove();
    moveOfCopy(w, "OMH", Y);
    w.commit({ op: "OMH", rev: "RMH", kind: "move", hash: C3, file: H, path: Y });
    moveOfCopy(w, "OMH2", Y, rev("RMH"));
    assert.deepEqual(clauses(w), ["G4:no-provenance"]);
  });

  test("near miss: an edit of the copy carries the version G started from", () => {
    const w = copiedAfterMove();
    w.ledger.recordVaultRead({ device: A, path: Y, contentHash: C1 });
    editOfCopy(w, C1);
    assert.deepEqual(clauses(w), ["G3:conflicting-link"]);
  });

  test("near miss: an edit of the copy carries another device's save", () => {
    const w = copiedAfterMove();
    w.ledger.recordUserSave({
      device: B,
      path: P,
      contentHash: C5,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    w.ledger.recordVaultRead({ device: B, path: P, contentHash: C5 });
    editOfCopy(w, C5, B);
    assert.deepEqual(clauses(w), ["G3:conflicting-link"]);
  });
});
