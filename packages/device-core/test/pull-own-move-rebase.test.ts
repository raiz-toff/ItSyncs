/**
 * The device's own acknowledged move, applied from its pulled entry (FR-026, FR-052).
 *
 * A move's acknowledgement states no content, so a change the user makes to the moved file before
 * the move's entry is applied is recorded on the base held before the move. Applying the entry
 * moves those items onto the move's revision only when that is provably what they were made from.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { OperationResult, QueueItem, SequencedRequest } from "@obsidockd/protocol";
import {
  A_MD,
  B_MD,
  C1,
  C2,
  entry,
  F1,
  hashOf,
  page,
  path,
  pos,
  pushResult,
  Rig,
  rev,
  serveContents,
  text,
} from "./harness.js";

const C_MD = path("notes/c.md");

type Op = Extract<SequencedRequest, { kind: "push" }>["operations"][number];

function answer(rig: Rig, results: OperationResult[], seen = pos(101)): void {
  rig.input({ kind: "response", response: pushResult(rig.counter(), results, seen) });
}

/** The single operation of the newest push. */
function onlyOp(rig: Rig): Op {
  const ops = rig.lastOps();
  assert.equal(ops.length, 1);
  return ops[0] as Op;
}

function baseOf(op: Op): unknown {
  assert.ok("base" in op, `${op.kind} names a base`);
  return op.base;
}

/** A ready device that renamed notes/a.md to notes/b.md and has that move outstanding. */
function moving(): { rig: Rig; move: QueueItem } {
  const rig = Rig.synced().ready();
  rig.vault.userRename(A_MD, B_MD);
  rig.deliverEvents();
  const [move] = rig.queue();
  assert.ok(move !== undefined && move.kind === "move" && move.status === "sent");
  return { rig, move };
}

/** Acknowledges the outstanding move as R101 at seq 101. The pull that follows is left open. */
function acknowledgeMove(rig: Rig, move: QueueItem): void {
  answer(rig, [
    {
      operationId: move.operationId,
      outcome: "committed",
      revision: rev("R101"),
      position: pos(101),
      file: F1,
      currentPath: B_MD,
    },
  ]);
  assert.equal(rig.lastSent().kind, "pull", "a pull follows the push");
  assert.deepEqual(rig.bindingOf(F1)?.lastAck, { revisionId: "R101", seq: 101n });
  assert.deepEqual(rig.bindingOf(F1)?.base, rev("R1"), "a move's acknowledgement adopts no base");
}

/** Answers the open pull with the move's entry: R101 at `at`, holding `content`. */
function pullMoveEntry(rig: Rig, content = C1, revision = "R101", at = B_MD): void {
  rig.input({
    kind: "response",
    response: page(rig.counter(), [
      entry({ seq: 101, kind: "move", revision, path: at, content, changes: ["path"] }),
    ]),
  });
}

test("FR-026: a delete recorded after the device's own move was acknowledged goes on from the move's revision", () => {
  const { rig, move } = moving();
  acknowledgeMove(rig, move);
  rig.vault.userDelete(B_MD);
  rig.deliverEvents();
  const [del] = rig.queue();
  assert.ok(del?.kind === "delete");
  assert.deepEqual(del.base, rev("R1"), "recorded on the base held before the move");
  pullMoveEntry(rig);
  const op = onlyOp(rig);
  assert.equal(op.kind, "delete");
  assert.deepEqual(baseOf(op), rev("R101"), "the delete names the move's revision");
  answer(
    rig,
    [
      {
        operationId: op.operationId,
        outcome: "committed",
        revision: rev("R102"),
        position: pos(102),
        file: F1,
      },
    ],
    pos(102),
  );
  assert.deepEqual(rig.queue(), []);
  assert.equal(rig.bindingOf(F1)?.tombstone, true);
  assert.equal(rig.read(A_MD), null, "the move is not undone");
  assert.equal(rig.read(B_MD), null);
});

