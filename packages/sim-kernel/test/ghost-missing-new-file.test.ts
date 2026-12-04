/**
 * Owner decision AA (2026-11-23, FR-119; seed 188): while a device durably reports a bound file
 * missing at a path, content the user saves there is a new file. A running device records it as a
 * create, and the missing file keeps its missing item. So the ledger starts a new logical file
 * there, in the missing file's family, instead of continuing the file that left (decision F, same
 * path). The test is the device's own missing item, not whether the device is up or down.
 *
 * Decision F2 as AA keeps it: a startup scan that finds a file at the missing file's path, with no
 * other file recorded there, takes it for the missing file returning. The device says so durably:
 * it ends the item and keeps the file bound there. Only then does the ledger fold the new file
 * into the file that left.
 *
 * Nothing wider: with no missing item the new file still continues the file that left; an item at
 * another path, of another file, on another device, one that ended before the save and one lost
 * with the device's store change nothing; a file the device recorded as a create is never folded;
 * and an edit of the missing file carrying the new file's content is still reported.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { DeviceId, VaultPath } from "@obsidockd/protocol";
import { checkInv1 } from "#src/invariants/index.js";
import {
  A,
  assertClean,
  assertFinding,
  B,
  C1,
  C2,
  F,
  file,
  op,
  P,
  path,
  R1,
  rev,
  World,
} from "./invariant-fixtures.js";

const Q = path("archive/a.md");
const G = file("G");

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

/** A's commit put a missing item with no hold for F at `at`, as its startup scan does. */
function reportsMissing(w: World, device: DeviceId = A, at: VaultPath = P, of = F): void {
  w.ledger.noteMissingItem(device, of, at);
}

function saveAtP(w: World, device: DeviceId = A) {
  return w.ledger.recordUserSave({
    device,
    path: P,
    contentHash: C2,
    derivedFromHash: null,
    priorLocalHash: null,
  });
}

/** A reads the new file at P and durably queues a create of it. */
function createQueued(w: World, id = "OC"): void {
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op(id),
    contentHash: C2,
    target: { path: P },
  });
}

/** The true state: A keeps F bound at P with no local file there and reports it missing. */
function missingInTrueState(w: World): void {
  const a = w.dev(A);
  a.files = a.files.filter((f) => f.path !== P);
  a.items.push({ kind: "missing", path: P, file: F, contentHash: null });
}

const linkOfF = (w: World) => w.ledger.identity.linkOf(F);
const same = (w: World, logical: Parameters<World["ledger"]["identity"]["canonical"]>[0]) =>
  w.ledger.identity.canonical(logical) === linkOfF(w);

describe("decision AA: content saved where the device reports a bound file missing", () => {
  test("on a running device, is a new logical file, not the file that left (seed 188)", () => {
    const w = new World();
    movedAwayWhileDown(w);
    reportsMissing(w);
    const saved = saveAtP(w);
    assert.equal(same(w, saved.logical), false, "the device records it as a create");
    assert.equal(w.ledger.identity.pathOf(linkOfF(w) as never, A), null, "F is still gone from A");
    assert.equal(
      w.ledger.unobservedRemovalExplains(A, F, P),
      true,
      "F's missing item is explained",
    );
  });

  test("the missing item stays explained by the move the device never took in (INV-1)", () => {
    const w = new World();
    deletedWhileDown(w);
    reportsMissing(w);
    saveAtP(w);
    createQueued(w);
    missingInTrueState(w);
    assertClean(checkInv1(w.state, w.ledger).filter((f) => f.clause === "device:local-absent"));
  });

  test("the same after a delete the device never took in", () => {
    const w = new World();
    deletedWhileDown(w);
    reportsMissing(w);
    const saved = saveAtP(w);
    assert.equal(same(w, saved.logical), false);
  });

  test("the new file is in the missing file's family once it has a server file", () => {
    const w = new World();
    deletedWhileDown(w);
    reportsMissing(w);
    saveAtP(w);
    createQueued(w);
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OC"),
      kind: "create",
      file: null,
      path: P,
      base: null,
      contentHash: C2,
    });
    w.commit({ op: "OC", rev: "RG", kind: "create", hash: C2, file: G });
    w.decide(A, "OC", "create", "committed", {
      file: G,
      path: P,
      hash: C2,
      revisions: [rev("RG")],
    });
    w.acknowledge(A, "OC", "committed", rev("RG"), C2);
    assert.deepEqual(w.ledger.identity.findings, [], "the create starts its own server file");
    assert.notEqual(w.ledger.identity.linkOf(G), linkOfF(w), "G3 stays one-to-one");
    const family = w.ledger.identity.familyOf(linkOfF(w) as never);
    assert.deepEqual([...family].sort(), [F, G].sort());
  });

  test("a later crash and restart do not fold it into the file that left", () => {
    const w = new World();
    deletedWhileDown(w);
    reportsMissing(w);
    const saved = saveAtP(w);
    createQueued(w);
    crash(w);
    restart(w);
    assert.equal(same(w, saved.logical), false);
  });

  test("a save made before the ledger judged the delete is not folded at the crash either", () => {
    const w = new World();
    // The running device found the file gone and recorded it missing; the delete event that then
    // arrived deleted nothing (decision AE), so no delete is queued.
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    reportsMissing(w);
    const saved = saveAtP(w);
    createQueued(w);
    crash(w);
    restart(w);
    assert.equal(same(w, saved.logical), false, "the device recorded it as a create");
  });

  test("while the device is down, it is a new file until the device says the file returned", () => {
    const w = new World();
    deletedWhileDown(w);
    reportsMissing(w);
    crash(w);
    const saved = saveAtP(w);
    assert.equal(same(w, saved.logical), false, "the ledger does not guess");
    restart(w);
    assert.equal(same(w, saved.logical), false, "the restart alone folds nothing");
  });
});

