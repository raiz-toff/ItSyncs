/** Decision BI (FR-021, FR-145): a push carries at most MAX_PUSH_OPERATIONS operations. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { FileId, Operation, OperationResult } from "@obsidockd/protocol";
import { MAX_PUSH_OPERATIONS } from "#src/settings.js";
import { E1, path, pos, pushResult, Rig, rev, text } from "./harness.js";

const body = (n: number): string => `content of file ${n}`;
const name = (n: number): string => `notes/f${String(n).padStart(4, "0")}.md`;

/** A ready device holding `count` new files, recorded as creates in file order. */
function rigWithCreates(count: number): Rig {
  const rig = Rig.synced().ready();
  for (let n = 0; n < count; n++) rig.vault.userSave(path(name(n)), text(body(n)));
  rig.deliverEvents();
  return rig;
}

function pushes(rig: Rig): Operation[][] {
  return rig.sent.flatMap((request) => (request.kind === "push" ? [request.operations] : []));
}

let seqCounter = 200;

/** The server's answer: every operation committed, as a new file at its path. */
function answerAll(rig: Rig, ops: readonly Operation[]): void {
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
}

test("decision BI: 450 queued creates leave in pushes of 200, 200 and 50, each right after the answer", () => {
  const rig = rigWithCreates(450);
  const first = pushes(rig);
  assert.equal(first.length, 1);
  assert.equal(first[0]?.length, MAX_PUSH_OPERATIONS);
  const acknowledged = new Map<string, number>();
  const sizes: number[] = [];
  for (let round = 0; round < 3; round++) {
    const ops = pushes(rig)[round];
    assert.ok(ops !== undefined, `push ${round + 1} was sent without a timer or a new event`);
    sizes.push(ops.length);
    for (const op of ops)
      acknowledged.set(op.operationId, (acknowledged.get(op.operationId) ?? 0) + 1);
    answerAll(rig, ops);
    // The device pulls after an answer as it always did; its answer, not a timer or an event,
    // is what lets the next push leave.
    rig.answerPulls();
    if (round < 2) {
      assert.equal(rig.lastSent().kind, "push", "the next push left with no timer or event");
      assert.equal(pushes(rig).length, round + 2);
    }
  }
  assert.deepEqual(sizes, [200, 200, 50]);
  assert.equal(acknowledged.size, 450, "every create went out");
  assert.ok(
    [...acknowledged.values()].every((count) => count === 1),
    "each went out once",
  );
  assert.equal(rig.queue().length, 0, "every create is acknowledged and cleared");
  // The pushes keep queue order: file 0000 to 0449 across the three pushes.
  const paths = pushes(rig)
    .flat()
    .map((op) => (op as Extract<Operation, { kind: "create" }>).path);
  assert.deepEqual(
    paths,
    Array.from({ length: 450 }, (_, n) => name(n)),
  );
});

test("decision BI: a retry after no answer carries the same 200 operation ids", () => {
  const rig = rigWithCreates(450);
  const firstIds = pushes(rig)[0]?.map((op) => op.operationId);
  assert.equal(firstIds?.length, MAX_PUSH_OPERATIONS);
  rig.input({ kind: "connection-lost" });
  rig.input({ kind: "app-state", state: "network-regained" });
  const all = pushes(rig);
  assert.equal(all.length, 2);
  assert.deepEqual(
    all[1]?.map((op) => op.operationId),
    firstIds,
  );
  // And after a restart the retry is the same too, though 250 more items are now queued.
  rig.crash();
  rig.boot();
  assert.deepEqual(
    pushes(rig)
      .at(-1)
      ?.map((op) => op.operationId),
    firstIds,
  );
});

test("near miss: exactly 200 creates go in one push", () => {
  const rig = rigWithCreates(200);
  assert.deepEqual(
    pushes(rig).map((ops) => ops.length),
    [200],
  );
  answerAll(rig, pushes(rig)[0] ?? []);
  assert.equal(pushes(rig).length, 1, "no second push follows");
  assert.equal(rig.queue().length, 0);
});

test("near miss: one create goes in one push", () => {
  const rig = rigWithCreates(1);
  assert.deepEqual(
    pushes(rig).map((ops) => ops.length),
    [1],
  );
});

test("near miss: a blocked item in the middle of the queue keeps the order of the rest", () => {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  for (let n = 0; n < 5; n++) rig.vault.userSave(path(name(n)), text(body(n)));
  rig.deliverEvents();
  const queue = rig.queue();
  assert.equal(queue.length, 5);
  const middle = queue[2];
  assert.ok(middle !== undefined);
  rig.store.commit({ putQueue: [{ ...middle, status: "blocked" }] });
  rig.crash();
  rig.boot();
  const ops = pushes(rig).at(-1) ?? [];
  assert.deepEqual(
    ops.map((op) => (op as Extract<Operation, { kind: "create" }>).path),
    [0, 1, 3, 4].map(name),
  );
});

/** A server that lacks every content until it is uploaded, then commits the creates. */
function serveMissingThenCommit(rig: Rig, held: Set<string>) {
  rig.respondTransfer = (request) => {
    const base = { version: 1, epoch: E1, signedEpoch: null, requestCounter: null } as const;
    if (request.kind === "upload-status") {
      held.add(request.hash);
      return { ...base, kind: "upload-status", state: "complete", receivedChunks: [] };
    }
    return null;
  };
  return (ops: readonly Operation[]): void => {
    const results: OperationResult[] = ops.map((op) => {
      const create = op as Extract<Operation, { kind: "create" }>;
      if (!held.has(create.content.hash)) {
        return {
          operationId: op.operationId,
          outcome: "content-missing",
          missingContent: [create.content.hash],
        };
      }
      seqCounter++;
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
  };
}

test("decision BI: 450 creates whose content is missing are all sent and committed once uploaded, with no timer and no event", () => {
  const rig = rigWithCreates(450);
  const answer = serveMissingThenCommit(rig, new Set());
  let answered = 0;
  while (rig.state.awaiting?.kind === "push" && answered < 20) {
    answer(rig.lastOps());
    answered++;
  }
  assert.equal(rig.state.awaiting, null, "the device is quiet");
  assert.equal(rig.queue().length, 0, "every create is acknowledged and the queue is empty");
  const committed = new Set(
    pushes(rig)
      .flat()
      .map((op) => op.operationId),
  );
  assert.equal(committed.size, 450);
});

test("near miss: a deferred create whose content is still missing is not sent again in a loop", () => {
  const rig = rigWithCreates(250);
  rig.respondTransfer = () => null; // no upload ever completes
  const answer = serveMissingThenCommit(rig, new Set());
  rig.respondTransfer = () => null;
  let answered = 0;
  while (rig.state.awaiting?.kind === "push" && answered < 20) {
    answer(rig.lastOps());
    answered++;
  }
  assert.ok(answered <= 2, `the 250 creates were each asked once, not again (${answered} pushes)`);
  assert.equal(rig.queue().length, 250, "nothing was lost");
});
