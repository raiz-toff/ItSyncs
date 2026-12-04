/**
 * FR-030 (seeds 2523, 1649 and 2869): after a conflict copy whose original the device holds no
 * content of, the device keeps the user's local file as the copy G at the user's own path, which
 * G's server line never had, and sends the user's later saves there to G. The user then deletes that
 * local file, or moves it out of the synced set, and the device sends a delete of G. It is the
 * user's: the version taken away is one the device had acknowledged as an edit of G, or a later save
 * of it. The INV-3 trace and G4 accept it.
 *
 * Still reported: no edit of G was acknowledged from that local file before the delete was sent, the
 * device had written other content over it, G also had a local file of its own, the user took away
 * another file, the device never took the delete in, a second delete for one user action, and a
 * rename of it inside a folder the device excluded (decision BE, seed 1270).
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, VaultPath } from "@obsidockd/protocol";
import { checkInv3 } from "#src/invariants/journal.js";
import {
  A,
  B,
  C1,
  C2,
  C3,
  C4,
  F,
  file,
  h,
  op,
  P,
  path,
  R1,
  rev,
  World,
} from "./invariant-fixtures.js";

const C5 = h("c5");
const G = file("G");
const COPY = path("notes/a-copy.md");
const X = path("notes/x.md");
const Y = path("notes/y.md");
const OUT = path("daily/a.md");
const RG1 = rev("RG1");
const RG2 = rev("RG2");

function userSave(w: World, at: VaultPath, hash: ContentHash, from: ContentHash | null): void {
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: from,
    priorLocalHash: from,
  });
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: hash });
}

/** A's C2 over F ends as copy G; the user then saves C4 over it, still at P, sent as G's edit. */
function copied(): World {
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
  userSave(w, P, C4, C2);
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
  return w;
}

/** The same, with A's edit of G acknowledged. */
function uploaded(): World {
  const w = copied();
  w.acknowledge(A, "O4", "committed", RG2, C4);
  return w;
}

function userDelete(w: World, at: VaultPath, localHash: ContentHash): void {
  w.ledger.recordUserDelete({ device: A, path: at, localHash });
}

function move(w: World, fromPath: VaultPath, toPath: VaultPath, out: ContentHash | null): void {
  w.ledger.recordUserMove({
    device: A,
    fromPath,
    toPath,
    leavesSyncedSet: out !== null,
    localHash: out,
  });
}

function sendDelete(w: World, id = "O5"): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op(id),
    kind: "delete",
    file: G,
    path: COPY,
    base: RG2,
    contentHash: null,
  });
}

const clauses = (w: World) => w.ledger.identity.findings.map((f) => f.clause);
const REPORTED = ["G4:unrequested-delete"];

describe("a user delete of the adopted copy kept at the original's path (FR-030)", () => {
  test("the user deletes the local file the device had been sending to the copy", () => {
    const w = uploaded();
    userDelete(w, P, C4);
    sendDelete(w);
    assert.deepEqual(clauses(w), []);
  });

  test("seed 2523 shape: the user renames it first", () => {
    const w = uploaded();
    move(w, P, Y, null);
    userDelete(w, Y, C4);
    sendDelete(w);
    assert.deepEqual(clauses(w), []);
  });

  test("seed 1649 shape: the user saves once more and moves it out of the synced set", () => {
    const w = uploaded();
    userSave(w, P, C5, C4);
    move(w, P, OUT, C5);
    sendDelete(w);
    assert.deepEqual(clauses(w), []);
  });

  test("the commit of that delete is traced to the user (INV-3)", () => {
    const w = uploaded();
    userDelete(w, P, C4);
    sendDelete(w);
    w.commit({
      op: "O5",
      rev: "RG3",
      kind: "delete",
      hash: C4,
      file: G,
      path: COPY,
      state: "deleted",
    });
    w.decide(A, "O5", "delete", "committed", {
      base: RG2,
      file: G,
      path: COPY,
      revisions: [rev("RG3")],
    });
    assert.deepEqual(checkInv3(w.state, w.ledger), []);
  });

  test("still reported: the same user delete used twice", () => {
    const w = uploaded();
    userDelete(w, P, C4);
    sendDelete(w);
    sendDelete(w, "O6");
    assert.deepEqual(clauses(w), REPORTED);
  });

  test("still reported: the edit of the copy was acknowledged only after the delete was sent", () => {
    const w = copied();
    userDelete(w, P, C4);
    sendDelete(w);
    w.acknowledge(A, "O4", "committed", RG2, C4);
    assert.deepEqual(clauses(w), REPORTED);
  });

  test("still reported: the device had written the original's content over it", () => {
    const w = uploaded();
    w.ledger.recordDelivery({ device: A, file: F, revision: rev("R2"), path: P });
    w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C3 });
    userDelete(w, P, C3);
    sendDelete(w);
    assert.deepEqual(clauses(w), REPORTED);
  });

  test("still reported: the copy also had a local file of its own, which the user kept", () => {
    const w = uploaded();
    w.ledger.recordDelivery({ device: A, file: G, revision: RG2, path: COPY });
    w.ledger.recordLocalWrite({ device: A, path: COPY, contentHash: C4 });
    userDelete(w, P, C4);
    sendDelete(w);
    assert.deepEqual(clauses(w), REPORTED);
  });

  test("still reported: the user deleted another file", () => {
    const w = uploaded();
    userSave(w, X, C5, null);
    userDelete(w, X, C5);
    sendDelete(w);
    assert.deepEqual(clauses(w), REPORTED);
  });

  test("still reported: the device never took the delete in (decision F)", () => {
    const w = uploaded();
    userDelete(w, P, C4);
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.judgeUnobserved(A);
    sendDelete(w);
    assert.deepEqual(clauses(w), REPORTED);
  });

  test("still reported: a rename inside a folder the device excluded (decision BE, seed 1270)", () => {
    const w = uploaded();
    w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
    move(w, P, Y, C4);
    sendDelete(w);
    assert.deepEqual(clauses(w), REPORTED);
  });
});
