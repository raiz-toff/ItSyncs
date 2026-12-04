/**
 * FR-125, FR-030, decision AA (seed 84 at 183 actions, device C). A never-held file's first write
 * tore and waits for the conflict copy of the torn bytes. While the device is down the user moves
 * those bytes away, and a pulled move then takes the file to a path where another file of the user
 * stands. The torn copy's acknowledgement must not bind the copy at that path as a file the device
 * holds: the bytes there were never the copy's, and recording would send them as its edit.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { OperationResult, SequencedRequest } from "@obsidockd/protocol";
import {
  B_MD,
  C2,
  C9,
  entry,
  fileId,
  hashOf,
  page,
  path,
  pos,
  pushResult,
  Rig,
  rev,
  serveContents,
  text,
} from "./harness.js";

/** C2's first four bytes, which a write torn after four bytes leaves at the path. */
const TORN = new TextDecoder().decode(text(C2).slice(0, 4));
const F2 = fileId("F2");
const G1 = fileId("G1");
const DAILY_A = path("daily/a.md");
const DAILY_B = path("daily/b.md");
const COPY = path("daily/a (conflict).md");

function newFile() {
  return entry({ seq: 101, kind: "create", file: F2, path: B_MD, content: C2 });
}

/** A device whose first write of a new server file F2 at notes/b.md tore, then restarted. */
function tornNewFileRig(): Rig {
  const rig = Rig.synced();
  rig.respondTransfer = serveContents(new Map([["R101", C2]]));
  rig.boot();
  rig.vault.tearNextWrite(4);
  assert.throws(
    () => rig.input({ kind: "response", response: page(rig.counter(), [newFile()]) }),
    (error: Error) => error.name === "SimulatedVaultCrash",
  );
  rig.crash();
  assert.equal(rig.read(B_MD), TORN);
  rig.boot();
  rig.deliverEvents();
  return rig;
}

const G2 = fileId("G2");
const F3 = fileId("F3");
const COPY_2 = path("daily/a (conflict 2).md");

/** Every operation of the newest push is answered `retry-later`, so a pull comes before them. */
function retryLater(rig: Rig): void {
  rig.input({
    kind: "response",
    response: pushResult(
      rig.counter(),
      rig.lastOps().map((o) => ({ operationId: o.operationId, outcome: "retry-later" as const })),
      rig.snapshot().state.seen ?? pos(101),
    ),
  });
}

/** The pull after the restart: F2's create again, and the entry `later` that follows it. */
function pulled(rig: Rig, later: ReturnType<typeof entry>): void {
  assert.equal(rig.state.awaiting?.kind, "pull");
  const cursor = rig.snapshot().state.cursor ?? pos(100);
  rig.input({
    kind: "response",
    response: page(rig.counter(), [newFile(), later], {
      start: cursor,
      end: pos(102),
      head: pos(102),
    }),
  });
  rig.deliverEvents();
}

function movedTo(to: typeof B_MD) {
  return entry({ seq: 102, kind: "move", file: F2, path: to, content: C2, changes: ["path"] });
}

function copyMade(operationId: OperationResult["operationId"]): OperationResult {
  return {
    operationId,
    outcome: "conflict-copy",
    copy: { file: G1, path: COPY, revision: rev("RC") },
    contentHash: hashOf(TORN),
    position: pos(103),
    file: F2,
  };
}

type Sent = Extract<SequencedRequest, { kind: "push" }>["operations"][number];

/**
 * Sends the whole queue again after the retry delay and answers it: the torn copy is acknowledged
 * as the copy file G1 at its own path, and every other operation as `others` says.
 */
function acknowledgeCopy(rig: Rig, others: (op: Sent) => OperationResult): void {
  rig.answerPulls(pos(102));
  if (rig.state.awaiting?.kind === "push") retryLater(rig);
  rig.answerPulls(pos(102));
  rig.input({ kind: "timer", purpose: "retry" });
  rig.answerPulls(pos(102));
  const ops = rig.lastOps();
  assert.ok(
    ops.some((o) => o.kind === "conflict-copy"),
    "the torn bytes are sent as a conflict copy",
  );
  rig.input({
    kind: "response",
    response: pushResult(
      rig.counter(),
      ops.map((o) => (o.kind === "conflict-copy" ? copyMade(o.operationId) : others(o))),
      pos(105),
    ),
  });
  rig.deliverEvents();
  rig.answerPulls(pos(105));
  rig.deliverEvents();
}

/** The create at daily/a.md collides with F2 there and becomes the copy G2; daily/b.md is F3. */
function createsAnswered(op: Sent): OperationResult {
  if (op.kind === "create" && op.path === DAILY_A) {
    return {
      operationId: op.operationId,
      outcome: "conflict-copy",
      copy: { file: G2, path: COPY_2, revision: rev("RD") },
      contentHash: hashOf(C9),
      position: pos(104),
      file: F2,
    };
  }
  return {
    operationId: op.operationId,
    outcome: "committed",
    revision: rev("RE"),
    contentHash: hashOf(TORN),
    position: pos(105),
    file: F3,
    currentPath: DAILY_B,
  };
}

