/** Stale resolution (T131: FR-035, FR-029, FR-030, machine-interface 5.3 action 7). */
import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  Operation,
  OperationResult,
  QueueItem,
  RevisionRef,
  TransferRequest,
} from "@obsidockd/protocol";
import { ScriptedMergePolicy, type ScriptedMergePolicyOptions } from "@obsidockd/protocol/testing";
import type { DeviceEffect } from "#src/effects.js";
import { nextActionFacts } from "#src/next-action.js";
import {
  A_MD,
  C1,
  C2,
  C3,
  C9,
  F1,
  hashOf,
  pos,
  pushResult,
  Rig,
  rev,
  serveContents,
  text,
} from "./harness.js";

const C4 = "content four, merged";
const C5 = "content five";
const C6 = "content six, merged again";

type Push = Operation;

function answer(rig: Rig, results: OperationResult[]): void {
  rig.input({ kind: "response", response: pushResult(rig.counter(), results, pos(101)) });
}

function stale(op: { operationId: QueueItem["operationId"] }, revision: string): OperationResult {
  return { operationId: op.operationId, outcome: "stale", revision: rev(revision), file: F1 };
}

function merges(options: ScriptedMergePolicyOptions["merges"]): ScriptedMergePolicy {
  return new ScriptedMergePolicy({ merges: options ?? [] });
}

function merge(base: string, device: string, server: string, out: string) {
  return {
    input: { path: A_MD, base: text(base), device: text(device), server: text(server) },
    result: { kind: "merged" as const, content: text(out) },
  };
}

/** Serves revision contents, and `current` as the file's current revision. */
function server(
  revisions: Record<string, string>,
  current: { revision: RevisionRef; content: string; state?: "live" | "deleted" },
): (request: TransferRequest) => ReturnType<ReturnType<typeof serveContents>> {
  return serveContents(new Map(Object.entries(revisions)), { path: A_MD, ...current });
}

/** A ready device whose edit of F from C1 (R1) to C2 is outstanding. */
function editRig(): { rig: Rig; op: QueueItem } {
  const rig = Rig.synced().ready();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  const [op] = rig.queue();
  assert.ok(op !== undefined && op.kind === "edit" && op.status === "sent");
  return { rig, op };
}

/** Answers `stale` and then the pull a finished push makes due, so the resolution runs. */
function staleAndResolve(rig: Rig, op: { operationId: QueueItem["operationId"] }, at: string) {
  answer(rig, [stale(op, at)]);
  rig.answerPulls();
}

function lastOp(rig: Rig): Push {
  const ops = rig.lastOps();
  assert.equal(ops.length, 1);
  return ops[0] as Push;
}

test("SP-062, FR-035: on stale the device reads its frozen version, fetches current and base, merges, validates and pushes a merge", () => {
  const { rig, op } = editRig();
  rig.mergePolicy = merges([merge(C1, C2, C3, C4)]);
  rig.respondTransfer = server({ R1: C1 }, { revision: rev("R3"), content: C3 });
  const before = rig.emitted.length;
  staleAndResolve(rig, op, "R3");
  const kinds = rig.emitted.slice(before).map((e) => e.kind);
  const read = rig.emitted
    .slice(before)
    .find((e): e is Extract<DeviceEffect, { kind: "read-staged" }> => e.kind === "read-staged");
  assert.equal(read?.hash, hashOf(C2), "the frozen device version is read with read-staged");
  assert.ok(kinds.indexOf("read-staged") < kinds.indexOf("merge"));
  assert.ok(kinds.indexOf("merge") < kinds.indexOf("validate"), "the output is validated");
  assert.ok(kinds.lastIndexOf("stage-content") < kinds.lastIndexOf("send"));
  const pushed = lastOp(rig);
  assert.ok(pushed.kind === "merge");
  assert.equal(pushed.file, F1);
  assert.deepEqual(pushed.base, rev("R3"), "the merge is based on the revision stale named");
  assert.deepEqual(pushed.deviceVersion, { hash: hashOf(C2), size: text(C2).length });
  assert.deepEqual(pushed.merged, { hash: hashOf(C4), size: text(C4).length });
  assert.notEqual(pushed.operationId, op.operationId, "a merge is a new operation");
  const [item] = rig.queue();
  assert.equal(item?.position, op.position, "the merge takes the edit's position (FR-026)");
  assert.equal(item?.staleRounds, 1);
  assert.equal(rig.queue().length, 1, "the edit is replaced in the same commit");
  assert.equal(rig.read(A_MD), C2, "the local file keeps the device version");
  assert.ok(rig.store.readStaged(hashOf(C4)) !== null, "the merged content is staged");
  assert.ok(rig.store.readStaged(hashOf(C2)) !== null, "the device version stays staged");
  // Both transfers are downloads: the current revision and the base revision R1.
  const sources = rig.transfers.map((t) => (t.kind === "download" ? t.source : null));
  assert.ok(sources.some((s) => s !== null && "current" in s));
  assert.ok(sources.some((s) => s !== null && "revision" in s && s.revision.revision === "R1"));
});

