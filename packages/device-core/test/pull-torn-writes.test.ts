/**
 * The torn-write rule (FR-125, data-model 3.6): a `started` write that finds content matching
 * neither side at restart preserves it as a conflict copy and finishes only after that copy is
 * acknowledged.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { OperationResult, SequencedRequest } from "@obsidockd/protocol";
import { ReconcileServer } from "./cold-start-harness.js";
import {
  A_MD,
  B_MD,
  C1,
  C2,
  C9,
  entry,
  F1,
  fileId,
  hashOf,
  page,
  path,
  pos,
  pushResult,
  Rig,
  rejection,
  rev,
  serveContents,
  text,
} from "./harness.js";

/** C2's first four bytes, which a write torn after four bytes leaves at the path. */
const TORN = new TextDecoder().decode(text(C2).slice(0, 4));
const G1 = fileId("G1");
const COPY = path("notes/a (conflict).md");

/** A device whose write of C2 over C1 at notes/a.md tore, then restarted. */
function tornRig(): Rig {
  const rig = Rig.synced();
  rig.respondTransfer = serveContents(new Map([["R101", C2]]));
  rig.boot();
  rig.vault.tearNextWrite(4);
  assert.throws(
    () =>
      rig.input({
        kind: "response",
        response: page(rig.counter(), [entry({ seq: 101, content: C2 })]),
      }),
    (error: Error) => error.name === "SimulatedVaultCrash",
  );
  rig.crash();
  assert.equal(rig.read(A_MD), TORN);
  rig.boot();
  rig.deliverEvents();
  return rig;
}

function pushes(rig: Rig): Extract<SequencedRequest, { kind: "push" }>[] {
  return rig.sent.filter(
    (r): r is Extract<SequencedRequest, { kind: "push" }> => r.kind === "push",
  );
}

/** Answers outstanding pulls and returns the first push sent, if any. */
function nextPush(rig: Rig): Extract<SequencedRequest, { kind: "push" }> | undefined {
  rig.answerPulls(pos(101));
  return pushes(rig).at(-1);
}

function copyMade(operationId: OperationResult["operationId"]): OperationResult {
  return {
    operationId,
    outcome: "conflict-copy",
    copy: { file: G1, path: COPY, revision: rev("RC") },
    contentHash: hashOf(TORN),
    position: pos(102),
    file: F1,
  };
}

test("FR-125: torn bytes stay at the path, are staged and queued as a conflict copy in one commit with awaitingCopy", () => {
  const rig = tornRig();
  assert.equal(rig.read(A_MD), TORN, "never overwritten");
  const commit = rig.emitted.find(
    (e) =>
      e.kind === "device-commit" &&
      (e.transaction.putQueue ?? []).some((q) => q.kind === "conflict-copy"),
  );
  assert.ok(commit !== undefined && commit.kind === "device-commit");
  assert.deepEqual(
    (commit.transaction.putIntents ?? []).map((i) => i.awaitingCopy),
    [true],
    "the same commit sets awaitingCopy",
  );
  const [item] = rig.queue();
  assert.equal(item?.kind, "conflict-copy");
  assert.deepEqual(item?.target, { kind: "file", file: F1 });
  assert.deepEqual(item?.base, rev("R1"), "based on the binding's base");
  assert.equal(item?.contentHash, hashOf(TORN));
  assert.equal(
    new TextDecoder().decode(rig.store.readStaged(hashOf(TORN)) ?? new Uint8Array()),
    TORN,
  );
  assert.equal(rig.bindingOf(F1)?.baseHash, hashOf(C1), "the binding is unchanged");
  assert.ok(
    rig.queue().every((q) => q.kind !== "edit" && q.kind !== "create"),
    "never an edit or create",
  );
});

test("FR-125: the copy is sent, and the write does not finish while it is unacknowledged", () => {
  const rig = tornRig();
  const push = nextPush(rig);
  assert.ok(push !== undefined);
  assert.deepEqual(
    push.operations.map((op) => op.kind),
    ["conflict-copy"],
  );
  rig.input({ kind: "timer", purpose: "periodic-pull" });
  rig.answerPulls(pos(101));
  assert.equal(rig.read(A_MD), TORN);
  assert.equal(rig.snapshot().intents[0]?.awaitingCopy, true);
});

