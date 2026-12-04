/**
 * Owner decision F2 for a file moved away and back (seed 559 at 228 actions, device B). The user
 * moved a bound file around while the device was down, so the restart judged the moves never taken
 * in: the file became a new logical file at the place it was then (`unobservedMove`) and the
 * original left the device. After the restart, with the device running but not yet having read the
 * bound path, the user moved the file back onto it. The device cannot tell it from the bound file
 * edited (decision F: no rename detection) and sends its bytes as an edit of the bound file, so the
 * ledger folds the file the move left into the original.
 *
 * Still reported: the file returned to another path, a create the device queued for the file
 * before it came back, and a read of the bound path made while the file was away.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { DeviceId } from "@obsidockd/protocol";
import { A, C1, C2, C3, F, op, P, path, R1, World } from "./invariant-fixtures.js";

const R = path("daily/b.md");
const S = path("archive/b.md");
const T = path("notes/t.md");

function crash(w: World, device: DeviceId = A): void {
  w.ledger.recordDeviceCrash({ device });
  w.ledger.judgeUnobserved(device);
}

function restart(w: World, device: DeviceId = A): void {
  w.ledger.recordDeviceRestart(device);
  w.ledger.judgeUnobserved(device);
}

interface Options {
  /** Where the user moves the file after the restart; P when omitted. */
  readonly backTo?: typeof P;
  /** The device read R and queued a create of the file there before it came back. */
  readonly createQueued?: boolean;
  /** The device read these bytes at P while the file was away. */
  readonly readAtP?: boolean;
}

/** The user saves C2 over F's C1 at P; moves it away while A is down; A restarts; it comes back. */
function world(options: Options = {}): World {
  const w = new World();
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  w.ledger.recordUserSave({
    device: A,
    path: T,
    contentHash: C3,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  crash(w);
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: R, leavesSyncedSet: false });
  restart(w);
  if (options.createQueued) {
    w.ledger.recordVaultRead({ device: A, path: R, contentHash: C2 });
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("OC"),
      contentHash: C2,
      target: { path: R },
    });
  }
  if (options.readAtP) w.ledger.recordVaultRead({ device: A, path: P, contentHash: C3 });
  const back = options.backTo ?? P;
  w.ledger.recordUserMove({ device: A, fromPath: R, toPath: back, leavesSyncedSet: false });
  w.ledger.recordVaultRead({ device: A, path: back, contentHash: C2 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: F,
    path: P,
    base: R1,
    contentHash: C2,
  });
  return w;
}

const clauses = (w: World) => w.ledger.identity.findings.map((f) => f.clause);

describe("owner decision F2: a file moved around while the device was down, back after the restart", () => {
  test("seed 559: its edit of the bound file traces to the file the moves left", () => {
    const w = world();
    assert.deepEqual(clauses(w), []);
    const held = w.ledger.identity.occupant(A, P);
    assert.ok(held !== null);
    assert.equal(w.ledger.identity.canonical(held.logical), w.ledger.identity.linkOf(F));
  });
});

describe("near misses: the same edit stays reported", () => {
  test("the file came back to another path", () => {
    assert.deepEqual(clauses(world({ backTo: S })), ["G3:conflicting-link"]);
  });

  test("the device queued a create of the file before it came back", () => {
    assert.deepEqual(clauses(world({ createQueued: true })), ["G3:conflicting-link"]);
  });

  test("the device read the bound path while the file was away", () => {
    assert.deepEqual(clauses(world({ readAtP: true })), ["G3:conflicting-link"]);
  });
});
