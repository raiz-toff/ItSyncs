/**
 * A queued create whose local file vanished while the device was down, with a queued move behind
 * it, answered `conflict-copy` (FR-030 with owner decision C, FR-119 with owner decision F; seed
 * 140, mixed, full length, device C).
 *
 * The user saves a new file N and renames it to M; the create and the move are queued. While the
 * device is down the file leaves M with no event the device gets. The startup scan finds the
 * create's file absent; the create is still sent. Its answer is a conflict copy, and the queued
 * move follows the copy (decision C), so the copy is bound at the user's path M. No local file is
 * there, so the copy is missing at M (FR-119), as a create answered `committed` is, and as a copy
 * with no move behind it is at its server path.
 *
 * Before the fix the copy was bound at M as held with no missing item. The server then placed
 * another file X at M, the device wrote it there, and the next scan recorded X's bytes as an edit
 * of the copy: another file's content was sent to the user's file.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  C2,
  C3,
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

const G1 = fileId("G1");
const F9 = fileId("F9");
const X1 = fileId("X1");
const N_MD = path("notes/n.md");
const M_MD = path("notes/m.md");
const COPY_MD = path("notes/n-RC.md");

/** A device that queued a create of N and its rename to M, then went down. */
function createThenMove(): Rig {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userSave(N_MD, text(C2));
  rig.deliverEvents();
  rig.vault.userRename(N_MD, M_MD);
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["create", "move"],
  );
  rig.crash();
  return rig;
}

/** The file leaves M while the device is down, and the event never reaches the device. */
function vanishWhileDown(rig: Rig): void {
  rig.vault.userDelete(M_MD);
  rig.vault.settle();
  rig.vault.takeEvents();
}

/** The create is answered `conflict-copy`: the content is kept as copy G1 at the copy's path. */
function answerCopy(rig: Rig): void {
  const create = rig.lastOps().find((op) => op.kind === "create");
  assert.ok(create !== undefined, "the create is sent");
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      {
        operationId: create.operationId,
        outcome: "conflict-copy",
        copy: { file: G1, path: COPY_MD, revision: rev("RC") },
        contentHash: hashOf(C2),
        position: pos(101),
        file: F9,
      },
    ]),
  });
}

test("FR-119, FR-030, decision C: a vanished create's copy that a queued move follows is bound at the user's path, missing", () => {
  const rig = createThenMove();
  vanishWhileDown(rig);
  rig.boot();
  rig.answerPulls();
  answerCopy(rig);
  assert.equal(rig.bindingOf(G1)?.path, M_MD, "the copy is bound at the user's path");
  assert.equal(rig.read(M_MD), null, "no local file is there");
  assert.deepEqual(rig.snapshot().missing, [{ fileId: G1, path: M_MD, holdId: null }]);
  assert.ok(
    rig.queue().some((q) => q.kind === "move"),
    "the user's move is still queued, now for the copy",
  );
});

test("near miss: with the file still at the user's path the copy is bound there as held, with no missing item", () => {
  const rig = createThenMove();
  rig.boot();
  rig.answerPulls();
  answerCopy(rig);
  assert.equal(rig.bindingOf(G1)?.path, M_MD);
  assert.equal(rig.read(M_MD), C2, "the user's file stays");
  assert.deepEqual(rig.snapshot().missing, []);
});

test("FR-119, FR-130: a pulled file the device then writes at that path is never recorded as the copy's edit", () => {
  const rig = createThenMove();
  vanishWhileDown(rig);
  rig.respondTransfer = serveContents(new Map([["R102", C3]]));
  rig.boot();
  rig.answerPulls();
  answerCopy(rig);
  // The move, now the copy's, waits (`retry-later`).
  const move = rig.lastOps().find((op) => op.kind === "move");
  assert.ok(move !== undefined, "the move is sent for the copy");
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      { operationId: move.operationId, outcome: "retry-later" },
    ]),
  });
  // The server places another file X at M, which is free locally, and the device writes it there.
  const created = entry({ seq: 102, file: X1, path: M_MD, content: C3, kind: "create" });
  rig.input({ kind: "response", response: page(rig.counter(), [created]) });
  rig.run();
  rig.deliverEvents();
  // A restart: the startup scan reads the file at M (FR-136).
  rig.crash();
  rig.boot();
  rig.deliverEvents();
  rig.run();
  assert.equal(rig.read(M_MD), C3, "the pulled file is written at the free path");
  assert.equal(rig.bindingOf(X1)?.path, M_MD);
  assert.ok(!rig.queue().some((q) => q.kind === "edit"), "no edit holds the pulled file's bytes");
  assert.ok(
    rig.snapshot().missing.some((m) => m.fileId === G1),
    "the copy is still missing",
  );
});

test("near miss: the copy's file put back at the user's path, with no other file there, ends the missing item", () => {
  const rig = createThenMove();
  vanishWhileDown(rig);
  rig.boot();
  rig.answerPulls();
  answerCopy(rig);
  assert.deepEqual(rig.snapshot().missing, [{ fileId: G1, path: M_MD, holdId: null }]);
  // While the device is down again the user puts the file back.
  rig.crash();
  rig.vault.userSave(M_MD, text(C2));
  rig.vault.settle();
  rig.vault.takeEvents();
  rig.boot();
  rig.deliverEvents();
  rig.run();
  assert.deepEqual(rig.snapshot().missing, [], "the file returned (FR-119)");
});