test("next action 7: a resolving edit is resolved only when no earlier action applies", () => {
  const { rig, op } = editRig();
  answer(rig, [stale(op, "R3")]);
  // The pull a finished push makes due goes first.
  assert.equal(rig.lastSent().kind, "pull");
  assert.equal(rig.queue()[0]?.status, "resolving");
  const facts = nextActionFacts(rig.state);
  assert.equal(facts["resolve-stale"], true);
  assert.equal(facts.awaitingResponse, true);
});

test("SP-066, FR-035: a merge that returns conflict becomes a conflict copy holding the device's version", () => {
  const { rig, op } = editRig();
  rig.respondTransfer = server({ R1: C1 }, { revision: rev("R3"), content: C3 });
  staleAndResolve(rig, op, "R3");
  const pushed = lastOp(rig);
  assert.ok(pushed.kind === "conflict-copy");
  assert.equal(pushed.file, F1);
  assert.deepEqual(pushed.content, { hash: hashOf(C2), size: text(C2).length });
  assert.deepEqual(pushed.base, rev("R3"));
  assert.equal(rig.queue()[0]?.position, op.position);
});

test("SP-067, FR-035: merge output the device's validator rejects is never pushed; a conflict copy is", () => {
  const { rig, op } = editRig();
  rig.mergePolicy = new ScriptedMergePolicy({
    merges: [merge(C1, C2, C3, C4)],
    validations: [{ path: A_MD, content: text(C4), result: { kind: "rejected", reason: "bad" } }],
  });
  rig.respondTransfer = server({ R1: C1 }, { revision: rev("R3"), content: C3 });
  staleAndResolve(rig, op, "R3");
  assert.ok(!rig.emitted.some((e) => e.kind === "stage-content" && e.hash === hashOf(C4)));
  const pushed = lastOp(rig);
  assert.ok(pushed.kind === "conflict-copy");
  assert.equal(pushed.content.hash, hashOf(C2));
});

test("SP-069, FR-035, FR-053: base content the server no longer holds makes a conflict copy after 3 attempts", () => {
  const { rig, op } = editRig();
  rig.mergePolicy = merges([merge(C1, C2, C3, C4)]);
  rig.respondTransfer = server({}, { revision: rev("R3"), content: C3 });
  staleAndResolve(rig, op, "R3");
  const baseReads = rig.transfers.filter(
    (t) => t.kind === "download" && "revision" in t.source && t.source.revision.revision === "R1",
  );
  assert.equal(baseReads.length, 3);
  assert.ok(!rig.emitted.some((e) => e.kind === "merge"));
  const pushed = lastOp(rig);
  assert.ok(pushed.kind === "conflict-copy");
  assert.equal(pushed.content.hash, hashOf(C2));
});

test("FR-053: base bytes that do not match the hash the server states are never merged", () => {
  const { rig, op } = editRig();
  rig.mergePolicy = merges([merge(C1, C2, C3, C4)]);
  const honest = server({ R1: C1 }, { revision: rev("R3"), content: C3 });
  rig.respondTransfer = (request) => {
    const response = honest(request);
    if (request.kind === "download" && "revision" in request.source && response !== null) {
      return { ...response, hash: hashOf("something else") } as never;
    }
    return response;
  };
  staleAndResolve(rig, op, "R3");
  assert.ok(!rig.emitted.some((e) => e.kind === "merge"));
  assert.equal(lastOp(rig).kind, "conflict-copy");
});

test("SP-064, FR-035: when the current revision is a delete, the device pushes its version as an edit", () => {
  const { rig, op } = editRig();
  rig.respondTransfer = server({ R1: C1 }, { revision: rev("RX"), content: "", state: "deleted" });
  staleAndResolve(rig, op, "RX");
  assert.ok(!rig.emitted.some((e) => e.kind === "merge"));
  const pushed = lastOp(rig);
  assert.ok(pushed.kind === "edit");
  assert.equal(pushed.file, F1);
  assert.deepEqual(pushed.base, rev("R1"), "C2 derives from R1, never from the delete revision");
  assert.deepEqual(pushed.content, { hash: hashOf(C2), size: text(C2).length });
  assert.notEqual(pushed.operationId, op.operationId);
});

