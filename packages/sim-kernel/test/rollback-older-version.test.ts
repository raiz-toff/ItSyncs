/**
 * An older version already saved over may be lost to a rollback, as to a crash (accepted 2026-11-30;
 * seeds 3737, 3957, 4197, 5377 and 5387). INV-2's rollback holder is released by the user's save over
 * the content although its offer is on its way, when a later rollback took what the offer committed or the reconcile
 * that held the unanswered offer began again (decision R), and although a queue item held it, when the result made before the rollback ended that item. INV-7
 * asks for no such version once those rules ask nothing more.
 *
 * Still reported: the content the user left alone, an unanswered offer in a reconcile that went on or
 * that read the content again, an offer the server committed and lost with no
 * rollback, a save after the device finished its reconcile, a queue item nothing answered, a version
 * no later save replaced on that device, one no rollback took, and one a remaining holder owes.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash } from "@obsidockd/protocol";
import { checkInv2 } from "#src/invariants/convergence.js";
import { checkInv7 } from "#src/invariants/device.js";
import { A, B, C1, C2, C3, file, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const Q = path("archive/a.md");

function drop(w: World): void {
  w.state.server.revisions = w.state.server.revisions.filter((r) => r.contentHash !== C2);
  w.state.server.blobs = w.state.server.blobs.filter((b) => b.contentHash !== C2);
}

function rollback(w: World, removed: string, inQueue = false): void {
  drop(w);
  w.ledger.recordRollback({
    removedRevisions: [rev(removed)],
    removedHashes: [{ contentHash: C2, holders: [{ device: A, path: P, inQueue }] }],
    removedUndoPoints: [],
  });
}

function save(w: World, hash: ContentHash = C3, device = A): void {
  w.ledger.recordUserSave({
    device,
    path: P,
    contentHash: hash,
    derivedFromHash: C2,
    priorLocalHash: C2,
  });
}

function offer(w: World): void {
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OF"),
    kind: "reconcile-offer",
    file: null,
    path: P,
    base: null,
    contentHash: C2,
  });
}

function commitOffer(w: World): void {
  w.commit({ op: "OF", rev: "RG", kind: "create", hash: C2, file: G, path: Q });
}

/** A's C2 was committed as R2, and a rollback took it while A held it at P. A's reconcile opens. */
function rolledBack(inQueue = false): World {
  const w = new World();
  w.state.quiescent = false;
  w.userEdit(A, "O2", C2, R1, C1);
  w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2 });
  rollback(w, "R2", inQueue);
  w.ledger.recordReconcileStarted(A);
  return w;
}

function holderFindings(w: World): number {
  w.ledger.recordReconcileFinished(A);
  return checkInv2(w.state, w.ledger).filter((f) => f.clause === "rollback-holder").length;
}

/** Whether INV-2 reports the content, by whichever of its clauses owes it. */
function owed(w: World): boolean {
  w.ledger.recordReconcileFinished(A);
  return checkInv2(w.state, w.ledger).some((f) => f.message.includes(C2));
}

