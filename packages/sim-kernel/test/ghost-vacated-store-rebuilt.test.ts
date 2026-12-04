/**
 * Seed 246 at 156 actions (device B). Rule G1's exception (owner decision F of 2026-11-22): a file
 * the user starts at a path that a user delete or move the device never took in emptied continues
 * the file that left, because "the device still binds that path to the file's server file, so it
 * sends the new file as an edit of it".
 *
 * That binding is in the device's store. Here the store was destroyed after the file left, and
 * the store the device then rebuilt has the file elsewhere: the last response since the
 * destruction that told the device where the file's server file is names another path (another
 * device moved it meanwhile). The device binds nothing at the old path any more. A file the user
 * starts there is a new file, which the device sends as a create (FR-045, FR-070), and the same
 * bytes sent as an edit of the moved file are a conflicting link.
 *
 * Nothing wider: with no destruction, a destruction before the file left, no delivery of the file
 * since the destruction, a delivery since at the very path, a delivery elsewhere from before the
 * destruction only, or another device's or another file's records, the new file still continues
 * the file that left, and a create of it at the old path is still reported.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { DeviceId, FileId, VaultPath } from "@obsidockd/protocol";
import {
  A,
  assertClean,
  assertFinding,
  B,
  C1,
  C2,
  C3,
  F,
  file,
  op,
  P,
  path,
  rev,
  World,
} from "./invariant-fixtures.js";

/** Where the user moves the file to on A. */
const Q = path("archive/a.md");
/** Where the server has F after another device's move. */
const ELSEWHERE = path("archive/b.md");
const G = file("G");
const PG = path("notes/g.md");

function crash(w: World, device: DeviceId = A): void {
  w.ledger.recordDeviceCrash({ device });
  w.ledger.judgeUnobserved(device);
}

function restart(w: World, device: DeviceId = A): void {
  w.ledger.recordDeviceRestart(device);
  w.ledger.judgeUnobserved(device);
}

/** The user moves F's file from P to Q on A while A is down: A never takes the move in. */
function movedAwayWhileDown(w: World): void {
  crash(w);
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
  restart(w);
}

/** The user deletes F's file at P on A while A is down: A never takes the delete in. */
function deletedWhileDown(w: World): void {
  crash(w);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  restart(w);
}

/** Another device's move of F, committed on the server: F is now at `to`. */
function movedOnServer(w: World, to: VaultPath = ELSEWHERE, revision = "R2"): void {
  w.commit({ op: `OM-${revision}`, rev: revision, kind: "move", hash: C1, path: to });
}

function storeDestroyed(w: World, device: DeviceId = A): void {
  w.ledger.recordStoreDestroyed({
    device,
    localFiles: [],
    storeHashes: [],
    serverDurableHashes: [],
  });
}

/** A response the true store confirms tells the device where a file is. */
function delivered(
  w: World,
  at: VaultPath = ELSEWHERE,
  revision = "R2",
  device: DeviceId = A,
  of: FileId = F,
): void {
  w.ledger.recordDelivery({ device, file: of, revision: rev(revision), path: at });
}

function saveAtP(w: World) {
  return w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: null,
    priorLocalHash: null,
  });
}

/** The device writes F's delivered bytes where the server has F, then sends a create at P. */
function fetchedThenCreateSent(w: World, at: VaultPath = ELSEWHERE): void {
  w.ledger.recordLocalWrite({ device: A, path: at, contentHash: C1 });
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OC"),
    contentHash: C2,
    target: { path: P },
  });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OC"),
    kind: "create",
    file: null,
    path: P,
    base: null,
    contentHash: C2,
  });
}

const same = (w: World, logical: Parameters<World["ledger"]["identity"]["canonical"]>[0]) =>
  w.ledger.identity.canonical(logical) === w.ledger.identity.linkOf(F);

describe("seed 246: a save where a file left, after the store was rebuilt with the file elsewhere", () => {
  test("is a new logical file, not the file that left by an unobserved move", () => {
    const w = new World();
    movedAwayWhileDown(w);
    movedOnServer(w);
    storeDestroyed(w);
    delivered(w);
    const saved = saveAtP(w);
    assert.equal(same(w, saved.logical), false);
  });

  test("the same after a delete the device never took in", () => {
    const w = new World();
    deletedWhileDown(w);
    movedOnServer(w);
    storeDestroyed(w);
    delivered(w);
    const saved = saveAtP(w);
    assert.equal(same(w, saved.logical), false);
  });

  test("the device fetches the file where the server has it and creates the new file: clean", () => {
    const w = new World();
    movedAwayWhileDown(w);
    movedOnServer(w);
    storeDestroyed(w);
    delivered(w);
    saveAtP(w);
    fetchedThenCreateSent(w);
    assertClean(w.ledger.identity.findings);
  });

  test("the last delivery since the destruction decides, after one at the old path", () => {
    const w = new World();
    deletedWhileDown(w);
    storeDestroyed(w);
    delivered(w, P, "R1");
    movedOnServer(w);
    delivered(w);
    const saved = saveAtP(w);
    assert.equal(same(w, saved.logical), false);
  });

  test("still reported: an edit of the moved file carrying the new file's content", () => {
    const w = new World();
    movedAwayWhileDown(w);
    movedOnServer(w);
    storeDestroyed(w);
    delivered(w);
    saveAtP(w);
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("OE"),
      contentHash: C2,
      target: { file: F },
    });
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OE"),
      kind: "edit",
      file: F,
      path: null,
      base: rev("R2"),
      contentHash: C2,
    });
    assertFinding(
      w.ledger.identity.findings,
      "INV-7",
      "G3:conflicting-link",
      /another logical file/,
    );
  });
});

