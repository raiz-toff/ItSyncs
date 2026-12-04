/**
 * Decision F's same-path rule for a move (2026-11-22, seed 314). While device A is down, the user
 * saves a new file B that A never takes in, deletes or moves away the synced file at P, and moves
 * B onto P. For A, a file it never knew appeared at P, exactly as for a save there: it sends B's
 * bytes as an edit of P's server file F. The checker folds B's moved version into F's logical file,
 * as it does for a save at a vacated path (`#continuesVacated`) and for F2's synced B
 * (`foldMovedOntoVacated`). Still reported: the same edit when A took in the removal, and an edit
 * whose bytes another file holds.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, DeviceId } from "@obsidockd/protocol";
import { checkRunInvariants } from "#src/invariants/index.js";
import {
  A,
  assertClean,
  assertFinding,
  C1,
  C4,
  F,
  op,
  P,
  path,
  R1,
  rev,
  World,
} from "./invariant-fixtures.js";

const X = path("daily/b.md");
const AWAY = path("archive/a.md");

function crash(w: World, device: DeviceId = A): void {
  w.ledger.recordDeviceCrash({ device });
  w.ledger.judgeUnobserved(device);
}

function restart(w: World, device: DeviceId = A): void {
  w.ledger.recordDeviceRestart(device);
  w.ledger.judgeUnobserved(device);
}

/** While A is down, the user saves a new file B at X, which A never takes in. */
function newFileAtX(w: World, hash: ContentHash = C4): void {
  w.ledger.recordUserSave({
    device: A,
    path: X,
    contentHash: hash,
    derivedFromHash: null,
    priorLocalHash: null,
  });
}

function moveXOntoP(w: World): void {
  w.ledger.recordUserMove({ device: A, fromPath: X, toPath: P, leavesSyncedSet: false });
}

/** A's scan reads P and sends what it holds as an edit of F, which commits and is answered. */
function editOfFCommitted(w: World, hash: ContentHash = C4): void {
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: hash });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OE"),
    contentHash: hash,
    target: { file: F },
  });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: F,
    path: P,
    base: R1,
    contentHash: hash,
  });
  w.commit({ op: "OE", rev: "R2", kind: "edit", hash });
  w.decide(A, "OE", "edit", "committed", { base: R1, hash, revisions: [rev("R2")] });
  w.acknowledge(A, "OE", "committed", rev("R2"), hash);
  w.syncDevices();
}

describe("accepted: a file the device never took in, moved onto a path a file left unobserved", () => {
  test("seed 314 shape: P's file deleted, then B moved onto P, all while A is down", () => {
    const w = new World();
    crash(w);
    newFileAtX(w);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    moveXOntoP(w);
    restart(w);
    editOfFCommitted(w);
    assert.deepEqual(w.ledger.identity.findings, []);
    assertClean(checkRunInvariants(w.state, w.ledger));
  });

  test("P's file moved away instead, while A is down", () => {
    const w = new World();
    crash(w);
    newFileAtX(w);
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: AWAY, leavesSyncedSet: false });
    moveXOntoP(w);
    restart(w);
    editOfFCommitted(w);
    assert.deepEqual(w.ledger.identity.findings, []);
  });
});

describe("still reported", () => {
  test("the device took in the delete of P's file: the edit is a conflicting link", () => {
    const w = new World();
    crash(w);
    newFileAtX(w);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    w.ledger.recordPathOperationQueued({ device: A, files: [F], queued: [] });
    moveXOntoP(w);
    restart(w);
    editOfFCommitted(w);
    assertFinding(w.ledger.identity.findings, "INV-7", "G3:conflicting-link", /another logical/);
  });

  test("the device stayed up and took both actions in: the edit is a conflicting link", () => {
    const w = new World();
    newFileAtX(w);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    moveXOntoP(w);
    editOfFCommitted(w);
    assertFinding(w.ledger.identity.findings, "INV-7", "G3:conflicting-link", /another logical/);
  });
});
