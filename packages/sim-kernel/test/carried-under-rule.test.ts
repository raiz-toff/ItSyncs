/**
 * Seed 776 at 14 actions (recovery, device C). While the device is down the user moves its bound
 * file F away from P, saves a new file elsewhere in the same folder and moves it onto P; then the
 * device's own selective-sync rule for that folder begins, before it starts again. The device never
 * took in any of it: it still binds P to F, finds the new file's bytes there, and rightly sends
 * nothing, because the folder is excluded. For it, the bytes at P are the user's own work under its
 * rule, exactly as a save at P after the rule began would be (`selectiveSyncStands`), and they stay
 * on the device for that recorded cause (INV-7 latest-at-quiescence).
 *
 * Kept strict: the rule must stand and cover P; the bytes at P must be the version the ledger traces
 * there through a user move the device never took in (decision F, `carriedOn`); and the device
 * must not have recorded that version before the rule began. Once the rule ends the difference
 * must be resolved or reported.
 */
import { describe, test } from "node:test";
import type { ContentHash, DeviceId } from "@obsidockd/protocol";
import { checkRunInvariants } from "#src/invariants/index.js";
import {
  A,
  assertClean,
  assertFinding,
  C2,
  C3,
  F,
  op,
  P,
  path,
  World,
} from "./invariant-fixtures.js";

const AWAY = path("archive/a.md");
const X = path("notes/x.md");

function crash(w: World, device: DeviceId = A): void {
  w.ledger.recordDeviceCrash({ device });
  w.ledger.judgeUnobserved(device);
}

function restart(w: World, device: DeviceId = A): void {
  w.ledger.recordDeviceRestart(device);
  w.ledger.judgeUnobserved(device);
}

/** While A is down: F moved from P to AWAY, a new file saved at X with C2, and moved onto P. */
function userWorkWhileDown(w: World): void {
  crash(w);
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: AWAY, leavesSyncedSet: false });
  w.ledger.recordUserSave({
    device: A,
    path: X,
    contentHash: C2,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  w.ledger.recordUserMove({ device: A, fromPath: X, toPath: P, leavesSyncedSet: false });
}

/** A still binds P to F (server content C1) and holds `hash` there; nothing is reported. */
function settled(w: World, hash: ContentHash = C2): void {
  const local = w.dev(A).files.find((f) => f.path === P);
  if (local) local.contentHash = hash;
}

function rule(w: World, pathRule = "notes/") {
  return w.ledger.recordSelectiveSyncRule({ device: A, pathRule });
}

describe("bytes moved, unobserved, onto a bound path under the device's own standing rule", () => {
  test("the rule explains them for INV-1 and keeps them for INV-7", () => {
    const w = new World();
    userWorkWhileDown(w);
    rule(w);
    restart(w);
    settled(w);
    assertClean(checkRunInvariants(w.state, w.ledger));
  });

  test("near miss: once the rule ends, the difference must be resolved or reported", () => {
    const w = new World();
    userWorkWhileDown(w);
    const r = rule(w);
    restart(w);
    settled(w);
    w.ledger.endCause(r);
    const findings = checkRunInvariants(w.state, w.ledger);
    assertFinding(findings, "INV-1", "device:content", /no item/);
    assertFinding(findings, "INV-7", "latest-at-quiescence", /recorded cause/);
  });

  test("near miss: a rule for another folder explains nothing", () => {
    const w = new World();
    userWorkWhileDown(w);
    rule(w, "daily/");
    restart(w);
    settled(w);
    const findings = checkRunInvariants(w.state, w.ledger);
    assertFinding(findings, "INV-1", "device:content", /no item/);
    assertFinding(findings, "INV-7", "latest-at-quiescence", /recorded cause/);
  });

  test("near miss: other bytes at the path than the moved version are not explained", () => {
    const w = new World();
    userWorkWhileDown(w);
    rule(w);
    restart(w);
    settled(w, C3);
    assertFinding(checkRunInvariants(w.state, w.ledger), "INV-1", "device:content", /no item/);
  });

  test("near miss: a device that took the moves in (never down) is not excused", () => {
    const w = new World();
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: AWAY, leavesSyncedSet: false });
    w.ledger.recordUserSave({
      device: A,
      path: X,
      contentHash: C2,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    w.ledger.recordUserMove({ device: A, fromPath: X, toPath: P, leavesSyncedSet: false });
    rule(w);
    settled(w);
    assertFinding(checkRunInvariants(w.state, w.ledger), "INV-1", "device:content", /no item/);
  });

  test("near miss: a device that recorded the moved version before the rule began is not excused", () => {
    const w = new World();
    userWorkWhileDown(w);
    restart(w);
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("OE"),
      contentHash: C2,
      target: { file: F },
    });
    rule(w);
    settled(w);
    assertFinding(checkRunInvariants(w.state, w.ledger), "INV-1", "device:content", /no item/);
  });
});
