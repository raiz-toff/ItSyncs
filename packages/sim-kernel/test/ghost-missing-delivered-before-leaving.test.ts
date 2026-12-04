/**
 * FR-119 for a missing file whose server move was delivered before its local file left the device
 * (seed 84 at 174 actions, device A; decisions F, F2, AA). A pulled move bound the file's server
 * file at another path while its local file was elsewhere, so the device holds a missing item at
 * that path. While the device was down one unobserved folder move took the file's local file away
 * and another file onto the missing file's path. The startup scan finds that file at the bound
 * path, takes it for the missing file returning (F2) and sends it as the missing file's edit. The
 * ledger folds it into the missing file then, though the last delivery is older than the leaving.
 *
 * Only when the file never stood at that path on the device and the file now there was moved onto
 * it by a user move the device never took in, made while it was down. Still a new file: the move
 * made while the device ran, a delivery that names another path, and a leaving the device took in.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { DeviceId } from "@obsidockd/protocol";
import { A, C1, C2, F, op, P, path, rev, World } from "./invariant-fixtures.js";

const Q = path("archive/a.md");
const R = path("daily/b.md");
const OTHER = path("daily/c.md");
const NEW = path("notes/new.md");

function crash(w: World, device: DeviceId = A): void {
  w.ledger.recordDeviceCrash({ device });
  w.ledger.judgeUnobserved(device);
}

function restart(w: World, device: DeviceId = A): void {
  w.ledger.recordDeviceRestart(device);
  w.ledger.judgeUnobserved(device);
}

/** The web moves F to Q and A pulls the move: the last delivery of F names Q. */
function deliveredTo(w: World, to = Q): void {
  w.commit({ op: "O-RM", rev: "RM", kind: "move", hash: C1, path: Q, origin: "web" });
  w.ledger.recordDelivery({ device: A, file: F, revision: rev("RM"), path: to });
}

function saveNewAt(w: World, at = NEW) {
  return w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: C2,
    derivedFromHash: null,
    priorLocalHash: null,
  });
}

/** A's scan ends F's missing item at Q and keeps F bound there; A sends the bytes as F's edit. */
function returnsAndSendsEdit(w: World): boolean {
  w.ledger.noteMissingItem(A, F, Q);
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

/** One unobserved folder move: F's file leaves P and the new file comes onto Q, device down. */
function folderMoveWhileDown(w: World, options: { readonly takenIn?: boolean } = {}) {
  crash(w);
  const saved = saveNewAt(w);
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: R, leavesSyncedSet: false });
  if (options.takenIn) {
    w.ledger.recordPathOperationQueued({ device: A, files: [F], queued: [], kind: "move" });
  }
  w.ledger.recordUserMove({ device: A, fromPath: NEW, toPath: Q, leavesSyncedSet: false });
  restart(w);
  return saved;
}

describe("FR-119: a file moved onto the bound path while the device was down, delivery older than the leaving", () => {
  test("seed 84: the scan takes it for the missing file returning, and its edit traces", () => {
    const w = new World();
    deliveredTo(w);
    folderMoveWhileDown(w);
    const held = w.ledger.identity.occupant(A, Q);
    assert.ok(held !== null);
    assert.equal(returnsAndSendsEdit(w), true);
    assert.equal(same(w, held.logical), true, "the moved file is the missing file returning");
    assert.deepEqual(clauses(w), []);
  });
});

describe("near misses: still a new file, and an edit of the missing file with its bytes is reported", () => {
  test("the move onto the path was made while the device ran", () => {
    const w = new World();
    deliveredTo(w);
    crash(w);
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: R, leavesSyncedSet: false });
    restart(w);
    saveNewAt(w);
    w.ledger.recordUserMove({ device: A, fromPath: NEW, toPath: Q, leavesSyncedSet: false });
    crash(w);
    restart(w);
    const held = w.ledger.identity.occupant(A, Q);
    assert.ok(held !== null);
    assert.equal(returnsAndSendsEdit(w), false);
    assert.equal(same(w, held.logical), false);
    assert.deepEqual(clauses(w), ["G3:conflicting-link"]);
  });

  test("the last delivery of the file names another path", () => {
    const w = new World();
    deliveredTo(w, OTHER);
    folderMoveWhileDown(w);
    const held = w.ledger.identity.occupant(A, Q);
    assert.ok(held !== null);
    assert.equal(returnsAndSendsEdit(w), false);
    assert.equal(same(w, held.logical), false);
    assert.deepEqual(clauses(w), ["G3:conflicting-link"]);
  });

  test("the device took the file's move in", () => {
    const w = new World();
    deliveredTo(w);
    folderMoveWhileDown(w, { takenIn: true });
    const held = w.ledger.identity.occupant(A, Q);
    assert.ok(held !== null);
    assert.equal(returnsAndSendsEdit(w), false);
    assert.equal(same(w, held.logical), false);
  });

  test("the file now at the path is one the user saved there while the device was down", () => {
    const w = new World();
    deliveredTo(w);
    crash(w);
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: R, leavesSyncedSet: false });
    const saved = saveNewAt(w, Q);
    restart(w);
    // Decision AA's other half: a save is judged by the rules for a save, never by the move rule.
    const before = clauses(w);
    assert.equal(returnsAndSendsEdit(w), false);
    assert.equal(same(w, saved.logical), false);
    assert.deepEqual(before, []);
  });
});
