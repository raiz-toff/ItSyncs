/**
 * INV-10 and a version the ledger put in place of the user's save (seed 2856 at 220 actions). The
 * user moves a file while the device is down, so its bytes are a version of the file it became, with
 * no save of its own; the device sends that version, it comes back stale, and the store is destroyed
 * before the device acts on it. The user saved over the file before the device ran again. INV-7 judges
 * that loss on the user's save, whose duty the version carries (decision E), and INV-10 judges it
 * alike.
 *
 * Still reported: the same loss when the user left the file alone, and when only another file was
 * saved over.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, VaultPath } from "@obsidockd/protocol";
import { checkInv10 } from "#src/invariants/convergence.js";
import { A, C1, C2, C3, P, path, World } from "./invariant-fixtures.js";

const Q = path("notes/moved.md");

function save(w: World, at: VaultPath, hash: ContentHash, from: ContentHash | null): void {
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: from,
    priorLocalHash: from,
  });
}

/** C2 is saved at P, moved unobserved to Q, read there, sent, stale, and lost with A's store. */
function lost(then: (w: World) => void): World {
  const w = new World();
  const { ledger } = w;
  ledger.recordDeviceCrash({ device: A });
  ledger.judgeUnobserved(A);
  save(w, P, C2, C1);
  ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
  ledger.recordDeviceRestart(A);
  ledger.judgeUnobserved(A);
  const read = ledger.recordVaultRead({ device: A, path: Q, contentHash: C2 });
  const version = read.version;
  assert.ok(version !== null, "the moved file's version");
  assert.ok(!ledger.log.saves.some((s) => s.version === version.version), "no save of its own");
  ledger.recordDivergedVersion({ device: A, version, contentHash: C2, cause: "stale" });
  ledger.recordDeviceCrash({ device: A });
  ledger.recordStoreDestroyed({
    device: A,
    localFiles: [{ path: Q, contentHash: C2 }],
    storeHashes: [C2],
    serverDurableHashes: [C1],
  });
  ledger.judgeUnobserved(A);
  then(w);
  ledger.recordDeviceRestart(A);
  ledger.judgeUnobserved(A);
  w.state.quiescent = true;
  return w;
}

const diverged = (w: World) =>
  checkInv10(w.state, w.ledger).filter((f) => f.clause === "diverged-version");

describe("INV-10: a lost version that stands in for the user's save", () => {
  test("seed 2856: the user saved over the file before the device ran again", () => {
    assert.deepEqual(diverged(lost((w) => save(w, Q, C3, C2))), []);
  });

  test("near miss: the user left the file alone", () => {
    assert.equal(diverged(lost(() => {})).length, 1);
  });

  test("near miss: the user saved a new file where the file had been", () => {
    assert.equal(diverged(lost((w) => save(w, P, C3, null))).length, 1);
  });
});
