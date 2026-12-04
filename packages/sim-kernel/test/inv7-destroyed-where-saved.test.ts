/**
 * INV-7 latest-at-destruction (seed 726 recovery at 60 actions). The user moved F from P to Q and
 * saved it there; the device then downloaded F's current bytes to P again, which moves the
 * ledger's `pathOf` back to P. When the store was destroyed the file the user saved in, at Q,
 * still held the save, and the ledger still had F's version there. That save was in its local
 * file, as `heldWhereSaved` accepts at quiescence. Judged at the destruction: a later download
 * that replaces the file at Q does not change what the local file held then.
 *
 * Still reported: other bytes at Q when the store was destroyed, and a file at Q that was another
 * logical file then (the user moved F on and saved a new file with the same bytes there).
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash } from "@obsidockd/protocol";
import { checkInv7 } from "#src/invariants/device.js";
import { A, C1, C2, C3, F, P, path, R1, World } from "./invariant-fixtures.js";

const Q = path("daily/c.md");
const R = path("archive/r.md");
const K = path("notes/a-copy.md");

function destroyedAfterDownload(opts: { atQ?: ContentHash; replacedBefore?: boolean } = {}) {
  const w = new World();
  const { ledger } = w;
  ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
  ledger.recordUserSave({
    device: A,
    path: Q,
    contentHash: C2,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  ledger.recordDelivery({ device: A, file: F, revision: R1, path: P });
  ledger.recordLocalWrite({ device: A, path: P, contentHash: C1 });
  if (opts.replacedBefore) {
    // The user moved F on to R and saved a new file with the same bytes at Q.
    ledger.recordUserMove({ device: A, fromPath: Q, toPath: R, leavesSyncedSet: false });
    ledger.recordUserSave({
      device: A,
      path: Q,
      contentHash: C2,
      derivedFromHash: null,
      priorLocalHash: null,
    });
  }
  ledger.recordStoreDestroyed({
    device: A,
    localFiles: [
      { path: P, contentHash: C1 },
      { path: Q, contentHash: opts.atQ ?? C2 },
    ],
    storeHashes: [C2],
    serverDurableHashes: [C1],
  });
  // Later the device writes other bytes at Q: the destruction is still judged as it was.
  ledger.recordLocalWrite({ device: A, path: Q, contentHash: C3 });
  w.dev(A).files.push({ path: Q, contentHash: C3 });
  return checkInv7(w.state, w.ledger).filter((f) => f.clause === "latest-at-destruction");
}

/** Seed 166: the conflict copy's local move took the user's file from Q to the copy's path K. */
function destroyedAfterMachineMove(atK: ContentHash = C2) {
  const w = new World();
  const { ledger } = w;
  ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  ledger.recordLocalMove({ device: A, fromPath: P, toPath: K, contentHash: C2 });
  ledger.recordStoreDestroyed({
    device: A,
    localFiles: [{ path: K, contentHash: atK }],
    storeHashes: [C2],
    serverDurableHashes: [C1],
  });
  return checkInv7(w.state, w.ledger).filter((f) => f.clause === "latest-at-destruction");
}

describe("INV-7: a save still in its file where the user made it when the store was destroyed", () => {
  test("seed 166 shape: held where a machine's move took the file the user saved in", () => {
    assert.deepEqual(destroyedAfterMachineMove(), []);
  });

  test("still reported: the file the machine moved held other bytes", () => {
    assert.equal(destroyedAfterMachineMove(C3).length, 1);
  });

  test("seed 726 shape: held at the save's path, though pathOf names the download's path", () => {
    assert.deepEqual(destroyedAfterDownload(), []);
  });

  test("still reported: the file at the save's path held other bytes", () => {
    assert.equal(destroyedAfterDownload({ atQ: C3 }).length, 1);
  });

  test("still reported: the file at the save's path was another logical file by then", () => {
    assert.equal(destroyedAfterDownload({ replacedBefore: true }).length, 1);
  });
});
