/**
 * Decision AD (2026-11-23, seeds 402, 416; checker audit A1 finding 3). A user move racing a remote
 * delete: the move can no longer be applied to the deleted server file, so the device keeps the
 * user's file where the user moved it, as a create of the unchanged bytes. The audit's test holds
 * that an old rename, long committed and acknowledged, no longer lets a device bring back a file
 * another user deleted. These are the cases next to it: the create is still accepted when the
 * server never had the file at that path after the user moved it there, and still reported when it
 * had.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { RevisionId, VaultPath } from "@obsidockd/protocol";
import { A, B, C1, E1, F, file, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const X = path("notes/x.md");
const Y = path("notes/y.md");

/** A's user renames the file; with `committed`, A's move is sent, committed and acknowledged. */
function renameOnA(w: World, from: VaultPath, to: VaultPath, committed: string | null): void {
  w.ledger.recordUserMove({ device: A, fromPath: from, toPath: to, leavesSyncedSet: false });
  if (committed === null) return;
  w.ledger.recordOperationSent({
    device: A,
    operationId: op(`O-${committed}`),
    kind: "move",
    file: F,
    path: to,
    base: R1,
    contentHash: null,
  });
  w.commit({ op: `O-${committed}`, rev: committed, kind: "move", hash: C1, path: to });
  w.decide(A, `O-${committed}`, "move", "committed", {
    base: R1,
    path: to,
    revisions: [rev(committed)],
  });
  w.acknowledge(A, `O-${committed}`, "committed", rev(committed), C1);
}

/** B's user deletes F where the server has it; the delete commits and reaches A. */
function deletedByB(w: World, at: VaultPath, base: RevisionId, revName: string): void {
  w.ledger.recordUserDelete({ device: B, path: at, localHash: C1 });
  w.ledger.recordOperationSent({
    device: B,
    operationId: op(`O-${revName}`),
    kind: "delete",
    file: F,
    path: at,
    base,
    contentHash: null,
  });
  w.commit({
    op: `O-${revName}`,
    rev: revName,
    kind: "delete",
    hash: C1,
    path: at,
    state: "deleted",
  });
  w.decide(B, `O-${revName}`, "delete", "committed", { base, path: at, revisions: [rev(revName)] });
  w.ledger.recordDelivery({ device: A, file: F, revision: rev(revName), path: at });
}

/** A sends a create of the unchanged bytes at `at`, committed as new file G. */
function recreatedByA(w: World, at: VaultPath): void {
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: C1 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("O-create"),
    kind: "create",
    file: null,
    path: at,
    base: null,
    contentHash: C1,
  });
  w.commit({ op: "O-create", rev: "G1", kind: "create", hash: C1, file: G, path: at });
  w.decide(A, "O-create", "create", "committed", {
    file: G,
    path: at,
    hash: C1,
    revisions: [rev("G1")],
  });
}

/** B applies A's committed rename, then its user moves the file on; that move commits and reaches A. */
function movedOnByB(w: World, from: VaultPath, to: VaultPath, base: RevisionId, revName: string) {
  w.ledger.recordDelivery({ device: B, file: F, revision: base, path: from });
  w.ledger.recordLocalMove({ device: B, fromPath: P, toPath: from, contentHash: C1 });
  w.ledger.recordUserMove({ device: B, fromPath: from, toPath: to, leavesSyncedSet: false });
  w.ledger.recordOperationSent({
    device: B,
    operationId: op(`O-${revName}`),
    kind: "move",
    file: F,
    path: to,
    base,
    contentHash: null,
  });
  w.commit({ op: `O-${revName}`, rev: revName, kind: "move", hash: C1, path: to });
  w.decide(B, `O-${revName}`, "move", "committed", { base, path: to, revisions: [rev(revName)] });
  w.acknowledge(B, `O-${revName}`, "committed", rev(revName), C1);
  w.ledger.recordDelivery({ device: A, file: F, revision: rev(revName), path: to });
  w.ledger.recordLocalMove({ device: A, fromPath: from, toPath: to, contentHash: C1 });
}

const clauses = (w: World): string[] =>
  w.ledger.identity.findings.map((f) => `${f.invariant} ${f.clause}`);

