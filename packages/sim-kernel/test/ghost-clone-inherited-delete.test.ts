/**
 * Decision AP (2026-11-25), deletes: a delete that sits in a clone's queue because `device-clone`
 * copied it there traces to the user's delete of that file on the SOURCE device, made before the
 * copy (seeds 466 and 976, `G4:unrequested-delete`). A delete queued behind a conflict copy deletes
 * the copy (decision G), so the inherited delete of a file whose create ended as a conflict copy
 * on the clone follows the copy.
 *
 * Still reported: a delete the clone sends that was not in the copied queue, a user delete on the
 * source made after the copy, a file the source never deleted, a device that is no clone, and the
 * same delete once the clone's store was destroyed.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { DeviceId, QueueItem } from "@obsidockd/protocol";
import { checkInv11 } from "#src/invariants/device.js";
import { checkInv3 } from "#src/invariants/journal.js";
import { A, B, C1, C2, F, file, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const D: DeviceId = "D";
const G = file("G");
const RG1 = rev("RG1");
const Q = path("notes/b.md");
const COPY = path("notes/b-copy.md");

type Inherited = Pick<QueueItem, "operationId" | "kind" | "target">;

const del = (target: QueueItem["target"]): Inherited => ({
  operationId: op("OD"),
  kind: "delete",
  target,
});
const create: Inherited = {
  operationId: op("OC"),
  kind: "create",
  target: { kind: "path", path: Q },
};
const ofFile: Inherited = del({ kind: "file", file: F });
const ofCreate: Inherited = del({ kind: "queued", operationId: op("OC") });

interface Options {
  /** The user deleted the file on A before the copy. */
  readonly userDeleteBefore?: boolean;
  /** The user deleted it on A only after the copy. */
  readonly userDeleteAfter?: boolean;
  readonly queue?: readonly Inherited[];
  readonly destroyed?: boolean;
  readonly sender?: DeviceId;
  /** The server commits the delete, and the clone's store is destroyed after it was sent. */
  readonly committedThenDestroyed?: boolean;
}

/** A holds F at P and the user deletes it; D is cloned from A and sends the delete. */
function cloneDelete(options: Options = {}): World {
  const w = new World();
  const sender = options.sender ?? D;
  if (options.userDeleteBefore ?? true) {
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  }
  w.ledger.recordClonedStore(D, []);
  w.ledger.recordClonedQueue(A, D, options.queue ?? [ofFile]);
  if (options.userDeleteAfter) w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  if (options.destroyed) {
    w.ledger.recordStoreDestroyed({
      device: D,
      localFiles: [],
      storeHashes: [],
      serverDurableHashes: [],
    });
  }
  w.ledger.recordOperationSent({
    device: sender,
    operationId: op("OD"),
    kind: "delete",
    file: F,
    path: P,
    base: R1,
    contentHash: null,
  });
  if (options.committedThenDestroyed) {
    w.ledger.recordStoreDestroyed({
      device: D,
      localFiles: [],
      storeHashes: [],
      serverDurableHashes: [],
    });
    w.commit({ op: "OD", rev: "RD", kind: "delete", hash: C1, state: "deleted" });
    w.decide(sender, "OD", "delete", "committed", { base: R1, revisions: [rev("RD")] });
  }
  return w;
}

