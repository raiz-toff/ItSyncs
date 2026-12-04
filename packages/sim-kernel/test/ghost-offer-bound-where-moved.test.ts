/**
 * Owner decision F with a move made inside a cold-start reconcile (seed 411 at 186 actions, device
 * B). Inside a running reconcile the user moves a new file from Q to I. The device never takes the
 * move in, but its reconcile finds the file at I and offers it there, the server commits the offer
 * as server file G at I, and the device is told so: it now binds I to G. The user then moves the
 * file on to N and saves a new file at I, and the device crashes, losing its waiting vault events
 * (FR-136). After the restart the device still binds I to G and finds a file there, so for it that
 * file is G: a later save there is an edit of G, and the user's delete of it is a delete of G
 * (FR-045: a real vault delete event at the path of a bound file).
 *
 * The ledger used to say the file had reached I only by a move the device never took in, so the
 * device could not know it there, and reported the delete as one the user never asked for (INV-3).
 * The acknowledged offer is the wire's own proof that the device knew the file at I.
 *
 * Still reported: the same delete with no user delete at all, with the user's delete at another
 * path, a second delete after one user delete, and the delete or edit when the offer was never
 * acknowledged, ended as a conflict copy, was made at another path, or was sent before the move.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, VaultPath } from "@obsidockd/protocol";
import {
  A,
  assertFinding,
  C2,
  C3,
  C4,
  file,
  h,
  op,
  path,
  rev,
  World,
} from "./invariant-fixtures.js";

const Q = path("daily/b.md");
const I = path("inbox.md");
const N = path("notes/b.md");
const ELSEWHERE = path("todo.md");
const G = file("G");
const RG = rev("RG");
const C5 = h("c5");

function saveNew(w: World, hash: ContentHash, at: VaultPath): void {
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: null,
    priorLocalHash: null,
  });
}

function move(w: World, from: VaultPath, to: VaultPath): void {
  w.ledger.recordUserMove({ device: A, fromPath: from, toPath: to, leavesSyncedSet: false });
}

/** Device A's reconcile reads `at` and offers what it read there. */
function offer(w: World, at: VaultPath, hash: ContentHash): void {
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: hash });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OO"),
    kind: "reconcile-offer",
    file: null,
    path: at,
    base: null,
    contentHash: hash,
  });
}

/** The server commits the offer as server file G at `at`; `told` when A receives the result. */
function offerCommitted(w: World, at: VaultPath, hash: ContentHash, told = true): void {
  w.commit({ op: "OO", rev: "RG", kind: "create", hash, file: G, path: at });
  w.decide(A, "OO", "reconcile-offer", "committed", {
    file: G,
    path: at,
    hash,
    revisions: [RG],
  });
  if (told) w.acknowledge(A, "OO", "committed", RG, hash);
}

function crashAndRestart(w: World): void {
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
}

/** Device A durably queues a delete of G and sends it. */
function deleteOfG(w: World, id = "OD"): void {
  w.ledger.recordPathOperationQueued({ device: A, files: [G], queued: [], kind: "delete" });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op(id),
    kind: "delete",
    file: G,
    path: null,
    base: RG,
    contentHash: null,
  });
}

/** Device A reads `at`, durably queues what it read as an edit of G and sends it. */
function editOfG(w: World, at: VaultPath, hash: ContentHash): void {
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: hash });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OE"),
    contentHash: hash,
    target: { file: G },
  });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: G,
    path: null,
    base: RG,
    contentHash: hash,
  });
}

/**
 * The user's file is saved at Q and moved to I inside the reconcile; the device offers it at I and
 * the offer becomes G. Then the user moves it on to N and saves a new file at I, and A crashes.
 */
function boundAtIThenReplaced(w: World, told = true): void {
  saveNew(w, C2, Q);
  w.ledger.recordReconcileStarted(A);
  move(w, Q, I);
  offer(w, I, C2);
  offerCommitted(w, I, C2, told);
  move(w, I, N);
  saveNew(w, C3, I);
  crashAndRestart(w);
}

const clauses = (w: World): string[] => w.ledger.identity.findings.map((f) => f.clause);

describe("accepted: the device's own acknowledged offer bound the path the file was moved onto", () => {
  test("the user's delete of the file saved where the offered file had been is a delete of the offered file", () => {
    const w = new World();
    boundAtIThenReplaced(w);
    w.ledger.recordUserDelete({ device: A, path: I, localHash: C3 });
    deleteOfG(w);
    assert.deepEqual(clauses(w), []);
  });

  test("a save of that file may be sent as an edit of the offered file", () => {
    const w = new World();
    boundAtIThenReplaced(w);
    editOfG(w, I, C3);
    assert.deepEqual(clauses(w), []);
  });

  test("the same when the device had queued the file's create at its first path before the move", () => {
    const w = new World();
    saveNew(w, C2, Q);
    w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C2 });
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("OC"),
      contentHash: C2,
      target: { path: Q },
    });
    w.ledger.recordReconcileStarted(A);
    move(w, Q, I);
    offer(w, I, C2);
    offerCommitted(w, I, C2);
    move(w, I, N);
    saveNew(w, C3, I);
    crashAndRestart(w);
    w.ledger.recordUserDelete({ device: A, path: I, localHash: C3 });
    deleteOfG(w);
    assert.deepEqual(clauses(w), []);
  });
});

