import assert from "node:assert/strict";
import test from "node:test";
import type { OperationResult, ReconcileOffer } from "@obsidockd/protocol";
import { ReconcileServer } from "./cold-start-harness.js";
import { A_MD, C1, C2, E1, E2, hashOf, Rig, rejection, text } from "./harness.js";

function heldLocal(offer: ReconcileOffer): OperationResult {
  return { operationId: offer.operationId, outcome: "held-local", reason: "deleted-on-server" };
}

/** A device that reconciled once and holds notes/a.md (C1) as a held item decided under E1. */
function heldRig(): { rig: Rig; server: ReconcileServer } {
  const rig = new Rig();
  rig.vault.seedFile(A_MD, text(C1));
  const server = new ReconcileServer();
  server.held.set(hashOf(C1), C1);
  server.decide = heldLocal;
  rig.boot();
  server.drive(rig, () => rig.state.phase.kind === "running");
  return { rig, server };
}

test("SP-133, FR-074: a held-local outcome keeps the file, records the deciding epoch and reports it", () => {
  const { rig, server } = heldRig();
  assert.equal(rig.read(A_MD), C1, "the file is kept");
  assert.deepEqual(rig.snapshot().held, [
    { path: A_MD, contentHash: hashOf(C1), fileId: null, epoch: E1 },
  ]);
  assert.equal(server.files.length, 0, "F stays deleted on the server");
  // The first request after the reconcile reports one held item.
  const pull = rig.lastSent();
  assert.equal(pull.kind, "pull");
  assert.equal(pull.report.heldCount, 1);
});

test("FR-074: a held item is never sent or deleted automatically", () => {
  const { rig } = heldRig();
  rig.answerPulls();
  rig.input({ kind: "timer", purpose: "periodic-pull" });
  rig.answerPulls();
  assert.ok(rig.sent.every((r) => r.kind !== "push"));
  assert.ok(
    rig.emitted.every(
      (e) =>
        e.kind !== "vault-apply" ||
        (e.intent.action !== "remove" && e.intent.action !== "remove-held"),
    ),
  );
  assert.equal(rig.read(A_MD), C1);
});

test("FR-066, FR-138: a held item decided under the reconcile's epoch is not offered again", () => {
  const { rig, server } = heldRig();
  const offered = server.offers.length;
  rig.input({ kind: "response", response: rejection(rig.counter(), "cursor-expired") });
  server.drive(rig, () => rig.state.phase.kind === "running");
  assert.equal(server.offers.length, offered, "no new offer");
  assert.equal(rig.snapshot().held.length, 1);
});

test("FR-138: a held item recorded under another epoch is offered again, and the new decision records its epoch", () => {
  const { rig, server } = heldRig();
  const offered = server.offers.length;
  server.epoch = E2;
  rig.input({ kind: "response", response: rejection(rig.counter(), "epoch-mismatch") });
  server.drive(rig, () => rig.state.phase.kind === "running");
  assert.ok(server.offers.length > offered, "offered under E2");
  assert.equal(rig.snapshot().held[0]?.epoch, E2);
});

test("FR-138, FR-085: a held item offered again under a new epoch that lacks the content is restored", () => {
  const { rig, server } = heldRig();
  server.epoch = E2;
  server.decide = (offer) => server.commit(offer);
  rig.input({ kind: "response", response: rejection(rig.counter(), "epoch-mismatch") });
  server.drive(rig, () => rig.state.phase.kind === "running");
  assert.deepEqual(rig.snapshot().held, [], "the held item is cleared");
  assert.ok(
    server.files.some((f) => f.content === C1),
    "the content is on the server again",
  );
});

test("SP-135, FR-074: a held file whose content changes during a reconcile is offered as a new file", () => {
  const { rig, server } = heldRig();
  rig.vault.userSave(A_MD, text(C2));
  server.decide = (offer) => server.commit(offer);
  rig.input({ kind: "response", response: rejection(rig.counter(), "cursor-expired") });
  server.drive(rig, () => rig.state.phase.kind === "running");
  const last = server.offers[server.offers.length - 1];
  assert.equal(last?.content.hash, hashOf(C2));
  assert.equal(last?.fromQueuedOperation, false);
  assert.deepEqual(rig.snapshot().held, []);
});

test("SP-135, FR-074: outside a reconcile, a changed held file is queued as a create and the item cleared", () => {
  const { rig } = heldRig();
  rig.answerPulls();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  const create = rig.queue().find((q) => q.kind === "create");
  assert.equal(create?.contentHash, hashOf(C2));
  assert.deepEqual(rig.snapshot().held, []);
});
