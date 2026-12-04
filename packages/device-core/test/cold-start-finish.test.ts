import assert from "node:assert/strict";
import test from "node:test";
import type { DeviceTransaction } from "@obsidockd/protocol";
import { ReconcileServer, served } from "./cold-start-harness.js";
import { A_MD, B_MD, C1, C2, E1, page, pos, Rig, text } from "./harness.js";

function finishTransaction(rig: Rig): DeviceTransaction {
  // The finish step sets the flag with no request outstanding; the pull's send commit follows.
  const commits = rig.emitted.flatMap((e) =>
    e.kind === "device-commit" &&
    e.transaction.state?.firstPullPending === true &&
    e.transaction.state.outstanding === null
      ? [e.transaction]
      : [],
  );
  assert.equal(commits.length, 1, "one finish step");
  return commits[0] as DeviceTransaction;
}

test("FR-072: the finish step records epoch, lineage, snapshot cursor, seen and every binding at once", () => {
  const rig = new Rig();
  rig.vault.seedFile(A_MD, text(C1));
  const server = new ReconcileServer();
  server.files = [served("F1", "notes/a.md", C1), served("F2", "notes/b.md", C2)];
  rig.boot();
  server.drive(rig, () => rig.state.phase.kind === "running");
  const tx = finishTransaction(rig);
  assert.equal(tx.state?.epoch?.epoch, E1);
  assert.equal(tx.state?.lineage?.lineage, "L2");
  assert.deepEqual(tx.state?.cursor, server.snapshot);
  assert.deepEqual(tx.state?.seen, server.snapshot);
  assert.equal(tx.state?.coldStart, null);
  assert.deepEqual((tx.putBindings ?? []).map((b) => b.path).sort(), [A_MD, B_MD]);
});

test("FR-120, SP-148: after finishing, the first sequenced request is a pull from the snapshot", () => {
  const rig = new Rig();
  const server = new ReconcileServer();
  server.files = [served("F1", "notes/a.md", C1)];
  rig.boot();
  server.drive(rig, () => rig.state.phase.kind === "running");
  const pull = rig.lastSent();
  assert.ok(pull.kind === "pull");
  assert.deepEqual(pull.cursor, pos(120), "the pull starts at the snapshot");
  // Sequence 121, committed during the reconcile, arrives on that pull.
  rig.input({
    kind: "response",
    response: page(pull.nonce.counter, [], { start: pos(120), end: pos(121), head: pos(121) }),
  });
  assert.deepEqual(rig.snapshot().state.cursor, pos(121));
  assert.equal(rig.snapshot().state.firstPullPending, false);
});

test("FR-120, FR-043: after a restart, an operation recorded since the reconcile waits for the first pull", () => {
  const rig = new Rig();
  const server = new ReconcileServer();
  server.files = [served("F1", "notes/a.md", C1)];
  rig.boot();
  server.drive(rig, () => rig.state.phase.kind === "running");
  rig.vault.userSave(B_MD, text(C2));
  rig.deliverEvents();
  assert.equal(rig.queue()[0]?.kind, "create");
  rig.crash();
  rig.boot();
  assert.equal(rig.lastSent().kind, "pull", "the pull goes before the retry FR-043 requires");
  rig.answerPulls(pos(120));
  assert.equal(rig.lastSent().kind, "push", "the change is pushed after the pull");
});

test("C6: a crash before the finish step resumes and finishes; a crash after it still pulls first", () => {
  const rig = new Rig();
  const server = new ReconcileServer();
  server.files = [served("F1", "notes/a.md", C1)];
  rig.boot();
  rig.respondTransfer = (request) => server.transfer(request, rig);
  rig.input({ kind: "response", response: server.respond(rig.lastSent()) });
  rig.step({ kind: "response", response: server.respond(rig.lastSent()) });
  const finish = rig.run(
    (e) => e.kind === "device-commit" && e.transaction.state?.firstPullPending === true,
  );
  assert.ok(finish !== null, "stopped before the finish step");
  rig.crash();
  rig.boot();
  server.drive(rig, () => rig.state.phase.kind === "running");
  assert.equal(rig.read(A_MD), C1);
  // The resumed reconcile learnt its signed epoch from begin, sent again with the same ID.
  assert.equal(server.begins.length, 2);
  assert.equal(server.begins[1]?.coldStartId, server.begins[0]?.coldStartId);
  assert.equal(rig.snapshot().state.epoch?.epoch, server.epoch);
  // Now crash after the finish step, before the pull was answered.
  rig.crash();
  rig.boot();
  assert.equal(rig.lastSent().kind, "pull");
  assert.deepEqual(rig.lastSent().cursor, pos(120));
});

test("FR-075, FR-121: the reconcile never finishes across an epoch change, and every local file is kept", () => {
  const rig = new Rig();
  rig.vault.seedFile(A_MD, text(C2));
  const server = new ReconcileServer();
  server.files = [served("F1", "notes/b.md", C1)];
  let changed = false;
  server.override = (request) => {
    if (request.kind !== "manifest" || changed) return null;
    changed = true;
    return {
      kind: "snapshot-expired",
      version: 1,
      epoch: server.epoch,
      signedEpoch: null,
      requestCounter: request.nonce.counter,
    };
  };
  rig.boot();
  server.drive(rig, () => rig.state.phase.kind === "running");
  assert.equal(finishTransaction(rig).state?.cursor?.seq, 120n);
  assert.equal(rig.read(A_MD), C2);
  assert.equal(rig.read(B_MD), C1);
});