describe("still reported", () => {
  test("a delete of the offered file with no user delete at all", () => {
    const w = new World();
    boundAtIThenReplaced(w);
    deleteOfG(w);
    assertFinding(w.ledger.identity.findings, "INV-3", "G4:unrequested-delete", /never asked/);
  });

  test("a delete of the offered file when the user deleted a file at another path", () => {
    const w = new World();
    boundAtIThenReplaced(w);
    saveNew(w, C4, ELSEWHERE);
    w.ledger.recordUserDelete({ device: A, path: ELSEWHERE, localHash: C4 });
    deleteOfG(w);
    assertFinding(w.ledger.identity.findings, "INV-3", "G4:unrequested-delete", /never asked/);
  });

  test("one user delete explains one delete operation", () => {
    const w = new World();
    boundAtIThenReplaced(w);
    w.ledger.recordUserDelete({ device: A, path: I, localHash: C3 });
    deleteOfG(w);
    assert.deepEqual(clauses(w), []);
    deleteOfG(w, "OD2");
    assertFinding(w.ledger.identity.findings, "INV-3", "G4:unrequested-delete", /OD2/);
  });

  test("the offer's result never reached the device: the delete of the new file is no delete of G", () => {
    const w = new World();
    boundAtIThenReplaced(w, false);
    w.ledger.recordUserDelete({ device: A, path: I, localHash: C3 });
    deleteOfG(w);
    assertFinding(w.ledger.identity.findings, "INV-3", "G4:unrequested-delete", /never asked/);
  });

  test("the offer's result never reached the device: the new file is no edit of G", () => {
    const w = new World();
    boundAtIThenReplaced(w, false);
    editOfG(w, I, C3);
    assertFinding(w.ledger.identity.findings, "INV-7", "G3:conflicting-link", /another logical/);
  });

  test("the offer was made and bound at the first path, before the user moved the file onto I", () => {
    const w = new World();
    saveNew(w, C2, Q);
    w.ledger.recordReconcileStarted(A);
    offer(w, Q, C2);
    offerCommitted(w, Q, C2);
    move(w, Q, I);
    move(w, I, N);
    saveNew(w, C3, I);
    crashAndRestart(w);
    w.ledger.recordUserDelete({ device: A, path: I, localHash: C3 });
    deleteOfG(w);
    assertFinding(w.ledger.identity.findings, "INV-3", "G4:unrequested-delete", /never asked/);
  });

  test("the offer at I ended as a conflict copy: the device binds no file of this work at I", () => {
    const w = new World();
    saveNew(w, C2, Q);
    w.ledger.recordReconcileStarted(A);
    move(w, Q, I);
    offer(w, I, C2);
    w.commit({ op: "OO", rev: "RG", kind: "conflict-copy", hash: C2, file: G, path: ELSEWHERE });
    w.acknowledge(A, "OO", "conflict-copy", RG, C2);
    move(w, I, N);
    saveNew(w, C3, I);
    crashAndRestart(w);
    editOfG(w, I, C3);
    assertFinding(w.ledger.identity.findings, "INV-7", "G3:conflicting-link", /another logical/);
  });

  test("bytes of a file at another path sent as an edit of the offered file", () => {
    const w = new World();
    boundAtIThenReplaced(w);
    saveNew(w, C5, ELSEWHERE);
    editOfG(w, ELSEWHERE, C5);
    assertFinding(w.ledger.identity.findings, "INV-7", "G3:conflicting-link", /another logical/);
  });

  test("the device took in the move away from I: the file saved there afterwards is a new file", () => {
    const w = new World();
    saveNew(w, C2, Q);
    w.ledger.recordReconcileStarted(A);
    move(w, Q, I);
    offer(w, I, C2);
    offerCommitted(w, I, C2);
    move(w, I, N);
    w.ledger.recordPathOperationQueued({ device: A, files: [G], queued: [], kind: "move" });
    saveNew(w, C3, I);
    crashAndRestart(w);
    w.ledger.recordUserDelete({ device: A, path: I, localHash: C3 });
    deleteOfG(w);
    assertFinding(w.ledger.identity.findings, "INV-3", "G4:unrequested-delete", /never asked/);
  });
});