describe("decision F2 as AA keeps it: the startup scan takes the file for the missing one", () => {
  test("the device ends the item with the file bound there: the new file continues the old", () => {
    const w = new World();
    deletedWhileDown(w);
    reportsMissing(w);
    crash(w);
    const saved = saveAtP(w);
    restart(w);
    assert.equal(w.ledger.noteMissingFileReturned(A, F), true);
    w.ledger.noteMissingItem(A, F, null);
    assert.equal(same(w, saved.logical), true, "the scan took it for the file returning");
    assert.equal(w.ledger.identity.pathOf(linkOfF(w) as never, A), P);
    w.edit(A, "OE", "R2", C2, R1, C1);
    w.syncDevices();
    assert.deepEqual(w.ledger.identity.findings, [], "its content may be sent as an edit of F");
  });

  test("the same for a save on a running device whose event a crash lost", () => {
    const w = new World();
    deletedWhileDown(w);
    reportsMissing(w);
    const saved = saveAtP(w);
    crash(w);
    restart(w);
    assert.equal(w.ledger.noteMissingFileReturned(A, F), true);
    assert.equal(same(w, saved.logical), true);
  });

  test("the same for a save made before the ledger judged the delete", () => {
    const w = new World();
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    reportsMissing(w);
    const saved = saveAtP(w);
    crash(w);
    restart(w);
    assert.equal(w.ledger.noteMissingFileReturned(A, F), true);
    assert.equal(same(w, saved.logical), true);
  });

  test("near miss: a file the device durably queued as a create is never folded", () => {
    const w = new World();
    deletedWhileDown(w);
    reportsMissing(w);
    const saved = saveAtP(w);
    createQueued(w);
    assert.equal(w.ledger.noteMissingFileReturned(A, F), false);
    assert.equal(same(w, saved.logical), false);
  });

  test("near miss: the item of another file ending folds nothing", () => {
    const w = new World();
    deletedWhileDown(w);
    reportsMissing(w);
    reportsMissing(w, A, Q, G);
    const saved = saveAtP(w);
    assert.equal(w.ledger.noteMissingFileReturned(A, G), false);
    assert.equal(same(w, saved.logical), false);
  });

  test("near miss: another device's item ending folds nothing", () => {
    const w = new World();
    deletedWhileDown(w);
    reportsMissing(w);
    const saved = saveAtP(w);
    assert.equal(w.ledger.noteMissingFileReturned(B, F), false);
    assert.equal(same(w, saved.logical), false);
  });

  test("near miss: a delete the device took in is never undone by an item ending", () => {
    const w = new World();
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    w.ledger.recordPathOperationQueued({ device: A, files: [F], queued: [] });
    reportsMissing(w);
    const saved = saveAtP(w);
    crash(w);
    restart(w);
    assert.equal(w.ledger.noteMissingFileReturned(A, F), false);
    assert.equal(same(w, saved.logical), false);
  });

  test("near miss: no file at the path when the item ends folds nothing", () => {
    const w = new World();
    deletedWhileDown(w);
    reportsMissing(w);
    assert.equal(w.ledger.noteMissingFileReturned(A, F), false);
  });
});

