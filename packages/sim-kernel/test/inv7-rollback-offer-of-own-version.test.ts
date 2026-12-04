/**
 * Near miss of audit-rollback-same-bytes-elsewhere (decision T): the same restore that removed the
 * user's edit C2 of F, but the holder then offers the bytes it read from F's own local file, and
 * the server commits them as a new file. That file is one the holder's offer of this version
 * created, so the bytes are reachable and INV-7 stays silent.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkInv2 } from "#src/invariants/convergence.js";
import { checkInv7 } from "#src/invariants/device.js";
import { A, C1, C2, file, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const Q = path("archive/offered.md");

describe("INV-7 decision T: an offer after the restore of the very version restores it", () => {
  test("the holder offers F's version again; the new file holds the bytes", () => {
    const w = new World();
    w.edit(A, "O2", "R2", C2, R1, C1);
    w.state.server.revisions = w.state.server.revisions.filter((r) => r.revisionId !== rev("R2"));
    w.ledger.recordRollback({
      removedRevisions: [rev("R2")],
      removedHashes: [{ contentHash: C2, holders: [{ device: A, path: P, inQueue: false }] }],
      removedUndoPoints: [],
    });
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("O9"),
      kind: "reconcile-offer",
      file: null,
      path: Q,
      base: null,
      contentHash: C2,
    });
    w.commit({ op: "O9", rev: "R9", kind: "create", hash: C2, file: G, path: Q });
    w.ledger.recordReconcileFinished(A);
    w.dev(A).files = [{ path: P, contentHash: C1 }];
    const latest = checkInv7(w.state, w.ledger).filter(
      (f) => f.clause === "latest-at-quiescence" && f.message.includes(C2),
    );
    assert.deepEqual(latest, []);
    assert.deepEqual(checkInv2(w.state, w.ledger), []);
  });
});