test("SP-064, SP-284, INV-11: after a stale merge names a delete, the revival edit is based on the version's own base", () => {
  const { rig, op } = editRig();
  rig.mergePolicy = merges([merge(C1, C2, C3, C4)]);
  rig.respondTransfer = server({ R1: C1 }, { revision: rev("R2"), content: C3 });
  staleAndResolve(rig, op, "R2");
  const first = lastOp(rig);
  assert.ok(first.kind === "merge");
  assert.deepEqual(rig.queue()[0]?.versionBase, rev("R1"), "the merge carries its version's base");
  // B deleted F as R3 before the merge arrived. The merge's own base, R2, holds C3, not C2's base.
  rig.respondTransfer = server(
    { R1: C1, R2: C3 },
    { revision: rev("R3"), content: "", state: "deleted" },
  );
  staleAndResolve(rig, first, "R3");
  const pushed = lastOp(rig);
  assert.ok(pushed.kind === "edit");
  assert.deepEqual(pushed.base, rev("R1"));
  assert.deepEqual(pushed.content, { hash: hashOf(C2), size: text(C2).length });
});

test("SP-063, SP-065, FR-035: a stale merge starts another round; at 3 consecutive stale rounds a conflict copy is pushed", () => {
  const { rig, op } = editRig();
  rig.mergePolicy = merges([merge(C1, C2, C3, C4), merge(C1, C2, C5, C6)]);
  rig.respondTransfer = server({ R1: C1 }, { revision: rev("R3"), content: C3 });
  staleAndResolve(rig, op, "R3");
  const first = lastOp(rig);
  assert.ok(first.kind === "merge");
  // Round 2: B committed R4 first. The next round merges the device's own version C2 again, from
  // its base R1, against R4: the uncommitted merged content C4 is never an input.
  rig.respondTransfer = server({ R1: C1 }, { revision: rev("R4"), content: C5 });
  const staged = rig.emitted.length;
  staleAndResolve(rig, first, "R4");
  const read = rig.emitted
    .slice(staged)
    .find((e): e is Extract<DeviceEffect, { kind: "read-staged" }> => e.kind === "read-staged");
  assert.equal(read?.hash, hashOf(C2), "round 2 reads the device version, not C4");
  const second = lastOp(rig);
  assert.ok(second.kind === "merge");
  assert.deepEqual(second.base, rev("R4"));
  assert.equal(second.deviceVersion.hash, hashOf(C2), "the device version stays the device's own");
  assert.equal(second.merged.hash, hashOf(C6));
  assert.equal(rig.queue()[0]?.staleRounds, 2);
  assert.equal(rig.store.readStaged(hashOf(C4)), null, "the previous merged content is dropped");
  // Round 3: stale again. The device pushes a conflict copy of its version instead.
  rig.respondTransfer = server({ R1: C1 }, { revision: rev("R5"), content: C9 });
  const merges3 = rig.emitted.filter((e) => e.kind === "merge").length;
  staleAndResolve(rig, second, "R5");
  assert.equal(rig.emitted.filter((e) => e.kind === "merge").length, merges3, "no third merge");
  const third = lastOp(rig);
  assert.ok(third.kind === "conflict-copy");
  assert.equal(third.content.hash, hashOf(C2));
  assert.deepEqual(third.base, rev("R5"));
  assert.equal(rig.queue()[0]?.staleRounds, 3);
  assert.equal(rig.queue()[0]?.position, op.position);
});

test("SP-068, FR-035: merge-rejected replaces the merge with a conflict copy of the device version", () => {
  const { rig, op } = editRig();
  rig.mergePolicy = merges([merge(C1, C2, C3, C4)]);
  rig.respondTransfer = server({ R1: C1 }, { revision: rev("R3"), content: C3 });
  staleAndResolve(rig, op, "R3");
  const pushed = lastOp(rig);
  assert.ok(pushed.kind === "merge");
  answer(rig, [{ operationId: pushed.operationId, outcome: "merge-rejected", reason: "invalid" }]);
  rig.answerPulls();
  const copy = lastOp(rig);
  assert.ok(copy.kind === "conflict-copy");
  assert.deepEqual(copy.content, { hash: hashOf(C2), size: text(C2).length });
  assert.deepEqual(copy.base, rev("R3"));
  assert.equal(rig.store.readStaged(hashOf(C4)), null, "the rejected merged content is dropped");
  assert.equal(rig.queue().length, 1);
});

