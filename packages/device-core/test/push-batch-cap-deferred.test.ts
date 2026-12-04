/**
 * Decision BI (FR-021, FR-043, FR-145): more than `MAX_PUSH_OPERATIONS` items deferred by a
 * `retry-later` answer all go out once they are due again, in pushes of at most that many, whether
 * the retry timer makes them due or a restart does.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { FileId, Operation, OperationResult } from "@obsidockd/protocol";
import { MAX_PUSH_OPERATIONS } from "#src/settings.js";
import { path, pos, pushResult, Rig, rev, text } from "./harness.js";

const COUNT = 450;
const body = (n: number): string => `deferred file ${n}`;
const name = (n: number): string => `notes/d${String(n).padStart(4, "0")}.md`;

function pushes(rig: Rig): Operation[][] {
  return rig.sent.flatMap((request) => (request.kind === "push" ? [request.operations] : []));
}

let seqCounter = 500;

function answerRetryLater(rig: Rig, ops: readonly Operation[]): void {
  const results: OperationResult[] = ops.map((op) => ({
    operationId: op.operationId,
    outcome: "retry-later",
    reason: "busy",
  }));
  rig.input({ kind: "response", response: pushResult(rig.counter(), results, pos(100)) });
  rig.answerPulls();
}

function answerCommitted(rig: Rig, ops: readonly Operation[]): void {
  const results: OperationResult[] = ops.map((op) => {
    seqCounter++;
    assert.equal(op.kind, "create");
    const create = op as Extract<Operation, { kind: "create" }>;
    return {
      operationId: op.operationId,
      outcome: "committed",
      revision: rev(`R${seqCounter}`),
      contentHash: create.content.hash,
      position: pos(seqCounter),
      file: `G${seqCounter}` as FileId,
      currentPath: create.path,
    };
  });
  rig.input({ kind: "response", response: pushResult(rig.counter(), results, pos(seqCounter)) });
  rig.answerPulls();
}

/** A ready device whose `COUNT` creates were each sent once and answered `retry-later`. */
function rigAllDeferred(): Rig {
  const rig = Rig.synced().ready();
  for (let n = 0; n < COUNT; n++) rig.vault.userSave(path(name(n)), text(body(n)));
  rig.deliverEvents();
  for (let guard = 0; rig.state.awaiting?.kind === "push" && guard < 10; guard++) {
    answerRetryLater(rig, rig.lastOps());
  }
  assert.equal(rig.state.awaiting, null, "the device is quiet before the timer");
  const queue = rig.queue();
  assert.equal(queue.length, COUNT);
  assert.ok(
    queue.every((item) => item.status === "deferred"),
    "every create is deferred by retry-later",
  );
  assert.deepEqual(
    pushes(rig).map((ops) => ops.length),
    [200, 200, 50],
    "before the timer each create went out once",
  );
  return rig;
}

/** Answers every push as committed until the device is quiet; returns the pushes it answered. */
function commitUntilQuiet(rig: Rig): Operation[][] {
  const answered: Operation[][] = [];
  for (let guard = 0; rig.state.awaiting?.kind === "push" && guard < 20; guard++) {
    const ops = rig.lastOps();
    answered.push([...ops]);
    answerCommitted(rig, ops);
  }
  return answered;
}

function assertEachOnce(after: readonly Operation[][]): void {
  const counts = new Map<string, number>();
  for (const op of after.flat()) counts.set(op.operationId, (counts.get(op.operationId) ?? 0) + 1);
  assert.equal(counts.size, COUNT, "every deferred create went out");
  assert.ok(
    [...counts.values()].every((count) => count === 1),
    "none went out twice",
  );
  assert.ok(
    after.every((ops) => ops.length <= MAX_PUSH_OPERATIONS),
    "no push carried more than the cap",
  );
}

test("decision BI: 450 creates deferred by retry-later all go out after one retry timer, in pushes of 200, 200 and 50, each once", () => {
  const rig = rigAllDeferred();
  const before = pushes(rig).length;
  const retryTimersBefore = rig.timers.filter((purpose) => purpose === "retry").length;
  assert.ok(retryTimersBefore >= 1, "the retry-later answer started a retry timer");
  rig.input({ kind: "timer", purpose: "retry" });
  const answered = commitUntilQuiet(rig);
  const after = pushes(rig).slice(before);
  assert.deepEqual(answered, after, "every push after the timer was answered");
  assert.deepEqual(
    after.map((ops) => ops.length),
    [200, 200, 50],
    "the pushes after the timer follow one another with no other timer or event",
  );
  assertEachOnce(after);
  assert.equal(
    rig.timers.filter((purpose) => purpose === "retry").length,
    retryTimersBefore,
    "no further retry timer was started",
  );
  assert.equal(rig.queue().length, 0, "every create is committed and cleared");
  assert.equal(rig.state.awaiting, null);
});

test("decision BI, FR-043: after a restart, 450 deferred creates go out through the start-mode retry in pushes of at most 200, each once", () => {
  const rig = rigAllDeferred();
  rig.crash();
  const before = pushes(rig).length;
  rig.boot();
  // The start pull may come first; answer it, then every push the start retry sends.
  rig.answerPulls();
  const answered = commitUntilQuiet(rig);
  const after = pushes(rig).slice(before);
  assert.deepEqual(answered, after, "every push after the restart was answered");
  assert.deepEqual(
    after.map((ops) => ops.length),
    [200, 200, 50],
  );
  assertEachOnce(after);
  assert.equal(rig.queue().length, 0, "every create is committed and cleared");
});
