/**
 * FR-119, owner decision F and FR-068 (seed 3516, recovery, device C). The user saves the synced
 * file F at P and moves it to M; the device never takes the move in, and its reconcile writes F's
 * server content at P again (decision J). It finds the user's file at M and durably queues it
 * there as a create, then crashes. At the crash the ledger judges the move never taken in, so the
 * file at M becomes a new logical file (seed 846). After the restart a cold-start reconcile offers
 * that queued create as queued work, under a new operation: the offer carries the create's version
 * at its path, so it is that new logical file's create, as the create itself would be.
 *
 * Still reported: an offer that is no offer of queued work, an offer once the queued create was
 * answered, an offer at another path than the create was queued at, and an offer of a queued create
 * holding another file's bytes read at another path.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { VaultPath } from "@obsidockd/protocol";
import { A, C1, C2, C3, F, file, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const M = path("daily/m.md");
const Z = path("daily/z.md");
const G = file("G");

interface Options {
  /** The reconcile wrote F's server content at P again after the move (decision J). */
  readonly writtenBack?: boolean;
}

/** The user saves C2 at P and moves it to M; A queues C2 at M as create OC and crashes. */
function queuedThenCrashed({ writtenBack = true }: Options = {}): World {
  const w = new World();
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: M, leavesSyncedSet: false });
  if (writtenBack) {
    w.ledger.recordDelivery({ device: A, file: F, revision: R1, path: P });
    w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C1 });
  }
  w.ledger.recordVaultRead({ device: A, path: M, contentHash: C2 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OC"),
    contentHash: C2,
    target: { path: M },
  });
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
  return w;
}

function offer(w: World, at: VaultPath, fromQueuedOperation = true, hash = C2): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OO"),
    kind: "reconcile-offer",
    file: null,
    path: at,
    base: null,
    contentHash: hash,
    fromQueuedOperation,
  });
}

const clauses = (w: World): string[] => w.ledger.identity.findings.map((f) => f.clause);

describe("FR-068: a reconcile's offer of a create queued where an unobserved move took the file", () => {
  test("seed 3516: the offer after decision J wrote the old path again is the moved file's create", () => {
    const w = queuedThenCrashed();
    offer(w, M);
    assert.deepEqual(clauses(w), [], "the offer's bytes trace");
    w.commit({ op: "OO", rev: "R-OO", kind: "create", hash: C2, file: G, path: M });
    assert.deepEqual(clauses(w), [], "the new server file is explained");
    const there = w.ledger.identity.occupant(A, M);
    assert.ok(there !== null, "the user's file is at the new path");
    assert.equal(w.ledger.identity.linkOf(G), w.ledger.identity.canonical(there.logical));
    assert.notEqual(w.ledger.identity.linkOf(G), w.ledger.identity.linkOf(F));
  });

  test("as before: the same with nothing written at the old path", () => {
    const w = queuedThenCrashed({ writtenBack: false });
    offer(w, M);
    assert.deepEqual(clauses(w), []);
  });

  test("near miss: the offer is no offer of queued work", () => {
    const w = queuedThenCrashed();
    offer(w, M, false);
    assert.deepEqual(clauses(w), ["G4:no-provenance"]);
  });

  test("near miss: the queued create was answered before the offer", () => {
    const w = queuedThenCrashed();
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OC"),
      kind: "create",
      file: null,
      path: M,
      base: null,
      contentHash: C2,
    });
    w.commit({ op: "OC", rev: "R-OC", kind: "create", hash: C2, file: G, path: M });
    w.decide(A, "OC", "create", "committed", {
      file: G,
      path: M,
      hash: C2,
      revisions: [rev("R-OC")],
    });
    w.acknowledge(A, "OC", "committed", rev("R-OC"), C2);
    assert.deepEqual(clauses(w), []);
    offer(w, M);
    assert.deepEqual(clauses(w), ["G4:no-provenance"]);
  });

  test("near miss: the offer is at another path than the create was queued at", () => {
    const w = queuedThenCrashed();
    offer(w, Z);
    assert.deepEqual(clauses(w), ["G4:no-provenance"]);
  });

  test("near miss: the queued create holds another file's bytes, read at another path", () => {
    const w = new World();
    w.ledger.recordUserSave({
      device: A,
      path: Z,
      contentHash: C3,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: M, leavesSyncedSet: false });
    w.ledger.recordVaultRead({ device: A, path: Z, contentHash: C3 });
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("OC"),
      contentHash: C3,
      target: { path: M },
    });
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.judgeUnobserved(A);
    w.ledger.recordDeviceRestart(A);
    w.ledger.judgeUnobserved(A);
    offer(w, M, true, C3);
    assert.deepEqual(clauses(w), ["G4:no-provenance"]);
  });
});

