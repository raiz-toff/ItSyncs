/**
 * FR-119 for a missing file the server moved while it was missing (seeds 502 and 135, device B).
 * A bound file's local copy left the device by a delete or move the device never took in, so the
 * device holds a missing item for it. A pulled move or restore then puts the binding, and the
 * missing item, at another path, where that file never stood on the device. While the device is
 * down the user saves a new file at that path. The startup scan finds it at the missing file's
 * path with no other file recorded there, takes it for the missing file returning (decisions F2
 * and AA), ends the item and sends the bytes as an edit of the missing file. The ledger folds the
 * new file into the missing file then, as it does when the file returns to the path it left.
 *
 * Only for a file put there while the device was down, and only on the wire's word that the server
 * file is at that path. Still a new file: the same save made while the device runs (decision AA),
 * a missing item at a path no delivery named, one a later delivery moved on, a file that left by a
 * delete the device took in, and a file the device recorded as a create.
 *
 * The other side (seed 135): a file the user moves onto the path the missing file left does not
 * continue it once a delivery has put the missing file's binding at another path.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { DeviceId, VaultPath } from "@obsidockd/protocol";
import { A, C1, C2, F, op, P, path, rev, World } from "./invariant-fixtures.js";

const Q = path("archive/a.md");
const R = path("daily/b.md");
const NEW = path("notes/new.md");

function crash(w: World, device: DeviceId = A): void {
  w.ledger.recordDeviceCrash({ device });
  w.ledger.judgeUnobserved(device);
}

function restart(w: World, device: DeviceId = A): void {
  w.ledger.recordDeviceRestart(device);
  w.ledger.judgeUnobserved(device);
}

/** The user deletes F's file at P on A while A is down; A restarts and reports F missing at P. */
function missingAfterDeleteWhileDown(w: World): void {
  crash(w);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  restart(w);
  w.ledger.noteMissingItem(A, F, P);
}

/** The web moves F to `to`; A pulls the move and its binding and missing item follow. */
function serverMovesTo(w: World, to: VaultPath, name: string, deliver = true): void {
  w.commit({ op: `O-${name}`, rev: name, kind: "move", hash: C1, path: to, origin: "web" });
  if (deliver) w.ledger.recordDelivery({ device: A, file: F, revision: rev(name), path: to });
  w.ledger.noteMissingItem(A, F, to);
}

function saveNewAt(w: World, at: VaultPath) {
  return w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: C2,
    derivedFromHash: null,
    priorLocalHash: null,
  });
}

/** A's scan ends F's missing item and keeps F bound there; A sends the bytes as F's edit. */
function returnsAndSendsEdit(w: World): boolean {
  const returned = w.ledger.noteMissingFileReturned(A, F);
  w.ledger.noteMissingItem(A, F, null);
  w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C2 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: F,
    path: Q,
    base: rev("RM"),
    contentHash: C2,
  });
  return returned;
}

const clauses = (w: World) => w.ledger.identity.findings.map((f) => f.clause);
const same = (w: World, logical: Parameters<World["ledger"]["identity"]["canonical"]>[0]) =>
  w.ledger.identity.canonical(logical) === w.ledger.identity.linkOf(F);

describe("FR-119: a file saved while the device was down where a pulled move put a missing file", () => {
  test("seed 502: the scan takes it for the missing file returning, and its edit traces", () => {
    const w = new World();
    missingAfterDeleteWhileDown(w);
    serverMovesTo(w, Q, "RM");
    crash(w);
    const saved = saveNewAt(w, Q);
    restart(w);
    assert.equal(returnsAndSendsEdit(w), true);
    assert.equal(same(w, saved.logical), true, "the new file is the missing file returning");
    assert.deepEqual(clauses(w), []);
  });

  test("the same when the missing file left by a move the device never took in", () => {
    const w = new World();
    crash(w);
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: R, leavesSyncedSet: false });
    restart(w);
    w.ledger.noteMissingItem(A, F, P);
    serverMovesTo(w, Q, "RM");
    crash(w);
    const saved = saveNewAt(w, Q);
    restart(w);
    assert.equal(returnsAndSendsEdit(w), true);
    assert.equal(same(w, saved.logical), true);
    assert.deepEqual(clauses(w), []);
  });
});

