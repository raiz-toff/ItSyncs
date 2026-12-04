/**
 * Owner decision F, same path, for a chain of files at one path during one down time (seed 494
 * crash-heavy at 235 actions). Device A queues the create of new file K at X and goes down. While
 * it is down the user moves K away (or deletes it), saves a new file M at X, deletes M, and saves
 * a third new file Z at X. A took in none of it. After the restart A reads X: a file is at the
 * path it binds to K's queued create, so it queues the bytes as an edit of that create (FR-130).
 * Z continues M and, through M, K, whichever leaving the ledger judges first: the edit traces to
 * the user's save, so INV-7 finds the version in the queue.
 *
 * Still reported: the same edit when the device took in K's leaving (it queued the move or the
 * delete, so no file at X continues K), and when K is still on the device at another path by a
 * move the device took in.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash } from "@obsidockd/protocol";
import { A, C2, C3, C4, op, path, World } from "./invariant-fixtures.js";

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

interface Shape {
  /** How K leaves X while the device is down. */
  readonly leaves: "move" | "delete";
  /** The device durably queued K's move or delete, so it took the leaving in. */
  readonly leavingQueued?: boolean;
  /** M is not deleted: it is still at X when the device restarts, and no third file is saved. */
  readonly middleStays?: boolean;
}

function shape(opts: Shape): World {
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
  if (opts.leaves === "move") {
    ledger.recordUserMove({ device: A, fromPath: X, toPath: Q, leavesSyncedSet: false });
  } else {
    ledger.recordUserDelete({ device: A, path: X, localHash: C2 });
  }
  if (opts.leavingQueued) {
    ledger.recordPathOperationQueued({
      device: A,
      files: [],
      queued: [op("OC")],
      kind: opts.leaves,
    });
  }
  save(w, C3);
  if (!opts.middleStays) {
    ledger.recordUserDelete({ device: A, path: X, localHash: C3 });
    save(w, C4);
  }
  ledger.recordDeviceRestart(A);
  ledger.judgeUnobserved(A);
  const last = opts.middleStays ? C3 : C4;
  ledger.recordVaultRead({ device: A, path: X, contentHash: last });
  ledger.recordEditRecorded({
    device: A,
    operationId: op("OE"),
    contentHash: last,
    target: { queued: op("OC") },
  });
  return w;
}

function editVersion(w: World) {
  return w.ledger.log.editsRecorded.find((e) => e.operationId === op("OE"))?.version ?? null;
}

function assertContinuesCreate(w: World): void {
  const version = editVersion(w);
  assert.notEqual(version, null);
  const latest = w.ledger.versions(A).at(-1);
  assert.ok(latest);
  assert.equal(version?.version, latest.version);
  const created = w.ledger.log.editsRecorded.find((e) => e.operationId === op("OC"))?.version;
  assert.ok(created);
  const { identity } = w.ledger;
  assert.equal(identity.canonical(latest.logical), identity.canonical(created.logical));
}

describe("decision F: a chain of files at one path while the device was down continues the first", () => {
  test("seed 494 shape: K moved away, M saved and deleted, Z saved; Z's edit of K's create traces", () => {
    assertContinuesCreate(shape({ leaves: "move" }));
  });

  test("K deleted, M saved and deleted, Z saved: Z's edit of K's create traces", () => {
    assertContinuesCreate(shape({ leaves: "delete" }));
  });

  test("one link, unchanged: K moved away and M saved there continues K", () => {
    assertContinuesCreate(shape({ leaves: "move", middleStays: true }));
  });

  test("still separate: the device queued K's move, so nothing at the path continues K", () => {
    assert.equal(editVersion(shape({ leaves: "move", leavingQueued: true })), null);
  });

  test("still separate: the device queued K's delete, so nothing at the path continues K", () => {
    assert.equal(editVersion(shape({ leaves: "delete", leavingQueued: true })), null);
  });
});