describe("near misses: nothing wider than the device's own missing item", () => {
  test("with no missing item the new file continues the file that left (decision F)", () => {
    const w = new World();
    deletedWhileDown(w);
    const saved = saveAtP(w);
    assert.equal(same(w, saved.logical), true);
  });

  test("with no missing item, while down, too", () => {
    const w = new World();
    crash(w);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    const saved = saveAtP(w);
    restart(w);
    assert.equal(same(w, saved.logical), true);
  });

  test("a missing item at another path changes nothing", () => {
    const w = new World();
    deletedWhileDown(w);
    reportsMissing(w, A, Q);
    const saved = saveAtP(w);
    assert.equal(same(w, saved.logical), true);
  });

  test("a missing item of another file at the path changes nothing", () => {
    const w = new World();
    deletedWhileDown(w);
    reportsMissing(w, A, P, G);
    const saved = saveAtP(w);
    assert.equal(same(w, saved.logical), true);
  });

  test("another device's missing item changes nothing on this device", () => {
    const w = new World();
    deletedWhileDown(w);
    reportsMissing(w, B);
    const saved = saveAtP(w);
    assert.equal(same(w, saved.logical), true);
  });

  test("a missing item that ended before the save changes nothing", () => {
    const w = new World();
    deletedWhileDown(w);
    reportsMissing(w);
    w.ledger.noteMissingItem(A, F, null);
    const saved = saveAtP(w);
    assert.equal(same(w, saved.logical), true);
  });

  test("a missing item lost with the device's store changes nothing", () => {
    const w = new World();
    deletedWhileDown(w);
    reportsMissing(w);
    w.ledger.recordStoreDestroyed({
      device: A,
      localFiles: [],
      storeHashes: [],
      serverDurableHashes: [],
    });
    const saved = saveAtP(w);
    assert.equal(same(w, saved.logical), true);
  });

  test("a save over a file that is at the path is a version of that file, item or not", () => {
    const w = new World();
    reportsMissing(w);
    const saved = saveAtP(w);
    assert.equal(same(w, saved.logical), true, "the file never left, so the save is its own");
  });

  test("still reported: an edit of the missing file carrying the new file's content", () => {
    const w = new World();
    deletedWhileDown(w);
    reportsMissing(w);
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
      path: P,
      base: R1,
      contentHash: C2,
    });
    assert.notDeepEqual(w.ledger.identity.findings, [], "the device missed decision AA");
    assertFinding(
      w.ledger.identity.findings,
      "INV-7",
      "G3:conflicting-link",
      /another logical file/,
    );
  });

  test("still reported: a missing item with no cause, whatever the user saved since", () => {
    const w = new World();
    reportsMissing(w);
    missingInTrueState(w);
    assertFinding(checkInv1(w.state, w.ledger), "INV-1", "device:local-absent", /no delete-held/);
  });
});

/**
 * The fold follows the device's own commit (seeds 100, 835, 61, 44): the startup scan ends F's
 * missing item and keeps F bound at P, so whatever unsynced user file stands at P then is F
 * returning, whatever passed through P since F left and however the file came there.
 */
