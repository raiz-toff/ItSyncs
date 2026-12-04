/**
 * Decisions E ("the latest is enough") and F ("unobserved moves") composed for a delete (seeds 30
 * and 104 at full length). The user saves a file while the device is down and moves it (or its
 * folder); the move is judged never taken in, so the file at the new path is a new logical file
 * (`unobservedMove`). Right after the restart the user deletes the file at its new path before any
 * read returned the saved bytes. That delete is the user's explicit delete of the moved file, as a
 * save there replaces it (`sameOrMoveCopyOf`), so the version no read returned is out of scope and
 * is not the file's latest. A delete on another device, or one after a read returned the bytes,
 * still leaves the duty. A delete of another file at the move's target before the move, which
 * decision F2 later folds the moved file into, is no delete of the moved version: that near miss is
 * "B's unpushed save is lost when the device never sends the edit" in ghost-moved-onto-vacated.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, DeviceId, VaultPath } from "@obsidockd/protocol";
import type { UserSave } from "#src/ghost/ledger.js";
import { checkInv7 } from "#src/invariants/device.js";
import { userDeleteBetween, versionLossExempt } from "#src/invariants/shared.js";
import { A, B, C1, C2, P, path, World } from "./invariant-fixtures.js";

const Q = path("archive/moved.md");
const R = path("other/moved.md");

function crash(w: World, device: DeviceId = A): void {
  w.ledger.recordDeviceCrash({ device });
  w.ledger.judgeUnobserved(device);
}

function restart(w: World, device: DeviceId = A): void {
  w.ledger.recordDeviceRestart(device);
  w.ledger.judgeUnobserved(device);
}

function move(w: World, from: VaultPath, to: VaultPath): void {
  w.ledger.recordUserMove({ device: A, fromPath: from, toPath: to, leavesSyncedSet: false });
}

/** A is down; the user saves C2 at P and moves it along `moves`; A restarts. */
function savedAndMovedWhileDown(w: World, moves: readonly VaultPath[] = [Q]): UserSave {
  crash(w);
  const lost = w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  let at = P;
  for (const to of moves) {
    move(w, at, to);
    at = to;
  }
  restart(w);
  return lost;
}

function deleteAt(w: World, at: VaultPath, hash: ContentHash, device: DeviceId = A): void {
  w.ledger.recordUserDelete({ device, path: at, localHash: hash });
}

function inv7About(w: World, hash: ContentHash) {
  return checkInv7(w.state, w.ledger).filter((f) => f.message.includes(hash));
}

describe("INV-7: a delete of the file an unobserved move left deletes the moved version", () => {
  test("seed 104 shape: saved and moved while down, deleted at the new path before any read", () => {
    const w = new World();
    const lost = savedAndMovedWhileDown(w);
    deleteAt(w, Q, C2);
    w.syncDevices();
    assert.notEqual(userDeleteBetween(w.ledger, lost, lost.at, Number.POSITIVE_INFINITY), null);
    assert.equal(versionLossExempt(w.state, w.ledger, lost), true);
    assert.deepEqual(inv7About(w, C2), [], JSON.stringify(checkInv7(w.state, w.ledger)));
  });

  test("seed 30 shape: two unobserved moves, deleted at the last path", () => {
    const w = new World();
    const lost = savedAndMovedWhileDown(w, [Q, R]);
    deleteAt(w, R, C2);
    w.syncDevices();
    assert.equal(versionLossExempt(w.state, w.ledger, lost), true);
    assert.deepEqual(inv7About(w, C2), []);
  });
});

describe("INV-7: still reported after an unobserved move", () => {
  test("a delete at the new path on another device", () => {
    const w = new World();
    const lost = savedAndMovedWhileDown(w);
    deleteAt(w, Q, C2, B);
    w.syncDevices();
    assert.equal(userDeleteBetween(w.ledger, lost, lost.at, Number.POSITIVE_INFINITY), null);
    assert.equal(versionLossExempt(w.state, w.ledger, lost), false);
    const found = inv7About(w, C2).map((f) => f.clause);
    assert.ok(found.includes("unacknowledged-lost"), JSON.stringify(found));
    assert.ok(found.includes("latest-at-quiescence"), JSON.stringify(found));
  });

  test("a read after the restart returned the bytes before the delete", () => {
    const w = new World();
    const lost = savedAndMovedWhileDown(w);
    w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C2 });
    deleteAt(w, Q, C2);
    w.syncDevices();
    assert.equal(versionLossExempt(w.state, w.ledger, lost), false);
    assert.ok(inv7About(w, C2).some((f) => f.clause === "unacknowledged-lost"));
  });

  test("a delete of another file at an unrelated path", () => {
    const w = new World();
    const lost = savedAndMovedWhileDown(w);
    w.ledger.recordUserSave({
      device: A,
      path: R,
      contentHash: C1,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    deleteAt(w, R, C1);
    w.syncDevices();
    assert.equal(versionLossExempt(w.state, w.ledger, lost), false);
    assert.ok(inv7About(w, C2).some((f) => f.clause === "unacknowledged-lost"));
  });
});
