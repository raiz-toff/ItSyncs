import assert from "node:assert/strict";
import test from "node:test";
import type { QueueItem, VaultIntent } from "@obsidockd/protocol";
import { toSafeCount } from "@obsidockd/protocol";
import { ReconcileServer } from "./cold-start-harness.js";
import {
  A_MD,
  B_MD,
  binding,
  C1,
  C2,
  C3,
  F1,
  fileId,
  hashOf,
  path,
  pos,
  pushResult,
  Rig,
  rejection,
  rev,
  syncState,
  text,
} from "./harness.js";

function editRig(): Rig {
  const rig = Rig.synced().ready();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  assert.equal(rig.lastSent().kind, "push");
  return rig;
}

test("FR-063, SP-120: a store that was never created or was lost starts a reconcile naming no lineage", () => {
  const rig = new Rig();
  rig.vault.seedFile(A_MD, text(C1));
  rig.boot();
  const { phase } = rig.state;
  assert.ok(phase.kind === "cold-start");
  assert.equal(phase.cause, "lost-state");
  const [begin] = rig.sent;
  assert.ok(begin?.kind === "cold-start-begin");
  assert.equal(begin.priorLineage, null);
  assert.equal(begin.nonce.lineage, null);
  assert.equal(begin.epoch, null);
  // The store is created again, with the cold-start ID recorded before begin was sent (FR-062).
  const sync = rig.snapshot().state;
  assert.equal(sync.coldStart?.coldStartId, begin.coldStartId);
  assert.equal(sync.storeStamp.length, 16);
  assert.equal(rig.read(A_MD), C1, "the local file is kept");
});

test("FR-063: a lost logical store or a stamp that disagrees is lost state, and files are kept", () => {
  for (const damage of ["lose", "disagree", "unstamp"] as const) {
    const rig = Rig.synced();
    if (damage === "lose") rig.store.loseLogicalStore("bindings");
    if (damage === "disagree") rig.store.disagreeStamp("queue");
    if (damage === "unstamp") rig.store.removeStamp("intents");
    rig.boot();
    const { phase } = rig.state;
    assert.ok(phase.kind === "cold-start", damage);
    assert.equal(phase.cause, "lost-state", damage);
    assert.equal(rig.lastSent().kind, "cold-start-begin", damage);
    assert.equal(rig.read(A_MD), C1, damage);
    assert.notDeepEqual(rig.snapshot().state.storeStamp, new Uint8Array(16).fill(7), damage);
  }
});

test("FR-065: a device that holds no epoch starts with cold-start begin (SP-116)", () => {
  const rig = new Rig();
  rig.seed([], syncState({ epoch: null, lineage: null, cursor: null, seen: null }));
  rig.boot();
  assert.deepEqual(
    rig.sent.map((r) => r.kind),
    ["cold-start-begin"],
  );
});

test("FR-065: every Table R reconcile rejection, base-unknown and operation-id-reused start a reconcile", () => {
  for (const code of [
    "epoch-mismatch",
    "nonce-regressed",
    "cursor-expired",
    "cursor-outside-history",
    "cursor-regressed",
  ] as const) {
    const rig = editRig();
    rig.input({ kind: "response", response: rejection(rig.counter(), code) });
    assert.equal(rig.state.phase.kind, "cold-start", code);
    assert.equal(rig.lastSent().kind, "cold-start-begin", code);
  }
  for (const outcome of ["base-unknown", "operation-id-reused"] as const) {
    const rig = editRig();
    const [op] = rig.lastOps();
    rig.input({
      kind: "response",
      response: pushResult(rig.counter(), [{ operationId: op?.operationId as never, outcome }]),
    });
    assert.equal(rig.state.phase.kind, "cold-start", outcome);
    assert.equal(rig.lastSent().kind, "cold-start-begin", outcome);
  }
});

test("FR-068, SP-137: queued content is frozen as an offer from a queued operation and never retried", () => {
  const rig = editRig();
  const [op] = rig.lastOps();
  rig.input({ kind: "response", response: rejection(rig.counter(), "epoch-mismatch") });
  const sync = rig.snapshot().state;
  assert.equal(sync.outstanding?.kind, "cold-start-begin", "the push is no longer outstanding");
  const frozen = sync.coldStart?.frozenOffers ?? [];
  assert.equal(frozen.length, 1);
  assert.equal(frozen[0]?.path, A_MD);
  assert.equal(frozen[0]?.hash, hashOf(C2));
  assert.equal(frozen[0]?.fromQueuedOperation, true);
  assert.notEqual(frozen[0]?.operationId, op?.operationId, "an offer never reuses O1's ID");
  assert.deepEqual(
    rig.queue().map((q) => q.status),
    ["reconciling"],
  );
  assert.ok(rig.store.readStaged(hashOf(C2)) !== null, "the frozen bytes stay staged");
  // Nothing the device sends from now on names O1.
  rig.input({ kind: "timer", purpose: "retry" });
  for (const request of rig.sent.slice(-1)) assert.notEqual(request.kind, "push");
});