test("FR-125: once the copy is acknowledged, the write finishes from its own staged content", () => {
  const rig = tornRig();
  const push = nextPush(rig);
  const op = push?.operations[0];
  assert.ok(op !== undefined);
  rig.input({ kind: "response", response: pushResult(rig.counter(), [copyMade(op.operationId)]) });
  rig.deliverEvents();
  assert.equal(rig.read(A_MD), C2, "the intended content is written");
  assert.equal(rig.read(COPY), null, "the local file is not moved onto the copy's path");
  assert.deepEqual(rig.snapshot().intents, []);
  assert.equal(rig.bindingOf(F1)?.baseHash, hashOf(C2));
  assert.equal(rig.bindingOf(G1), undefined, "the copy arrives as its own file with a pull");
  assert.deepEqual(rig.queue(), []);
});

test("FR-125: other content at the path when the copy is acknowledged is preserved the same way", () => {
  const rig = tornRig();
  const push = nextPush(rig);
  const op = push?.operations[0];
  assert.ok(op !== undefined);
  rig.vault.userSave(A_MD, text(C9));
  rig.input({ kind: "response", response: pushResult(rig.counter(), [copyMade(op.operationId)]) });
  rig.deliverEvents();
  assert.equal(rig.read(A_MD), C9, "the user's content is never overwritten");
  assert.equal(rig.snapshot().intents[0]?.awaitingCopy, true);
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.contentHash]),
    [["conflict-copy", hashOf(C9)]],
  );
});

test("FR-125, data-model 3.6: recording a cold-start ID removes the awaitingCopy intent, and the torn content is offered", () => {
  const rig = tornRig();
  const server = new ReconcileServer();
  server.files = [{ file: F1, path: A_MD, revision: "R101", content: C2, lastSeq: 101 }];
  server.held.set(hashOf(TORN), TORN);
  rig.answerPulls(pos(101));
  rig.input({ kind: "response", response: rejection(rig.counter(), "cursor-expired") });
  assert.equal(rig.state.phase.kind, "cold-start");
  server.drive(rig, () => rig.state.phase.kind === "running");
  assert.ok(
    server.offers.some((offer) => offer.content.hash === hashOf(TORN)),
    "the torn bytes are offered during the reconcile",
  );
  assert.ok(rig.snapshot().intents.every((i) => !i.awaitingCopy));
});

/**
 * A device that recorded the write of C2 over C1 at notes/a.md and crashed before `started` was
 * committed, so the write never began; the user then saved C9 at the path.
 */
function unstartedRig(): Rig {
  const rig = Rig.synced();
  rig.respondTransfer = serveContents(new Map([["R101", C2]]));
  rig.boot();
  const stopped = rig.input(
    { kind: "response", response: page(rig.counter(), [entry({ seq: 101, content: C2 })]) },
    (e) => e.kind === "device-commit" && (e.transaction.putIntents ?? []).some((i) => i.started),
  );
  assert.ok(stopped !== null, "stopped before the commit that sets started");
  assert.equal(rig.snapshot().intents[0]?.started, false);
  rig.crash();
  rig.vault.userSave(A_MD, text(C9));
  rig.vault.takeEvents();
  rig.boot();
  rig.deliverEvents();
  return rig;
}

test("FR-125, data-model 3.6: a write not started at restart that finds other content is not torn: the content is recorded as an edit with base R1", () => {
  const rig = unstartedRig();
  assert.equal(rig.read(A_MD), C9, "the user's content is kept");
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.base, q.contentHash]),
    [["edit", rev("R1"), hashOf(C9)]],
  );
  assert.ok(
    rig.snapshot().intents.every((i) => !i.awaitingCopy),
    "nothing waits for a conflict copy",
  );
});

/** The torn device's next pull returns the entry moving F to notes/b.md with C2 unchanged. */
function movedWhileWaiting(): Rig {
  const rig = tornRig();
  const sync = rig.snapshot().state;
  const cursor = sync.cursor ?? pos(100);
  const entries = [
    ...(cursor.seq < 101n ? [entry({ seq: 101, content: C2 })] : []),
    entry({ seq: 102, kind: "move", path: B_MD, content: C2, changes: ["path"] }),
  ];
  rig.input({
    kind: "response",
    response: page(rig.counter(), entries, { start: cursor, end: pos(102), head: pos(102) }),
  });
  rig.deliverEvents();
  return rig;
}