/** The queued changes that name the copy file G1. */
function changesOfCopy(rig: Rig): unknown[] {
  return rig
    .queue()
    .filter((q) => q.target.kind === "file" && q.target.file === G1)
    .map((q) => [q.kind, q.contentHash]);
}

test("FR-125, decision AA (seed 84): a torn copy whose bytes the user moved away while the device was down is never bound, as held, at the path a pulled move gave the file, where another file stands", () => {
  const rig = tornNewFileRig();
  // The user moves the torn bytes away and puts another file where the server will move F2. The
  // device crashes before it takes either event in.
  rig.vault.userRename(B_MD, DAILY_B);
  rig.vault.userSave(DAILY_A, text(C9));
  rig.crash();
  rig.boot();
  rig.deliverEvents();
  retryLater(rig);
  pulled(rig, movedTo(DAILY_A));
  assert.equal(rig.read(DAILY_A), C9, "the user's other file is untouched");
  acknowledgeCopy(rig, createsAnswered);
  assert.equal(rig.read(DAILY_B), TORN, "the moved bytes stay where the user put them");
  const copy = rig.bindingOf(G1);
  assert.ok(
    copy === undefined || copy.path !== DAILY_A,
    "the copy is not bound at the path of the user's other file",
  );
  assert.deepEqual(
    rig.snapshot().intents.filter((i) => i.awaitingCopy),
    [],
    "no write is left waiting for a copy",
  );
  assert.deepEqual(changesOfCopy(rig), [], "the other file's bytes are no change of the copy");
  assert.ok(
    [DAILY_A, COPY_2].some((at) => rig.read(at) === C9),
    "the user's other file keeps its bytes, at its path or as its own copy",
  );
  assert.notEqual(rig.read(COPY), C9, "the other file is never moved onto the torn copy's path");
});

test("near miss, unchanged: the copy acknowledged before any later entry of the file finds the bytes gone, so the file is missing at its own path and the copy is not bound", () => {
  const rig = tornNewFileRig();
  rig.vault.userRename(B_MD, DAILY_B);
  rig.vault.userSave(DAILY_A, text(C9));
  rig.crash();
  rig.boot();
  rig.deliverEvents();
  const op = rig.lastOps().find((o) => o.kind === "conflict-copy");
  assert.ok(op !== undefined, "the torn bytes are sent as a conflict copy");
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [copyMade(op.operationId)], pos(103)),
  });
  rig.deliverEvents();
  assert.deepEqual(
    rig.snapshot().intents.filter((i) => i.awaitingCopy),
    [],
    "no write is left waiting for a copy",
  );
  assert.equal(rig.bindingOf(G1), undefined, "the copy arrives as its own file with a pull");
  assert.equal(rig.bindingOf(F2)?.path, B_MD);
  assert.equal(rig.bindingOf(F2)?.needsCurrent, true);
  assert.deepEqual(
    rig.snapshot().missing.map((m) => [m.fileId, m.path]),
    [[F2, B_MD]],
  );
  assert.equal(rig.read(DAILY_B), TORN, "the moved bytes stay where the user put them");
  assert.equal(rig.read(DAILY_A), C9, "the user's other file is untouched");
});

test("near miss, unchanged (FR-125): with the torn bytes still at the path, a pulled move of the file leaves the waiting write, its pending values and the bytes in place", () => {
  const rig = tornNewFileRig();
  rig.vault.userSave(DAILY_A, text(C9));
  rig.deliverEvents();
  if (rig.state.awaiting?.kind === "push") retryLater(rig);
  pulled(rig, movedTo(DAILY_A));
  assert.equal(rig.read(B_MD), TORN, "the torn bytes stay at the path");
  assert.equal(rig.read(DAILY_A), C9, "the user's other file is untouched");
  assert.equal(rig.bindingOf(F2)?.path, B_MD);
  assert.equal(rig.bindingOf(F2)?.pending?.path, B_MD, "the write keeps its pending values");
  assert.deepEqual(
    rig.snapshot().intents.map((i) => [i.action, i.path, i.awaitingCopy]),
    [["write", B_MD, true]],
  );
  assert.deepEqual(
    rig
      .queue()
      .filter((q) => q.kind === "conflict-copy")
      .map((q) => q.contentHash),
    [hashOf(TORN)],
    "the torn bytes stay queued as a conflict copy",
  );
});

test("near miss, unchanged (FR-125, seed 483): the torn copy acknowledged while its write still waits finishes the write, and the bytes are not adopted as the copy", () => {
  const rig = tornNewFileRig();
  rig.respondTransfer = serveContents(new Map([["R102", C9]]), {
    revision: rev("R102"),
    path: B_MD,
    content: C9,
  });
  if (rig.state.awaiting?.kind === "push") retryLater(rig);
  pulled(rig, entry({ seq: 102, kind: "edit", file: F2, path: B_MD, content: C9 }));
  rig.answerPulls(pos(102));
  if (rig.state.awaiting?.kind !== "push") rig.input({ kind: "timer", purpose: "retry" });
  const op = rig.lastOps().find((o) => o.kind === "conflict-copy");
  assert.ok(op !== undefined, "the torn bytes are sent as a conflict copy");
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [copyMade(op.operationId)], pos(103)),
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
