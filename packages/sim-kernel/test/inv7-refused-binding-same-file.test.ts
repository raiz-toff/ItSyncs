/**
 * INV-7 `latest-at-quiescence`, near miss of audit-refused-binding-other-file: the same refusal and
 * the same bound path, but the save at the path continues the refused file (the user moved the file
 * back to its path and saved in it). The ledger places the save in the refused file's family, so
 * the blocked item still withholds it (decision AM, FR-044) and the checker stays silent.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkInv7 } from "#src/invariants/device.js";
import { A, C1, C2, F, op, P, path, R1, World } from "./invariant-fixtures.js";

const Q = path("notes/moved.md");

describe("INV-7: a refused file's own save at its bound path stays kept", () => {
  test("the save is a version of the refused file", () => {
    const w = new World();
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OM"),
      kind: "move",
      file: F,
      path: Q,
      base: R1,
      contentHash: null,
    });
    w.decide(A, "OM", "move", "path-collision", { file: null, path: null });
    w.ledger.recordUserMove({ device: A, fromPath: Q, toPath: P, leavesSyncedSet: false });
    const save = w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    assert.ok(w.ledger.identity.familyOf(save.logical).has(F), "the save is in F's family");
    w.dev(A).files = [{ path: P, contentHash: C2 }];
    w.dev(A).bindings = [{ file: F, path: P, baseHash: C1 }];
    const latest = checkInv7(w.state, w.ledger).filter(
      (f) => f.clause === "latest-at-quiescence" && f.message.includes(C2),
    );
    assert.deepEqual(latest, []);
  });
});
