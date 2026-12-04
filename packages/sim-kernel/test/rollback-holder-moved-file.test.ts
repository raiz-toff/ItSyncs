/**
 * INV-2 `rollback-holder`: the local file that held content a rollback removed is followed where
 * the user's own moves take it (seeds 2197, 1707 and 647). The user's later save over it, or delete
 * of it, releases the holder as it does at the first path; a save or delete of any other file
 * releases nothing.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, DeviceId, VaultPath } from "@obsidockd/protocol";
import { checkInv2 } from "#src/invariants/convergence.js";
import { A, B, C1, C2, C3, P, path, R1, rev, World } from "./invariant-fixtures.js";

const Q = path("archive/a.md");

/** A's acknowledged C2 is taken by a rollback while A holds it at P. */
function rolledBack(): World {
  const w = new World();
  w.edit(A, "O2", "R2", C2, R1, C1);
  w.state.server.revisions = w.state.server.revisions.filter((r) => r.contentHash !== C2);
  w.state.server.blobs = w.state.server.blobs.filter((b) => b.contentHash !== C2);
  w.ledger.recordRollback({
    removedRevisions: [rev("R2")],
    removedHashes: [{ contentHash: C2, holders: [{ device: A, path: P, inQueue: false }] }],
    removedUndoPoints: [],
  });
  w.state.quiescent = false;
  return w;
}

function move(w: World, fromPath: VaultPath, toPath: VaultPath, device: DeviceId = A): void {
  w.ledger.recordUserMove({ device, fromPath, toPath, leavesSyncedSet: false, localHash: null });
}

function save(w: World, at: VaultPath, hash: ContentHash = C3): void {
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: null,
    priorLocalHash: null,
  });
}

/** A begins and finishes a reconcile and offers nothing. */
function judged(w: World): string[] {
  w.ledger.recordReconcileStarted(A);
  w.ledger.recordReconcileFinished(A);
  return checkInv2(w.state, w.ledger)
    .map((f) => f.clause)
    .filter((clause) => clause === "rollback-holder");
}

describe("INV-2 rollback-holder follows the user's moves of the held file", () => {
  test("moved, then saved over at the new path: released", () => {
    const w = rolledBack();
    move(w, P, Q);
    save(w, Q);
    assert.deepEqual(judged(w), []);
  });

  test("moved, then deleted at the new path: released", () => {
    const w = rolledBack();
    move(w, P, Q);
    w.ledger.recordUserDelete({ device: A, path: Q, localHash: C2 });
    assert.deepEqual(judged(w), []);
  });

  test("still reported: only moved", () => {
    const w = rolledBack();
    move(w, P, Q);
    assert.deepEqual(judged(w), ["rollback-holder"]);
  });

  test("still reported: moved, then a new file saved at the path it left", () => {
    const w = rolledBack();
    move(w, P, Q);
    save(w, P);
    assert.deepEqual(judged(w), ["rollback-holder"]);
  });

  test("still reported: another file saved and deleted at the new path before the move, the same bytes after it", () => {
    const w = rolledBack();
    save(w, Q);
    w.ledger.recordUserDelete({ device: A, path: Q, localHash: C3 });
    move(w, P, Q);
    save(w, Q, C2);
    assert.deepEqual(judged(w), ["rollback-holder"]);
  });

  test("still reported: another device's move, and the holder's save of another file there", () => {
    const w = rolledBack();
    move(w, P, Q, B);
    save(w, Q);
    assert.deepEqual(judged(w), ["rollback-holder"]);
  });
});

describe("INV-2 rollback-holder in a folder the holder's own rule excludes (user-choices seed 347)", () => {
  function excluded(shape: {
    readonly rule?: string | null;
    readonly ended?: boolean;
    readonly bytes?: ContentHash;
    readonly device?: DeviceId;
  }): string[] {
    const { rule = "notes/", ended = false, bytes = C2, device = A } = shape;
    const w = rolledBack();
    w.dev(A).files = [{ path: P, contentHash: bytes }];
    const cause =
      rule === null ? null : w.ledger.recordSelectiveSyncRule({ device, pathRule: rule });
    if (ended && cause !== null) w.ledger.endCause(cause);
    return judged(w);
  }

  test("owes nothing while the rule stands and the file lies there", () => {
    assert.deepEqual(excluded({}), []);
  });

  for (const [name, shape] of [
    ["no rule", { rule: null }],
    ["the rule ended", { ended: true }],
    ["the rule covers another folder", { rule: "archive/" }],
    ["another device's rule", { device: B }],
    ["other bytes there", { bytes: C1 }],
  ] as [string, Parameters<typeof excluded>[0]][]) {
    test(`still reported: ${name}`, () => {
      assert.deepEqual(excluded(shape), ["rollback-holder"]);
    });
  }
});