describe("near misses: still a new file, and an edit of the missing file with its bytes is reported", () => {
  test("decision AA: the same save made while the device runs", () => {
    const w = new World();
    missingAfterDeleteWhileDown(w);
    serverMovesTo(w, Q, "RM");
    const saved = saveNewAt(w, Q);
    crash(w);
    restart(w);
    assert.equal(returnsAndSendsEdit(w), false);
    assert.equal(same(w, saved.logical), false);
    assert.deepEqual(clauses(w), ["G3:conflicting-link"]);
  });

  test("no delivery named the path: the device's word alone moves no missing file", () => {
    const w = new World();
    missingAfterDeleteWhileDown(w);
    serverMovesTo(w, Q, "RM", false);
    crash(w);
    const saved = saveNewAt(w, Q);
    restart(w);
    assert.equal(returnsAndSendsEdit(w), false);
    assert.equal(same(w, saved.logical), false);
    assert.deepEqual(clauses(w), ["G3:conflicting-link"]);
  });

  test("a later delivery moved the missing file on to another path", () => {
    const w = new World();
    missingAfterDeleteWhileDown(w);
    serverMovesTo(w, Q, "RM");
    serverMovesTo(w, R, "RN");
    w.ledger.noteMissingItem(A, F, Q);
    crash(w);
    const saved = saveNewAt(w, Q);
    restart(w);
    assert.equal(returnsAndSendsEdit(w), false);
    assert.equal(same(w, saved.logical), false);
  });

  test("the file left by a delete the device took in", () => {
    const w = new World();
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    w.ledger.recordPathOperationQueued({ device: A, files: [F], queued: [], kind: "delete" });
    w.ledger.noteMissingItem(A, F, P);
    serverMovesTo(w, Q, "RM");
    crash(w);
    const saved = saveNewAt(w, Q);
    restart(w);
    assert.equal(returnsAndSendsEdit(w), false);
    assert.equal(same(w, saved.logical), false);
  });

  test("decision AA: a file the device recorded as a create is its own file", () => {
    const w = new World();
    missingAfterDeleteWhileDown(w);
    serverMovesTo(w, Q, "RM");
    crash(w);
    const saved = saveNewAt(w, Q);
    restart(w);
    w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C2 });
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("OC"),
      contentHash: C2,
      target: { path: Q },
    });
    assert.equal(w.ledger.noteMissingFileReturned(A, F), false);
    assert.equal(same(w, saved.logical), false);
  });
});

describe("seed 135: a file moved onto the path a missing file left, after the server moved that file", () => {
  /** A new file the device never knew is moved onto P while A is down. */
  const movedOntoP = (w: World) => {
    crash(w);
    const saved = saveNewAt(w, NEW);
    w.ledger.recordUserMove({ device: A, fromPath: NEW, toPath: P, leavesSyncedSet: false });
    restart(w);
    return saved;
  };

  test("is not the missing file: a delivery has put its binding at another path", () => {
    const w = new World();
    missingAfterDeleteWhileDown(w);
    serverMovesTo(w, Q, "RM");
    movedOntoP(w);
    const held = w.ledger.identity.occupant(A, P);
    assert.ok(held !== null);
    assert.equal(same(w, held.logical), false, "the device binds nothing at P any more");
    assert.equal(w.ledger.identity.pathOf(w.ledger.identity.linkOf(F) as never, A), null);
  });

  test("as before: with no such delivery the moved file continues the file that left (decision F)", () => {
    const w = new World();
    missingAfterDeleteWhileDown(w);
    movedOntoP(w);
    const held = w.ledger.identity.occupant(A, P);
    assert.ok(held !== null);
    assert.equal(same(w, held.logical), true);
  });
});
