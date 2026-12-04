/**
 * FR-030 applied twice (seed 129, mixed-version, 119 actions, device C). A's edit of F ends as
 * conflict copy G, and A's local file becomes G. A's next save, sent as an edit of G, is stale too
 * and ends as conflict copy H of G, so the local file becomes H, and the save after that is sent
 * as an edit of H. The ledger keeps all those saves under F's logical file, so H holds them as a
 * copy of a copy of F.
 *
 * Still reported: the edit of H before A's second copy was acknowledged, and an edit of H carrying
 * another file's bytes.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContentHash } from "@obsidockd/protocol";
import { A, C1, C2, C3, C4, F, file, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const H = file("H");
const COPY = path("notes/a-copy.md");
const COPY2 = path("notes/a-copy-copy.md");
const Q = path("notes/q.md");

function clauses(w: World): string[] {
  return w.ledger.identity.findings.map((finding) => finding.clause);
}

function save(w: World, at: typeof P, hash: ContentHash, from: ContentHash | null): void {
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: from,
    priorLocalHash: from,
  });
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: hash });
}

/** A's edit of F with C2 ends as conflict copy G at COPY, and the local file moves there. */
function firstCopy(w: World): void {
  save(w, P, C2, C1);
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("O2"),
    contentHash: C2,
    target: { file: F },
  });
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
  w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: COPY, contentHash: C2 });
}

/** A's next save C3 is recorded as an edit of G. */
function secondSave(w: World): void {
  save(w, COPY, C3, C2);
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("O3"),
    contentHash: C3,
    target: { file: G },
  });
}

/** A's next save C3, an edit of G, ends as conflict copy H of G at COPY2. */
function secondCopy(w: World, acknowledged = true, moved = true): void {
  if (moved) secondSave(w);
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("O3"),
    kind: "conflict-copy",
    file: G,
    path: null,
    base: rev("RG"),
    contentHash: C3,
  });
  w.commit({ op: "O3", rev: "RH", kind: "conflict-copy", hash: C3, file: H, path: COPY2 });
  w.decide(A, "O3", "conflict-copy", "conflict-copy", {
    base: rev("RG"),
    hash: C3,
    revisions: [rev("RH")],
  });
  if (!acknowledged) return;
  w.acknowledge(A, "O3", "conflict-copy", rev("RH"), C3);
  if (moved)
    w.ledger.recordLocalMove({ device: A, fromPath: COPY, toPath: COPY2, contentHash: C3 });
}

function editOfH(w: World, hash: ContentHash): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("O4"),
    kind: "edit",
    file: H,
    path: null,
    base: rev("RH"),
    contentHash: hash,
  });
}

test("FR-030: a save after a copy of a copy goes to the second copy", () => {
  const w = new World();
  firstCopy(w);
  secondCopy(w);
  assert.deepEqual(clauses(w), []);
  save(w, COPY2, C4, C3);
  editOfH(w, C4);
  assert.deepEqual(clauses(w), []);
});

test("still reported: the edit of the second copy before the device's second copy was acknowledged", () => {
  const w = new World();
  firstCopy(w);
  secondCopy(w, false);
  save(w, COPY, C4, C3);
  editOfH(w, C4);
  assert.deepEqual(clauses(w), ["G3:conflicting-link"]);
});

test("still reported: an edit of the second copy carrying another file's bytes", () => {
  const w = new World();
  firstCopy(w);
  secondCopy(w);
  save(w, Q, C4, null);
  editOfH(w, C4);
  assert.deepEqual(clauses(w), ["G3:conflicting-link"]);
});

// Owner decision C: a move of the content follows the copy, also the copy of a copy.

function moveSent(w: World, of: typeof G, base: string): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OM"),
    kind: "move",
    file: of,
    path: Q,
    base: rev(base),
    contentHash: null,
  });
}

test("decision C: the user's move of the local file after a copy of a copy is a move of the second copy", () => {
  const w = new World();
  firstCopy(w);
  secondCopy(w);
  w.ledger.recordUserMove({ device: A, fromPath: COPY2, toPath: Q, leavesSyncedSet: false });
  moveSent(w, H, "RH");
  assert.deepEqual(clauses(w), []);
});

test("still reported: a move of the second copy the user never made", () => {
  const w = new World();
  firstCopy(w);
  secondCopy(w);
  moveSent(w, H, "RH");
  assert.deepEqual(clauses(w), ["G4:no-provenance"]);
});

// Owner decision G: a delete queued behind the copied operation follows the copy, also the copy
// of a copy.

/** The user deletes the local file while the edit of G is still queued; it then ends as copy H. */
function deletedBehindSecondCopy(w: World): void {
  firstCopy(w);
  secondSave(w);
  w.ledger.recordUserDelete({ device: A, path: COPY, localHash: C3 });
  secondCopy(w, true, false);
}

function deleteSent(w: World, of: typeof G, base: string): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OD"),
    kind: "delete",
    file: of,
    path: null,
    base: rev(base),
    contentHash: null,
  });
}

test("decision G: a delete queued behind the second copied operation deletes the second copy", () => {
  const w = new World();
  deletedBehindSecondCopy(w);
  deleteSent(w, H, "RH");
  assert.deepEqual(clauses(w), []);
});

test("still reported: that delete sent for the original file", () => {
  const w = new World();
  deletedBehindSecondCopy(w);
  deleteSent(w, F, "R1");
  assert.deepEqual(clauses(w), ["G4:unrequested-delete"]);
});

/**
 * Seed 793 at full length, device C. After the first copy A holds two local files of F's logical
 * file: the copy G at COPY, and F itself fetched again at P. A's next save of the copy is stale
 * and is sent as a conflict copy, H. Before H is acknowledged the user deletes both local files.
 * The delete of the copy's file was queued behind the copied save and follows it to H (owner
 * decision G). The delete of F's own file at P was never behind that copy: it deletes F.
 */
function bothLocalFilesDeleted(w: World, fetched = true): void {
  firstCopy(w);
  if (fetched) {
    w.ledger.recordDelivery({ device: A, file: F, revision: R1, path: P });
    w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C1 });
  }
  secondSave(w);
  w.ledger.recordUserDelete({ device: A, path: COPY, localHash: C3 });
  if (fetched) w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  secondCopy(w, true, false);
}

function sendDeleteOf(w: World, id: string, target: typeof F, base: string): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op(id),
    kind: "delete",
    file: target,
    path: null,
    base: rev(base),
    contentHash: null,
  });
}

test("owner decision G (seed 793): with the copy's file and the original's file both deleted, each delete names its own file", () => {
  const w = new World();
  bothLocalFilesDeleted(w);
  sendDeleteOf(w, "O5", H, "RH");
  assert.deepEqual(clauses(w), [], "the delete queued behind the copied save follows the copy");
  sendDeleteOf(w, "O6", F, "R1");
  assert.deepEqual(clauses(w), [], "the delete of the original's own local file deletes it");
});

test("still reported: a delete of the original when only the copy's file was deleted behind the copy", () => {
  const w = new World();
  bothLocalFilesDeleted(w, false);
  sendDeleteOf(w, "O6", F, "R1");
  assert.deepEqual(clauses(w), ["G4:unrequested-delete"]);
});

test("still reported: a second delete of the original after its one delete was used", () => {
  const w = new World();
  bothLocalFilesDeleted(w);
  sendDeleteOf(w, "O5", H, "RH");
  sendDeleteOf(w, "O6", F, "R1");
  sendDeleteOf(w, "O7", F, "R1");
  assert.deepEqual(clauses(w), ["G4:unrequested-delete"]);
});