describe("decision F2: the file at the path when the device ends the item is the file returning", () => {
  const X = path("daily/x.md");

  /** A new file the device takes in at P (a queued create) and whose delete it takes in too. */
  function passedThroughTakenIn(w: World): void {
    saveAtP(w);
    createQueued(w, "OC1");
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
    w.ledger.recordPathOperationQueued({ device: A, files: [], queued: [op("OC1")] });
  }

  function newFileMovedOntoP(w: World): void {
    w.ledger.recordUserSave({
      device: A,
      path: X,
      contentHash: C2,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    w.ledger.recordUserMove({ device: A, fromPath: X, toPath: P, leavesSyncedSet: false });
  }

  const atP = (w: World) => w.ledger.identity.occupant(A, P)?.logical ?? null;

  test("seeds 100, 835: other files came and went at the path after the missing file left", () => {
    const w = new World();
    deletedWhileDown(w);
    reportsMissing(w);
    passedThroughTakenIn(w);
    crash(w);
    const saved = saveAtP(w);
    restart(w);
    assert.equal(same(w, saved.logical), false, "not before the device says so");
    assert.equal(w.ledger.noteMissingFileReturned(A, F), true);
    assert.equal(same(w, saved.logical), true, "the scan took it for the file returning");
  });

  test("seed 61: a file moved onto the path while the device was down", () => {
    const w = new World();
    deletedWhileDown(w);
    reportsMissing(w);
    crash(w);
    newFileMovedOntoP(w);
    restart(w);
    w.ledger.noteMissingFileReturned(A, F);
    assert.equal(atP(w), linkOfF(w));
  });

  test("seed 61: the same after another file passed through the path", () => {
    const w = new World();
    deletedWhileDown(w);
    reportsMissing(w);
    passedThroughTakenIn(w);
    crash(w);
    newFileMovedOntoP(w);
    restart(w);
    assert.equal(w.ledger.noteMissingFileReturned(A, F), true);
    assert.equal(atP(w), linkOfF(w));
  });

  test("seed 44: the missing file vanished with no vault event, and a file was moved there while down", () => {
    const w = new World();
    w.ledger.recordScriptedDisappearance({ device: A, path: P, file: F });
    reportsMissing(w);
    crash(w);
    newFileMovedOntoP(w);
    restart(w);
    assert.equal(w.ledger.noteMissingFileReturned(A, F), true);
    assert.equal(atP(w), linkOfF(w));
  });

  test("near miss: a file at the path the device queued its own create of is not folded", () => {
    const w = new World();
    deletedWhileDown(w);
    reportsMissing(w);
    passedThroughTakenIn(w);
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C1,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C1 });
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("OC2"),
      contentHash: C1,
      target: { path: P },
    });
    assert.equal(w.ledger.noteMissingFileReturned(A, F), false);
    assert.notEqual(atP(w), linkOfF(w));
  });

  test("near miss: a file whose create the device queued elsewhere and whose move it took in is not folded", () => {
    const w = new World();
    deletedWhileDown(w);
    reportsMissing(w);
    w.ledger.recordUserSave({
      device: A,
      path: X,
      contentHash: C2,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    w.ledger.recordVaultRead({ device: A, path: X, contentHash: C2 });
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("OX"),
      contentHash: C2,
      target: { path: X },
    });
    w.ledger.recordUserMove({ device: A, fromPath: X, toPath: P, leavesSyncedSet: false });
    w.ledger.recordPathOperationQueued({ device: A, files: [], queued: [op("OX")], kind: "move" });
    assert.equal(w.ledger.noteMissingFileReturned(A, F), false);
    assert.notEqual(atP(w), linkOfF(w));
  });

  test("near miss: a file at the path that has its own server file is not folded", () => {
    const w = new World();
    w.commit({ op: "OG", rev: "RG", kind: "create", hash: C2, file: G, path: X });
    w.ledger.recordSeedFile({ device: A, path: X, contentHash: C2 });
    assert.equal(w.ledger.identity.occupant(A, X)?.logical, w.ledger.identity.linkOf(G));
    deletedWhileDown(w);
    reportsMissing(w);
    w.ledger.recordUserMove({ device: A, fromPath: X, toPath: P, leavesSyncedSet: false });
    w.ledger.recordPathOperationQueued({ device: A, files: [G], queued: [], kind: "move" });
    assert.equal(w.ledger.noteMissingFileReturned(A, F), false);
    assert.equal(atP(w), w.ledger.identity.linkOf(G));
  });

  test("near miss: the item ended because the device wrote the file back folds nothing", () => {
    const w = new World();
    deletedWhileDown(w);
    reportsMissing(w);
    w.ledger.recordSeedFile({ device: A, path: P, contentHash: C1 });
    assert.equal(atP(w), linkOfF(w), "the file's own bytes are back");
    assert.equal(w.ledger.noteMissingFileReturned(A, F), false);
  });

  test("near miss: with no delete, move or recorded disappearance of the missing file, nothing is folded", () => {
    const w = new World();
    reportsMissing(w);
    crash(w);
    newFileMovedOntoP(w);
    restart(w);
    assert.equal(w.ledger.noteMissingFileReturned(A, F), false);
    assert.notEqual(atP(w), linkOfF(w));
  });

  test("near miss: the missing file is at another path on the device", () => {
    const w = new World();
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
    w.ledger.recordPathOperationQueued({ device: A, files: [F], queued: [], kind: "move" });
    reportsMissing(w);
    crash(w);
    newFileMovedOntoP(w);
    restart(w);
    assert.equal(w.ledger.noteMissingFileReturned(A, F), false);
  });
});