describe("INV-2 rollback-holder: the user saved over the content while its offer was on its way", () => {
  test("nothing answered the offer and the reconcile that held it began again: released", () => {
    const w = rolledBack();
    offer(w);
    save(w);
    w.ledger.recordReconcileRestarted(A);
    assert.equal(holderFindings(w), 0);
  });

  test("near miss: the reconcile that held the unanswered offer went on", () => {
    const w = rolledBack();
    offer(w);
    save(w);
    assert.equal(holderFindings(w), 1);
  });

  test("near miss: the device read the content again after the reconcile began again", () => {
    const w = rolledBack();
    offer(w);
    w.ledger.recordReconcileRestarted(A);
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    save(w);
    assert.equal(holderFindings(w), 1);
  });

  test("near miss: the user left the content alone", () => {
    const w = rolledBack();
    offer(w);
    w.ledger.recordReconcileRestarted(A);
    assert.equal(holderFindings(w), 1);
  });

  test("near miss: the server committed the offer and lost it with no rollback", () => {
    const w = rolledBack();
    offer(w);
    commitOffer(w);
    save(w);
    drop(w);
    w.ledger.recordReconcileRestarted(A);
    assert.equal(holderFindings(w), 1);
  });

  test("near miss: the server acknowledged the offer and no rollback took what it named", () => {
    const w = rolledBack();
    w.commit({ op: "OH", rev: "RH", kind: "create", hash: C2, file: file("H"), path: Q });
    offer(w);
    w.acknowledge(A, "OF", "already-present", rev("RH"), C2);
    save(w);
    drop(w);
    w.ledger.recordReconcileRestarted(A);
    assert.equal(owed(w), true);
  });

  test("a later rollback took what the offer committed, and the user saved over it: released", () => {
    const w = rolledBack();
    offer(w);
    commitOffer(w);
    rollback(w, "RG");
    save(w);
    assert.equal(holderFindings(w), 0);
  });

  test("near miss: a later rollback took it and the user left the content alone", () => {
    const w = rolledBack();
    offer(w);
    commitOffer(w);
    rollback(w, "RG");
    w.ledger.recordReconcileStarted(A);
    assert.equal(holderFindings(w), 1);
  });

  test("near miss: the user saved over it after the device finished its reconcile", () => {
    const w = rolledBack();
    offer(w);
    w.ledger.recordReconcileRestarted(A);
    w.ledger.recordReconcileFinished(A);
    save(w);
    assert.equal(holderFindings(w), 1);
  });
});

describe("INV-2 rollback-holder: a queue item ended by a result made before the rollback", () => {
  test("the result named the removed revision, and the user saved over the file: released", () => {
    const w = rolledBack(true);
    w.acknowledge(A, "O2", "committed", rev("R2"), C2);
    save(w);
    assert.equal(holderFindings(w), 0);
  });

  test("near miss: no result arrived", () => {
    const w = rolledBack(true);
    save(w);
    assert.equal(holderFindings(w), 1);
  });

  test("near miss: the result arrived and the local file still holds the content", () => {
    const w = rolledBack(true);
    w.acknowledge(A, "O2", "committed", rev("R2"), C2);
    assert.equal(holderFindings(w), 1);
  });

  test("near miss: the result named another revision", () => {
    const w = rolledBack(true);
    w.acknowledge(A, "O2", "committed", R1, C2);
    save(w);
    assert.equal(owed(w), true);
  });
});

describe("INV-7 unacknowledged-lost: an older version a rollback took", () => {
  function lost(w: World): number {
    w.state.quiescent = false;
    return checkInv7(w.state, w.ledger).filter(
      (f) => f.clause === "unacknowledged-lost" && f.message.includes(C2),
    ).length;
  }

  function committed(): World {
    const w = new World();
    w.userEdit(A, "O2", C2, R1, C1);
    w.recordEdit(A, C2, "O2");
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2 });
    return w;
  }

  test("saved over, and no holder remains: nothing is owed", () => {
    const w = committed();
    rollback(w, "R2");
    save(w);
    assert.equal(lost(w), 0);
  });

  test("deleted by the user, and no holder remains: nothing is owed", () => {
    const w = committed();
    rollback(w, "R2");
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
    assert.equal(lost(w), 0);
  });

  test("near miss: the user never moved on from it", () => {
    const w = committed();
    rollback(w, "R2");
    assert.equal(lost(w), 1);
  });

  test("near miss: the later save was made on another device", () => {
    const w = committed();
    rollback(w, "R2");
    save(w, C3, B);
    assert.equal(lost(w), 1);
  });

  test("near miss: no rollback took it", () => {
    const w = committed();
    drop(w);
    save(w);
    assert.equal(lost(w), 1);
  });

  test("near miss: the rollback took the bytes only from an unrelated file", () => {
    const w = committed();
    w.commit({ op: "OU", rev: "RU", kind: "create", hash: C2, file: G, path: Q });
    rollback(w, "RU");
    save(w);
    assert.equal(lost(w), 1);
  });

  test("near miss: a remaining holder still owes it", () => {
    const w = committed();
    rollback(w, "R2", true);
    save(w);
    w.ledger.recordReconcileStarted(A);
    w.ledger.recordReconcileFinished(A);
    assert.equal(lost(w), 1);
  });
});