test("FR-068, SP-139, SP-140: queued deletes and moves are discarded unsent", () => {
  const rig = Rig.synced({}, [binding({ fileId: fileId("F2"), path: B_MD })]).ready();
  rig.vault.userRename(A_MD, path("notes/c.md"));
  rig.vault.userDelete(B_MD);
  rig.deliverEvents();
  const kinds = rig.queue().map((q) => q.kind);
  assert.ok(kinds.includes("move") && kinds.includes("delete"), kinds.join());
  rig.input({ kind: "response", response: rejection(rig.counter(), "cursor-expired") });
  assert.deepEqual(rig.queue(), [], "no delete or move survives");
  assert.equal(rig.read(path("notes/c.md")), C1, "the moved file stays where the user put it");
  assert.deepEqual(rig.snapshot().state.coldStart?.frozenOffers, []);
});

test("FR-068, SP-138: a merge contributes its device version and merged content as two offers", () => {
  const rig = Rig.synced();
  // The merged content is what the file holds, so the start scan records nothing new.
  rig.vault.seedFile(A_MD, text(C3));
  const merged = hashOf(C3);
  const device = hashOf(C2);
  rig.store.stage(device, text(C2));
  rig.store.stage(merged, text(C3));
  const item: QueueItem = {
    operationId: "OPM" as never,
    position: toSafeCount(0),
    kind: "merge",
    status: "sent",
    target: { kind: "file", file: F1 },
    base: rev("R1"),
    contentHash: merged,
    contentSize: text(C3).length as never,
    deviceVersionHash: device,
    deviceVersionSize: text(C2).length as never,
    derivedFromHash: hashOf(C1),
    derivedFromPath: null,
    staleRounds: toSafeCount(0),
    movedOutOfSyncedSet: false,
    fromQueuedOperation: false,
  };
  rig.store.commit({ putQueue: [item] });
  rig.boot();
  rig.input({ kind: "response", response: rejection(rig.counter(), "nonce-regressed") });
  const frozen = rig.snapshot().state.coldStart?.frozenOffers ?? [];
  assert.deepEqual(
    frozen.map((o) => [o.path, o.hash, o.fromQueuedOperation]),
    [
      [A_MD, device, true],
      [A_MD, merged, true],
    ],
  );
});

test("FR-068, data-model 3.6: recording the cold-start ID removes waiting and awaiting-copy intents", () => {
  const rig = Rig.synced();
  const intent = (id: number, flags: Partial<VaultIntent>): VaultIntent => ({
    intentId: toSafeCount(id),
    action: "write",
    started: true,
    awaitingCopy: false,
    waiting: false,
    steps: null,
    nextStep: toSafeCount(0),
    path: A_MD,
    toPath: null,
    contentHash: hashOf(C3),
    expectedSource: hashOf(C1),
    expectedTarget: hashOf(C1),
    ...flags,
  });
  rig.store.commit({
    putIntents: [
      intent(1, { awaitingCopy: true }),
      intent(2, { action: "group-move", waiting: true, steps: [] }),
    ],
    putBindings: [
      binding({
        fileId: F1,
        path: A_MD,
        pending: {
          base: rev("R2"),
          baseHash: hashOf(C3),
          heldContentSeq: 101n as never,
          appliedSeq: 101n as never,
          path: A_MD,
          canonicalKey: A_MD as never,
        },
      }),
    ],
  });
  // A device whose epoch is gone enters the reconcile straight from start.
  rig.store.commit({ state: syncState({ epoch: null }) });
  rig.boot();
  assert.equal(rig.state.phase.kind, "cold-start");
  const after = rig.snapshot();
  assert.deepEqual(after.intents, []);
  assert.ok(after.bindings.every((b) => b.pending === null));
  assert.equal(rig.read(A_MD), C1, "the local file stays as it is");
});

test("SP-151: a late result for a pre-reconcile operation is ignored", () => {
  const rig = editRig();
  const pushCounter = rig.counter();
  const [op] = rig.lastOps();
  rig.input({ kind: "response", response: rejection(pushCounter, "epoch-mismatch") });
  const before = rig.snapshot();
  rig.input({
    kind: "response",
    response: pushResult(pushCounter, [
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
  assert.deepEqual(rig.state.lastNote, { note: "ignored", reason: "unmatched-response" });
  assert.deepEqual(rig.snapshot(), before);
});

test("FR-062, C1: a crash after the cold-start ID is recorded sends begin with the same ID", () => {
  const rig = new Rig();
  rig.boot((e) => e.kind === "send");
  const recorded = rig.snapshot().state.coldStart?.coldStartId;
  assert.ok(recorded !== undefined);
  rig.crash();
  rig.boot();
  const begin = rig.lastSent();
  assert.ok(begin.kind === "cold-start-begin");
  assert.equal(begin.coldStartId, recorded);
  assert.equal(rig.state.phase.kind === "cold-start" && rig.state.phase.cause, "resume");
});

test("FR-062, C2, SP-125: a crash before begin's answer is recorded repeats begin with the same ID", () => {
  const rig = new Rig();
  const server = new ReconcileServer();
  rig.boot();
  const begin = rig.lastSent();
  // The answer arrives, and the device crashes before recording it.
  rig.step({ kind: "response", response: server.respond(begin) });
  rig.crash();
  rig.boot();
  const again = rig.lastSent();
  assert.ok(begin.kind === "cold-start-begin" && again.kind === "cold-start-begin");
  assert.equal(again.coldStartId, begin.coldStartId);
});