test("FR-026: an edit recorded after the device's own move was acknowledged goes on from the move's revision", () => {
  const { rig, move } = moving();
  acknowledgeMove(rig, move);
  rig.vault.userSave(B_MD, text(C2));
  rig.deliverEvents();
  pullMoveEntry(rig);
  const op = onlyOp(rig);
  assert.equal(op.kind, "edit");
  assert.deepEqual(baseOf(op), rev("R101"));
  answer(
    rig,
    [
      {
        operationId: op.operationId,
        outcome: "committed",
        revision: rev("R102"),
        contentHash: hashOf(C2),
        position: pos(102),
        file: F1,
        currentPath: B_MD,
      },
    ],
    pos(102),
  );
  assert.deepEqual(rig.queue(), []);
  const b = rig.bindingOf(F1);
  assert.deepEqual(b?.base, rev("R102"));
  assert.equal(b?.path, B_MD);
  assert.equal(rig.read(B_MD), C2, "the edit stays at the moved path");
  assert.equal(rig.read(A_MD), null, "the move is not undone");
});

test("FR-026: a further move recorded after the device's own move was acknowledged goes on from the move's revision", () => {
  const { rig, move } = moving();
  acknowledgeMove(rig, move);
  rig.vault.userRename(B_MD, C_MD);
  rig.deliverEvents();
  pullMoveEntry(rig);
  const op = onlyOp(rig);
  assert.equal(op.kind, "move");
  assert.deepEqual(baseOf(op), rev("R101"), "not R1, which the server answers move-stale");
  assert.deepEqual(rig.bindingOf(F1)?.base, rev("R101"), "the entry brings the new base");
  assert.equal(rig.read(C_MD), C1, "the file stays where the user put it");
  answer(
    rig,
    [
      {
        operationId: op.operationId,
        outcome: "committed",
        revision: rev("R102"),
        position: pos(102),
        file: F1,
        currentPath: C_MD,
      },
    ],
    pos(102),
  );
  assert.deepEqual(rig.queue(), []);
  assert.equal(rig.bindingOf(F1)?.path, C_MD);
  assert.equal(rig.read(C_MD), C1);
});

test("FR-026: a delete recorded while the device's own move was outstanding goes on from the move's revision", () => {
  const { rig, move } = moving();
  rig.vault.userDelete(B_MD);
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.status]),
    [
      ["move", "sent"],
      ["delete", "recorded"],
    ],
  );
  acknowledgeMove(rig, move);
  assert.deepEqual(rig.queue()[0]?.base, rev("R1"), "the acknowledgement states no content");
  pullMoveEntry(rig);
  const op = onlyOp(rig);
  assert.equal(op.kind, "delete");
  assert.deepEqual(baseOf(op), rev("R101"));
});

test("SP-223: content another device committed before the move keeps the delete on its old base", () => {
  const { rig, move } = moving();
  acknowledgeMove(rig, move);
  rig.vault.userDelete(B_MD);
  rig.deliverEvents();
  // The move committed on top of another device's C2, so R101 holds C2, not the C1 deleted here.
  pullMoveEntry(rig, C2);
  const op = onlyOp(rig);
  assert.equal(op.kind, "delete");
  assert.deepEqual(baseOf(op), rev("R1"), "the server decides it delete-stale");
});

test("FR-026: content another device committed before the move keeps a further move on its old base", () => {
  const { rig, move } = moving();
  acknowledgeMove(rig, move);
  rig.vault.userRename(B_MD, C_MD);
  rig.deliverEvents();
  pullMoveEntry(rig, C2);
  const op = rig.lastOps().find((o) => o.kind === "move");
  assert.ok(op !== undefined);
  assert.deepEqual(baseOf(op), rev("R1"));
});

