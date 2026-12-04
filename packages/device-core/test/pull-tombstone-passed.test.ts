/**
 * A tombstone the cursor has already passed ends at once (data-model 3.2; seeds 215 at 254
 * actions, 833). Tombstones end at the end of a pull page; one written after the cursor passed
 * everything it waits for would stay for good and read as a bound file the server no longer has.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { OperationResult, QueueItem } from "@obsidockd/protocol";
import { A_MD, binding, E1, F1, pos, pushResult, Rig, rev, seq, serveContents } from "./harness.js";

/** A device holding F1 marked for a fetch whose current revision is a delete, with no local file. */
function fetchOfDeleted(fields: Partial<Parameters<typeof binding>[0]>) {
  const rig = Rig.synced();
  rig.store.commit({
    putBindings: [binding({ fileId: F1, path: A_MD, needsCurrent: true, ...fields })],
  });
  rig.vault.evict(A_MD);
  rig.respondTransfer = serveContents(new Map(), {
    revision: rev("R8"),
    path: A_MD,
    content: "",
    state: "deleted",
  });
  return rig.ready();
}

test("data-model 3.2: a fetch that finds the file deleted ends its binding at once when the cursor passed all it waits for", () => {
  const rig = fetchOfDeleted({});
  assert.equal(rig.bindingOf(F1), undefined, "no tombstone is left for a later page to remove");
});

test("data-model 3.2 near miss: a fetch that finds the file deleted keeps the tombstone while an applied sequence is above the cursor", () => {
  const rig = fetchOfDeleted({ appliedSeq: seq(105) });
  assert.equal(rig.bindingOf(F1)?.tombstone, true);
  pullTo(rig, 105);
  assert.equal(rig.bindingOf(F1), undefined, "the page that covers it ends it");
});

test("data-model 3.2 near miss: a tombstone also waits for the acknowledgement's sequence", () => {
  const rig = fetchOfDeleted({ lastAck: { revisionId: rev("R6").revision, seq: seq(103) } });
  assert.equal(rig.bindingOf(F1)?.tombstone, true);
  pullTo(rig, 103);
  assert.equal(rig.bindingOf(F1), undefined);
});

/**
 * As `fetchOfDeleted`, but the local file stands untouched: the device removes it, and the binding
 * ends when the removal is finished (seed 1132).
 */
function fetchOfDeletedKept(fields: Partial<Parameters<typeof binding>[0]>) {
  const rig = Rig.synced();
  rig.store.commit({
    putBindings: [binding({ fileId: F1, path: A_MD, needsCurrent: true, ...fields })],
  });
  rig.respondTransfer = serveContents(new Map(), {
    revision: rev("R8"),
    path: A_MD,
    content: "",
    state: "deleted",
  });
  rig.ready();
  assert.equal(rig.read(A_MD), null, "the journaled delete is applied");
  return rig;
}

test("data-model 3.2: the removal of a local file a fetch found deleted ends its binding at once when the cursor passed all it waits for (seed 1132)", () => {
  const rig = fetchOfDeletedKept({});
  assert.equal(rig.bindingOf(F1), undefined, "no tombstone is left for a later page to remove");
});

test("data-model 3.2 near miss: that removal keeps the tombstone while an applied sequence is above the cursor", () => {
  const rig = fetchOfDeletedKept({ appliedSeq: seq(105) });
  assert.equal(rig.bindingOf(F1)?.tombstone, true);
  pullTo(rig, 105);
  assert.equal(rig.bindingOf(F1), undefined, "the page that covers it ends it");
});

/** The device is told the journal reached `head` and pulls to it. */
function pullTo(rig: Rig, head: number): void {
  rig.input({
    kind: "hint",
    hint: { kind: "hint", vault: "vault-1", epoch: E1, head: BigInt(head) as never },
  });
  rig.answerPulls(pos(head));
}

function deleteSent(): { rig: Rig; op: QueueItem } {
  const rig = Rig.synced().ready();
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  const [op] = rig.queue();
  assert.ok(op?.kind === "delete");
  return { rig, op };
}

const acknowledged = (op: QueueItem, at: number): OperationResult => ({
  operationId: op.operationId,
  outcome: "committed",
  revision: rev("R3"),
  position: pos(at),
  file: F1,
  currentPath: A_MD,
});

test("data-model 3.2: the acknowledgement of the device's own delete ends the binding at once when the cursor already covers its sequence", () => {
  const { rig, op } = deleteSent();
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [acknowledged(op, 100)], pos(100), E1),
  });
  assert.equal(rig.bindingOf(F1), undefined);
  assert.deepEqual(rig.queue(), []);
});

test("data-model 3.2 near miss: an acknowledgement above the cursor leaves a tombstone until the page that covers it", () => {
  const { rig, op } = deleteSent();
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [acknowledged(op, 101)], pos(101), E1),
  });
  assert.equal(rig.bindingOf(F1)?.tombstone, true);
  rig.answerPulls(pos(101));
  assert.equal(rig.bindingOf(F1), undefined);
});
