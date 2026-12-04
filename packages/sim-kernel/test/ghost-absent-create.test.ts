/**
 * Owner decisions X (2026-11-23) and AH (2026-11-24): a device records durably that a queued
 * create's file was found absent (`QueueItem.foundAbsent`), and nothing clears the mark while the
 * create is queued. While the device holds that mark, a file the user puts where the create's file
 * was is, for the device, another file, whether the device runs or is down: it records it as its
 * own new file, and the create still binds a missing file. So the ledger starts a new logical file
 * there instead of continuing the one that left (decision F, same path).
 *
 * Nothing wider: with no mark the new file still continues the file that left; a mark that went
 * with its create (the create left the queue), a mark of another create, another device's mark
 * and a mark lost with the device's store change nothing.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { DeviceId } from "@obsidockd/protocol";
import { A, B, C1, C2, op, path, World } from "./invariant-fixtures.js";

const N = path("daily/n.md");

function crash(w: World, device: DeviceId = A): void {
  w.ledger.recordDeviceCrash({ device });
  w.ledger.judgeUnobserved(device);
}

function restart(w: World, device: DeviceId = A): void {
  w.ledger.recordDeviceRestart(device);
  w.ledger.judgeUnobserved(device);
}

/** The user saves a new file at N on `device`, which queues a create of it. */
function queuedCreate(w: World, device: DeviceId = A, id = "OC") {
  const saved = w.ledger.recordUserSave({
    device,
    path: N,
    contentHash: C1,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  w.ledger.recordVaultRead({ device, path: N, contentHash: C1 });
  w.ledger.recordEditRecorded({
    device,
    operationId: op(id),
    contentHash: C1,
    target: { path: N },
  });
  return saved;
}

/** The file vanishes while the device is down, and the device starts with the path empty. */
function vanishedWhileDown(w: World, device: DeviceId = A): void {
  crash(w, device);
  w.ledger.recordUserDelete({ device, path: N, localHash: C1 });
  restart(w, device);
}

function saveAgain(w: World, device: DeviceId = A) {
  return w.ledger.recordUserSave({
    device,
    path: N,
    contentHash: C2,
    derivedFromHash: null,
    priorLocalHash: null,
  });
}

describe("decisions X and AH: a file put where a create recorded absent was", () => {
  test("while the device is down, is a new logical file, not the one that left", () => {
    const w = new World();
    const first = queuedCreate(w);
    vanishedWhileDown(w);
    w.ledger.noteCreateAbsent(A, op("OC"), true);
    crash(w);
    const second = saveAgain(w);
    assert.notEqual(second.logical, first.logical, "the device records it as its own new file");
    restart(w);
    assert.notEqual(
      w.ledger.identity.canonical(second.logical),
      w.ledger.identity.canonical(first.logical),
      "and the restart does not fold it into the file that left",
    );
  });

  test("near miss: with no mark the new file continues the file that left (decision F)", () => {
    const w = new World();
    const first = queuedCreate(w);
    vanishedWhileDown(w);
    crash(w);
    const second = saveAgain(w);
    assert.equal(second.logical, first.logical);
  });

  test("decision AH: the same while the device runs, for nothing clears the mark", () => {
    const w = new World();
    const first = queuedCreate(w);
    vanishedWhileDown(w);
    w.ledger.noteCreateAbsent(A, op("OC"), true);
    const second = saveAgain(w);
    assert.notEqual(second.logical, first.logical, "the device records it as its own new file");
  });

  test("near miss: on a running device with no mark the new file continues the file that left", () => {
    const w = new World();
    const first = queuedCreate(w);
    vanishedWhileDown(w);
    const second = saveAgain(w);
    assert.equal(second.logical, first.logical);
  });

  test("near miss: a mark that went with its create changes nothing", () => {
    const w = new World();
    const first = queuedCreate(w);
    vanishedWhileDown(w);
    w.ledger.noteCreateAbsent(A, op("OC"), true);
    w.ledger.noteCreateAbsent(A, op("OC"), false);
    crash(w);
    const second = saveAgain(w);
    assert.equal(second.logical, first.logical);
  });

  test("near miss: the mark of another create changes nothing", () => {
    const w = new World();
    const first = queuedCreate(w);
    vanishedWhileDown(w);
    w.ledger.noteCreateAbsent(A, op("OTHER"), true);
    crash(w);
    const second = saveAgain(w);
    assert.equal(second.logical, first.logical);
  });

  test("near miss: another device's mark changes nothing on this device", () => {
    const w = new World();
    const first = queuedCreate(w);
    vanishedWhileDown(w);
    w.ledger.noteCreateAbsent(B, op("OC"), true);
    crash(w);
    const second = saveAgain(w);
    assert.equal(second.logical, first.logical);
  });

  test("near miss: a mark lost with the device's store changes nothing", () => {
    const w = new World();
    const first = queuedCreate(w);
    vanishedWhileDown(w);
    w.ledger.noteCreateAbsent(A, op("OC"), true);
    crash(w);
    w.ledger.recordStoreDestroyed({
      device: A,
      localFiles: [],
      storeHashes: [],
      serverDurableHashes: [],
    });
    const second = saveAgain(w);
    assert.equal(second.logical, first.logical);
  });
});
