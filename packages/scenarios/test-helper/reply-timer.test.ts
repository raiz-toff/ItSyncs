/**
 * FR-145 end to end: A's push is committed, but its result reaches A with another request counter,
 * as random-run seed 16 forges one. A rightly ignores it (FR-014), and the connection stays up, so
 * only the reply timer can end the wait. After 30 s A treats the push as lost and, after the retry
 * wait, retries it with the same operation ID and a higher counter (FR-043). The server answers
 * from its record (FR-022), so the edit is committed exactly once. The real machines drive the run,
 * and every invariant is checked at the end.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { OperationResult, PushRequest, Response } from "@obsidockd/protocol";
import { BASELINE_PATH } from "#src/baseline.js";
import { contentHash, responseArrived, World } from "#src/world.js";

/** The reply timer and the plain retry wait (packages/device-core/src/settings.ts). */
const REPLY_TIMEOUT_MS = 30_000;
const RETRY_DELAY_MS = 30_000;
const C2 = "content two";
const F: string = BASELINE_PATH;

test("FR-145: a result A ignores for its forged counter ends in a retry after the reply timer, committed once", () => {
  const world = new World({ baseline: true, devices: ["A", "B"] });
  // The first push asks for C2's upload; the second, after it, commits. That result is forged.
  world.network.fault(
    { channel: "response", to: "A", kind: "push-result", nth: 2 },
    { kind: "rewrite", set: [{ path: ["requestCounter"], value: "999" }] },
  );
  world.deviceA.edit(F, C2);
  world.settleUntil(responseArrived("A", "push-result", 2));
  const pushes = (): { at: number; request: PushRequest }[] =>
    world.run.wire.flatMap((record) =>
      record.event === "request-sent" && record.device === "A" && record.request.kind === "push"
        ? [{ at: record.at, request: record.request as PushRequest }]
        : [],
    );
  const results = (): { at: number; result: OperationResult }[] =>
    world.run.wire.flatMap((record) =>
      record.event === "response-sent" && record.device === "A"
        ? pushResults(record.response).map((result) => ({ at: record.at, result }))
        : [],
    );
  assert.equal(pushes().length, 2);
  assert.equal(results().at(-1)?.result.outcome, "committed", "the forged result was a commit");
  world.advance(REPLY_TIMEOUT_MS - 1_000);
  assert.equal(pushes().length, 2, "no retry before the reply timer expires");
  world.expect.queue("A").toHaveLength(1);
  world.settle();

  const [, committed, retry, ...more] = pushes();
  assert.ok(committed !== undefined && retry !== undefined, "A retried the push");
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
  const commits = results().filter((r) => r.result.outcome === "committed");
  assert.equal(commits.length, 2, "the retry is answered with the original result");
  const [original, again] = commits.map((r) => r.result);
  assert.ok(original?.outcome === "committed" && again?.outcome === "committed");
  assert.deepEqual(again.revision, original.revision, "naming the same revision");
  const operation = committed.request.operations[0]?.operationId;
  assert.ok(operation !== undefined);
  world.expect.outcome(operation, "committed");
  world.expect.queue("A").toHaveLength(0);
  world.expect.revisionsHolding(C2).toHaveLength(1);
  world.expect.serverFile(F).toHold(C2);
  world.expect.deviceFile("B", F).toHold(C2);
  const truth = world.truth();
  assert.equal(
    truth.server.revisions.filter((revision) => revision.contentHash === contentHash(C2)).length,
    1,
    "exactly one revision holds the edit",
  );
  const violations = world.finish().violations;
  assert.deepEqual(
    violations.map((v) => `${v.invariant} ${v.message}`),
    [],
  );
});

function pushResults(response: Response): readonly OperationResult[] {
  return response.kind === "push-result" ? response.results : [];
}
