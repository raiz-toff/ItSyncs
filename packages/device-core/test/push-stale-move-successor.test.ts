/**
 * A move queued behind a move of the same file that ended `move-stale` (FR-026, FR-032).
 *
 * Seed 683 at 59 actions, device B: the user saves a new file, moves it, then moves it again. Both
 * moves name the queued create, so neither has a base yet (SP-037). The create is committed, which
 * gives the first move the create's revision. The second move's source path is the first move's
 * target, so it waits for the first move's outcome. Another device deletes the file first, so the
 * first move ends `move-stale`: the outcome names no revision. Before the fix the second move kept
 * no base, could never be built, sent or refused, and the device reported "syncing" for ever with
 * one queued operation. It keeps the base the device held before the first move, as a move behind a
 * refused move does (FR-026), so it is sent and the server decides it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Operation, OperationResult, QueueItem } from "@obsidockd/protocol";
import { nextAction, nextActionFacts } from "#src/next-action.js";
import { C2, fileId, hashOf, path, pos, pushResult, Rig, rev, text } from "./harness.js";

const F1 = fileId("N1");
const CREATED = path("todo.md");
const FIRST = path("notes/n.md");
const SECOND = path("daily/n.md");
const ELSEWHERE = path("archive/n.md");

function answer(rig: Rig, results: OperationResult[], seen = pos(101)): void {
  rig.input({ kind: "response", response: pushResult(rig.counter(), results, seen) });
}

function onlyOp(rig: Rig): Operation {
  const ops = rig.lastOps();
  assert.equal(ops.length, 1);
  return ops[0] as Operation;
}

/** The create is committed and the first move is sent with the create's revision. */
function firstMoveSent(): { rig: Rig; first: Operation; second: QueueItem } {
  const rig = Rig.synced().ready();
  rig.vault.userSave(CREATED, text(C2));
  rig.deliverEvents();
  const [create] = rig.queue();
  assert.ok(create?.kind === "create" && create.status === "sent");
  rig.vault.userRename(CREATED, FIRST);
  rig.deliverEvents();
  rig.vault.userRename(FIRST, SECOND);
  rig.deliverEvents();
  answer(rig, [
    {
      operationId: create.operationId,
      outcome: "committed",
      revision: rev("R1"),
      contentHash: hashOf(C2),
      position: pos(101),
      file: F1,
      currentPath: CREATED,
    },
  ]);
  rig.answerPulls(pos(101));
  const first = onlyOp(rig);
  assert.ok(first.kind === "move" && first.toPath === FIRST, "the first move is sent alone");
  assert.deepEqual(first.base, rev("R1"));
  const second = rig.queue()[1];
  assert.ok(second?.kind === "move" && second.base === null, "the second move has no base yet");
  return { rig, first, second };
}

test("FR-026: a move queued behind a move the server answered `move-stale` for a deleted file keeps the earlier base and is sent", () => {
  const { rig, first, second } = firstMoveSent();
  answer(rig, [{ operationId: first.operationId, outcome: "move-stale", file: F1 }]);
  const [left] = rig.queue();
  assert.equal(rig.queue().length, 1, "the stale move is cleared");
  assert.ok(left?.kind === "move" && left.target.kind === "members");
  assert.equal(left.operationId, second.operationId);
  assert.deepEqual(left.target.members[0]?.base, rev("R1"), "the base held before the stale move");
  assert.deepEqual(left.base, rev("R1"));
  rig.answerPulls(pos(101));
  const sent = onlyOp(rig);
  assert.ok(sent.kind === "move");
  assert.equal(sent.operationId, second.operationId);
  assert.equal(sent.file, F1);
  assert.deepEqual(sent.base, rev("R1"));
  assert.equal(sent.toPath, SECOND);
  // The server decides it: the file is deleted, so this move is stale too and the queue empties.
  answer(rig, [{ operationId: sent.operationId, outcome: "move-stale", file: F1 }]);
  assert.deepEqual(rig.queue(), [], "nothing is left queued");
  rig.answerPulls(pos(101));
  assert.notEqual(nextAction(nextActionFacts(rig.state)).kind, "send-queued");
  assert.equal(rig.read(SECOND), C2, "the user's content is still where the user put it");
});

test("FR-026, FR-032: the same when the stale answer names the path another device moved the file to", () => {
  const { rig, first, second } = firstMoveSent();
  answer(rig, [
    { operationId: first.operationId, outcome: "move-stale", file: F1, currentPath: ELSEWHERE },
  ]);
  const [left] = rig.queue();
  assert.ok(left?.kind === "move" && left.target.kind === "members");
  assert.equal(left.operationId, second.operationId);
  assert.deepEqual(left.target.members[0]?.base, rev("R1"));
  rig.answerPulls(pos(101));
  const sent = onlyOp(rig);
  assert.ok(sent.kind === "move" && sent.toPath === SECOND);
  assert.deepEqual(sent.base, rev("R1"));
  assert.equal(rig.read(SECOND), C2, "the later move is the user's newer choice: the file stays");
});

test("near miss: a move that already has a base keeps it when an earlier move of the file is stale", () => {
  const { rig, first, second } = firstMoveSent();
  const state = rig.state;
  assert.ok(state.store !== null && second.target.kind === "members");
  const based: QueueItem = {
    ...second,
    base: rev("RX"),
    target: {
      kind: "members",
      members: second.target.members.map((m) => ({ ...m, base: rev("RX") })),
    },
  };
  rig.store.commit({ putQueue: [based] });
  rig.state = {
    ...state,
    store: {
      ...state.store,
      queue: state.store.queue.map((q) => (q.operationId === second.operationId ? based : q)),
    },
  };
  answer(rig, [{ operationId: first.operationId, outcome: "move-stale", file: F1 }]);
  const [left] = rig.queue();
  assert.ok(left?.kind === "move");
  assert.deepEqual(left.base, rev("RX"), "a base already resolved is never replaced");
});
