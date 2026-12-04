/**
 * INV-2 `rollback-holder`, when a holder has had its chance (seed 187 at 182 actions). A device
 * that held content a rollback removed must offer it again, and it is judged once it has finished
 * a reconcile after the rollback. A reconcile the harness recorded as opened BEFORE the rollback
 * read the server's manifest and sent its offers before the rollback happened, so it could not
 * have seen what the rollback took: its finish after the rollback is not the device's chance. The
 * device's chance is the first reconcile that opened, or began again, after the rollback.
 *
 * Still reported: a device that opened and finished a reconcile after the rollback and did not
 * offer, a reconcile that began again after the rollback, a finish with no recorded opening, a
 * reconcile opened before the rollback that had already finished before it, and quiescence.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkInv2 } from "#src/invariants/convergence.js";
import {
  A,
  assertClean,
  assertFinding,
  B,
  C1,
  C2,
  C3,
  file,
  op,
  P,
  path,
  R1,
  rev,
  World,
} from "./invariant-fixtures.js";

const G = file("G");
const Q = path("archive/a.md");

interface Options {
  /** A reconcile of A is open when the rollback happens. */
  readonly openedBefore?: boolean;
  /** That earlier reconcile finished before the rollback. */
  readonly finishedBefore?: boolean;
  /** B's reconcile, not A's, is the one open when the rollback happens. */
  readonly otherOpenedBefore?: boolean;
}

/** A's acknowledged edit C2 is taken by a rollback while A holds it in its local file. */
function rolledBack(options: Options = {}): World {
  const w = new World();
  w.edit(A, "O2", "R2", C2, R1, C1);
  if (options.otherOpenedBefore) w.ledger.recordReconcileStarted(B);
  else if (options.openedBefore ?? true) w.ledger.recordReconcileStarted(A);
  if (options.finishedBefore) w.ledger.recordReconcileFinished(A);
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

function offerAgain(w: World): void {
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
}

function overwrite(w: World): void {
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C3,
    derivedFromHash: C2,
    priorLocalHash: C2,
  });
}

describe("INV-2 rollback-holder: a reconcile opened before the rollback is not the holder's chance", () => {
  test("its finish after the rollback does not yet oblige the holder (seed 187)", () => {
    const w = rolledBack();
    w.ledger.recordReconcileFinished(A);
    assertClean(checkInv2(w.state, w.ledger));
  });

  test("the reconcile opened after the rollback offers the content again", () => {
    const w = rolledBack();
    w.ledger.recordReconcileFinished(A);
    w.ledger.recordReconcileStarted(A);
    offerAgain(w);
    w.ledger.recordReconcileFinished(A);
    assertClean(checkInv2(w.state, w.ledger));
  });

  test("the user's overwrite before the later reconcile finished still releases the holder", () => {
    const w = rolledBack();
    w.ledger.recordReconcileFinished(A);
    overwrite(w);
    w.ledger.recordReconcileStarted(A);
    w.ledger.recordReconcileFinished(A);
    w.state.quiescent = true;
    assert.deepEqual(
      checkInv2(w.state, w.ledger).filter((f) => f.clause === "rollback-holder"),
      [],
    );
  });
});

describe("INV-2 rollback-holder near misses: a holder that had its chance stays reported", () => {
  const reported = (w: World): void =>
    assertFinding(checkInv2(w.state, w.ledger), "INV-2", "rollback-holder", /held by device A/);

  test("a reconcile opened and finished after the rollback, with no offer", () => {
    const w = rolledBack({ openedBefore: false });
    w.ledger.recordReconcileStarted(A);
    w.ledger.recordReconcileFinished(A);
    reported(w);
  });

  test("the second reconcile, opened after the rollback, finished with no offer", () => {
    const w = rolledBack();
    w.ledger.recordReconcileFinished(A);
    w.ledger.recordReconcileStarted(A);
    w.ledger.recordReconcileFinished(A);
    reported(w);
  });

  test("a reconcile open at the rollback that began again after it, finished with no offer", () => {
    const w = rolledBack();
    w.ledger.recordReconcileRestarted(A);
    w.ledger.recordReconcileFinished(A);
    reported(w);
  });

  test("a finish with no recorded opening at all", () => {
    const w = rolledBack({ openedBefore: false });
    w.ledger.recordReconcileFinished(A);
    reported(w);
  });

  test("another device's reconcile opening before the rollback excuses nothing", () => {
    const w = rolledBack({ otherOpenedBefore: true });
    w.ledger.recordReconcileFinished(A);
    reported(w);
  });

  test("a reconcile opened before the rollback that had already finished before it", () => {
    const w = rolledBack({ finishedBefore: true });
    w.ledger.recordReconcileFinished(A);
    reported(w);
  });

  test("an overwrite after the reconcile that had its chance finished releases nothing", () => {
    const w = rolledBack({ openedBefore: false });
    w.ledger.recordReconcileStarted(A);
    w.ledger.recordReconcileFinished(A);
    overwrite(w);
    reported(w);
  });

  test("at quiescence the holder is owed whatever its reconciles did", () => {
    const w = rolledBack();
    w.ledger.recordReconcileFinished(A);
    w.state.quiescent = true;
    assertFinding(checkInv2(w.state, w.ledger), "INV-2", "rollback-holder", /not reachable/);
  });
});
