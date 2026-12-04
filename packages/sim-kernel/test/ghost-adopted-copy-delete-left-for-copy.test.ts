/**
 * FR-030 (seed 3870): the device keeps the user's local file as conflict copy G at the user's own
 * path and sends the saves there to G, and it fetches the original F to another path. The user
 * deletes both local files. The device sends F's delete first. It is the delete of F's local file,
 * and the older one, of the file the device had been sending to G, is left for G's own delete.
 *
 * Still reported: a delete of both files for one user delete, and a third delete for two.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, FileId, RevisionId, VaultPath } from "@obsidockd/protocol";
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
const COPY = path("notes/a-copy.md");
const X = path("notes/x.md");
const RG1 = rev("RG1");
const RG2 = rev("RG2");

/** A's C2 over F ended as copy G, kept at P, and A's C4 over it is G's; F itself, at X, holds C3. */
function world(): World {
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
  w.commit({ op: "O3", rev: "RG1", kind: "conflict-copy", hash: C2, file: G, path: COPY });
  w.decide(A, "O3", "conflict-copy", "conflict-copy", { base: R1, hash: C2, revisions: [RG1] });
  w.acknowledge(A, "O3", "conflict-copy", RG1, C2);
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C4,
    derivedFromHash: C2,
    priorLocalHash: C2,
  });
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C4 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("O4"),
    kind: "edit",
    file: G,
    path: null,
    base: RG1,
    contentHash: C4,
  });
  w.commit({ op: "O4", rev: "RG2", kind: "edit", hash: C4, file: G, path: COPY });
  w.decide(A, "O4", "edit", "committed", {
    base: RG1,
    hash: C4,
    file: G,
    path: COPY,
    revisions: [RG2],
  });
  w.acknowledge(A, "O4", "committed", RG2, C4);
  w.commit({ op: "O-RM", rev: "R3", kind: "move", hash: C3, path: X, origin: "web" });
  w.ledger.recordDelivery({ device: A, file: F, revision: rev("R3"), path: X });
  w.ledger.recordLocalWrite({ device: A, path: X, contentHash: C3 });
  return w;
}

function userDelete(w: World, at: VaultPath, localHash: ContentHash): void {
  w.ledger.recordUserDelete({ device: A, path: at, localHash });
}

function send(w: World, id: string, of: FileId, base: RevisionId): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op(id),
    kind: "delete",
    file: of,
    path: null,
    base,
    contentHash: null,
  });
}

const clauses = (w: World) => w.ledger.identity.findings.map((f) => f.clause);
const REPORTED = ["G4:unrequested-delete"];

describe("user deletes of an adopted copy and of its original (FR-030, seed 3870)", () => {
  test("the original's delete, sent first, leaves the copy's for the copy", () => {
    const w = world();
    userDelete(w, P, C4);
    userDelete(w, X, C3);
    send(w, "O5", F, rev("R3"));
    send(w, "O6", G, RG2);
    assert.deepEqual(clauses(w), []);
  });

  test("the same in the other order", () => {
    const w = world();
    userDelete(w, P, C4);
    userDelete(w, X, C3);
    send(w, "O5", G, RG2);
    send(w, "O6", F, rev("R3"));
    assert.deepEqual(clauses(w), []);
  });

  test("still reported: deletes of both files for the delete of one", () => {
    const w = world();
    userDelete(w, X, C3);
    send(w, "O5", F, rev("R3"));
    send(w, "O6", G, RG2);
    assert.deepEqual(clauses(w), REPORTED);
  });

  test("still reported: a third delete for two user deletes", () => {
    const w = world();
    userDelete(w, P, C4);
    userDelete(w, X, C3);
    send(w, "O5", F, rev("R3"));
    send(w, "O6", G, RG2);
    send(w, "O7", G, RG2);
    assert.deepEqual(clauses(w), REPORTED);
  });
});
