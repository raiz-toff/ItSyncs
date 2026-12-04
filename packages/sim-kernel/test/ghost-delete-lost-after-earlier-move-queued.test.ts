/**
 * Owner decision F with the user's delete lost in a crash AFTER the device queued an EARLIER user
 * move of the same file (seed 984 crash-heavy, device C; G3 at 45 to 182 actions, G4 at full
 * length). The user saved a new file K, which the device queued as a create; the user moved K to
 * X, deleted it there and saved another new file at X. All three events waited in the device's
 * in-memory list (FR-136). The device then recorded the first of them, the move, and crashed
 * before it handled the delete event. Its startup scan finds a file at X, where it binds K, with
 * other bytes, and records them as an edit of K ("a file deleted and saved again while the app was
 * not running", FR-130).
 *
 * The move item was queued after the user's delete by the clock, but it records the user's move,
 * which came before the delete: a delete event only ever queues a delete (the same reading as
 * `#judgeOccupiedDeleteCheck`). So a move or folder-move item takes in no user delete, the delete
 * is judged never taken in at the crash, and the new file at X continues K.
 *
 * Still reported: a delete item the device queued and lost, an item whose recorder did not say
 * what it is, a device that never crashed and never checked the path, and bytes read at another
 * path. Tightened by the same rule: a delete the device sends for K after such a crash was taken
 * for the user's delete before and is now reported, because the device never took that delete in.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, VaultPath } from "@obsidockd/protocol";
import { A, assertFinding, C2, C3, C4, file, op, path, rev, World } from "./invariant-fixtures.js";

const X0 = path("archive/c.md");
const X = path("notes/c.md");
const Q = path("notes/q.md");
const K = file("K");

function crashAndRestart(w: World): void {
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
}

interface Shape {
  /** The path item the device durably queues for K after the user's delete. */
  readonly item?: "move" | "folder-move" | "delete" | "unnamed";
  readonly crash?: boolean;
  /** Where the user saves the new file, and where the device reads the edit's bytes. */
  readonly at?: VaultPath;
  readonly hash?: ContentHash;
}

/**
 * The user saves K at X0 and A queues it as create OC; the user moves K to X, deletes it and saves
 * a new file; A queues `item` for K, crashes, restarts, reads the new file and queues it as edit OE
 * of the queued create.
 */
function lostDelete(shape: Shape = {}): World {
  const { item = "move", crash = true, at = X, hash = C3 } = shape;
  const w = new World();
  w.ledger.recordUserSave({
    device: A,
    path: X0,
    contentHash: C2,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  w.ledger.recordVaultRead({ device: A, path: X0, contentHash: C2 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OC"),
    contentHash: C2,
    target: { path: X0 },
  });
  w.ledger.recordUserMove({ device: A, fromPath: X0, toPath: X, leavesSyncedSet: false });
  w.ledger.recordUserDelete({ device: A, path: X, localHash: C2 });
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  w.ledger.recordPathOperationQueued({
    device: A,
    files: [],
    queued: [op("OC")],
    ...(item === "unnamed" ? {} : { kind: item }),
    ...(item === "move" || item === "folder-move" ? { toPaths: [X] } : {}),
  });
  if (crash) crashAndRestart(w);
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: hash });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OE"),
    contentHash: hash,
    target: { queued: op("OC") },
  });
  return w;
}

/** The create commits as K; A's edit then names K and is sent. */
function sendBoth(w: World, hash: ContentHash = C3): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OC"),
    kind: "create",
    file: null,
    path: X0,
    base: null,
    contentHash: C2,
  });
  w.commit({ op: "OC", rev: "RK1", kind: "create", hash: C2, file: K, path: X0 });
  w.decide(A, "OC", "create", "committed", {
    file: K,
    path: X0,
    hash: C2,
    revisions: [rev("RK1")],
  });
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
    path: X0,
    base: rev("RK1"),
    contentHash: hash,
  });
}

const userDelete = (w: World) => {
  const found = w.ledger.log.deletes.at(-1);
  assert.ok(found !== undefined);
  return found;
};

describe("accepted: a user delete lost in a crash after an earlier move of the file was queued", () => {
  for (const item of ["move", "folder-move"] as const) {
    test(`seed 984: a ${item} item queued after the delete does not take the delete in`, () => {
      const w = lostDelete({ item });
      assert.ok(w.ledger.isUnobserved(userDelete(w)), "the delete was never taken in");
      assert.notEqual(w.ledger.identity.queuedProvenance(A, op("OE")), null, "the edit traces");
      sendBoth(w);
      assert.deepEqual(w.ledger.identity.findings, [], "the new file at X continues K");
    });
  }
});

describe("still reported", () => {
  test("near miss: a delete item of the file the device queued and then lost", () => {
    const w = lostDelete({ item: "delete" });
    assert.ok(!w.ledger.isUnobserved(userDelete(w)), "the device took the delete in");
    assert.equal(w.ledger.identity.queuedProvenance(A, op("OE")), null);
    sendBoth(w);
    assertFinding(w.ledger.identity.findings, "INV-7", "G3:conflicting-link", /another logical/);
  });

  test("near miss: an item whose recorder did not say what it is may be a delete", () => {
    const w = lostDelete({ item: "unnamed" });
    assert.ok(!w.ledger.isUnobserved(userDelete(w)));
    sendBoth(w);
    assertFinding(w.ledger.identity.findings, "INV-7", "G3:conflicting-link", /another logical/);
  });

  test("near miss: the device queued the move, never crashed and never checked the path", () => {
    const w = lostDelete({ crash: false });
    assert.ok(!w.ledger.isUnobserved(userDelete(w)), "judged only at a crash or restart");
    sendBoth(w);
    assertFinding(w.ledger.identity.findings, "INV-7", "G3:conflicting-link", /another logical/);
  });

  test("near miss: the edit carries the bytes of a new file at another path", () => {
    const w = lostDelete({ at: Q, hash: C4 });
    sendBoth(w, C4);
    assertFinding(w.ledger.identity.findings, "INV-7", "G3:conflicting-link", /another logical/);
  });
});

describe("tightened: the lost delete is not the device's to send", () => {
  test("a delete of the file sent after such a crash traces to no user delete it took in", () => {
    const w = lostDelete();
    sendBoth(w);
    w.commit({ op: "OE", rev: "RK2", kind: "edit", hash: C3, file: K, path: X0 });
    w.decide(A, "OE", "edit", "committed", { base: rev("RK1"), hash: C3, revisions: [rev("RK2")] });
    w.acknowledge(A, "OE", "committed", rev("RK2"), C3);
    assert.equal(w.ledger.identity.findings.length, 0, "the edit is accepted");
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OD"),
      kind: "delete",
      file: K,
      path: X0,
      base: rev("RK2"),
      contentHash: null,
    });
    assert.deepEqual(
      w.ledger.identity.findings.map((f) => f.clause),
      ["G4:unrequested-delete"],
    );
  });
});
