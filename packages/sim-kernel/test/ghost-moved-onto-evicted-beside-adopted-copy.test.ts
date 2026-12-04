/**
 * FR-119 with owner decision F2, beside an adopted conflict copy (FR-030; seed 418, high-sequence,
 * 90 actions, device A). The device's edit of F ended as conflict copy G: the user's local file is
 * G's, and the device fetched F's own file at P. The ledger keeps the adopted copy under F's logical
 * file. The harness then makes F's own file disappear from P (a scripted disappearance), the user
 * moves a file the device never knew onto P, and saves once more in the adopted copy. The device
 * takes none of that in. At its next scan it still binds P to F and finds other bytes there, so it
 * sends them as an edit of F (ghost-moved-onto-evicted).
 *
 * The save in the adopted copy changes nothing for the device: it binds the copy's path to G, so
 * F's own file is nowhere on it, exactly as with no such save. But the ledger then has F's logical
 * file at the copy's path, and two guards refused the fold. The checker now accepts the edit when
 * the only place the logical file stands on the device is its adopted copy, proved from the
 * harness's record of the device's acknowledged copy operation.
 *
 * Still reported: the same edit when nothing disappeared, when what disappeared was the adopted
 * copy itself, when no copy was acknowledged to this device, when the file standing at the other
 * path is no longer the copied content, when F's own file left by a user delete instead, when the
 * device holds F's own file at another path, when F's own file had reached the path only by a
 * move the device never took in, when the device reports F missing at P (decision AA), and when
 * the device took the move in.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, VaultPath } from "@obsidockd/protocol";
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

const G = file("G");
const COPY = path("notes/a-copy.md");
/** Where a file the device never knew is first saved. */
const NEW = path("notes/new.md");
const MOVED = path("archive/a.md");
const COPY2 = path("notes/a-copy-2.md");
const C5 = h("c5");

const clauses = (w: World) => w.ledger.identity.findings.map((f) => f.clause);

function save(w: World, at: VaultPath, hash: ContentHash, from: ContentHash | null): void {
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

/** A's conflict copy O2 of C2, committed as G at COPY, and acknowledged to A unless told not to. */
function copied(w: World, acknowledged = true): void {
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
  if (acknowledged) w.acknowledge(A, "O2", "conflict-copy", rev("RG"), C2);
}

/** The adopted copy stands at COPY and F's own file, fetched, at P. */
function adoptedWithOwn(acknowledged = true): World {
  const w = new World();
  editOfF(w);
  copied(w, acknowledged);
  w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: COPY, contentHash: C2 });
  w.ledger.recordDelivery({ device: A, file: F, revision: R1, path: P });
  w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C1 });
  return w;
}

/**
 * As in the seed: the user moved the edited file to COPY2 and the device took the move in, before
 * the edit ended as copy G. The adopted copy stands where the user put it; F's own file is at P.
 */
function adoptedWhereUserMovedIt(): World {
  const w = new World();
  editOfF(w);
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: COPY2, leavesSyncedSet: false });
  w.ledger.recordPathOperationQueued({ device: A, files: [F], queued: [], kind: "move" });
  copied(w);
  w.ledger.recordDelivery({ device: A, file: F, revision: R1, path: P });
  w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C1 });
  return w;
}

/** The harness makes a local file disappear, with no vault event, as it records it (`#evict`). */
function disappears(w: World, at: VaultPath = P): void {
  w.ledger.recordScriptedDisappearance({ device: A, path: at, file: F });
}

/** The user saves a file the device never knew and moves it onto `to`. */
function moveNewOnto(w: World, to: VaultPath = P): void {
  save(w, NEW, C4, null);
  w.ledger.recordUserMove({ device: A, fromPath: NEW, toPath: to, leavesSyncedSet: false });
}

/** The user saves once more in the adopted copy. */
function saveInCopy(w: World, at: VaultPath = COPY): void {
  save(w, at, C3, C2);
}

/** Device A's scan reads `at` and sends what it holds as an edit of F. */
function sendEditOfF(w: World, at: VaultPath = P): void {
  w.ledger.judgeUnobserved(A);
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: C4 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: F,
    path: at,
    base: R1,
    contentHash: C4,
  });
}

describe("FR-119: a file moved onto the path of a file that disappeared, beside its adopted copy", () => {
  test("seed 418: the user saved in the adopted copy before the device looked", () => {
    const w = adoptedWithOwn();
    disappears(w);
    moveNewOnto(w);
    saveInCopy(w);
    sendEditOfF(w);
    assert.deepEqual(clauses(w), []);
    w.commit({ op: "OE", rev: "R2", kind: "edit", hash: C4 });
    assert.ok(w.ledger.identity.explanationOf(rev("R2")) !== null, "the edit is explained");
    const logical = w.ledger.identity.linkOf(F);
    assert.equal(w.ledger.identity.occupant(A, P)?.logical, logical);
    assert.equal(w.ledger.identity.pathOf(logical as never, A), P);
    // The adopted copy is still the copy's: its save goes to G.
    assert.equal(w.ledger.identity.occupant(A, COPY)?.logical, logical);
    w.ledger.recordVaultRead({ device: A, path: COPY, contentHash: C3 });
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OG"),
      kind: "edit",
      file: G,
      path: null,
      base: rev("RG"),
      contentHash: C3,
    });
    assert.deepEqual(clauses(w), []);
  });

  test("the save in the adopted copy came between the disappearance and the move", () => {
    const w = adoptedWithOwn();
    disappears(w);
    save(w, NEW, C4, null);
    saveInCopy(w);
    w.ledger.recordUserMove({ device: A, fromPath: NEW, toPath: P, leavesSyncedSet: false });
    saveInCopy(w);
    sendEditOfF(w);
    assert.deepEqual(clauses(w), []);
  });

  test("seed 418: the adopted copy stands where the user's own earlier move put it", () => {
    const w = adoptedWhereUserMovedIt();
    disappears(w);
    moveNewOnto(w);
    saveInCopy(w, COPY2);
    sendEditOfF(w);
    assert.deepEqual(clauses(w), []);
  });

  test("control: with no save in the adopted copy the edit was accepted before too", () => {
    const w = adoptedWithOwn();
    disappears(w);
    moveNewOnto(w);
    sendEditOfF(w);
    assert.deepEqual(clauses(w), []);
  });
});

