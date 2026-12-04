/**
 * FR-130 on a running device with the new file moved in (seed 239 at 20 actions, device A). The
 * user deletes F at P, saves a brand-new file at Q and moves it to P, all before the device's delete
 * check of P runs (the events wait in its in-memory list, FR-136). The device never took the new
 * file in at Q, so for it a file it never knew appeared at P: the check finds a file there, the
 * device queues no delete (FR-130), and it records the new bytes as an edit of F, the file it still
 * binds at P. That is the same-path rule of decision F for a moved file the device never took in
 * (`foldUnsyncedMovedOntoVacated`, seed 314) on a running device, as `ghost-delete-check-occupied`
 * accepts it for a file saved at P. So the moved-in file continues F and the edit traces.
 *
 * Still reported: a moved-in file the device had queued a create for, a delete check that found P
 * empty, and an edit carrying bytes the device read at another path.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash } from "@obsidockd/protocol";
import { checkRunInvariants } from "#src/invariants/index.js";
import {
  A,
  assertClean,
  C1,
  C2,
  C3,
  F,
  op,
  P,
  path,
  R1,
  rev,
  World,
} from "./invariant-fixtures.js";

const Q = path("daily/a.md");
const Z = path("daily/z.md");

/** On running device A the user deletes F at P, saves a new file at Q and moves it to P. */
function deleteThenMoveIn(w: World, queuedAtQ = false): void {
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  w.ledger.recordUserSave({
    device: A,
    path: Q,
    contentHash: C2,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  if (queuedAtQ) {
    w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C2 });
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("OQ"),
      contentHash: C2,
      target: { path: Q },
    });
  }
  w.ledger.recordUserMove({ device: A, fromPath: Q, toPath: P, leavesSyncedSet: false });
}

/** A's delete check of P, then A reads `at` and queues and sends its bytes as an edit of F. */
function checkAndEdit(w: World, found: ContentHash | null, at = P, hash: ContentHash = C2) {
  w.ledger.recordVaultHash({ device: A, path: P, contentHash: found });
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: hash });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OE"),
    contentHash: hash,
    target: { file: F },
  });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: F,
    path: P,
    base: R1,
    contentHash: hash,
  });
  return w.ledger.identity.findings.map((finding) => finding.clause);
}

describe("accepted: the delete check found a file the user moved in (FR-130, decision F)", () => {
  test("a new file moved where the deleted file was, before the check ran, may be sent as an edit of it", () => {
    const w = new World();
    deleteThenMoveIn(w);
    assert.deepEqual(checkAndEdit(w, C2), []);
    w.commit({ op: "OE", rev: "R2", kind: "edit", hash: C2 });
    w.decide(A, "OE", "edit", "committed", { base: R1, hash: C2, revisions: [rev("R2")] });
    w.acknowledge(A, "OE", "committed", rev("R2"), C2);
    w.syncDevices();
    assertClean(checkRunInvariants(w.state, w.ledger));
    const removal = w.ledger.log.deletes.at(-1);
    assert.ok(removal !== undefined && w.ledger.isUnobserved(removal), "never taken in");
  });
});

describe("still reported", () => {
  test("a moved-in file the device had queued a create for at its first path", () => {
    const w = new World();
    deleteThenMoveIn(w, true);
    assert.ok(checkAndEdit(w, C2).includes("G3:conflicting-link"));
  });

  test("a delete check that found P empty", () => {
    const w = new World();
    deleteThenMoveIn(w);
    assert.ok(checkAndEdit(w, null).includes("G3:conflicting-link"));
  });

  test("an edit carrying bytes the device read at another path", () => {
    const w = new World();
    deleteThenMoveIn(w);
    w.ledger.recordUserSave({
      device: A,
      path: Z,
      contentHash: C3,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    assert.ok(checkAndEdit(w, C2, Z, C3).includes("G3:conflicting-link"));
  });
});

// Seed 239 at 33 actions: the device took the move in as an edit of F, so for it nothing moved. A
// later crash and restart must not judge that move again as a move of F the device never took in.
describe("after the moved-in file was taken in as an edit of F (seed 239 at 33 actions)", () => {
  function takenIn(): World {
    const w = new World();
    deleteThenMoveIn(w);
    assert.deepEqual(checkAndEdit(w, C2), []);
    w.commit({ op: "OE", rev: "R2", kind: "edit", hash: C2 });
    w.decide(A, "OE", "edit", "committed", { base: R1, hash: C2, revisions: [rev("R2")] });
    w.acknowledge(A, "OE", "committed", rev("R2"), C2);
    return w;
  }

  function crash(w: World): void {
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.judgeUnobserved(A);
  }

  function restart(w: World): void {
    w.ledger.recordDeviceRestart(A);
    w.ledger.judgeUnobserved(A);
  }

  /** The user saves C3 over the file at `at`, and A sends it as an edit of F. */
  function laterEdit(w: World, at: typeof P): string[] {
    w.ledger.recordUserSave({
      device: A,
      path: at,
      contentHash: C3,
      derivedFromHash: C2,
      priorLocalHash: C2,
    });
    w.ledger.recordVaultRead({ device: A, path: at, contentHash: C3 });
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("O3"),
      kind: "edit",
      file: F,
      path: at,
      base: rev("R2"),
      contentHash: C3,
    });
    return w.ledger.identity.findings.map((finding) => finding.clause);
  }

  test("a save after a crash and restart is still an edit of F", () => {
    const w = takenIn();
    crash(w);
    restart(w);
    assert.deepEqual(laterEdit(w, P), []);
  });

  test("the same after the device applied a pulled move of F and the save was made while it was down", () => {
    const w = takenIn();
    w.commit({ op: "OM", rev: "RM", kind: "move", hash: C2, path: Z });
    w.ledger.recordDelivery({ device: A, file: F, revision: rev("RM"), path: Z });
    w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: Z, contentHash: C2 });
    crash(w);
    w.ledger.recordUserSave({
      device: A,
      path: Z,
      contentHash: C3,
      derivedFromHash: C2,
      priorLocalHash: C2,
    });
    restart(w);
    w.ledger.recordVaultRead({ device: A, path: Z, contentHash: C3 });
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("O3"),
      kind: "edit",
      file: F,
      path: Z,
      base: rev("RM"),
      contentHash: C3,
    });
    assert.deepEqual(
      w.ledger.identity.findings.map((finding) => finding.clause),
      [],
    );
  });

  test("still reported: a later user move the device never took in, sent as an edit of F from the new path", () => {
    const w = takenIn();
    crash(w);
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Z, leavesSyncedSet: false });
    restart(w);
    assert.deepEqual(laterEdit(w, Z), ["G3:conflicting-link"]);
  });
});
