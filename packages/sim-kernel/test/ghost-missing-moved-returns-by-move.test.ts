/**
 * FR-119, decisions F2 and AA (seed 1119 at 187 actions, device B): a missing file the server moved
 * while it was missing, and a file the user MOVED onto its new path while the device was down.
 *
 * The bound file's local copy left the device by a user delete the device never took in, so the
 * device holds a missing item for it. The device restarts, a pulled move puts the binding and the
 * missing item at another path, where that file never stood on the device. The device crashes
 * again and, while it is down, the user moves one of its own files onto that path. The startup
 * scan finds a file at the missing file's path with no other file recorded there and takes it for
 * the missing file returning, as it does for a file saved there while the device was down
 * (`ghost-missing-moved-returns.test.ts`, seed 502).
 *
 * A file moved in while the device was down is new to the ledger at the restart that follows
 * (`unobservedMove`), so its first version at the path is stamped after that restart. The down
 * time is therefore judged from the user's move itself, as the harness recorded it: made after the
 * delivery that put the missing file's binding at the path, never taken in, with the device down.
 *
 * Near misses that still report: the same move made while the device runs and no crash follows,
 * so the move is not one the device lost (decision AA), and a move made while the device was down
 * onto a path no delivery named. (A move made while the device runs whose event a crash then
 * loses is already judged as one made while it was down.)
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { VaultPath } from "@obsidockd/protocol";
import { A, C1, C2, F, op, P, path, rev, World } from "./invariant-fixtures.js";

const Q = path("archive/c.md");
const MINE = path("notes/c.md");

function crash(w: World): void {
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
}

function restart(w: World): void {
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
}

/** The user deletes F's file at P on A while A is down; A restarts and reports F missing at P. */
function missingAfterDeleteWhileDown(w: World): void {
  crash(w);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  restart(w);
  w.ledger.noteMissingItem(A, F, P);
}

/** The web moves F to `to`; A pulls the move (when `deliver`) and its missing item follows. */
function serverMovesTo(w: World, to: VaultPath, deliver = true): void {
  w.commit({ op: "O-RM", rev: "RM", kind: "move", hash: C1, path: to, origin: "web" });
  if (deliver) w.ledger.recordDelivery({ device: A, file: F, revision: rev("RM"), path: to });
  w.ledger.noteMissingItem(A, F, to);
}

/** A file of the user's own, saved while A runs; A has queued nothing for it. */
function saveMine(w: World): void {
  w.ledger.recordUserSave({
    device: A,
    path: MINE,
    contentHash: C2,
    derivedFromHash: null,
    priorLocalHash: null,
  });
}

function moveMineOntoQ(w: World): void {
  w.ledger.recordUserMove({ device: A, fromPath: MINE, toPath: Q, leavesSyncedSet: false });
}

/** A's scan ends F's missing item and keeps F bound at Q; A sends the bytes there as F's edit. */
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

function heldAtQ(w: World): boolean {
  const held = w.ledger.identity.occupant(A, Q);
  assert.ok(held !== null, "a file stands at Q");
  return w.ledger.identity.canonical(held.logical) === w.ledger.identity.linkOf(F);
}

describe("FR-119: a file moved, while the device was down, where a pulled move put a missing file", () => {
  test("seed 1119: the scan takes it for the missing file returning, and its edit traces", () => {
    const w = new World();
    missingAfterDeleteWhileDown(w);
    serverMovesTo(w, Q);
    saveMine(w);
    crash(w);
    moveMineOntoQ(w);
    restart(w);
    assert.equal(returnsAndSendsEdit(w), true);
    assert.equal(heldAtQ(w), true, "the moved file is the missing file returning");
    assert.deepEqual(clauses(w), []);
  });
});

describe("near misses: still another file, and an edit of the missing file with its bytes is reported", () => {
  test("decision AA: the same move made while the device runs, with no crash after it", () => {
    const w = new World();
    missingAfterDeleteWhileDown(w);
    serverMovesTo(w, Q);
    saveMine(w);
    moveMineOntoQ(w);
    assert.equal(returnsAndSendsEdit(w), false);
    assert.equal(heldAtQ(w), false);
    assert.deepEqual(clauses(w), ["G3:conflicting-link"]);
  });

  test("no delivery named the path: the device's word alone moves no missing file", () => {
    const w = new World();
    missingAfterDeleteWhileDown(w);
    serverMovesTo(w, Q, false);
    saveMine(w);
    crash(w);
    moveMineOntoQ(w);
    restart(w);
    assert.equal(returnsAndSendsEdit(w), false);
    assert.equal(heldAtQ(w), false);
    assert.deepEqual(clauses(w), ["G3:conflicting-link"]);
  });
});
