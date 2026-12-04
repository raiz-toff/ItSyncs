/**
 * INV-7 `latest-at-destruction`, a latest version the device's own reconcile offer bound to a server
 * file holding exactly its bytes (seed 5196 at 256 actions, device D): the offer is answered
 * `already-present` with the conflict copy another device's offer made of the same bytes, the device
 * puts the server's own content over the local file at the path, and then its store is destroyed.
 * The server held the version where the answer said, so the destruction lost nothing of it.
 *
 * Still reported: an answer that came after the destruction, one naming a revision that does not hold
 * the bytes, one given to another device, bytes the harness did not see on the server then, and a
 * named revision a rollback took before the destruction.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContentHash, DeviceId } from "@obsidockd/protocol";
import { checkInv7 } from "#src/invariants/device.js";
import { A, B, C1, C2, C3, file, op, path, rev, World } from "./invariant-fixtures.js";

const Q = path("archive/b.md");
const COPY = path("archive/b-RG.md");
const G = file("G");

function offer(w: World, device: DeviceId): void {
  w.ledger.recordVaultRead({ device, path: Q, contentHash: C2 });
  w.ledger.recordOperationSent({
    device,
    operationId: op("OA"),
    kind: "reconcile-offer",
    file: null,
    path: Q,
    base: null,
    contentHash: C2,
  });
}

function answer(w: World, device: DeviceId, revisionName = "RG"): void {
  w.decide(device, "OA", "reconcile-offer", "already-present", {
    file: null,
    path: COPY,
    hash: C2,
  });
  w.acknowledge(device, "OA", "already-present", rev(revisionName), C2);
}

function destroy(w: World, durable: readonly ContentHash[] = [C1, C2, C3]): void {
  w.ledger.recordStoreDestroyed({
    device: A,
    localFiles: [{ path: Q, contentHash: C3 }],
    storeHashes: [],
    serverDurableHashes: durable,
  });
}

/** The server holds C2 in G, and A's user saved C2 at Q, where the server has C3. */
function savedAtQ(device: DeviceId = A): World {
  const w = new World();
  w.commit({ op: "OQ", rev: "RQ", kind: "create", hash: C3, file: file("FQ"), path: Q });
  w.commit({ op: "OG", rev: "RG", kind: "conflict-copy", hash: C2, file: G, path: COPY });
  w.ledger.recordUserSave({
    device,
    path: Q,
    contentHash: C2,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  return w;
}

function reported(w: World): boolean {
  return checkInv7(w.state, w.ledger).some(
    (f) => f.clause === "latest-at-destruction" && f.message.includes(C2),
  );
}

test("the offer bound the version before the store was destroyed: nothing is lost", () => {
  const w = savedAtQ();
  offer(w, A);
  answer(w, A);
  destroy(w);
  assert.equal(reported(w), false);
});

test("near miss: the answer came after the destruction", () => {
  const w = savedAtQ();
  offer(w, A);
  destroy(w);
  answer(w, A);
  assert.equal(reported(w), true);
});

test("near miss: the answer named a revision that does not hold the bytes", () => {
  const w = savedAtQ();
  offer(w, A);
  answer(w, A, "RQ");
  destroy(w);
  assert.equal(reported(w), true);
});

test("near miss: the answer was given to another device's offer", () => {
  const w = savedAtQ();
  w.ledger.recordUserSave({
    device: B,
    path: Q,
    contentHash: C2,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  offer(w, B);
  answer(w, B);
  destroy(w);
  assert.equal(reported(w), true);
});

test("near miss: the server did not hold the bytes when the store was destroyed", () => {
  const w = savedAtQ();
  offer(w, A);
  answer(w, A);
  destroy(w, [C1, C3]);
  assert.equal(reported(w), true);
});

test("near miss: a rollback took the named revision before the destruction", () => {
  const w = savedAtQ();
  offer(w, A);
  answer(w, A);
  w.ledger.recordRollback({
    removedRevisions: [rev("RG")],
    removedHashes: [{ contentHash: C2, holders: [] }],
    removedUndoPoints: [],
  });
  destroy(w);
  assert.equal(reported(w), true);
});