test("an unreachable server decides nothing: the edit stays resolving until the retry timer", () => {
  const { rig, op } = editRig();
  rig.mergePolicy = merges([merge(C1, C2, C3, C4)]);
  rig.respondTransfer = () => null;
  staleAndResolve(rig, op, "R3");
  assert.equal(rig.queue()[0]?.status, "resolving");
  assert.equal(rig.queue()[0]?.operationId, op.operationId);
  assert.ok(rig.timers.includes("retry"));
  const transfers = rig.transfers.length;
  rig.input({ kind: "hint", hint: { kind: "hint", vault: "v", epoch: "x", head: 1n } as never });
  rig.answerPulls();
  assert.equal(rig.transfers.length, transfers, "not retried before the retry timer");
  rig.respondTransfer = server({ R1: C1 }, { revision: rev("R3"), content: C3 });
  rig.input({ kind: "timer", purpose: "retry" });
  rig.answerPulls();
  assert.equal(lastOp(rig).kind, "merge");
});

test("M5, M6: a crash during resolution loses only volatile work; the restart resolves again", () => {
  const { rig, op } = editRig();
  rig.mergePolicy = merges([merge(C1, C2, C3, C4)]);
  rig.respondTransfer = server({ R1: C1 }, { revision: rev("R3"), content: C3 });
  answer(rig, [stale(op, "R3")]);
  const pull = rig.lastSent();
  assert.equal(pull.kind, "pull");
  rig.step({
    kind: "response",
    response: {
      kind: "pull-page",
      version: 1,
      epoch: pull.epoch?.epoch as never,
      signedEpoch: pull.epoch,
      requestCounter: pull.nonce.counter,
      start: pos(100),
      end: pos(100),
      entries: [],
      more: false,
      remainingBeforePage: 0,
      head: pos(101),
      floor: 0n as never,
      continuation: null,
    },
  });
  // Stop just before the merge is staged, then crash.
  rig.run((e) => e.kind === "stage-content");
  rig.crash();
  assert.equal(rig.queue()[0]?.status, "resolving", "nothing durable changed");
  rig.boot();
  rig.answerPulls();
  const pushed = lastOp(rig);
  assert.ok(pushed.kind === "merge");
  assert.equal(pushed.merged.hash, hashOf(C4));
});

test("SP-049: a reverted local edit that comes back stale is resolved and leaves nothing queued", () => {
  const { rig, op } = editRig();
  // The user reverts the file to C1 while the edit is outstanding: a second edit is recorded.
  rig.vault.userSave(A_MD, text(C1));
  rig.deliverEvents();
  assert.equal(rig.queue().length, 2);
  rig.mergePolicy = merges([merge(C1, C2, C3, C4), merge(C2, C1, C4, C3)]);
  rig.respondTransfer = server({ R1: C1 }, { revision: rev("R3"), content: C3 });
  staleAndResolve(rig, op, "R3");
  const first = lastOp(rig);
  assert.ok(first.kind === "merge");
  answer(rig, [
    {
      operationId: first.operationId,
      outcome: "merged",
      revision: rev("RM"),
      deviceVersionRevision: rev("RD"),
      contentHash: hashOf(C4),
      position: pos(101),
      file: F1,
      currentPath: A_MD,
    },
  ]);
  rig.answerPulls(pos(101));
  // The revert goes on from the device-version revision, which holds C2 (FR-029).
  const revert = lastOp(rig);
  assert.ok(revert.kind === "edit");
  assert.deepEqual(revert.base, rev("RD"));
  rig.respondTransfer = server({ RD: C2 }, { revision: rev("RM"), content: C4 });
  staleAndResolve(rig, revert, "RM");
  const second = lastOp(rig);
  assert.ok(second.kind === "merge");
  assert.deepEqual(second.base, rev("RM"));
  assert.equal(second.deviceVersion.hash, hashOf(C1));
  assert.equal(second.merged.hash, hashOf(C3));
  answer(rig, [
    {
      operationId: second.operationId,
      outcome: "merged",
      revision: rev("RM2"),
      deviceVersionRevision: rev("RD2"),
      contentHash: hashOf(C3),
      position: pos(102),
      file: F1,
      currentPath: A_MD,
    },
  ]);
  rig.respondTransfer = server({}, { revision: rev("RM2"), content: C3 });
  rig.answerPulls(pos(102));
  assert.deepEqual(rig.queue(), []);
  assert.equal(rig.read(A_MD), C3, "the merged content is written once the file is unchanged");
  assert.deepEqual(rig.bindingOf(F1)?.base, rev("RM2"));
});