test("FR-125, data-model 3.6, SP-341: a move entry carries the torn bytes and their awaitingCopy write to the new path", () => {
  const rig = movedWhileWaiting();
  assert.equal(rig.read(A_MD), null, "nothing stays at the old path");
  assert.equal(rig.read(B_MD), TORN, "the torn bytes are carried, never overwritten");
  const [intent] = rig.snapshot().intents;
  assert.equal(intent?.awaitingCopy, true);
  assert.equal(intent?.action, "write");
  assert.equal(intent?.path, B_MD, "the intent's path follows the file");
  const binding = rig.bindingOf(F1);
  assert.equal(binding?.path, B_MD);
  assert.equal(binding?.pending?.path, B_MD, "and so does its pending path");
  assert.equal(binding?.baseHash, hashOf(C1), "the binding's base is unchanged");
  assert.ok(
    rig.queue().every((q) => q.kind !== "edit" && q.kind !== "create"),
    "never an edit or create",
  );
});

test("FR-125, SP-341: once the copy is acknowledged, the carried write finishes at the new path", () => {
  const rig = movedWhileWaiting();
  rig.answerPulls(pos(102));
  const push = pushes(rig).at(-1);
  const op = push?.operations[0];
  assert.ok(op !== undefined && op.kind === "conflict-copy");
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [copyMade(op.operationId)], pos(102)),
  });
  rig.deliverEvents();
  assert.equal(rig.read(B_MD), C2, "the write finishes at notes/b.md");
  assert.equal(rig.read(A_MD), null, "no file remains at notes/a.md");
  assert.deepEqual(rig.snapshot().intents, []);
  assert.equal(rig.bindingOf(F1)?.path, B_MD);
  assert.equal(rig.bindingOf(F1)?.baseHash, hashOf(C2));
});

test("FR-125: a carrying move that finds its target taken leaves the torn bytes and their write where they are", () => {
  const rig = tornRig();
  const cursor = rig.snapshot().state.cursor ?? pos(100);
  const entries = [
    ...(cursor.seq < 101n ? [entry({ seq: 101, content: C2 })] : []),
    entry({ seq: 102, kind: "move", path: B_MD, content: C2, changes: ["path"] }),
  ];
  const stopped = rig.input(
    {
      kind: "response",
      response: page(rig.counter(), entries, { start: cursor, end: pos(102), head: pos(102) }),
    },
    (e) => e.kind === "vault-apply" && e.intent.action === "move",
  );
  assert.ok(stopped !== null, "stopped before the carrying move is applied");
  rig.vault.userSave(B_MD, text(C9));
  rig.run();
  assert.equal(rig.read(A_MD), TORN, "the torn bytes stay at the old path");
  assert.equal(rig.read(B_MD), C9, "the user's file is never overwritten");
  const intents = rig.snapshot().intents;
  assert.deepEqual(
    intents.map((i) => [i.action, i.path, i.awaitingCopy]),
    [["write", A_MD, true]],
  );
  assert.equal(rig.bindingOf(F1)?.pending?.path, A_MD, "the write keeps its pending values");
  assert.equal(rig.bindingOf(F1)?.needsCurrent, true);
});

const F2 = fileId("F2");

/** A device whose first write of a new server file F2 at notes/b.md tore, then restarted. */
function tornNewFileRig(): Rig {
  const rig = Rig.synced();
  rig.respondTransfer = serveContents(new Map([["R101", C2]]));
  rig.boot();
  rig.vault.tearNextWrite(4);
  assert.throws(
    () =>
      rig.input({
        kind: "response",
        response: page(rig.counter(), [newFile()]),
      }),
    (error: Error) => error.name === "SimulatedVaultCrash",
  );
  rig.crash();
  assert.equal(rig.read(B_MD), TORN);
  rig.boot();
  rig.deliverEvents();
  return rig;
}

function newFile() {
  return entry({ seq: 101, kind: "create", file: F2, path: B_MD, content: C2 });
}

function newFileCopyMade(operationId: OperationResult["operationId"]): OperationResult {
  return {
    operationId,
    outcome: "conflict-copy",
    copy: { file: G1, path: COPY, revision: rev("RC") },
    contentHash: hashOf(TORN),
    position: pos(103),
    file: F2,
  };
}

test("FR-125: a never-held file's torn first write is kept as a conflict copy and waits", () => {
  const rig = tornNewFileRig();
  assert.equal(rig.read(B_MD), TORN, "never overwritten");
  assert.deepEqual(
    rig.snapshot().intents.map((i) => [i.action, i.path, i.awaitingCopy]),
    [["write", B_MD, true]],
  );
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.contentHash]),
    [["conflict-copy", hashOf(TORN)]],
  );
  assert.equal(rig.bindingOf(F2)?.pending?.path, B_MD);
});

