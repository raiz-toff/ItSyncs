/**
 * Owner decision F for a file whose whole life fell while the device was down (seed 25 crash-heavy
 * at 137 actions, and 40 more full-length seeds). Device A queues the create of new file K at X
 * and goes down. While it is down the user deletes K, saves another new file M at X and deletes M
 * again. A never saw M: no read returned any of its bytes and it has no server file. After the
 * restart the user saves at X once more. For A a file appeared at a path it binds to K's queued
 * create, so it queues the bytes as an edit of that create (FR-130). The new file continues K,
 * the file A knows at X, not M, which A never knew: the edit traces to the save.
 *
 * Still reported: the same edit when A had read M's bytes before M left (A knew M), and when
 * the device took in K's delete (it queued the delete, so no file continues K).
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash } from "@obsidockd/protocol";
import { A, C1, C2, C3, C4, op, P, path, World } from "./invariant-fixtures.js";

const X = path("notes/x.md");
const Q = path("archive/q.md");

function save(w: World, hash: ContentHash, prior: ContentHash | null = null) {
  return w.ledger.recordUserSave({
    device: A,
    path: X,
    contentHash: hash,
    derivedFromHash: prior,
    priorLocalHash: prior,
  });
}

function shape(opts: { readMiddle?: boolean; deleteQueued?: boolean } = {}): World {
  const w = new World();
  const { ledger } = w;
  save(w, C2);
  ledger.recordVaultRead({ device: A, path: X, contentHash: C2 });
  ledger.recordEditRecorded({
    device: A,
    operationId: op("OC"),
    contentHash: C2,
    target: { path: X },
  });
  ledger.recordDeviceCrash({ device: A });
  ledger.judgeUnobserved(A);
  ledger.recordUserDelete({ device: A, path: X, localHash: C2 });
  if (opts.deleteQueued) {
    ledger.recordPathOperationQueued({
      device: A,
      files: [],
      queued: [op("OC")],
      kind: "delete",
    });
  }
  save(w, C3);
  if (opts.readMiddle) ledger.recordVaultRead({ device: A, path: X, contentHash: C3 });
  ledger.recordUserDelete({ device: A, path: X, localHash: C3 });
  ledger.recordDeviceRestart(A);
  ledger.judgeUnobserved(A);
  save(w, C4);
  ledger.recordVaultRead({ device: A, path: X, contentHash: C4 });
  ledger.recordEditRecorded({
    device: A,
    operationId: op("OE"),
    contentHash: C4,
    target: { queued: op("OC") },
  });
  return w;
}

function editVersion(w: World) {
  return w.ledger.log.editsRecorded.find((e) => e.operationId === op("OE"))?.version ?? null;
}

describe("a file whose whole life fell while the device was down is no vacancy a save continues", () => {
  test("seed 25 shape: the later save continues the queued create's file and the edit traces", () => {
    const w = shape();
    const version = editVersion(w);
    assert.notEqual(version, null);
    const latest = w.ledger.versions(A).at(-1);
    assert.ok(latest);
    assert.equal(version?.version, latest?.version);
    const created = w.ledger.log.editsRecorded.find((e) => e.operationId === op("OC"))?.version;
    assert.ok(created);
    const { identity } = w.ledger;
    assert.equal(identity.canonical(latest.logical), identity.canonical(created.logical));
  });

  test("still separate: the device read the middle file's bytes before it left", () => {
    assert.equal(editVersion(shape({ readMiddle: true })), null);
  });

  test("still separate: the device queued the delete of the first file", () => {
    assert.equal(editVersion(shape({ deleteQueued: true })), null);
  });
});

/**
 * Seed 555 (crash-heavy): while A is down the user deletes K at X, moves the synced file F from P
 * onto X, saves it there and moves it on to Q. A never took in either move, so it never knew F
 * at X, and a save at X after the restart continues K, the file A knows there.
 */
function passedThrough(opts: { readAtX?: boolean; backToP?: boolean } = {}): World {
  const w = new World();
  const { ledger } = w;
  save(w, C2);
  ledger.recordVaultRead({ device: A, path: X, contentHash: C2 });
  ledger.recordEditRecorded({
    device: A,
    operationId: op("OC"),
    contentHash: C2,
    target: { path: X },
  });
  ledger.recordDeviceCrash({ device: A });
  ledger.judgeUnobserved(A);
  ledger.recordUserDelete({ device: A, path: X, localHash: C2 });
  ledger.recordUserMove({ device: A, fromPath: P, toPath: X, leavesSyncedSet: false });
  save(w, C3, C1);
  if (opts.readAtX) ledger.recordVaultRead({ device: A, path: X, contentHash: C3 });
  const to = opts.backToP ? P : Q;
  ledger.recordUserMove({ device: A, fromPath: X, toPath: to, leavesSyncedSet: false });
  ledger.recordDeviceRestart(A);
  ledger.judgeUnobserved(A);
  save(w, C4);
  ledger.recordVaultRead({ device: A, path: X, contentHash: C4 });
  ledger.recordEditRecorded({
    device: A,
    operationId: op("OE"),
    contentHash: C4,
    target: { queued: op("OC") },
  });
  return w;
}

describe("a file that only passed through the path while the device was down is no vacancy either", () => {
  test("seed 555 shape: the later save continues the queued create's file and the edit traces", () => {
    const w = passedThrough();
    const version = editVersion(w);
    assert.notEqual(version, null);
    assert.equal(version?.version, w.ledger.versions(A).at(-1)?.version);
  });

  test("seed 935 shape: the moved file went back where the device last saw it", () => {
    const w = passedThrough({ backToP: true });
    const version = editVersion(w);
    assert.notEqual(version, null);
    assert.equal(version?.version, w.ledger.versions(A).at(-1)?.version);
  });

  test("still separate: the device read the moved file's bytes at the path", () => {
    assert.equal(editVersion(passedThrough({ readAtX: true })), null);
  });
});
