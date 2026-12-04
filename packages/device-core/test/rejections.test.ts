/** Rejection handling (T095: FR-014, FR-016). */
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Counter, TABLE_R } from "@obsidockd/protocol";
import {
  A_MD,
  C2,
  entry,
  F1,
  hashOf,
  page,
  pos,
  pushResult,
  Rig,
  rejection,
  rev,
  text,
} from "./harness.js";

function editRig(): Rig {
  const rig = Rig.synced().ready();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  assert.equal(rig.lastSent().kind, "push");
  return rig;
}

test("FR-016, FR-068: no rejection in Table R changes a local file or drops queued content", () => {
  for (const row of TABLE_R) {
    const rig = editRig();
    const queue = rig.queue();
    const cursor = rig.snapshot().state.cursor;
    rig.input({
      kind: "response",
      response: rejection(rig.counter(), row.code, row.reason ?? undefined),
    });
    // A reconcile keeps the edit, never to be retried, until its content is offered (FR-068).
    const reconciles = row.reaction.startsWith("cold-start");
    const expected = reconciles ? queue.map((q) => ({ ...q, status: "reconciling" })) : queue;
    assert.deepEqual(rig.queue(), expected, row.code);
    assert.equal(rig.read(A_MD), C2, row.code);
    // Row 4a: the local sync state is treated as lost, so no position of it is sent again.
    const lost = row.reaction === "cold-start-no-lineage";
    assert.deepEqual(rig.snapshot().state.cursor, lost ? null : cursor, row.code);
  }
});

test("SP-036: a response to an earlier request counter is ignored and changes nothing", () => {
  const rig = editRig();
  const late = (rig.counter() - 1n) as Counter;
  const queue = rig.queue();
  const [op] = queue;
  rig.input({
    kind: "response",
    response: pushResult(late, [
      {
        operationId: op?.operationId as never,
        outcome: "committed",
        revision: rev("R2"),
        contentHash: hashOf(C2),
        position: pos(101),
        file: F1,
        currentPath: A_MD,
      },
    ]),
  });
  assert.deepEqual(rig.queue(), queue);
  assert.deepEqual(rig.state.lastNote, { note: "ignored", reason: "unmatched-response" });
  rig.input({ kind: "response", response: page(late, [entry({ seq: 101, content: "x" })]) });
  assert.equal(rig.snapshot().state.cursor?.seq, 100n);
});

test("SP-034: a rejection of a request that is not outstanding starts no reconcile", () => {
  const rig = editRig();
  rig.input({
    kind: "response",
    response: rejection((rig.counter() - 1n) as Counter, "nonce-regressed"),
  });
  assert.equal(rig.state.phase.kind, "running");
  assert.equal(rig.queue().length, 1);
});

test("FR-014: a response is matched once; a second copy of it is ignored", () => {
  const rig = editRig();
  const counter = rig.counter();
  rig.input({ kind: "response", response: rejection(counter, "sync-unavailable", "held") });
  assert.equal(rig.state.phase.kind, "waiting");
  rig.input({ kind: "response", response: rejection(counter, "not-authorized") });
  assert.equal(rig.state.phase.kind, "waiting", "the copy no longer matches");
});

test("wait-retry: the device waits, and the retry resends the same operations", () => {
  const rig = editRig();
  const ids = rig.lastOps().map((op) => op.operationId);
  const sent = rig.sent.length;
  rig.input({ kind: "response", response: rejection(rig.counter(), "device-suspended") });
  rig.input({
    kind: "hint",
    hint: { kind: "hint", vault: "vault-1", epoch: "e" as never, head: 1n as never },
  });
  assert.equal(rig.sent.length, sent, "nothing is sent while waiting");
  rig.input({ kind: "timer", purpose: "retry" });
  assert.deepEqual(
    rig.lastOps().map((op) => op.operationId),
    ids,
  );
});

test("wait-retry: every wait arms the retry timer, so a waiting push is retried again and again", () => {
  for (const code of ["device-suspended", "sync-unavailable"] as const) {
    const rig = editRig();
    const ids = rig.lastOps().map((op) => op.operationId);
    for (let round = 0; round < 3; round++) {
      const timers = rig.timers.length;
      rig.input({ kind: "response", response: rejection(rig.counter(), code, "held") });
      assert.equal(rig.state.phase.kind, "waiting", code);
      assert.deepEqual(rig.timers.slice(timers), ["retry"], `${code}: round ${round}`);
      rig.input({ kind: "timer", purpose: "retry" });
      assert.equal(rig.lastSent().kind, "push", code);
      assert.deepEqual(
        rig.lastOps().map((op) => op.operationId),
        ids,
      );
    }
  }
});

test("FR-059: request-duplicate is ignored and the device continues under FR-043", () => {
  const rig = editRig();
  const ids = rig.lastOps().map((op) => op.operationId);
  const counter = rig.counter();
  rig.input({ kind: "response", response: rejection(counter, "request-duplicate") });
  assert.equal(rig.state.phase.kind, "running");
  const retry = rig.lastSent();
  assert.equal(retry.kind, "push");
  assert.ok(retry.nonce.counter > counter);
  assert.deepEqual(
    rig.lastOps().map((op) => op.operationId),
    ids,
  );
});

test("stop reactions tell the user and keep everything", () => {
  for (const code of [
    "version-unsupported",
    "not-authorized",
    "envelope-unsupported",
    "cold-start-violation",
  ] as const) {
    const rig = editRig();
    rig.input({ kind: "response", response: rejection(rig.counter(), code) });
    assert.equal(rig.state.phase.kind, "stopped", code);
    assert.equal(rig.notices.length, 1, code);
    assert.equal(rig.queue().length, 1, code);
  }
});

test("reconcile reactions keep the queue for the reconcile to offer", () => {
  for (const code of [
    "epoch-mismatch",
    "nonce-regressed",
    "cursor-expired",
    "cursor-regressed",
    "cursor-outside-history",
  ] as const) {
    const rig = editRig();
    rig.input({ kind: "response", response: rejection(rig.counter(), code) });
    assert.equal(rig.state.phase.kind, "cold-start", code);
    assert.equal(rig.queue().length, 1, code);
  }
  const rig = editRig();
  rig.input({
    kind: "response",
    response: rejection(rig.counter(), "identity-conflict", "unverified-value"),
  });
  assert.ok(
    rig.state.phase.kind === "cold-start" && rig.state.phase.cause === "rejected-unverified",
  );
});
