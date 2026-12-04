/**
 * A user delete queued behind an operation that ends as a conflict copy (Table O, FR-030, FR-052,
 * FR-119, FR-143). The delete, and every edit recorded before it, go to the copy file. The local
 * file that would have become the copy is gone, so the copy is bound at its own path with no local
 * file: the normal state of a file whose delete is queued. The copy's own pulled entry is then
 * skipped (FR-052), so no local file appears at the copy's path, and after the delete commits the
 * device holds nothing of the copy.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Operation, OperationResult, PresentedEntry } from "@obsidockd/protocol";
import {
  A_MD,
  C1,
  C2,
  C3,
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
  rev,
  serveContents,
  text,
} from "./harness.js";

const C5 = "content five";
const G1 = fileId("G1");
const COPY_MD = path("notes/a (conflict).md");

function answer(rig: Rig, results: OperationResult[], seen = pos(101)): void {
  rig.input({ kind: "response", response: pushResult(rig.counter(), results, seen) });
}

function lastOp(rig: Rig): Operation {
  const ops = rig.lastOps();
  assert.equal(ops.length, 1);
  return ops[0] as Operation;
}

/** Answers the outstanding pull with `entries`, starting at the cursor. */
function pullEntries(rig: Rig, entries: PresentedEntry[]): void {
  assert.equal(rig.state.awaiting?.kind, "pull", "a pull is outstanding");
  const cursor = rig.snapshot().state.cursor ?? pos(100);
  rig.input({ kind: "response", response: page(rig.counter(), entries, { start: cursor }) });
}

/** The original's revisions and the copy's, as the server holds them. */
function serve(rig: Rig): void {
  rig.respondTransfer = serveContents(
    new Map([
      ["R1", C1],
      ["R3", C9],
      ["RC", C2],
      ["RC2", C5],
    ]),
    { revision: rev("R3"), path: A_MD, content: C9 },
  );
}

/**
 * A ready device whose edit of F (C1 to C2) came back stale, whose conflict copy of C2 is
 * outstanding, and on which the user then saved C5 and deleted the file (the seed 18 sequence).
 */
function deletedBehindCopy(): { rig: Rig; op: Operation } {
  const rig = Rig.synced().ready();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  const [edit] = rig.queue();
  assert.ok(edit !== undefined);
  rig.respondTransfer = serveContents(new Map([["R1", C1]]), {
    revision: rev("R3"),
    path: A_MD,
    content: C3,
  });
  answer(rig, [{ operationId: edit.operationId, outcome: "stale", revision: rev("R3"), file: F1 }]);
  rig.answerPulls();
  const op = lastOp(rig);
  assert.equal(op.kind, "conflict-copy");
  rig.vault.userSave(A_MD, text(C5));
  rig.deliverEvents();
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["conflict-copy", "edit", "delete"],
  );
  serve(rig);
  return { rig, op };
}

function copied(op: Operation): OperationResult {
  return {
    operationId: op.operationId,
    outcome: "conflict-copy",
    copy: { file: G1, path: COPY_MD, revision: rev("RC") },
    contentHash: hashOf(C2),
    position: pos(101),
    file: F1,
  };
}

function copyEntry(): PresentedEntry {
  return entry({
    seq: 101,
    kind: "conflict-copy",
    file: G1,
    revision: "RC",
    content: C2,
    path: COPY_MD,
  });
}

function localPaths(rig: Rig): string[] {
  return rig.vault
    .list()
    .map((f) => f.path as string)
    .sort();
}

test("Table O, FR-030, FR-143: a delete queued behind a conflict copy binds the copy at its own path with no local file", () => {
  const { rig, op } = deletedBehindCopy();
  answer(rig, [copied(op)]);
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.target]),
    [
      ["edit", { kind: "file", file: G1 }],
      ["delete", { kind: "file", file: G1 }],
    ],
    "the later edit and the delete go to the copy",
  );
  const bound = rig.bindingOf(G1);
  assert.equal(bound?.path, COPY_MD, "the copy is bound where the server holds it");
  assert.deepEqual(bound?.base, rev("RC"));
  assert.equal(bound?.baseHash, hashOf(C2));
  assert.notEqual(bound?.tombstone, true);
  assert.equal(bound?.pending, null, "no local file moves");
  assert.deepEqual(rig.snapshot().intents, [], "no local move is started");
  assert.equal(rig.read(COPY_MD), null);
  assert.equal(rig.bindingOf(F1)?.needsCurrent, true, "the original is fetched at its own path");
});