describe("near misses: the new file still continues the file that left", () => {
  test("no store destruction: the device still binds the path, whatever was delivered", () => {
    const w = new World();
    movedAwayWhileDown(w);
    movedOnServer(w);
    delivered(w);
    const saved = saveAtP(w);
    assert.equal(same(w, saved.logical), true);
  });

  test("no store destruction: a create of the new file at the old path is still reported", () => {
    const w = new World();
    movedAwayWhileDown(w);
    movedOnServer(w);
    delivered(w);
    saveAtP(w);
    fetchedThenCreateSent(w);
    assertFinding(w.ledger.identity.findings, "INV-7", "G4:no-provenance", /no read at the vault/);
  });

  test("a destroyed store with no delivery of the file since", () => {
    const w = new World();
    movedAwayWhileDown(w);
    movedOnServer(w);
    storeDestroyed(w);
    const saved = saveAtP(w);
    assert.equal(same(w, saved.logical), true);
  });

  test("a delivery elsewhere only from before the destruction", () => {
    const w = new World();
    movedAwayWhileDown(w);
    movedOnServer(w);
    delivered(w);
    storeDestroyed(w);
    const saved = saveAtP(w);
    assert.equal(same(w, saved.logical), true);
  });

  test("a delivery elsewhere from before the destruction: the create is still reported", () => {
    const w = new World();
    movedAwayWhileDown(w);
    movedOnServer(w);
    delivered(w);
    storeDestroyed(w);
    saveAtP(w);
    fetchedThenCreateSent(w);
    assertFinding(w.ledger.identity.findings, "INV-7", "G4:no-provenance", /no read at the vault/);
  });

  test("the store was destroyed before the file left the path", () => {
    const w = new World();
    movedOnServer(w);
    storeDestroyed(w);
    delivered(w);
    deletedWhileDown(w);
    const saved = saveAtP(w);
    assert.equal(same(w, saved.logical), true);
  });

  test("the store was destroyed before the file left: the create is still reported", () => {
    const w = new World();
    movedOnServer(w);
    storeDestroyed(w);
    delivered(w);
    deletedWhileDown(w);
    saveAtP(w);
    fetchedThenCreateSent(w);
    assertFinding(w.ledger.identity.findings, "INV-7", "G4:no-provenance", /no read at the vault/);
  });

  test("the file was delivered since at the very path it left", () => {
    const w = new World();
    deletedWhileDown(w);
    storeDestroyed(w);
    delivered(w, P, "R1");
    const saved = saveAtP(w);
    assert.equal(same(w, saved.logical), true);
  });

  test("delivered elsewhere and then back at the path it left: the last delivery decides", () => {
    const w = new World();
    deletedWhileDown(w);
    movedOnServer(w);
    storeDestroyed(w);
    delivered(w);
    movedOnServer(w, P, "R3");
    delivered(w, P, "R3");
    const saved = saveAtP(w);
    assert.equal(same(w, saved.logical), true);
  });

  test("another device's store was destroyed and given the file elsewhere", () => {
    const w = new World();
    movedAwayWhileDown(w);
    movedOnServer(w);
    storeDestroyed(w, B);
    delivered(w, ELSEWHERE, "R2", B);
    const saved = saveAtP(w);
    assert.equal(same(w, saved.logical), true);
  });

  test("another device's destroyed store: the create is still reported", () => {
    const w = new World();
    movedAwayWhileDown(w);
    movedOnServer(w);
    storeDestroyed(w, B);
    delivered(w, ELSEWHERE, "R2", B);
    delivered(w);
    saveAtP(w);
    fetchedThenCreateSent(w);
    assertFinding(w.ledger.identity.findings, "INV-7", "G4:no-provenance", /no read at the vault/);
  });

  test("another file delivered since the destruction says nothing of this one", () => {
    const w = new World();
    movedAwayWhileDown(w);
    w.commit({ op: "OG", rev: "RG", kind: "create", hash: C3, file: G, path: PG });
    storeDestroyed(w);
    delivered(w, PG, "RG", A, G);
    const saved = saveAtP(w);
    assert.equal(same(w, saved.logical), true);
  });

  test("a delivery the true store does not confirm counts for nothing", () => {
    const w = new World();
    movedAwayWhileDown(w);
    storeDestroyed(w);
    // The true store has F at P at R1, so a response naming it elsewhere is not a delivery.
    delivered(w, ELSEWHERE, "R1");
    const saved = saveAtP(w);
    assert.equal(same(w, saved.logical), true);
  });

  test("a save over a file standing at the path is a version of that file", () => {
    const w = new World();
    movedOnServer(w);
    storeDestroyed(w);
    delivered(w);
    const saved = saveAtP(w);
    assert.equal(same(w, saved.logical), true);
  });
});