describe("decision AD: a create where the user moved the file as a remote delete arrived", () => {
  test("near miss: the rename was not committed when B's delete of the file at P committed", () => {
    const w = new World();
    renameOnA(w, P, X, null);
    deletedByB(w, P, R1, "R2");
    recreatedByA(w, X);
    assert.deepEqual(clauses(w), []);
    const logical = w.ledger.identity.linkOf(F);
    assert.ok(logical !== null && w.ledger.identity.familyOf(logical).has(G));
  });

  test("near miss: an old committed rename to X, B moves the file on to Y, and A's user moves it back to X as B's delete at Y arrives", () => {
    const w = new World();
    renameOnA(w, P, X, "R2");
    movedOnByB(w, X, Y, rev("R2"), "R3");
    renameOnA(w, Y, X, null);
    deletedByB(w, Y, rev("R3"), "R4");
    recreatedByA(w, X);
    assert.deepEqual(clauses(w), []);
  });

  test("still reported: an old committed rename to X, B moves the file on to Y and deletes it there, and A re-creates it at X", () => {
    const w = new World();
    renameOnA(w, P, X, "R2");
    w.ledger.recordDelivery({ device: B, file: F, revision: rev("R2"), path: X });
    w.ledger.recordLocalMove({ device: B, fromPath: P, toPath: X, contentHash: C1 });
    w.ledger.recordUserMove({ device: B, fromPath: X, toPath: Y, leavesSyncedSet: false });
    w.ledger.recordOperationSent({
      device: B,
      operationId: op("O-R3"),
      kind: "move",
      file: F,
      path: Y,
      base: rev("R2"),
      contentHash: null,
    });
    w.commit({ op: "O-R3", rev: "R3", kind: "move", hash: C1, path: Y });
    w.decide(B, "O-R3", "move", "committed", { base: rev("R2"), path: Y, revisions: [rev("R3")] });
    deletedByB(w, Y, rev("R3"), "R4");
    recreatedByA(w, X);
    assert.deepEqual(clauses(w), ["INV-2 G5:unexplained-revision"]);
  });
});

/**
 * Seed 2502 at 51 actions, device B: the web deletes F and the owner restores it before A reaches
 * the delete. A's user moves the file while A is still applying the pulled page.
 */
describe("decision AD: the deleted file was restored before the device reached the delete", () => {
  function restored(options: {
    /** The user moves the file before A takes the delete in, or after, or never. */
    readonly move: "before" | "after" | "never";
    readonly takenIn?: boolean;
    /** The server had the file at X after the delete. */
    readonly restoredAt?: VaultPath;
  }): World {
    const w = new World();
    w.ledger.recordOwnerAction({ action: "restore-file", target: R1 });
    deletedByB(w, P, R1, "R2");
    const deletedSeq = w.ledger.revision(rev("R2"))?.seq;
    assert.ok(deletedSeq !== undefined);
    const at = options.restoredAt ?? P;
    w.commit({ op: "O-R3", rev: "R3", kind: "restore", hash: C1, path: at, origin: "restore" });
    w.ledger.recordDelivery({ device: A, file: F, revision: rev("R3"), path: at });
    if (options.move === "before") renameOnA(w, P, X, null);
    if (options.takenIn ?? true) {
      w.ledger.recordEntryApplied({ device: A, epoch: E1, seq: deletedSeq });
    }
    if (options.move === "after") renameOnA(w, P, X, null);
    recreatedByA(w, X);
    return w;
  }
  const g1 = (w: World) => w.ledger.identity.explanationOf(rev("G1"));

  test("the user moved it before the device took the delete in", () => {
    const w = restored({ move: "before" });
    assert.equal(g1(w), "device-operation");
    const logical = w.ledger.identity.linkOf(F);
    assert.ok(logical !== null && w.ledger.identity.familyOf(logical).has(G));
  });

  test("near miss: the user moved it once the delete was taken in", () => {
    assert.equal(g1(restored({ move: "after" })), null);
  });

  test("near miss: the device never took the delete in", () => {
    assert.equal(g1(restored({ move: "before", takenIn: false })), null);
  });

  test("near miss: the restore put the file at the create's path", () => {
    assert.equal(g1(restored({ move: "before", restoredAt: X })), null);
  });

  test("near miss: the user never moved it there", () => {
    assert.equal(g1(restored({ move: "never" })), null);
  });
});
