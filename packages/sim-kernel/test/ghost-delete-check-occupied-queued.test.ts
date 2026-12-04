/**
 * FR-130 for a deleted QUEUED create (owner decision F on a running device, seeds 221 mixed at 15,
 * 790 and 844 at 20). The user saves a new file K at X, which the device queues as a create; the
 * user deletes K and saves another new file at X before the device's delete check runs. The check
 * finds a file at X, so the device queues no delete (FR-130), and it records the new bytes as an
 * edit of the queued create ("the device sends the new file as an edit of the deleted one"). The
 * ledger accepts it under the same evidence as for an edit of a bound server file
 * (`ghost-delete-check-occupied.test.ts`): every hash check by the device at X since the delete
 * found a file, and the device queued no delete of K since.
 *
 * Still reported: a check that found X empty, no check at all, a delete of K the device queued and
 * then lost, and an edit of the queued create carrying bytes read at another path.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, VaultPath } from "@obsidockd/protocol";
import { checkRunInvariants } from "#src/invariants/index.js";
import {
  A,
  assertClean,
  assertFinding,
  C1,
  C2,
  C3,
  C4,
  file,
  op,
  P,
  path,
  rev,
  World,
} from "./invariant-fixtures.js";

const X = path("notes/x.md");
const Q = path("notes/q.md");
const K = file("K");

/**
 * Seed 844 (crash-heavy, 20): after deleting the queued create's file, the user moves the synced
 * file F at P onto X and then on to Q, before saving the new file at X. Then F `leaves` X by
 * `thenDeleted ? a delete : the move to Q`.
 */
function moveThrough(w: World, thenDeleted = false): void {
  w.ledger.recordUserDelete({ device: A, path: X, localHash: C2 });
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: X, leavesSyncedSet: false });
  if (thenDeleted) w.ledger.recordUserDelete({ device: A, path: X, localHash: C1 });
  else w.ledger.recordUserMove({ device: A, fromPath: X, toPath: Q, leavesSyncedSet: false });
  w.ledger.recordUserSave({
    device: A,
    path: X,
    contentHash: C3,
    derivedFromHash: null,
    priorLocalHash: null,
  });
}

/** The user saves new file K at X on A; A reads it and queues it as create OC. */
function queuedCreate(w: World): void {
  w.ledger.recordUserSave({
    device: A,
    path: X,
    contentHash: C2,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  w.ledger.recordVaultRead({ device: A, path: X, contentHash: C2 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OC"),
    contentHash: C2,
    target: { path: X },
  });
}

/** The user deletes K at X, then saves another new file at `at`. */
function deleteThenSaveNew(w: World, at: VaultPath = X, hash: ContentHash = C3): void {
  w.ledger.recordUserDelete({ device: A, path: X, localHash: C2 });
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: null,
    priorLocalHash: null,
  });
}

/** A's delete check asks the vault double for the hash at X. */
function deleteCheck(w: World, found: ContentHash | null): void {
  w.ledger.recordVaultHash({ device: A, path: X, contentHash: found });
}

/** A reads `at` and durably queues what it read as edit OE of the queued create OC. */
function queueEditOfCreate(w: World, at: VaultPath = X, hash: ContentHash = C3): void {
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: hash });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OE"),
    contentHash: hash,
    target: { queued: op("OC") },
  });
}

/**
 * The create is sent and commits as K; A rewrites its queued edit to name K (as the device does
 * when the create's result arrives), sends it, and it commits.
 */
function sendBoth(w: World, hash: ContentHash = C3): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OC"),
    kind: "create",
    file: null,
    path: X,
    base: null,
    contentHash: C2,
  });
  w.commit({ op: "OC", rev: "RK1", kind: "create", hash: C2, file: K, path: X });
  w.decide(A, "OC", "create", "committed", { file: K, path: X, hash: C2, revisions: [rev("RK1")] });
  w.acknowledge(A, "OC", "committed", rev("RK1"), C2);
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OE"),
    contentHash: hash,
    target: { file: K },
  });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: K,
    path: X,
    base: rev("RK1"),
    contentHash: hash,
  });
}