/**
 * Seed 4346 (recovery, device C): the same, and after the restart the user moves the file on from M
 * to Z. The device takes that move in: it queues it against the queued create. The cold-start
 * reconcile then offers the queued create's bytes where the queued move took them (FR-068), which
 * is where the new logical file lies by the user's own move, though the version the create holds
 * is still the moved file's in the ledger.
 */
function movedOnAfterRestart(options: { savedAgain?: boolean; takenIn?: boolean } = {}): World {
  const w = new World();
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: M, leavesSyncedSet: false });
  w.ledger.recordDelivery({ device: A, file: F, revision: R1, path: P });
  w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C1 });
  w.ledger.recordVaultRead({ device: A, path: M, contentHash: C2 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OC"),
    contentHash: C2,
    target: { path: M },
  });
  if (options.savedAgain === true) {
    w.ledger.recordUserSave({
      device: A,
      path: M,
      contentHash: C3,
      derivedFromHash: C2,
      priorLocalHash: C2,
    });
    w.ledger.recordVaultRead({ device: A, path: M, contentHash: C3 });
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("OE"),
      contentHash: C3,
      target: { queued: op("OC") },
    });
  }
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
  w.ledger.recordUserMove({ device: A, fromPath: M, toPath: Z, leavesSyncedSet: false });
  if (options.takenIn !== false) {
    w.ledger.recordPathOperationQueued({
      device: A,
      files: [],
      queued: [op("OC")],
      kind: "move",
    });
  } else {
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.judgeUnobserved(A);
    w.ledger.recordDeviceRestart(A);
  }
  return w;
}

describe("FR-068 (seed 4346): the offer of that queued create where the user then moved the file", () => {
  test("the offer at the path the user's later move took the file to traces", () => {
    const w = movedOnAfterRestart();
    offer(w, Z);
    assert.deepEqual(clauses(w), []);
  });

  test("the same for the older bytes when the user had saved again before the crash", () => {
    const w = movedOnAfterRestart({ savedAgain: true });
    offer(w, Z);
    assert.deepEqual(clauses(w), []);
  });

  test("near miss: the offer is no offer of queued work", () => {
    const w = movedOnAfterRestart();
    offer(w, Z, false);
    assert.deepEqual(clauses(w), ["G4:no-provenance"]);
  });

  test("near miss: the offer is at a path the user never moved the file to", () => {
    const w = movedOnAfterRestart();
    offer(w, path("daily/y.md"));
    assert.deepEqual(clauses(w), ["G4:no-provenance"]);
  });

  test("near miss: the device never took the later move in", () => {
    const w = movedOnAfterRestart({ takenIn: false });
    offer(w, Z);
    assert.deepEqual(clauses(w), ["G4:no-provenance"]);
  });

  test("near miss: other bytes than the queued create holds", () => {
    const w = movedOnAfterRestart();
    w.ledger.recordUserSave({
      device: A,
      path: path("daily/y.md"),
      contentHash: C3,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    w.ledger.recordVaultRead({ device: A, path: path("daily/y.md"), contentHash: C3 });
    offer(w, Z, true, C3);
    assert.deepEqual(clauses(w), ["G4:no-provenance"]);
  });
});
