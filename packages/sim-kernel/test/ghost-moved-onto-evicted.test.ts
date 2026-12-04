/**
 * FR-119 with owner decision F2, for a bound file that disappeared with no vault event (seeds 152,
 * 382, 732). While a device is down, the harness makes synced file A's local copy disappear from
 * path P (a scripted disappearance: no delete event, no user action), and the user then moves
 * another file B onto P. At its next scan the device still binds P to A's server file, holds no
 * missing item for it, and finds other bytes there: it cannot tell that from an edit of A, so it
 * sends B's bytes as an edit of A's server file (FR-119: "a file moved while the app was not
 * running onto the path of another file that left is sent as an edit of that file").
 *
 * The checker accepts exactly that, as it does when A left by a user delete or move the device
 * never took in (ghost-moved-onto-vacated). Still reported: the same edit with no disappearance,
 * with a disappearance on another device or at another path, when the device already reports A
 * missing at P (decision AA: the moved file is its own file), when the device took B's move in,
 * and when the device wrote A back at P after the disappearance.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, DeviceId, VaultPath } from "@obsidockd/protocol";
import { A, B, C1, C2, C3, F, file, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

/** B's path and server file. */
const Q = path("notes/b.md");
const FB = file("FB");
/** Where a file the device never knew is first saved. */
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

/** The harness makes F's local copy disappear, with no vault event. */
function disappears(w: World, device: DeviceId = A, at: VaultPath = P): void {
  w.ledger.recordScriptedDisappearance({ device, path: at, file: F });
}

function moveOntoP(w: World, from: VaultPath = Q): void {
  w.ledger.recordUserMove({ device: A, fromPath: from, toPath: P, leavesSyncedSet: false });
}

/** Device A's scan reads P and sends what it holds as an edit of F, the file it binds there. */
function sendEditOfF(w: World, hash: ContentHash = C3): void {
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: hash });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: F,
    path: P,
    base: R1,
    contentHash: hash,
  });
}

const clauses = (w: World) => w.ledger.identity.findings.map((f) => f.clause);

describe("FR-119: a file moved onto the path of a file that disappeared, while the device was down", () => {
  test("seed 382: a synced file moved there is sent as an edit of the file that disappeared", () => {
    const w = twoFiles();
    crash(w);
    disappears(w);
    moveOntoP(w);
    restart(w);
    sendEditOfF(w);
    assert.deepEqual(clauses(w), []);
    w.commit({ op: "OE", rev: "R2", kind: "edit", hash: C3 });
    assert.ok(w.ledger.identity.explanationOf(rev("R2")) !== null, "the edit is explained");
    assert.equal(w.ledger.identity.occupant(A, P)?.logical, w.ledger.identity.linkOf(F));
  });

  test("seed 152: a file the device never knew, moved there, is sent as an edit of that file", () => {
    const w = new World();
    crash(w);
    disappears(w);
    w.ledger.recordUserSave({
      device: A,
      path: NEW,
      contentHash: C2,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    moveOntoP(w, NEW);
    restart(w);
    sendEditOfF(w, C2);
    assert.deepEqual(clauses(w), []);
  });

  test("the disappearance came before the crash and the device had not noticed it", () => {
    const w = twoFiles();
    disappears(w);
    crash(w);
    moveOntoP(w);
    restart(w);
    sendEditOfF(w);
    assert.deepEqual(clauses(w), []);
  });
});

describe("near misses: the same edit is still reported", () => {
  const REPORTED = ["G3:conflicting-link"];

  test("nothing disappeared: the user moved the file over one that still stood there", () => {
    const w = twoFiles();
    crash(w);
    moveOntoP(w);
    restart(w);
    sendEditOfF(w);
    assert.deepEqual(clauses(w), REPORTED);
  });

  test("the disappearance was on another device", () => {
    const w = twoFiles();
    crash(w);
    disappears(w, B);
    moveOntoP(w);
    restart(w);
    sendEditOfF(w);
    assert.deepEqual(clauses(w), REPORTED);
  });

  test("the disappearance was at another path", () => {
    const w = twoFiles();
    crash(w);
    disappears(w, A, path("archive/a.md"));
    moveOntoP(w);
    restart(w);
    sendEditOfF(w);
    assert.deepEqual(clauses(w), REPORTED);
  });

  test("decision AA: the device already reports the file missing at the path", () => {
    const w = twoFiles();
    disappears(w);
    w.ledger.noteMissingItem(A, F, P);
    crash(w);
    moveOntoP(w);
    restart(w);
    sendEditOfF(w);
    assert.deepEqual(clauses(w), REPORTED);
  });

  test("the device took the move in: it queued the moved file's own move", () => {
    const w = twoFiles();
    disappears(w);
    moveOntoP(w);
    w.ledger.recordPathOperationQueued({ device: A, files: [FB], queued: [], kind: "move" });
    crash(w);
    restart(w);
    sendEditOfF(w);
    assert.deepEqual(clauses(w), REPORTED);
  });

  test("the device wrote the file back at the path after the disappearance", () => {
    const w = twoFiles();
    disappears(w);
    w.ledger.recordDelivery({ device: A, file: F, revision: R1, path: P });
    w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C1 });
    crash(w);
    moveOntoP(w);
    restart(w);
    sendEditOfF(w);
    assert.deepEqual(clauses(w), REPORTED);
  });
});
