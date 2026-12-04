/**
 * AUDIT: expected to FAIL on this branch.
 *
 * Target: `#duplicatedByReconcile` / `#reconcileLeftDuplicate` / `#createdWhereReconcileLeftIt`
 * in packages/sim-kernel/src/ghost/identity.ts (commit 5c754c5, owner decision J, as re-read
 * through the per-device index by 00fef07; the send-time half came with "decision J at send
 * time").
 *
 * Wrong behaviour: a device finishes a cold-start reconcile in which it offered file F at P and,
 * as in every reconcile, was told by the server where F is (an offer result or a manifest page
 * naming F at P: a "delivery" of F at P). AFTER the reconcile has finished the user moves the file
 * from P to Q on that running device. The device does not send a move: it sends a create of the
 * same bytes at Q, and then downloads F again at P. The server and every device now hold the file
 * twice, and the file the user moved away is back at its old path. Decision J accepts a duplicate
 * only for a file moved WHILE the reconcile ran. The commit's own near miss ("the move was made
 * after the reconcile finished") is reported only because that fixture records no delivery: the
 * clause `fetchedElsewhere` (any delivery of the file's server file, at a path other than the
 * create's path, inside the reconcile) is true for the file's own unmoved path P, so a move made
 * at any later time, until the device's next reconcile, is accepted.
 *
 * Expected: G4:no-provenance at the send and a G5 unexplained revision (INV-2) for the create.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkRunInvariants } from "#src/invariants/index.js";
import { A, C1, F, file, op, P, path, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const Q = path("archive/a.md");

function lateMove(deliveredInReconcile: boolean): World {
  const w = new World();
  w.ledger.recordReconcileStarted(A);
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C1 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OF"),
    kind: "reconcile-offer",
    file: null,
    path: P,
    base: null,
    contentHash: C1,
    fromQueuedOperation: false,
  });
  // The offer's result (or the manifest page) names F where it has always been: at P.
  if (deliveredInReconcile) {
    w.ledger.recordDelivery({ device: A, file: F, revision: rev("R1"), path: P });
  }
  w.ledger.recordReconcileFinished(A);
  // Only now, with the reconcile over, does the user move the file.
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
  w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C1 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OC"),
    kind: "create",
    file: null,
    path: Q,
    base: null,
    contentHash: C1,
  });
  w.commit({ op: "OC", rev: "RG", kind: "create", hash: C1, file: G, path: Q });
  w.decide(A, "OC", "create", "committed", {
    file: G,
    path: Q,
    hash: C1,
    revisions: [rev("RG")],
  });
  w.acknowledge(A, "OC", "committed", rev("RG"), C1);
  // The device then downloads F again where the user moved it away from.
  w.ledger.recordDelivery({ device: A, file: F, revision: rev("R1"), path: P });
  w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C1 });
  // Every device ends holding both files, as the server does.
  w.syncDevices();
  return w;
}

const clauses = (w: World): string[] =>
  checkRunInvariants(w.state, w.ledger).map((f) => `${f.invariant} ${f.clause}`);

describe("AUDIT decision J: a move made after the reconcile, sent as a create", () => {
  test("control: with no delivery in the reconcile the create is unexplained", () => {
    const w = lateMove(false);
    assert.equal(w.ledger.identity.explanationOf(rev("RG")), null);
    assert.ok(clauses(w).includes("INV-2 G5:unexplained-revision"));
  });

  test("with the file's ordinary delivery at its own path in the reconcile it is still unexplained", () => {
    const w = lateMove(true);
    const found = clauses(w);
    assert.equal(
      w.ledger.identity.explanationOf(rev("RG")),
      null,
      `the duplicate create was explained; every finding of the whole checker: ${JSON.stringify(found)}`,
    );
    assert.ok(found.includes("INV-2 G5:unexplained-revision"));
  });
});
