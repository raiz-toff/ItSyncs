/**
 * Seed 5472 (device B). Owner decision F: a file the user starts at a path that a user move or
 * delete the device never took in emptied continues the file that left, because the device still
 * binds that path to the file's server file. Seed 246 ends that once the device rebuilt its store
 * with the file elsewhere (`ghost-vacated-store-rebuilt`). The binding ends the same way when,
 * after the file left, a response the true store confirms told the device the file's server file is
 * at another path and the device applied it there: the ledger then had the file at that path on
 * the device. Here the user then deleted it there too. A file the user then starts at the old path
 * is a new file, which the device sends as a create (FR-045, FR-049).
 *
 * Still continuing the file that left: a delivery elsewhere the device never applied, one the
 * device applied before the file left, and a later delivery that names the old path again.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { VaultPath } from "@obsidockd/protocol";
import { A, assertClean, C1, C2, F, file, op, P, path, rev, World } from "./invariant-fixtures.js";

/** Where the user moves the file to on A. */
const Q = path("archive/a.md");
/** Where the server has F after another device's move. */
const ELSEWHERE = path("notes/b.md");
const G = file("G");

function crash(w: World): void {
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
}

function restart(w: World): void {
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
}

/**
 * The user moves F's file from P to Q on A while A is down, a move A never takes in, and then
 * deletes it at Q while A runs.
 */
function movedAwayWhileDown(w: World): void {
  crash(w);
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
  restart(w);
  w.ledger.recordUserDelete({ device: A, path: Q, localHash: C1 });
}

/** Another device's move of F, committed on the server: F is now at `to`. */
function movedOnServer(w: World, to: VaultPath = ELSEWHERE, revision = "R2"): void {
  w.commit({ op: `OM-${revision}`, rev: revision, kind: "move", hash: C1, path: to });
}

/** A response the true store confirms tells A where F is; with `applied`, A writes F there. */
function delivered(w: World, at: VaultPath = ELSEWHERE, revision = "R2", applied = true): void {
  w.ledger.recordDelivery({ device: A, file: F, revision: rev(revision), path: at });
  if (applied) w.ledger.recordLocalWrite({ device: A, path: at, contentHash: C1 });
}

/** The user deletes F's file where A applied it, which A takes in. */
function deletedThere(w: World, at: VaultPath = ELSEWHERE): void {
  w.ledger.recordUserDelete({ device: A, path: at, localHash: C1 });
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

function createSent(w: World): void {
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

const continuesF = (w: World, logical: Parameters<World["ledger"]["identity"]["canonical"]>[0]) =>
  w.ledger.identity.canonical(logical) === w.ledger.identity.linkOf(F);

/** The server commits A's create of the new file as a server file of its own at P. */
function createCommitted(w: World): void {
  w.commit({ op: "OC", rev: "RG1", kind: "create", hash: C2, file: G, path: P });
}

describe("seed 5472: a save where a file left, after the device applied the file elsewhere", () => {
  test("is a new logical file, not the file that left by an unobserved move", () => {
    const w = new World();
    movedAwayWhileDown(w);
    movedOnServer(w);
    delivered(w);
    deletedThere(w);
    assert.equal(continuesF(w, saveAtP(w).logical), false);
  });

  test("the device's create of the new file at the old path, committed as a new file, is clean", () => {
    const w = new World();
    movedAwayWhileDown(w);
    movedOnServer(w);
    delivered(w);
    deletedThere(w);
    saveAtP(w);
    createSent(w);
    createCommitted(w);
    assertClean(w.ledger.identity.findings);
  });
});

describe("near misses: the new file still continues the file that left", () => {
  test("a delivery elsewhere the device never applied", () => {
    const w = new World();
    movedAwayWhileDown(w);
    movedOnServer(w);
    delivered(w, ELSEWHERE, "R2", false);
    assert.equal(continuesF(w, saveAtP(w).logical), true);
  });

  test("a delivery elsewhere the device never applied: the create is still reported", () => {
    const w = new World();
    movedAwayWhileDown(w);
    movedOnServer(w);
    delivered(w, ELSEWHERE, "R2", false);
    saveAtP(w);
    createSent(w);
    createCommitted(w);
    assert.ok(w.ledger.identity.findings.some((f) => f.clause === "G5:unexplained-revision"));
  });

  test("the device applied the file elsewhere before it left the path", () => {
    const w = new World();
    movedOnServer(w);
    delivered(w);
    movedOnServer(w, P, "R3");
    w.ledger.recordDelivery({ device: A, file: F, revision: rev("R3"), path: P });
    w.ledger.recordLocalMove({ device: A, fromPath: ELSEWHERE, toPath: P, contentHash: C1 });
    movedAwayWhileDown(w);
    assert.equal(continuesF(w, saveAtP(w).logical), true);
  });

  test("a later delivery names the old path again", () => {
    const w = new World();
    movedAwayWhileDown(w);
    movedOnServer(w);
    delivered(w);
    deletedThere(w);
    movedOnServer(w, P, "R3");
    delivered(w, P, "R3", false);
    assert.equal(continuesF(w, saveAtP(w).logical), true);
  });
});
