/**
 * A delete queued behind the device's own moves (FR-026, FR-043, FR-052; seed 0 at 20 actions).
 *
 * A move's acknowledgement names its revision but not that revision's content (wire-protocol 4.2:
 * `contentHash` is stated for content operations only), so FR-026 gives a later delete no base from
 * it: the delete takes the move's revision only from the move's pulled entry, which states the
 * content (`rebaseOnOwnMove`). Two consequences are tested here:
 *  - With a second move of the same file queued, the first move's entry rebases the delete while the
 *    binding keeps its base (rule 3: a queued delete is an unacknowledged change). The second move's
 *    entry must still rebase the delete, or it is sent on the first move's revision and comes back
 *    `delete-stale`, which restores the file the user deleted.
 *  - A recorded delete is not sent before the entry of the device's own acknowledged move is
 *    applied, even when a restart retries every queued operation before a pull (FR-043).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { OperationResult, SequencedRequest } from "@obsidockd/protocol";
import { A_MD, B_MD, C1, entry, F1, page, path, pos, pushResult, Rig, rev } from "./harness.js";

const C_MD = path("notes/c.md");

type Op = Extract<SequencedRequest, { kind: "push" }>["operations"][number];

function answer(rig: Rig, results: OperationResult[], seen = pos(101)): void {
  rig.input({ kind: "response", response: pushResult(rig.counter(), results, seen) });
}

function onlyOp(rig: Rig): Op {
  const ops = rig.lastOps();
  assert.equal(ops.length, 1);
  return ops[0] as Op;
}

function moveCommitted(op: Op, revision: string, seq: number, to: string): OperationResult {
  return {
    operationId: op.operationId,
    outcome: "committed",
    revision: rev(revision),
    position: pos(seq),
    file: F1,
    currentPath: path(to),
  };
}

function pullEntry(rig: Rig, seq: number, revision: string, at: string): void {
  rig.input({
    kind: "response",
    response: page(
      rig.counter(),
      [entry({ seq, kind: "move", revision, path: path(at), content: C1, changes: ["path"] })],
      { start: rig.snapshot().state.cursor ?? pos(100) },
    ),
  });
}

test("FR-026: a delete queued behind two own moves goes on from the second move's revision", () => {
  const rig = Rig.synced().ready();
  rig.vault.userRename(A_MD, B_MD);
  rig.deliverEvents();
  rig.vault.userRename(B_MD, C_MD);
  rig.deliverEvents();
  rig.vault.userDelete(C_MD);
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["move", "move", "delete"],
  );
  const first = onlyOp(rig);
  assert.ok(first.kind === "move" && first.toPath === B_MD);
  answer(rig, [moveCommitted(first, "R101", 101, "notes/b.md")], pos(101));
  pullEntry(rig, 101, "R101", "notes/b.md");
  const second = onlyOp(rig);
  assert.ok(second.kind === "move" && second.toPath === C_MD);
  assert.deepEqual(second.base, rev("R101"));
  answer(rig, [moveCommitted(second, "R102", 102, "notes/c.md")], pos(102));
  pullEntry(rig, 102, "R102", "notes/c.md");
  const del = onlyOp(rig);
  assert.equal(del.kind, "delete");
  assert.ok(del.kind === "delete");
  assert.deepEqual(del.base, rev("R102"), "the delete names the second move's revision");
});

test("FR-026, FR-043: after a restart a delete recorded behind an acknowledged own move waits for the move's entry", () => {
  const rig = Rig.synced().ready();
  rig.vault.userRename(A_MD, B_MD);
  rig.deliverEvents();
  const move = onlyOp(rig);
  rig.vault.userDelete(B_MD);
  rig.deliverEvents();
  answer(rig, [moveCommitted(move, "R101", 101, "notes/b.md")], pos(101));
  assert.equal(rig.lastSent().kind, "pull", "a pull follows the push");
  // The device stops before the pull is answered.
  const pushes = () =>
    rig.sent
      .filter((r) => r.kind === "push")
      .flatMap((r) => (r.kind === "push" ? r.operations : []));
  const before = pushes().length;
  rig.crash();
  rig.boot();
  assert.equal(
    pushes()
      .slice(before)
      .some((op) => op.kind === "delete"),
    false,
  );
  assert.equal(rig.lastSent().kind, "pull", "the pull goes first, so the move's entry is applied");
  pullEntry(rig, 101, "R101", "notes/b.md");
  const del = onlyOp(rig);
  assert.ok(del.kind === "delete");
  assert.deepEqual(del.base, rev("R101"), "the delete names the move's revision");
});
