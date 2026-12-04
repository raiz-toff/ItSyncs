/**
 * AUDIT: expected to FAIL on this branch.
 *
 * Targets: `GhostIdentity.#movedAsRemoteDeleteArrived` (ghost/identity.ts), commit 3a5010e
 * (decision AD: "a user move racing a remote delete: the user's file is kept as a new file").
 *
 * The rule asks that the user of the sending device moved the file to the create's path "before
 * the create was sent" (`userMoved(device, owner, path, sent.at)`), at ANY earlier time. It never
 * asks that the move raced the delete: that the move was still unsent, or unacknowledged, when the
 * delete was committed or reached the device.
 *
 * Wrong behaviour, in plain words: long ago the user of device A renamed notes/a.md to
 * notes/x.md; the device sent the move, the server committed it, A got the acknowledgement and B
 * applied it. Later the user of device B deletes the file; the delete commits and is delivered to
 * A. A does not apply it. It sends a create of the unchanged bytes at notes/x.md, which the server
 * commits as a new file, so the file B's user deleted is back on every device. Review guard P7-m4
 * ("unchanged content would bring the deleted file back, which nothing explains") reports exactly
 * this when the user never renamed the file (control below); an old, long-settled rename switches
 * the guard off. G5:unexplained-revision (INV-2) should fire.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { A, B, C1, F, file, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const X = path("notes/x.md");

/** B's user deletes F where it now is; the delete reaches A; A re-creates the unchanged bytes. */
function deletedByBThenRecreatedByA(w: World, movedLongAgo: boolean): void {
  if (movedLongAgo) {
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: X, leavesSyncedSet: false });
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("O2"),
      kind: "move",
      file: F,
      path: X,
      base: R1,
      contentHash: null,
    });
    w.commit({ op: "O2", rev: "R2", kind: "move", hash: C1, path: X });
    w.decide(A, "O2", "move", "committed", { base: R1, path: X, revisions: [rev("R2")] });
    w.acknowledge(A, "O2", "committed", rev("R2"), C1);
    w.ledger.recordDelivery({ device: B, file: F, revision: rev("R2"), path: X });
    w.ledger.recordLocalMove({ device: B, fromPath: P, toPath: X, contentHash: C1 });
  }
  const at = movedLongAgo ? X : P;
  const base = movedLongAgo ? rev("R2") : R1;
  w.ledger.recordUserDelete({ device: B, path: at, localHash: C1 });
  w.ledger.recordOperationSent({
    device: B,
    operationId: op("O3"),
    kind: "delete",
    file: F,
    path: at,
    base,
    contentHash: null,
  });
  w.commit({ op: "O3", rev: "R3", kind: "delete", hash: C1, path: at, state: "deleted" });
  w.decide(B, "O3", "delete", "committed", { base, path: at, revisions: [rev("R3")] });
  w.ledger.recordDelivery({ device: A, file: F, revision: rev("R3"), path: at });
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: C1 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("O4"),
    kind: "create",
    file: null,
    path: at,
    base: null,
    contentHash: C1,
  });
  w.commit({ op: "O4", rev: "G1", kind: "create", hash: C1, file: G, path: at });
  w.decide(A, "O4", "create", "committed", {
    file: G,
    path: at,
    hash: C1,
    revisions: [rev("G1")],
  });
}

const clauses = (w: World): string[] =>
  w.ledger.identity.findings.map((f) => `${f.invariant} ${f.clause}`);

describe("AUDIT: a device re-creates a file another device's user deleted (decision AD too wide)", () => {
  test("control (P7-m4): with no move ever, the re-create is reported", () => {
    const w = new World();
    deletedByBThenRecreatedByA(w, false);
    assert.deepEqual(clauses(w), ["INV-2 G5:unexplained-revision"]);
  });

  test("EXPECTED TO FAIL: the user's rename was committed and acknowledged long before the delete", () => {
    const w = new World();
    deletedByBThenRecreatedByA(w, true);
    assert.deepEqual(
      clauses(w),
      ["INV-2 G5:unexplained-revision"],
      `the re-create was accepted as ${String(w.ledger.identity.explanationOf(rev("G1")))}`,
    );
  });
});
