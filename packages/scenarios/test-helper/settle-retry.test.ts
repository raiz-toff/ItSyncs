/**
 * `world.settle()` and a device that owes the server a retry while another device is down (SP-103).
 *
 * The kernel's settle stops as soon as only timers are left when any node is down. A device whose
 * request went unanswered, and which waits for its retry timer, was then left waiting although the
 * server was up and the retry needed no further action. The answer to A's push comes here after
 * A's reply timer (FR-145), as the answer to a push of 600 creates does, so A ignores it (FR-014)
 * and retries after the retry wait (FR-043). `settle` must go on through that retry.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { OperationResult, PushRequest, Response } from "@obsidockd/protocol";
import { BASELINE_PATH } from "#src/baseline.js";
import { contentHash, World } from "#src/world.js";

/** The reply timer and the plain retry wait (packages/device-core/src/settings.ts). */
const REPLY_TIMEOUT_MS = 30_000;
const RETRY_DELAY_MS = 30_000;
/** How long the kernel's driver takes to report a request to a crashed server as lost. */
const FAILURE_DETECT_MS = 30_000;
/** Later than the reply timer, and inside the retry wait that follows it. */
const LATE_MS = REPLY_TIMEOUT_MS + 5_000;
const C2 = "content two";
const F: string = BASELINE_PATH;

interface SentPush {
  readonly at: number;
  readonly request: PushRequest;
}

function pushesOf(world: World): SentPush[] {
  return world.run.wire.flatMap((record) =>
    record.event === "request-sent" && record.device === "A" && record.request.kind === "push"
      ? [{ at: record.at, request: record.request as PushRequest }]
      : [],
  );
}

function pushResults(response: Response): readonly OperationResult[] {
  return response.kind === "push-result" ? response.results : [];
}

/** When each committed result reached A. */
function commitsArrived(world: World): number[] {
  return world.run.wire.flatMap((record) =>
    record.event === "response-arrived" &&
    record.device === "A" &&
    pushResults(record.response).some((result) => result.outcome === "committed")
      ? [record.at]
      : [],
  );
}

/** The answer to A's `nth` push arrives after A's reply timer has expired. */
function answerLate(world: World, nth: number): void {
  world.network.fault(
    { channel: "response", to: "A", kind: "push-result", nth },
    { kind: "delay", byMs: LATE_MS },
  );
}

test("settle waits for the retry of a request that timed out while another device is down", () => {
  const world = new World({ baseline: true, devices: ["A", "B"] });
  world.deviceB.crash();
  // The first push asks for C2's upload. The second commits, and its answer is the late one.
  answerLate(world, 2);
  world.deviceA.edit(F, C2);
  world.settle();

  const [, committed, retry, ...more] = pushesOf(world);
  assert.ok(committed !== undefined, "A pushed the edit");
  assert.ok(retry !== undefined, "the settle went on until A had retried the push");
  assert.deepEqual(more, [], "one retry was enough");
  assert.deepEqual(
    retry.request.operations.map((op) => op.operationId),
    committed.request.operations.map((op) => op.operationId),
    "the retry carries the same operation ID",
  );
  assert.ok(retry.request.nonce.counter > committed.request.nonce.counter, "and a higher counter");
  assert.ok(
    retry.at - committed.at >= REPLY_TIMEOUT_MS + RETRY_DELAY_MS,
    "the retry waited for the reply timer, then the retry wait",
  );
  const [late, again, ...others] = commitsArrived(world);
  assert.ok(late !== undefined && again !== undefined, "both answers reached A");
  assert.deepEqual(others, []);
  assert.ok(
    late > committed.at + REPLY_TIMEOUT_MS && late < retry.at,
    "the first answer came after the reply timer and before the retry, so A ignored it",
  );
  assert.ok(again > retry.at, "the retry was answered");
  world.expect.queue("A").toHaveLength(0);
  world.expect.serverFile(F).toHold(C2);
  assert.equal(
    world.truth().server.revisions.filter((revision) => revision.contentHash === contentHash(C2))
      .length,
    1,
    "exactly one revision holds the edit",
  );
  assert.deepEqual(
    world.finish().violations.map((v) => `${v.invariant} ${v.message}`),
    [],
  );
});

test("settle waits for three retries of one device at most, and the next settle goes on", () => {
  const world = new World({ baseline: true, devices: ["A", "B"] });
  world.deviceB.crash();
  // The answers to the committing push and to its first three retries are all late.
  for (const nth of [2, 3, 4, 5]) answerLate(world, nth);
  world.deviceA.edit(F, C2);
  world.settle();
  assert.equal(pushesOf(world).length, 5, "the upload request, the push and three retries");
  world.expect.queue("A").toHaveLength(1);
  assert.equal(commitsArrived(world).length, 4, "every late answer reached A and was ignored");

  world.settle();
  assert.equal(pushesOf(world).length, 6, "the next settle waits for the fourth retry");
  world.expect.queue("A").toHaveLength(0);
  world.expect.serverFile(F).toHold(C2);
  assert.deepEqual(
    world.finish().violations.map((v) => `${v.invariant} ${v.message}`),
    [],
  );
});

/** A's push to a crashed server: the driver reports the lost connection, and A waits to retry. */
function pushToCrashedServer(): { world: World; sentAt: number } {
  const world = new World({ baseline: true, devices: ["A", "B"] });
  world.deviceB.crash();
  world.server.crash();
  world.deviceA.edit(F, C2);
  world.settle();
  const [push, ...more] = pushesOf(world);
  assert.ok(push !== undefined, "A tried to push the edit");
  assert.deepEqual(more, [], "and the settle waited for no retry");
  return { world, sentAt: push.at };
}

test("settle does not wait for a retry while the server is down", () => {
  const { world, sentAt } = pushToCrashedServer();
  assert.ok(
    world.run.driver.now - sentAt < FAILURE_DETECT_MS + RETRY_DELAY_MS,
    "the retry wait has not passed: the crashed server holds A up",
  );
  world.expect.queue("A").toHaveLength(1);
  assert.deepEqual(
    world.finish().violations.map((v) => `${v.invariant} ${v.message}`),
    [],
  );
});

test("settle waits for the retry of a request the server's crash left unanswered, once it is back", () => {
  const { world, sentAt } = pushToCrashedServer();
  world.server.restart();
  world.settle();
  const retry = pushesOf(world).at(1);
  assert.ok(retry !== undefined, "the settle went on until A had retried the push");
  assert.ok(retry.at - sentAt >= RETRY_DELAY_MS, "after the retry wait");
  world.expect.queue("A").toHaveLength(0);
  world.expect.serverFile(F).toHold(C2);
  assert.deepEqual(
    world.finish().violations.map((v) => `${v.invariant} ${v.message}`),
    [],
  );
});
