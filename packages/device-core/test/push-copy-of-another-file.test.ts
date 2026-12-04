/**
 * FR-030, FR-026 (seed 3699, device A): the device's own conflict copy of F is answered
 * `already-present` naming a live copy G with the same content, and G is another local file of the
 * user's here, with work of its own (an edit queued, or one acknowledged). G's local file is not the
 * copy a pull wrote, so it is no leftover: the move or delete recorded on F's local file is not
 * about G. Taken for it, G was bound at the path of F's file, F's later edits were sent as edits of
 * G, and G's own content was held by no binding. A copy only a pull wrote is decision C's (option A2,
 * `push-copy-pulled-first`).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { neverHeld } from "#src/core.js";
import {
  A_MD,
  C1,
  C2,
  C3,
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
const ARCHIVE_MD = path("archive/a.md");

/** The edit of F is stale, a pull brings G, the user edits G's own file, and F's copy is outstanding. */
function copyOutstanding(editsCopy: boolean): Rig {
  const rig = Rig.synced().ready();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  const [edit] = rig.queue();
  assert.ok(edit !== undefined);
  rig.respondTransfer = serveContents(
    new Map([
      ["R1", C1],
      ["RC", C2],
    ]),
    { revision: rev("R3"), path: A_MD, content: C3 },
  );
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      { operationId: edit.operationId, outcome: "stale", revision: rev("R3"), file: F1 },
    ]),
  });
  const copied = entry({
    seq: 101,
    kind: "conflict-copy",
    file: G1,
    revision: "RC",
    content: C2,
    path: COPY_MD,
  });
  const cursor = rig.snapshot().state.cursor ?? pos(100);
  rig.input({
    kind: "response",
    response: page(rig.counter(), [copied], { start: cursor, end: pos(101) }),
  });
  rig.answerPulls(pos(101));
  assert.equal(rig.bindingOf(G1)?.path, COPY_MD);
  if (editsCopy) {
    rig.vault.userSave(COPY_MD, text(C5));
    rig.deliverEvents();
  }
  return rig;
}

function answerCopy(rig: Rig): void {
  const op = rig.lastOps().find((o) => o.kind === "conflict-copy");
  assert.ok(op !== undefined, "the conflict copy is outstanding");
  rig.input(
    {
      kind: "response",
      response: pushResult(rig.counter(), [
        {
          operationId: op.operationId,
          outcome: "already-present",
          copy: { file: G1, path: COPY_MD, revision: rev("RC") },
          contentHash: hashOf(C2),
          currentPath: COPY_MD,
        },
      ]),
    },
    (effect) => effect.kind === "send",
  );
}

function assertCopyUntouched(rig: Rig): void {
  const g = rig.bindingOf(G1);
  assert.equal(g?.path, COPY_MD, "G stays the file the user edits");
  assert.equal(g?.leftover, undefined, "its local file is no leftover");
  assert.equal(rig.read(COPY_MD), C5);
  const [edit] = rig.queue().filter((q) => q.contentHash === hashOf(C5));
  assert.deepEqual(edit?.target, { kind: "file", file: G1 });
}

test("FR-030 (seed 3699): a move recorded on F's file never moves another local file the answer names", () => {
  const rig = copyOutstanding(true);
  rig.vault.userRename(A_MD, ARCHIVE_MD);
  rig.deliverEvents();
  answerCopy(rig);
  assertCopyUntouched(rig);
  const [move] = rig.queue().filter((q) => q.kind === "move");
  assert.ok(move?.target.kind === "members");
  assert.deepEqual(move.target.members[0]?.target, { kind: "file", file: F1 });
  assert.equal(rig.bindingOf(F1)?.path, ARCHIVE_MD);
  assert.equal(rig.read(ARCHIVE_MD), C2);
});

test("FR-030, FR-143: a delete recorded on F's file never deletes another local file the answer names", () => {
  const rig = copyOutstanding(true);
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  answerCopy(rig);
  assertCopyUntouched(rig);
  assert.deepEqual(
    rig.queue().filter((q) => q.kind === "delete"),
    [],
  );
  const f = rig.bindingOf(F1);
  assert.ok(f !== undefined && neverHeld(f), "F is fetched again");
});

test("near miss (decision C): a copy only the pull wrote takes the move", () => {
  const rig = copyOutstanding(false);
  rig.vault.userRename(A_MD, ARCHIVE_MD);
  rig.deliverEvents();
  answerCopy(rig);
  assert.equal(rig.bindingOf(G1)?.path, ARCHIVE_MD);
  assert.equal(rig.bindingOf(G1)?.leftover?.path, COPY_MD);
});

test("near miss (decision C): a copy only the pull wrote takes the delete", () => {
  const rig = copyOutstanding(false);
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  answerCopy(rig);
  assert.equal(rig.bindingOf(G1)?.leftover?.path, COPY_MD);
  const [del] = rig.queue().filter((q) => q.kind === "delete");
  assert.deepEqual(del?.target, { kind: "file", file: G1 });
});