describe("near misses beside an adopted copy: the same edit is still reported", () => {
  const REPORTED = ["G3:conflicting-link"];

  test("nothing disappeared: the user moved the file over F's own file", () => {
    const w = adoptedWithOwn();
    moveNewOnto(w);
    saveInCopy(w);
    sendEditOfF(w);
    assert.deepEqual(clauses(w), REPORTED);
  });

  test("what disappeared was the adopted copy, and the device edits F with the bytes moved there", () => {
    const w = adoptedWithOwn();
    disappears(w, COPY);
    moveNewOnto(w, COPY);
    sendEditOfF(w, COPY);
    assert.deepEqual(clauses(w), REPORTED);
  });

  test("the copy was never acknowledged to this device", () => {
    const w = adoptedWithOwn(false);
    disappears(w);
    moveNewOnto(w);
    saveInCopy(w);
    sendEditOfF(w);
    assert.deepEqual(clauses(w), REPORTED);
  });

  test("the copy was acknowledged to another device only", () => {
    const w = adoptedWithOwn(false);
    w.acknowledge(B, "O2", "conflict-copy", rev("RG"), C2);
    disappears(w);
    moveNewOnto(w);
    saveInCopy(w);
    sendEditOfF(w);
    assert.deepEqual(clauses(w), REPORTED);
  });

  test("a machine wrote other bytes over the adopted copy before the user saved there", () => {
    const w = adoptedWithOwn();
    w.ledger.recordLocalWrite({ device: A, path: COPY, contentHash: C5 });
    disappears(w);
    moveNewOnto(w);
    save(w, COPY, C3, C5);
    sendEditOfF(w);
    assert.deepEqual(clauses(w), REPORTED);
  });

  test("F's own file left by a user delete the device never took in, not by a disappearance", () => {
    const w = adoptedWithOwn();
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    moveNewOnto(w);
    saveInCopy(w);
    sendEditOfF(w);
    assert.deepEqual(clauses(w), REPORTED);
  });

  test("the device holds F's own file at another path, where the server moved it", () => {
    const w = adoptedWhereUserMovedIt();
    w.commit({ op: "OM", rev: "RM", kind: "move", hash: C1, path: MOVED });
    w.ledger.recordDelivery({ device: A, file: F, revision: rev("RM"), path: MOVED });
    w.ledger.recordLocalWrite({ device: A, path: MOVED, contentHash: C1 });
    disappears(w);
    moveNewOnto(w);
    saveInCopy(w, COPY2);
    const logical = w.ledger.identity.linkOf(F);
    assert.equal(w.ledger.identity.occupant(A, MOVED)?.logical, logical);
    assert.equal(w.ledger.identity.pathOf(logical as never, A), COPY2);
    sendEditOfF(w);
    assert.deepEqual(clauses(w), REPORTED);
  });

  test("F's own file had reached the path only by a move the device never took in", () => {
    const w = adoptedWithOwn();
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: MOVED, leavesSyncedSet: false });
    disappears(w, MOVED);
    moveNewOnto(w, MOVED);
    saveInCopy(w);
    sendEditOfF(w, MOVED);
    assert.deepEqual(clauses(w), REPORTED);
  });

  test("decision AA: the device already reports F missing at the path", () => {
    const w = adoptedWithOwn();
    disappears(w);
    w.ledger.noteMissingItem(A, F, P);
    moveNewOnto(w);
    saveInCopy(w);
    sendEditOfF(w);
    assert.deepEqual(clauses(w), REPORTED);
  });

  test("the device took the moved file in: it queued its create", () => {
    const w = adoptedWithOwn();
    disappears(w);
    save(w, NEW, C4, null);
    w.ledger.recordVaultRead({ device: A, path: NEW, contentHash: C4 });
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("ON"),
      contentHash: C4,
      target: { path: NEW },
    });
    w.ledger.recordUserMove({ device: A, fromPath: NEW, toPath: P, leavesSyncedSet: false });
    saveInCopy(w);
    sendEditOfF(w);
    assert.deepEqual(clauses(w), REPORTED);
  });

  test("the device wrote F back at the path after the disappearance", () => {
    const w = adoptedWithOwn();
    disappears(w);
    w.ledger.recordDelivery({ device: A, file: F, revision: R1, path: P });
    w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C1 });
    moveNewOnto(w);
    saveInCopy(w);
    sendEditOfF(w);
    assert.deepEqual(clauses(w), REPORTED);
  });
});
