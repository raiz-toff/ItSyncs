/**
 * AUDIT: expected to FAIL on this branch (the second test; the first is a passing control).
 *
 * Target: `rollbackExcuses` -> `rollbackFamily` in `src/invariants/convergence.ts`, as commit
 * eb85cfe (decision T) applied it to INV-7 `latest-at-quiescence` in `checkLatestAtQuiescence`
 * (`src/invariants/device.ts`).
 *
 * `rollbackFamily` counts as a file "the holder's own offer created" EVERY file on which any
 * commit of any operation of the holder carrying the same content hash put those bytes: it asks
 * neither that the operation be a reconcile offer, nor that it came after the rollback, nor that
 * it carried this version. Two files with the same bytes are enough.
 *
 * Wrong behaviour: A had created an unrelated file G at Q that holds C2 (a template, an empty
 * file). The user then saved C2 in F at P; the edit was committed and acknowledged (R2). A restore
 * of an older server store removed R2 while A held C2 in its local file at P. Decision T / INV-2:
 * "a holder that remains must offer it again". Instead A wrote the restored C1 over its local file
 * and finished its reconcile without offering anything. The user's latest version of F is now on
 * no device and in no revision of F; only the unrelated G holds equal bytes. INV-7
 * `latest-at-quiescence` must report it.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkInv2 } from "#src/invariants/convergence.js";
import { checkInv7 } from "#src/invariants/device.js";
import { A, C1, C2, file, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const Q = path("templates/blank.md");

/** `own`: whether the unrelated file G was created by A's own operation, or by a seeded one. */
function run(own: boolean) {
  const w = new World();
  // An unrelated file G at Q with the bytes C2.
  if (own) {
    w.ledger.recordUserSave({
      device: A,
      path: Q,
      contentHash: C2,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C2 });
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OX"),
      kind: "create",
      file: null,
      path: Q,
      base: null,
      contentHash: C2,
    });
  }
  w.commit({ op: "OX", rev: "RX", kind: "create", hash: C2, file: G, path: Q });
  if (own) {
    w.decide(A, "OX", "create", "committed", {
      file: G,
      path: Q,
      hash: C2,
      revisions: [rev("RX")],
    });
    w.acknowledge(A, "OX", "committed", rev("RX"), C2);
  }
  // The user's edit C2 of F, committed and acknowledged as R2.
  w.edit(A, "O2", "R2", C2, R1, C1);
  // The restore of an older store takes R2 only; G and its bytes stay. A held C2 at P then.
  w.state.server.revisions = w.state.server.revisions.filter((r) => r.revisionId !== rev("R2"));
  w.ledger.recordRollback({
    removedRevisions: [rev("R2")],
    removedHashes: [{ contentHash: C2, holders: [{ device: A, path: P, inQueue: false }] }],
    removedUndoPoints: [],
  });
  // A's reconcile after the restore offers nothing and writes C1 over the user's file.
  w.ledger.recordReconcileStarted(A);
  w.ledger.recordReconcileFinished(A);
  w.dev(A).files = [
    { path: P, contentHash: C1 },
    { path: Q, contentHash: C2 },
  ];
  const inv7 = checkInv7(w.state, w.ledger);
  return {
    inv7,
    inv2: checkInv2(w.state, w.ledger),
    latest: inv7.filter(
      (f) => f.clause === "latest-at-quiescence" && f.message.includes(C2) && f.message.includes(P),
    ),
  };
}

describe("AUDIT eb85cfe: equal bytes in an unrelated file do not restore a rolled-back version", () => {
  test("control (passes): the unrelated file was not made by the holder's operation", () => {
    assert.equal(run(false).latest.length, 1);
  });

  test("the holder dropped F's latest version; its own older file G holds equal bytes: reported", () => {
    const { inv7, inv2, latest } = run(true);
    assert.equal(
      latest.length,
      1,
      `expected INV-7 latest-at-quiescence for ${C2} of ${P}, got INV-7 ${JSON.stringify(inv7)} and INV-2 ${JSON.stringify(inv2)}`,
    );
  });
});