test("FR-052, FR-143: the copy's pulled entry writes nothing, and after the delete commits no local file of the copy remains", () => {
  const { rig, op } = deletedBehindCopy();
  answer(rig, [copied(op)]);
  pullEntries(rig, [copyEntry()]);
  rig.answerPulls(pos(101));
  assert.equal(rig.read(COPY_MD), null, "rule 1: the copy's own revision is skipped");
  const edit = lastOp(rig);
  assert.ok(edit.kind === "edit");
  assert.equal(edit.file, G1);
  assert.equal(edit.content.hash, hashOf(C5));
  assert.deepEqual(edit.base, rev("RC"));
  answer(
    rig,
    [
      {
        operationId: edit.operationId,
        outcome: "committed",
        revision: rev("RC2"),
        contentHash: hashOf(C5),
        position: pos(102),
        file: G1,
        currentPath: COPY_MD,
      },
    ],
    pos(102),
  );
  assert.equal(rig.bindingOf(G1)?.baseHash, hashOf(C5), "the recorded content is acknowledged");
  assert.equal(rig.read(COPY_MD), null);
  rig.answerPulls(pos(102));
  const del = lastOp(rig);
  assert.ok(del.kind === "delete");
  assert.equal(del.file, G1);
  answer(
    rig,
    [
      {
        operationId: del.operationId,
        outcome: "committed",
        revision: rev("RD"),
        position: pos(103),
        file: G1,
        currentPath: COPY_MD,
      },
    ],
    pos(103),
  );
  pullEntries(rig, [
    entry({ seq: 102, file: G1, revision: "RC2", content: C5, path: COPY_MD }),
    entry({ seq: 103, file: G1, revision: "RD", content: C5, path: COPY_MD, state: "deleted" }),
  ]);
  rig.answerPulls(pos(103));
  const snapshot = rig.snapshot();
  assert.deepEqual(snapshot.queue, []);
  assert.deepEqual(snapshot.missing, []);
  const ended = rig.bindingOf(G1);
  assert.ok(ended === undefined || ended.tombstone === true, "the copy's binding has ended");
  assert.equal(rig.read(COPY_MD), null, "no stray local file of the copy");
  assert.deepEqual(localPaths(rig), [A_MD]);
  assert.equal(rig.read(A_MD), C9, "the original's current content is fetched at its own path");
});

test("FR-119, FR-045: the startup scan records no missing item for the copy whose delete is queued", () => {
  const { rig, op } = deletedBehindCopy();
  answer(rig, [copied(op)]);
  rig.crash();
  serve(rig);
  rig.boot();
  rig.answerPulls(pos(101));
  const snapshot = rig.snapshot();
  assert.ok(
    !snapshot.missing.some((m) => m.fileId === G1),
    "an absent file whose delete is queued is not missing",
  );
  assert.ok(
    !snapshot.queue.some((q) => q.kind === "create"),
    "nothing at the copy's path is recorded",
  );
  assert.deepEqual(
    snapshot.queue.map((q) => [q.kind, q.target]),
    [
      ["edit", { kind: "file", file: G1 }],
      ["delete", { kind: "file", file: G1 }],
    ],
  );
  assert.equal(rig.read(COPY_MD), null);
});

test("FR-143, FR-119: a create whose delete is queued and that ends as a conflict copy binds the copy with no missing item", () => {
  const rig = Rig.synced().ready();
  const created = path("notes/n.md");
  const copyPath = path("notes/n (conflict).md");
  rig.vault.userSave(created, text(C2));
  rig.deliverEvents();
  const [create] = rig.queue();
  assert.ok(create?.kind === "create" && create.status === "sent");
  rig.vault.userDelete(created);
  rig.deliverEvents();
  assert.equal(rig.queue()[1]?.kind, "delete");
  answer(rig, [
    {
      operationId: create.operationId,
      outcome: "conflict-copy",
      copy: { file: G1, path: copyPath, revision: rev("RC") },
      contentHash: hashOf(C2),
      position: pos(101),
      file: fileId("X1"),
    },
  ]);
  const [del] = rig.queue();
  assert.ok(del?.kind === "delete");
  assert.deepEqual(del.target, { kind: "file", file: G1 });
  assert.equal(rig.bindingOf(G1)?.path, copyPath);
  assert.deepEqual(rig.snapshot().missing, []);
  assert.deepEqual(rig.snapshot().intents, []);
  assert.equal(rig.read(copyPath), null);
  assert.equal(rig.read(created), null);
});

/** Commits the copy's queued edit and then its delete, as the earlier test does. */
function commitCopyItems(rig: Rig): void {
  const edit = lastOp(rig);
  assert.ok(edit.kind === "edit" && edit.file === G1);
  answer(
    rig,
    [
      {
        operationId: edit.operationId,
        outcome: "committed",
        revision: rev("RC2"),
        contentHash: hashOf(C5),
        position: pos(102),
        file: G1,
        currentPath: COPY_MD,
      },
    ],
    pos(102),
  );
  rig.answerPulls(pos(102));
  const del = lastOp(rig);
  assert.ok(del.kind === "delete" && del.file === G1);
  answer(
    rig,
    [
      {
        operationId: del.operationId,
        outcome: "committed",
        revision: rev("RD"),
        position: pos(103),
        file: G1,
        currentPath: COPY_MD,
      },
    ],
    pos(103),
  );
  pullEntries(rig, [
    entry({
      seq: 101,
      kind: "conflict-copy",
      file: G1,
      revision: "RC",
      content: C2,
      path: COPY_MD,
    }),
    entry({ seq: 102, file: G1, revision: "RC2", content: C5, path: COPY_MD }),
    entry({ seq: 103, file: G1, revision: "RD", content: C5, path: COPY_MD, state: "deleted" }),
  ]);
  rig.answerPulls(pos(103));
}

test("FR-030, FR-119: after a crash the original of a copy whose delete is queued is fetched, as without a crash", () => {
  const { rig, op } = deletedBehindCopy();
  answer(rig, [copied(op)]);
  // The device stops before the original's current content is fetched.
  rig.crash();
  serve(rig);
  rig.boot();
  rig.answerPulls(pos(101));
  assert.ok(
    !rig.snapshot().missing.some((m) => m.fileId === F1),
    "the device gave the original's local bytes to the copy, so the original is not missing",
  );
  commitCopyItems(rig);
  const snapshot = rig.snapshot();
  assert.deepEqual(snapshot.queue, []);
  assert.deepEqual(snapshot.missing, []);
  assert.deepEqual(localPaths(rig), [A_MD]);
  assert.equal(rig.read(A_MD), C9, "the original's current content is fetched at its own path");
});
