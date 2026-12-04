/**
 * Owner decision F, same path, when the file between passed through unseen (seeds 883 mixed at 31
 * actions and 335). Device A binds path X to file K. The user deletes K and A never takes that in.
 * While A is down the user moves another synced file Y onto X, deletes it there, and saves a new
 * file Z at X. A took in none of it and never read Y at X, so for A the path still holds K (seed
 * 555, `#passedThroughUnseen`): after the restart it finds other bytes at X and queues them as an
 * edit of K (FR-130, FR-119). Z continues K, so the edit traces to the user's save, whether K's
 * delete was judged in an earlier round (a crash right after it) or in the same one.
 *
 * Still reported: the same edit when the device took in Y's delete at X or K's delete, and when a
 * read on the device returned Y's bytes at X, so the device knew another file there.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, VaultPath } from "@obsidockd/protocol";
import { A, C2, C3, C4, op, path, World } from "./invariant-fixtures.js";

const X = path("notes/x.md");
const Q = path("archive/q.md");

function save(w: World, at: VaultPath, hash: ContentHash, prior: ContentHash | null = null) {
  return w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: prior,
    priorLocalHash: prior,
  });
}

interface Shape {
  /** K is deleted while the device is still up and the crash follows, so it is judged a round early. */
  readonly deletedBeforeCrash?: boolean;
  /** The device durably queued the delete of this file, so it took that delete in. */
  readonly deleteQueued?: "K" | "Y";
  /** A read on the device returned Y's bytes at X after Y arrived there. */
  readonly readThere?: boolean;
}

function shape(opts: Shape): World {
  const w = new World();
  const { ledger } = w;
  save(w, X, C2);
  ledger.recordVaultRead({ device: A, path: X, contentHash: C2 });
  ledger.recordEditRecorded({
    device: A,
    operationId: op("OK"),
    contentHash: C2,
    target: { path: X },
  });
  save(w, Q, C3);
  ledger.recordVaultRead({ device: A, path: Q, contentHash: C3 });
  ledger.recordEditRecorded({
    device: A,
    operationId: op("OY"),
    contentHash: C3,
    target: { path: Q },
  });
  const deleteK = (): void => {
    ledger.recordUserDelete({ device: A, path: X, localHash: C2 });
    if (opts.deleteQueued === "K") {
      ledger.recordPathOperationQueued({
        device: A,
        files: [],
        queued: [op("OK")],
        kind: "delete",
      });
    }
  };
  if (opts.deletedBeforeCrash) deleteK();
  ledger.recordDeviceCrash({ device: A });
  ledger.judgeUnobserved(A);
  if (!opts.deletedBeforeCrash) deleteK();
  ledger.recordUserMove({ device: A, fromPath: Q, toPath: X, leavesSyncedSet: false });
  if (opts.readThere) ledger.recordVaultRead({ device: A, path: X, contentHash: C3 });
  ledger.recordUserDelete({ device: A, path: X, localHash: C3 });
  if (opts.deleteQueued === "Y") {
    ledger.recordPathOperationQueued({
      device: A,
      files: [],
      queued: [op("OY")],
      kind: "delete",
    });
  }
  save(w, X, C4);
  ledger.recordDeviceRestart(A);
  ledger.judgeUnobserved(A);
  ledger.recordVaultRead({ device: A, path: X, contentHash: C4 });
  ledger.recordEditRecorded({
    device: A,
    operationId: op("OE"),
    contentHash: C4,
    target: { queued: op("OK") },
  });
  return w;
}

function editVersion(w: World) {
  return w.ledger.log.editsRecorded.find((e) => e.operationId === op("OE"))?.version ?? null;
}

function assertContinuesK(w: World): void {
  const version = editVersion(w);
  assert.notEqual(version, null);
  const latest = w.ledger.versions(A).at(-1);
  assert.ok(latest);
  assert.equal(version?.version, latest.version);
  const created = w.ledger.log.editsRecorded.find((e) => e.operationId === op("OK"))?.version;
  assert.ok(created);
  const { identity } = w.ledger;
  assert.equal(identity.canonical(latest.logical), identity.canonical(created.logical));
}

describe("decision F: a file saved where another passed through unseen continues the file before", () => {
  test("seed 883 shape: K deleted before the crash, Y moved in and deleted, Z saved; Z's edit of K traces", () => {
    assertContinuesK(shape({ deletedBeforeCrash: true }));
  });

  test("the same with K deleted during the down time", () => {
    assertContinuesK(shape({}));
  });

  test("still separate: the device queued Y's delete at the path, so it knew Y there", () => {
    assert.equal(editVersion(shape({ deletedBeforeCrash: true, deleteQueued: "Y" })), null);
  });

  test("still separate: the device queued K's delete, so nothing at the path continues K", () => {
    assert.equal(editVersion(shape({ deletedBeforeCrash: true, deleteQueued: "K" })), null);
    assert.equal(editVersion(shape({ deleteQueued: "K" })), null);
  });

  test("still separate: a read on the device returned Y's bytes at the path", () => {
    assert.equal(editVersion(shape({ deletedBeforeCrash: true, readThere: true })), null);
    assert.equal(editVersion(shape({ readThere: true })), null);
  });
});
