/**
 * INV-11 for a file moved onto a bound path during a second down time (seed 975, device A).
 * Device A binds server file F at P and last read C1 there. While A is down the user deletes that
 * file and moves another file B onto P. A restarts and crashes again before it reads anything, the
 * user deletes B's file at P and moves a third file onto P. When A finally scans, it still binds P
 * to F, finds other bytes there and sends them as an edit of F whose base is the revision holding
 * C1: the last content of F the device saw (FR-119, decision F2).
 *
 * The ledger folds both moved files into F, so its last version of F at P before the third file
 * arrived holds B's bytes. The device never read them and the server never held them, so they are
 * not what the edit was derived from: INV-11 counts back past them to what B's file itself found
 * at the path. Still reported: the same edit naming a base that holds other content, and the same
 * edit when the server did hold B's bytes as a revision of F before the edit was sent.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, DeviceId, RevisionId } from "@obsidockd/protocol";
import { checkInv11 } from "#src/invariants/device.js";
import {
  A,
  B,
  C1,
  C2,
  C3,
  C4,
  F,
  file,
  op,
  P,
  path,
  R1,
  rev,
  World,
} from "./invariant-fixtures.js";

/** B's path and server file. */
const Q = path("notes/b.md");
const FB = file("FB");
/** Where the third file, which the device never knew, is first saved. */
const NEW = path("notes/new.md");

/** A world where both devices also hold B at Q, synced as server file FB with content C3. */
function twoFiles(): World {
  const w = new World();
  w.commit({ op: "OB", rev: "RB", kind: "create", hash: C3, file: FB, path: Q });
  for (const device of [A, B]) {
    w.ledger.recordSeedFile({ device, path: Q, contentHash: C3 });
  }
  w.syncDevices();
  return w;
}

function crash(w: World, device: DeviceId = A): void {
  w.ledger.recordDeviceCrash({ device });
  w.ledger.judgeUnobserved(device);
}

function restart(w: World, device: DeviceId = A): void {
  w.ledger.recordDeviceRestart(device);
  w.ledger.judgeUnobserved(device);
}

/** First down time: the user deletes F's file at P and moves B's file onto P. */
function firstDownTime(w: World): void {
  crash(w);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  w.ledger.recordUserMove({ device: A, fromPath: Q, toPath: P, leavesSyncedSet: false });
  restart(w);
}

/** Second down time: the user deletes what stands at P and moves a new file with C2 onto P. */
function secondDownTime(w: World): void {
  crash(w);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C3 });
  w.ledger.recordUserSave({
    device: A,
    path: NEW,
    contentHash: C2,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  w.ledger.recordUserMove({ device: A, fromPath: NEW, toPath: P, leavesSyncedSet: false });
  restart(w);
}

/** A reads P and sends what it finds as an edit of F on `base`; the server commits it. */
function editOfF(
  w: World,
  id: string,
  revision: string,
  hash: ContentHash,
  base: RevisionId,
): void {
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: hash });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op(id),
    kind: "edit",
    file: F,
    path: P,
    base,
    contentHash: hash,
  });
  w.commit({ op: id, rev: revision, kind: "edit", hash });
  w.decide(A, id, "edit", "committed", { base, hash, revisions: [rev(revision)] });
  w.acknowledge(A, id, "committed", rev(revision), hash);
}

const inv11 = (w: World, id: string) =>
  checkInv11(w.state, w.ledger)
    .filter((f) => f.message.includes(id))
    .map((f) => f.clause);

describe("INV-11: an edit of the bound file by a file moved onto its path in a second down time", () => {
  test("seed 975: its base is the content the device last saw, not the unseen file between", () => {
    const w = twoFiles();
    firstDownTime(w);
    secondDownTime(w);
    editOfF(w, "OE", "R2", C2, R1);
    assert.deepEqual(w.ledger.identity.findings, []);
    assert.deepEqual(inv11(w, "OE"), []);
  });

  test("as before: one down time, the base is the content the device last saw", () => {
    const w = twoFiles();
    firstDownTime(w);
    editOfF(w, "OE", "R2", C3, R1);
    assert.deepEqual(inv11(w, "OE"), []);
  });
});

describe("near misses: still reported", () => {
  test("the edit names a base that holds other content", () => {
    const w = twoFiles();
    firstDownTime(w);
    secondDownTime(w);
    w.edit(B, "OB2", "R2", C4, R1, C1);
    editOfF(w, "OE", "R3", C2, rev("R2"));
    assert.deepEqual(inv11(w, "OE"), ["base-content"]);
  });

  test("the server held the file between as a revision: the edit must name that revision", () => {
    const w = twoFiles();
    firstDownTime(w);
    editOfF(w, "OE1", "R2", C3, R1);
    secondDownTime(w);
    editOfF(w, "OE", "R3", C2, R1);
    assert.deepEqual(inv11(w, "OE"), ["base-content"]);
  });

  test("the server held the file between, and the edit names it: clean", () => {
    const w = twoFiles();
    firstDownTime(w);
    editOfF(w, "OE1", "R2", C3, R1);
    secondDownTime(w);
    editOfF(w, "OE", "R3", C2, rev("R2"));
    assert.deepEqual(inv11(w, "OE"), []);
  });
});