/** A saves Q, queues its create, the user deletes it; D creates, is answered with a copy, deletes. */
function cloneDeleteOfCopy(options: Options = {}): World {
  const w = new World();
  const sender = options.sender ?? D;
  w.ledger.recordUserSave({
    device: A,
    path: Q,
    contentHash: C2,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C2 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OC"),
    contentHash: C2,
    target: { path: Q },
  });
  if (options.userDeleteBefore ?? true) {
    w.ledger.recordUserDelete({ device: A, path: Q, localHash: C2 });
  }
  w.ledger.recordClonedStore(D, []);
  w.ledger.recordClonedQueue(A, D, options.queue ?? [create, ofCreate]);
  if (options.destroyed) {
    w.ledger.recordStoreDestroyed({
      device: D,
      localFiles: [],
      storeHashes: [],
      serverDurableHashes: [],
    });
  }
  w.ledger.recordOperationSent({
    device: sender,
    operationId: op("OC"),
    kind: "create",
    file: null,
    path: Q,
    base: null,
    contentHash: C2,
  });
  w.commit({ op: "OC", rev: "RG1", kind: "conflict-copy", hash: C2, file: G, path: COPY });
  w.decide(sender, "OC", "create", "conflict-copy", {
    hash: C2,
    revisions: [RG1],
    file: null,
    path: Q,
  });
  w.acknowledge(sender, "OC", "conflict-copy", RG1, C2);
  w.ledger.recordOperationSent({
    device: sender,
    operationId: op("OD"),
    kind: "delete",
    file: G,
    path: COPY,
    base: RG1,
    contentHash: null,
  });
  return w;
}

const clauses = (w: World) => w.ledger.identity.findings.map((f) => f.clause);

describe("decision AP: a clone's inherited delete traces to the user delete on the source", () => {
  test("the clone's delete of a file the source's user deleted", () => {
    assert.deepEqual(clauses(cloneDelete()), []);
  });

  test("the clone's delete of the conflict copy its inherited create ended as", () => {
    assert.deepEqual(clauses(cloneDeleteOfCopy()), []);
  });

  test("still reported: the delete was not in the copied queue", () => {
    assert.ok(clauses(cloneDelete({ queue: [] })).includes("G4:unrequested-delete"));
    assert.ok(clauses(cloneDeleteOfCopy({ queue: [create] })).includes("G4:unrequested-delete"));
  });

  test("still reported: the source's user deleted only after the copy", () => {
    const options = { userDeleteBefore: false, userDeleteAfter: true };
    assert.ok(clauses(cloneDelete(options)).includes("G4:unrequested-delete"));
    assert.ok(clauses(cloneDeleteOfCopy(options)).includes("G4:unrequested-delete"));
  });

  test("still reported: the source never deleted the file", () => {
    const options = { userDeleteBefore: false };
    assert.ok(clauses(cloneDelete(options)).includes("G4:unrequested-delete"));
    assert.ok(clauses(cloneDeleteOfCopy(options)).includes("G4:unrequested-delete"));
  });

  test("still reported: a device that is no clone sends the delete", () => {
    assert.ok(clauses(cloneDelete({ sender: B })).includes("G4:unrequested-delete"));
  });

  test("still reported: the same delete after the clone's store was destroyed", () => {
    assert.ok(clauses(cloneDelete({ destroyed: true })).includes("G4:unrequested-delete"));
    assert.ok(clauses(cloneDeleteOfCopy({ destroyed: true })).includes("G4:unrequested-delete"));
  });

  test("the commit of an inherited delete is traced to the source's user delete (INV-3, INV-11)", () => {
    const w = cloneDelete({ committedThenDestroyed: true });
    assert.deepEqual(clauses(w), []);
    assert.deepEqual(checkInv3(w.state, w.ledger), []);
    assert.deepEqual(checkInv11(w.state, w.ledger), []);
  });

  test("still reported at the commit: the delete was not in the copied queue", () => {
    const w = cloneDelete({ committedThenDestroyed: true, queue: [] });
    assert.ok(checkInv3(w.state, w.ledger).some((f) => f.clause === "untraced-delete"));
    assert.ok(checkInv11(w.state, w.ledger).some((f) => f.clause === "unknown-derivation"));
  });

  test("still reported at the commit: the source's user deleted only after the copy", () => {
    const w = cloneDelete({
      committedThenDestroyed: true,
      userDeleteBefore: false,
      userDeleteAfter: true,
    });
    assert.ok(checkInv3(w.state, w.ledger).some((f) => f.clause === "untraced-delete"));
  });
});