/** The pull after the restart: the create again if the cursor is before it, and a later edit. */
function laterEdit(rig: Rig): void {
  const cursor = rig.snapshot().state.cursor ?? pos(100);
  const entries = [
    ...(cursor.seq < 101n ? [newFile()] : []),
    entry({ seq: 102, kind: "edit", file: F2, path: B_MD, content: C9 }),
  ];
  rig.input({
    kind: "response",
    response: page(rig.counter(), entries, { start: cursor, end: pos(102), head: pos(102) }),
  });
  rig.deliverEvents();
}

test("FR-125 (seed 483): a later entry of the file leaves the waiting write its pending values, and the acknowledged copy finishes it", () => {
  const rig = tornNewFileRig();
  rig.respondTransfer = serveContents(new Map([["R102", C9]]), {
    revision: rev("R102"),
    path: B_MD,
    content: C9,
  });
  assert.equal(rig.state.awaiting?.kind, "pull", "the restarted device pulls from its cursor");
  laterEdit(rig);
  assert.equal(rig.read(B_MD), TORN, "the torn bytes stay at the path");
  assert.equal(rig.bindingOf(F2)?.pending?.path, B_MD, "the write keeps its pending values");
  assert.deepEqual(
    rig.snapshot().intents.map((i) => [i.action, i.path, i.awaitingCopy]),
    [["write", B_MD, true]],
  );
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.contentHash]),
    [["conflict-copy", hashOf(TORN)]],
    "the torn bytes are queued once, and never as a create or edit",
  );
  rig.answerPulls(pos(102));
  const op = pushes(rig).at(-1)?.operations[0];
  assert.ok(op !== undefined);
  assert.equal(op.kind, "conflict-copy");
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [newFileCopyMade(op.operationId)], pos(103)),
  });
  rig.deliverEvents();
  assert.deepEqual(
    rig.snapshot().intents.filter((i) => i.awaitingCopy),
    [],
    "no write is left waiting for a copy",
  );
  assert.equal(rig.bindingOf(G1), undefined, "the torn bytes are not adopted as the copy");
  assert.notEqual(rig.read(B_MD), TORN, "the write finished over its own torn bytes");
  assert.equal(rig.read(COPY), null, "the local file is not moved onto the copy's path");
});

test("rule 2a, unchanged: a user's file at a never-held file's path, with no torn write, is recorded and the server's file waits", () => {
  const rig = Rig.synced();
  rig.boot();
  rig.vault.userSave(B_MD, text(C9));
  rig.input({ kind: "response", response: page(rig.counter(), [newFile()]) });
  rig.deliverEvents();
  assert.equal(rig.read(B_MD), C9, "the user's file is never overwritten");
  assert.equal(rig.bindingOf(F2)?.needsCurrent, true);
  assert.equal(rig.bindingOf(F2)?.pending, null);
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.contentHash]),
    [["create", hashOf(C9)]],
  );
});

/** The pull after the restart: the create again if the cursor is before it, and the file's delete. */
function laterDelete(rig: Rig): void {
  const cursor = rig.snapshot().state.cursor ?? pos(100);
  const entries = [
    ...(cursor.seq < 101n ? [newFile()] : []),
    entry({ seq: 102, file: F2, path: B_MD, content: C2, state: "deleted" }),
  ];
  rig.input({
    kind: "response",
    response: page(rig.counter(), entries, { start: cursor, end: pos(102), head: pos(102) }),
  });
  rig.deliverEvents();
}

test("FR-125: a delete of the file leaves the waiting write in place, and the acknowledged copy ends the wait", () => {
  const rig = tornNewFileRig();
  laterDelete(rig);
  assert.equal(rig.read(B_MD), TORN, "the torn bytes stay at the path");
  assert.equal(rig.bindingOf(F2)?.pending?.path, B_MD, "the write keeps its pending values");
  assert.notEqual(rig.bindingOf(F2)?.tombstone, true, "the binding is not ended under the write");
  assert.deepEqual(
    rig.snapshot().intents.map((i) => [i.action, i.path, i.awaitingCopy]),
    [["write", B_MD, true]],
  );
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.contentHash]),
    [["conflict-copy", hashOf(TORN)]],
    "the torn bytes stay queued as a conflict copy",
  );
  rig.answerPulls(pos(102));
  const op = pushes(rig).at(-1)?.operations[0];
  assert.ok(op !== undefined);
  assert.equal(op.kind, "conflict-copy");
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [newFileCopyMade(op.operationId)], pos(103)),
  });
  rig.deliverEvents();
  assert.deepEqual(
    rig.snapshot().intents.filter((i) => i.awaitingCopy),
    [],
    "no write is left waiting for a copy",
  );
  assert.notEqual(rig.read(B_MD), TORN, "the torn bytes no longer sit at the path");
});