test("FR-026: an edit derived from other content than the move's revision keeps its old base", () => {
  const { rig, move } = moving();
  acknowledgeMove(rig, move);
  rig.vault.userSave(B_MD, text(C2));
  rig.deliverEvents();
  pullMoveEntry(rig, "content another device wrote");
  const op = rig.lastOps().find((o) => o.kind === "edit");
  assert.ok(op !== undefined);
  assert.deepEqual(baseOf(op), rev("R1"));
});

test("FR-026: another device's move of the file does not move this device's items onto it", () => {
  const rig = Rig.synced();
  rig.boot();
  assert.equal(rig.lastSent().kind, "pull");
  // The user deletes the file while the start pull, which brings another device's move, is out.
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  const [del] = rig.queue();
  assert.ok(del?.kind === "delete" && del.status === "recorded");
  pullMoveEntry(rig);
  const op = onlyOp(rig);
  assert.equal(op.kind, "delete");
  assert.deepEqual(baseOf(op), rev("R1"), "the device made no move to adopt");
});

test("FR-026: an entry of another revision than the device's own move does not move its items", () => {
  const { rig, move } = moving();
  acknowledgeMove(rig, move);
  rig.vault.userDelete(B_MD);
  rig.deliverEvents();
  // Another device's move of the file to the same path, which is not the device's own R101.
  pullMoveEntry(rig, C1, "R099");
  const [del] = rig.queue();
  assert.ok(del?.kind === "delete");
  assert.deepEqual(del.base, rev("R1"));
});

// Seed 421: before the device's move of F reached the server, the server deleted F and another
// device revived it, so the move committed on the revived file. The pull then brings the delete,
// the revival and the move's own entry, all older than or at the move's acknowledgement. The delete
// removes the local file (FR-052: it is not an ancestor of the content held), but the tombstone
// stands only for entries up to its delete: the revival and the move after it must still be applied,
// so the device ends with F live at the move's path holding the server's content.
test("FR-052, data-model 3.2: entries after a pulled delete are applied even when the device's own later move was acknowledged", () => {
  const { rig, move } = moving();
  answer(
    rig,
    [
      {
        operationId: move.operationId,
        outcome: "committed",
        revision: rev("R110"),
        position: pos(110),
        file: F1,
        currentPath: B_MD,
      },
    ],
    pos(110),
  );
  assert.equal(rig.lastSent().kind, "pull");
  rig.respondTransfer = serveContents(
    new Map([
      ["R103", C2],
      ["R110", C2],
    ]),
  );
  rig.input({
    kind: "response",
    response: page(rig.counter(), [
      entry({ seq: 102, kind: "delete", revision: "R102", state: "deleted", path: A_MD }),
      entry({ seq: 103, kind: "revival", revision: "R103", path: A_MD, content: C2 }),
      entry({
        seq: 110,
        kind: "move",
        revision: "R110",
        path: B_MD,
        content: C2,
        changes: ["path"],
      }),
    ]),
  });
  const binding = rig.bindingOf(F1);
  assert.ok(binding !== undefined && binding.tombstone !== true, "F is bound and live");
  assert.equal(binding.path, B_MD);
  assert.equal(rig.read(B_MD), C2, "the device holds the server's content at the move's path");
  assert.equal(rig.read(A_MD), null);
});

test("near miss: after the device's own acknowledged delete, an earlier edit does not bring the file back", () => {
  const rig = Rig.synced().ready();
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  const [del] = rig.queue();
  assert.ok(del?.kind === "delete" && del.status === "sent");
  rig.respondTransfer = serveContents(new Map([["R100", C2]]));
  answer(rig, [
    {
      operationId: del.operationId,
      outcome: "committed",
      revision: rev("R101"),
      position: pos(101),
      file: F1,
    },
  ]);
  rig.input({
    kind: "response",
    response: page(rig.counter(), [entry({ seq: 100, revision: "R100", content: C2 })]),
  });
  assert.equal(rig.read(A_MD), null, "the edit before the delete is not applied");
  assert.notEqual(rig.bindingOf(F1)?.tombstone, false);
});
