/**
 * A crash while a queue recording is held, with the overwrite made before the crash (2026-11-22,
 * seeds 635 and 104). FR-042: a crash loses a version whose queue recording had not committed, and
 * the device need not keep a durable copy. INV-7's third exemption rests on "recorded", not
 * "staged": a version whose recording never committed before the crash, and which the user had
 * already replaced with a later save on that device, owes nothing, staged or not. A version whose
 * recording committed, and one no later save replaced before the crash (it is the content on disk
 * at restart), keep their duty.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash } from "@obsidockd/protocol";
import type { UserSave } from "#src/ghost/ledger.js";
import { checkInv7 } from "#src/invariants/device.js";
import { versionLossExempt } from "#src/invariants/shared.js";
import { A, C1, C2, C3, P, World } from "./invariant-fixtures.js";

function save(w: World, hash: ContentHash, from: ContentHash): UserSave {
  return w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: hash,
    derivedFromHash: from,
    priorLocalHash: from,
  });
}

/** The user saves C2; the device reads it and durably stages its bytes, but records no item yet. */
function stagedNotRecorded(w: World): UserSave {
  const version = save(w, C2, C1);
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  w.ledger.recordContentStaged({ device: A, contentHash: C2 });
  return version;
}

function crash(w: World): void {
  w.ledger.recordDeviceCrash({ device: A });
}

function restart(w: World): void {
  w.ledger.recordDeviceRestart(A);
}

function lost(w: World, hash: ContentHash) {
  return checkInv7(w.state, w.ledger).filter(
    (f) => f.clause === "unacknowledged-lost" && f.message.includes(hash),
  );
}

describe("INV-7: a version replaced before a crash that discarded its unrecorded item", () => {
  test("seed 635 shape: staged, replaced by a later save, then the crash before the recording", () => {
    const w = new World();
    const version = stagedNotRecorded(w);
    save(w, C3, C2);
    crash(w);
    assert.ok(w.ledger.log.crashes.at(-1)?.discardedVersions.includes(version.version));
    restart(w);
    w.dev(A).files = [{ path: P, contentHash: C3 }];
    assert.equal(versionLossExempt(w.state, w.ledger, version), true);
    assert.deepEqual(lost(w, C2), []);
  });

  test("the same while the device is still down after the crash", () => {
    const w = new World();
    const version = stagedNotRecorded(w);
    save(w, C3, C2);
    crash(w);
    w.dev(A).files = [{ path: P, contentHash: C3 }];
    assert.equal(versionLossExempt(w.state, w.ledger, version), true);
    assert.deepEqual(lost(w, C2), []);
  });
});

describe("INV-7: still reported", () => {
  test("a version whose recording committed before the crash", () => {
    const w = new World();
    const version = stagedNotRecorded(w);
    w.recordEdit(A, C2, "O2");
    save(w, C3, C2);
    crash(w);
    restart(w);
    // The device dropped the queue item it had durably recorded.
    w.dev(A).files = [{ path: P, contentHash: C3 }];
    assert.equal(versionLossExempt(w.state, w.ledger, version), false);
    assert.ok(lost(w, C2).length > 0);
  });

  // Decision R (2026-11-23) changed this test: with the later save after the restart and no read
  // in between, the version now owes nothing. It keeps its finding by the read after the restart,
  // which starts the duty again.
  test("a staged version the device read again after the restart, replaced after that read, then dropped", () => {
    const w = new World();
    const version = stagedNotRecorded(w);
    crash(w);
    restart(w);
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    save(w, C3, C2);
    w.dev(A).files = [{ path: P, contentHash: C3 }];
    assert.equal(versionLossExempt(w.state, w.ledger, version), false);
    assert.ok(lost(w, C2).length > 0);
  });

  test("a staged version nothing replaced, put back to the server content by the device", () => {
    const w = new World();
    const version = stagedNotRecorded(w);
    crash(w);
    restart(w);
    w.dev(A).files = [{ path: P, contentHash: C1 }];
    assert.equal(versionLossExempt(w.state, w.ledger, version), false);
    assert.ok(lost(w, C2).length > 0);
  });
});

/**
 * Seed 104's timing: a finding is collected at the check right after the crash, before the user's
 * overwrite while down that decision E exempts, and findings stick. While the device is down and a
 * crash or store loss discarded the version, `unacknowledged-lost` waits for the restart.
 */
describe("INV-7: a version a crash discarded is judged when the device restarts", () => {
  function downAfterCrash(w: World): UserSave {
    const version = stagedNotRecorded(w);
    crash(w);
    w.state.quiescent = false;
    w.dev(A).files = [{ path: P, contentHash: C1 }];
    return version;
  }

  test("while the device is down, the finding waits", () => {
    const w = new World();
    downAfterCrash(w);
    assert.deepEqual(lost(w, C2), []);
  });

  test("overwritten while down, then exempt at the restart (decision E)", () => {
    const w = new World();
    const version = downAfterCrash(w);
    save(w, C3, C2);
    w.dev(A).files = [{ path: P, contentHash: C3 }];
    restart(w);
    assert.equal(versionLossExempt(w.state, w.ledger, version), true);
    assert.deepEqual(lost(w, C2), []);
  });

  test("still reported: after the restart with no overwrite while down", () => {
    const w = new World();
    downAfterCrash(w);
    restart(w);
    assert.ok(lost(w, C2).length > 0);
  });

  test("still reported: at quiescence, even with the device down", () => {
    const w = new World();
    downAfterCrash(w);
    w.state.quiescent = true;
    assert.ok(lost(w, C2).length > 0);
  });

  test("still reported: a version the crash did not discard, while the device is down", () => {
    const w = new World();
    stagedNotRecorded(w);
    w.recordEdit(A, C2, "O2");
    crash(w);
    w.state.quiescent = false;
    w.dev(A).files = [{ path: P, contentHash: C1 }];
    w.dev(A).queue = [];
    assert.ok(lost(w, C2).length > 0);
  });
});