describe("accepted: the delete check of a queued create found a file at the path (FR-130)", () => {
  test("the new file saved where the queued create's file was is an edit of that create", () => {
    const w = new World();
    queuedCreate(w);
    deleteThenSaveNew(w);
    deleteCheck(w, C3);
    queueEditOfCreate(w);
    assert.notEqual(w.ledger.identity.queuedProvenance(A, op("OE")), null, "the edit traces");
    sendBoth(w);
    assert.deepEqual(w.ledger.identity.findings, [], "the edit of K traces to the new file");
    w.commit({ op: "OE", rev: "RK2", kind: "edit", hash: C3, file: K, path: X });
    w.decide(A, "OE", "edit", "committed", { base: rev("RK1"), hash: C3, revisions: [rev("RK2")] });
    w.acknowledge(A, "OE", "committed", rev("RK2"), C3);
    w.syncDevices();
    assertClean(checkRunInvariants(w.state, w.ledger));
    const delete_ = w.ledger.log.deletes.at(-1);
    assert.ok(delete_ !== undefined && w.ledger.isUnobserved(delete_), "never taken in");
  });

  test("another file the user moved through the path before saving the new one", () => {
    const w = new World();
    queuedCreate(w);
    moveThrough(w);
    deleteCheck(w, C3);
    queueEditOfCreate(w);
    sendBoth(w);
    assert.deepEqual(w.ledger.identity.findings, [], "the edit of K traces to the new file");
  });
});

describe("still reported for a queued create", () => {
  test("a dropped delete: the check found the path empty", () => {
    const w = new World();
    queuedCreate(w);
    w.ledger.recordUserDelete({ device: A, path: X, localHash: C2 });
    deleteCheck(w, null);
    w.ledger.recordUserSave({
      device: A,
      path: X,
      contentHash: C3,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    deleteCheck(w, C3);
    queueEditOfCreate(w);
    assert.equal(w.ledger.identity.queuedProvenance(A, op("OE")), null);
    sendBoth(w);
    assertFinding(w.ledger.identity.findings, "INV-7", "G3:conflicting-link", /another logical/);
  });

  test("a delete the device never checked", () => {
    const w = new World();
    queuedCreate(w);
    deleteThenSaveNew(w);
    queueEditOfCreate(w);
    sendBoth(w);
    assertFinding(w.ledger.identity.findings, "INV-7", "G3:conflicting-link", /another logical/);
  });

  test("a delete of the queued create the device queued and then lost", () => {
    const w = new World();
    queuedCreate(w);
    deleteThenSaveNew(w);
    w.ledger.recordPathOperationQueued({
      device: A,
      files: [],
      queued: [op("OC")],
      kind: "delete",
    });
    deleteCheck(w, C3);
    queueEditOfCreate(w);
    sendBoth(w);
    assertFinding(w.ledger.identity.findings, "INV-7", "G3:conflicting-link", /another logical/);
  });

  test("an edit of the queued create carrying bytes of a file at another path", () => {
    const w = new World();
    queuedCreate(w);
    deleteThenSaveNew(w, Q, C4);
    deleteCheck(w, C3);
    queueEditOfCreate(w, Q, C4);
    sendBoth(w, C4);
    assertFinding(w.ledger.identity.findings, "INV-7", "G3:conflicting-link", /another logical/);
  });

  test("another file moved onto the path and then deleted there, not moved through", () => {
    const w = new World();
    queuedCreate(w);
    moveThrough(w, true);
    deleteCheck(w, C3);
    queueEditOfCreate(w);
    sendBoth(w);
    assertFinding(w.ledger.identity.findings, "INV-7", "G3:conflicting-link", /another logical/);
  });
});
