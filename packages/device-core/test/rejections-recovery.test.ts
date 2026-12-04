import assert from "node:assert/strict";
import test from "node:test";
import { deviceReaction, TABLE_R } from "@obsidockd/protocol";
import { ReconcileServer, served } from "./cold-start-harness.js";
import { A_MD, C1, C2, Rig, rejection, text } from "./harness.js";

/** A device in a reconcile whose manifest request is outstanding, with one queued edit frozen. */
function reconciling(): { rig: Rig; server: ReconcileServer } {
  const rig = Rig.synced().ready();
  const server = new ReconcileServer();
  server.files = [served("F1", "notes/a.md", C1, "R1")];
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  rig.input({ kind: "response", response: rejection(rig.counter(), "epoch-mismatch") });
  server.drive(rig, () => rig.lastSent().kind === "manifest");
  return { rig, server };
}

test("FR-016: during a reconcile every stop rejection stops syncing, keeps files and queue, and tells the user", () => {
  for (const row of TABLE_R.filter((r) => r.reaction.startsWith("stop"))) {
    const { rig } = reconciling();
    const queue = rig.queue();
    rig.input({
      kind: "response",
      response: rejection(rig.counter(), row.code, row.reason ?? undefined),
    });
    assert.equal(rig.state.phase.kind, "stopped", row.code);
    assert.deepEqual(rig.notices, [row.reaction], row.code);
    assert.deepEqual(rig.queue(), queue, row.code);
    assert.equal(rig.read(A_MD), C2, row.code);
  }
});

test("FR-016: during a reconcile a wait rejection pauses in place and asks again on the retry timer", () => {
  for (const row of TABLE_R.filter((r) => r.reaction === "wait-retry")) {
    const { rig } = reconciling();
    const progress = rig.snapshot().state.coldStart;
    rig.input({ kind: "response", response: rejection(rig.counter(), row.code) });
    assert.equal(rig.state.phase.kind, "cold-start", row.code);
    assert.ok(rig.timers.includes("retry"), row.code);
    assert.deepEqual(rig.snapshot().state.coldStart, progress, `${row.code}: no reconcile yet`);
    const sent = rig.sent.length;
    rig.input({ kind: "timer", purpose: "retry" });
    assert.equal(rig.sent.length, sent + 1, row.code);
    assert.equal(rig.lastSent().kind, "manifest", row.code);
  }
});

test("FR-065: during a reconcile a reconcile rejection begins again with a new ID and keeps queued content", () => {
  for (const row of TABLE_R.filter(
    (r) => r.reaction === "cold-start" || r.reaction === "cold-start-after-hold",
  )) {
    const { rig, server } = reconciling();
    const before = rig.snapshot().state.coldStart;
    rig.input({ kind: "response", response: rejection(rig.counter(), row.code) });
    const begin = rig.lastSent();
    assert.ok(begin.kind === "cold-start-begin", row.code);
    assert.notEqual(begin.coldStartId, before?.coldStartId, row.code);
    // The lineage the server issued last is named, so it is superseded rather than conflicting.
    assert.equal(begin.priorLineage?.lineage, "L2", row.code);
    assert.deepEqual(rig.snapshot().state.coldStart?.frozenOffers, before?.frozenOffers, row.code);
    server.drive(rig, () => rig.state.phase.kind === "running");
    assert.ok(
      server.files.some((f) => f.content === C2),
      `${row.code}: C2 is preserved`,
    );
  }
});

test("FR-060, FR-065: identity-conflict with unverified-value reconciles naming no lineage", () => {
  // From a running device.
  const rig = Rig.synced().ready();
  rig.input({ kind: "timer", purpose: "periodic-pull" });
  rig.input({
    kind: "response",
    response: rejection(rig.counter(), "identity-conflict", "unverified-value"),
  });
  const begin = rig.lastSent();
  assert.ok(begin.kind === "cold-start-begin");
  assert.equal(begin.priorLineage, null);
  assert.equal(begin.nonce.lineage, null);
  assert.equal(begin.epoch, null);
  assert.equal(begin.cursor, null);
  assert.equal(begin.seen, null);
  // And from inside a reconcile.
  const { rig: inside } = reconciling();
  inside.input({
    kind: "response",
    response: rejection(inside.counter(), "identity-conflict", "unverified-value"),
  });
  const again = inside.lastSent();
  assert.ok(again.kind === "cold-start-begin");
  assert.equal(again.priorLineage, null);
});

test("SP-123: identity-conflict with superseded-lineage stops and tells the user to pair again", () => {
  const rig = Rig.synced().ready();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  rig.input({
    kind: "response",
    response: rejection(rig.counter(), "identity-conflict", "superseded-lineage"),
  });
  assert.equal(rig.state.phase.kind, "stopped");
  assert.deepEqual(rig.notices, ["stop-pair-again"]);
  assert.equal(rig.queue().length, 1, "the queue is kept");
  assert.equal(rig.read(A_MD), C2);
});

test("FR-059: request-duplicate during a reconcile is ignored and the reconcile continues", () => {
  const { rig, server } = reconciling();
  rig.input({ kind: "response", response: rejection(rig.counter(), "request-duplicate") });
  assert.equal(rig.state.phase.kind, "cold-start");
  assert.equal(rig.lastSent().kind, "manifest", "the same step is asked again");
  server.drive(rig, () => rig.state.phase.kind === "running");
});

test("FR-016: Table R names a reaction for every rejection the device can receive", () => {
  for (const row of TABLE_R) {
    assert.notEqual(deviceReaction(row.code, row.reason), null, row.code);
  }
});
