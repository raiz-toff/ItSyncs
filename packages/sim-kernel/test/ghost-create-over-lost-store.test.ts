/**
 * FR-063 and FR-066 (seed 856 at full length; checker audit F2 finding 1 left this case
 * unexplained). Device A holds F at P and the user saves it there. A's store is destroyed. The
 * server's F is meanwhile at Q, and A, rebuilding its store, is given F at Q. The user saves the
 * local file at P again. A binds nothing at P any more, so it sends the kept local file as a
 * create: the latest version is not lost, nothing is deleted or moved.
 *
 * Decision J does not cover this (no reconcile offered the file at P), and its audit cases stay
 * reported. The near misses here stay reported too: no store loss, a delivery since the loss at P
 * itself, and a delivery elsewhere only from before the loss.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkRunInvariants } from "#src/invariants/index.js";
import { runSeedReport } from "#src/run-seed.js";
import { A, C1, C2, C3, file, op, P, path, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const Q = path("inbox.md");

function lostStore(opts: {
  destroyed: boolean;
  delivered: "after-loss" | "here" | "before-loss";
}): World {
  const w = new World();
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  // The server's F is moved to Q by another device; A has not pulled it.
  w.commit({ op: "OM", rev: "R2", kind: "move", hash: C1, path: Q });
  const deliver = (at: typeof P) =>
    w.ledger.recordDelivery({ device: A, file: file("F"), revision: rev("R2"), path: at });
  if (opts.delivered === "before-loss") deliver(Q);
  if (opts.destroyed) {
    w.ledger.recordStoreDestroyed({
      device: A,
      localFiles: [{ path: P, contentHash: C2 }],
      storeHashes: [],
      serverDurableHashes: [],
    });
  }
  // A is given F at Q (or, in a near miss, at P, or not since the loss).
  if (opts.delivered === "after-loss") deliver(Q);
  if (opts.delivered === "here") deliver(P);
  // The user saves the local file at P again, and A sends it as a create.
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C3,
    derivedFromHash: C2,
    priorLocalHash: C2,
  });
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C3 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OC"),
    kind: "create",
    file: null,
    path: P,
    base: null,
    contentHash: C3,
  });
  w.commit({ op: "OC", rev: "RG", kind: "create", hash: C3, file: G, path: P });
  w.decide(A, "OC", "create", "committed", {
    file: G,
    path: P,
    hash: C3,
    revisions: [rev("RG")],
  });
  w.acknowledge(A, "OC", "committed", rev("RG"), C3);
  w.syncDevices();
  return w;
}

const clauses = (w: World): string[] =>
  checkRunInvariants(w.state, w.ledger).map((f) => `${f.invariant} ${f.clause}`);

describe("a create of the local file a device kept through a store loss (FR-063, FR-066)", () => {
  test("the server's file was given to the device elsewhere after the loss: explained", () => {
    const found = clauses(lostStore({ destroyed: true, delivered: "after-loss" }));
    assert.ok(!found.some((c) => /G4:no-provenance|G5:unexplained-revision/.test(c)), `${found}`);
  });

  test("near miss: no store loss, so the same create is unexplained", () => {
    const found = clauses(lostStore({ destroyed: false, delivered: "after-loss" }));
    assert.ok(found.includes("INV-2 G5:unexplained-revision"), `${found}`);
  });

  test("near miss: the device was given the server's file at P itself after the loss", () => {
    const found = clauses(lostStore({ destroyed: true, delivered: "here" }));
    assert.ok(found.includes("INV-2 G5:unexplained-revision"), `${found}`);
  });

  test("near miss: the server's file was given elsewhere only before the loss", () => {
    const found = clauses(lostStore({ destroyed: true, delivered: "before-loss" }));
    assert.ok(found.includes("INV-2 G5:unexplained-revision"), `${found}`);
  });

  test("seed 856 (recovery) at full length: B's create of the archive/a.md it kept is explained", () => {
    const { result } = runSeedReport({ seed: 856, profile: "recovery" });
    assert.deepEqual(
      result.violations.map((v) => v.message),
      [],
    );
  });
});
