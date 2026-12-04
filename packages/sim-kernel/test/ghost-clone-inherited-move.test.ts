/**
 * Decision AP (2026-11-25): a cloned device may send the operations it inherited in its source's
 * queue; they are the user's own actions, made on the source device before the copy. So a move
 * that sits in the clone's queue because `device-clone` copied it there traces to the user move on
 * the SOURCE device that the source's own copy of the move traces to (seeds 56, 466, 976).
 *
 * Seed 56 at 207 actions: A saves a new file, moves it, and queues the create and the move. The
 * clone D inherits both. D sends the create, the server answers `conflict-copy`, and D's move
 * follows the copy (decision C) to the path the user moved the file to on A. D itself wrote and
 * moved nothing.
 *
 * Still reported: a move the clone sends that was not in the copied queue, an inherited move to
 * another path than the user's move, a move by a device that is no clone, an inherited move sent
 * again once the clone's store was destroyed, and a user move on the source made after the copy.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { DeviceId, QueueItem, VaultPath } from "@obsidockd/protocol";
import { A, B, C2, file, op, path, rev, World } from "./invariant-fixtures.js";

const D: DeviceId = "D";
const G = file("G");
const RG1 = rev("RG1");
const Q = path("notes/b.md");
const X = path("notes/x.md");
const Y = path("notes/y.md");
const COPY = path("notes/b-copy.md");

type Inherited = Pick<QueueItem, "operationId" | "kind" | "target">;

const create: Inherited = {
  operationId: op("OC"),
  kind: "create",
  target: { kind: "path", path: Q },
};
const moveItem = (to: VaultPath, kind: "move" | "folder-move" = "move"): Inherited => ({
  operationId: op("OM"),
  kind,
  target: {
    kind: "members",
    members: [
      {
        target: { kind: "queued", operationId: op("OC") },
        base: null,
        toPath: to,
        derivedFromPath: Q,
      },
    ],
  },
});

interface Options {
  /** The user moved the new file to X on A before the copy. */
  readonly userMoveBefore?: boolean;
  /** The user moved it only after the copy. */
  readonly userMoveAfter?: boolean;
  /** The queue the clone inherits. */
  readonly queue?: readonly Inherited[];
  /** The clone's store was destroyed after the copy. */
  readonly destroyed?: boolean;
  /** The device that sends the create and the move. */
  readonly sender?: DeviceId;
  /** Where the sent move puts the copy. */
  readonly moveTo?: VaultPath;
  readonly kind?: "move" | "folder-move";
}

/** A saves Q, queues its create and (maybe) its move; D is cloned; D creates, is answered, moves. */
function cloneMove(options: Options = {}): World {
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
  if (options.userMoveBefore ?? true) {
    w.ledger.recordUserMove({ device: A, fromPath: Q, toPath: X, leavesSyncedSet: false });
  }
  const kind = options.kind ?? "move";
  w.ledger.recordClonedStore(D, []);
  w.ledger.recordClonedQueue(A, D, options.queue ?? [create, moveItem(X, kind)]);
  if (options.userMoveAfter) {
    w.ledger.recordUserMove({ device: A, fromPath: Q, toPath: X, leavesSyncedSet: false });
  }
  if (options.destroyed)
    w.ledger.recordStoreDestroyed({
      device: D,
      localFiles: [],
      storeHashes: [],
      serverDurableHashes: [],
    });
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
  const to = options.moveTo ?? X;
  if (kind === "folder-move") {
    w.ledger.recordOperationSent({
      device: sender,
      operationId: op("OM"),
      kind: "folder-move",
      file: null,
      path: null,
      base: null,
      contentHash: null,
      members: [{ file: G, toPath: to }],
    });
  } else {
    w.ledger.recordOperationSent({
      device: sender,
      operationId: op("OM"),
      kind: "move",
      file: G,
      path: to,
      base: RG1,
      contentHash: null,
    });
  }
  return w;
}

const clauses = (w: World) => w.ledger.identity.findings.map((f) => f.clause);

describe("decision AP: a clone's inherited move traces to the user move on the source", () => {
  test("the clone's move of the conflict copy follows the user's move on the source", () => {
    assert.deepEqual(clauses(cloneMove()), []);
  });

  test("the same for an inherited folder move", () => {
    assert.deepEqual(clauses(cloneMove({ kind: "folder-move" })), []);
  });

  test("still reported: the move was not in the copied queue and the clone moved nothing", () => {
    assert.ok(clauses(cloneMove({ queue: [create] })).includes("G4:no-provenance"));
  });

  test("still reported: an inherited move to another path than the user's move", () => {
    const w = cloneMove({ queue: [create, moveItem(Y)], moveTo: Y });
    assert.ok(clauses(w).includes("G4:no-provenance"));
  });

  test("still reported: the clone moves the copy to another path than the inherited one", () => {
    assert.ok(clauses(cloneMove({ moveTo: Y })).includes("G4:no-provenance"));
  });

  test("still reported: the user's move on the source came after the copy", () => {
    const w = cloneMove({ userMoveBefore: false, userMoveAfter: true });
    assert.ok(clauses(w).includes("G4:no-provenance"));
  });

  test("still reported: a device that is no clone sends the same move", () => {
    assert.ok(clauses(cloneMove({ sender: B })).includes("G4:no-provenance"));
  });

  test("still reported: the same inherited move once the clone's store was destroyed", () => {
    assert.ok(clauses(cloneMove({ destroyed: true })).includes("G4:no-provenance"));
  });

  test("still reported: the user never moved the file on the source", () => {
    assert.ok(clauses(cloneMove({ userMoveBefore: false })).includes("G4:no-provenance"));
  });
});
