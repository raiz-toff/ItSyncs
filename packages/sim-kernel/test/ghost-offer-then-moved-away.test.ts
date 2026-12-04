/**
 * Table K row 7 judged when the offer was sent (seed 32, mixed, 140 actions, device A). A device in
 * a reconcile offers the local file where the user keeps it, the file's own server file being
 * elsewhere, and the server commits the offer as a brand-new file there (seed 196,
 * ghost-offer-binds-new-file). The user may move the local file away after the device sent the
 * offer and before the server commits it. The offer was still made where the user kept the file,
 * so the new server file is explained the same way; it joins the old file's family. Under decision
 * AL (2026-11-24) the device binds the new server file where the user moved the offered file, so
 * the file the user moved away is the new file's logical file from then on (seed 763;
 * ghost-new-file-follows-user).
 *
 * Still reported: an offer at a path the file had already left when the offer was sent, an offer
 * at a path the file never had, and a create (no reconcile offer) in the same shape.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContentHash, VaultPath } from "@obsidockd/protocol";
import { A, C1, C2, C3, F, file, op, P, path, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const AWAY = path("archive/a.md");
const Q = path("daily/b.md");
const NEVER = path("notes/never.md");

function clauses(w: World): string[] {
  return w.ledger.identity.findings.map((finding) => finding.clause);
}

/** The user saves C2 at P on A and A reads it; another device moved F away on the server. */
function savedAndMovedOnServer(w: World): void {
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  w.commit({ op: "OM", rev: "RM", kind: "move", hash: C1, path: AWAY });
}

function send(
  w: World,
  kind: "reconcile-offer" | "create",
  at: VaultPath,
  hash: ContentHash = C2,
): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OF"),
    kind,
    file: null,
    path: at,
    base: null,
    contentHash: hash,
    ...(kind === "reconcile-offer" ? { fromQueuedOperation: false } : {}),
  });
}

function userMovesAway(w: World): void {
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
}

function commitAsNewFile(w: World, at: VaultPath, hash: ContentHash = C2): string | null {
  w.commit({ op: "OF", rev: "RG", kind: "create", hash, file: G, path: at });
  const explained = w.ledger.identity.explanationOf(rev("RG"));
  return explained === null ? null : String(explained);
}

test("seed 32: the user moves the file away after the offer was sent and before it commits", () => {
  const w = new World();
  savedAndMovedOnServer(w);
  send(w, "reconcile-offer", P);
  userMovesAway(w);
  assert.ok(commitAsNewFile(w, P) !== null, "the offer's new file is explained");
  assert.deepEqual(clauses(w), []);
  const identity = w.ledger.identity;
  const old = identity.linkOf(F);
  assert.ok(old !== null && identity.familyOf(old).has(G), "G is in the old file's family");
  assert.notEqual(identity.linkOf(G), old, "G3 stays one-to-one");
  assert.equal(
    identity.occupant(A, Q)?.logical,
    identity.linkOf(G),
    "decision AL: the moved file is the new file's",
  );
});

test("near miss: the file had left the path before the offer was sent", () => {
  const w = new World();
  savedAndMovedOnServer(w);
  userMovesAway(w);
  send(w, "reconcile-offer", P);
  commitAsNewFile(w, P);
  assert.notDeepEqual(clauses(w), [], "an offer where the user no longer keeps the file");
});

test("near miss: an offer at a path the file never had", () => {
  const w = new World();
  savedAndMovedOnServer(w);
  send(w, "reconcile-offer", NEVER);
  userMovesAway(w);
  commitAsNewFile(w, NEVER);
  assert.notDeepEqual(clauses(w), []);
});

test("near miss: a create, not a reconcile offer, in the same shape", () => {
  const w = new World();
  savedAndMovedOnServer(w);
  send(w, "create", P);
  userMovesAway(w);
  commitAsNewFile(w, P);
  assert.ok(clauses(w).includes("G5:unexplained-revision"), JSON.stringify(clauses(w)));
});

// Seed 1310: the same when the user's move took the file out of the synced set.

function userMovesOut(w: World): void {
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: true });
}

/** A queues and sends the delete of the new file, marked moved out of the synced set. */
function deleteNewFile(w: World, id = "OD"): void {
  w.ledger.recordPathOperationQueued({ device: A, files: [G], queued: [], kind: "delete" });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op(id),
    kind: "delete",
    file: G,
    path: null,
    base: rev("RG"),
    contentHash: null,
  });
}

test("seed 1310: a move out of the synced set after the offer was sent asks for the new file's delete", () => {
  const w = new World();
  savedAndMovedOnServer(w);
  send(w, "reconcile-offer", P);
  userMovesOut(w);
  assert.ok(commitAsNewFile(w, P) !== null);
  deleteNewFile(w);
  assert.deepEqual(clauses(w), []);
});

test("seed 1310 near miss: it asks for one delete only", () => {
  const w = new World();
  savedAndMovedOnServer(w);
  send(w, "reconcile-offer", P);
  userMovesOut(w);
  commitAsNewFile(w, P);
  deleteNewFile(w);
  deleteNewFile(w, "OD2");
  assert.deepEqual(clauses(w), ["G4:unrequested-delete"]);
});

test("seed 1310 near miss: no move of the user's, a move inside the synced set, or one under a rule that covered the file", () => {
  for (const move of ["none", "inside", "under-rule"] as const) {
    const w = new World();
    savedAndMovedOnServer(w);
    send(w, "reconcile-offer", P);
    if (move === "under-rule") {
      w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
      userMovesOut(w);
    }
    if (move === "inside") userMovesAway(w);
    assert.ok(commitAsNewFile(w, P) !== null, move);
    deleteNewFile(w);
    assert.deepEqual(clauses(w), ["G4:unrequested-delete"], move);
  }
});

test("seed 1310 near miss: what the user saved where the move out took the file is no edit of the new file", () => {
  const w = new World();
  savedAndMovedOnServer(w);
  send(w, "reconcile-offer", P);
  userMovesOut(w);
  commitAsNewFile(w, P);
  w.ledger.recordUserSave({
    device: A,
    path: Q,
    contentHash: C3,
    derivedFromHash: C2,
    priorLocalHash: C2,
  });
  w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C3 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: G,
    path: null,
    base: rev("RG"),
    contentHash: C3,
  });
  assert.deepEqual(clauses(w), ["G3:conflicting-link"]);
});

test("seed 1310 near miss: a move out made before the offer was sent asks for no delete of the new file", () => {
  const w = new World();
  savedAndMovedOnServer(w);
  userMovesOut(w);
  send(w, "reconcile-offer", P);
  commitAsNewFile(w, P);
  deleteNewFile(w);
  assert.notDeepEqual(clauses(w), []);
});
