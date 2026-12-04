/**
 * FR-119, FR-018, FR-020 (seed 920 at 100 actions): the user moved bound file F to a path; the move
 * is still queued. While the device was down the file went from there with no event, so after the
 * restart F is a missing item at that path. The device then writes another server file X there,
 * which it does only because the path is empty. Two live bindings now name the path. The bytes
 * there are X's, so the user's later save or rename there is about X, never about F, although F's
 * queued move put F there last.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  A_MD,
  B_MD,
  C1,
  C2,
  C3,
  entry,
  F1,
  fileId,
  hashOf,
  page,
  path,
  pushResult,
  Rig,
  serveContents,
  text,
} from "./harness.js";

const X1 = fileId("X1");
const Z_MD = path("notes/z.md");

/** F1 moved to `notes/b.md` with the move queued; the device goes down. */
function movedThenDown(): Rig {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userRename(A_MD, B_MD);
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["move"],
  );
  rig.crash();
  return rig;
}

/** Restarts, holds the queued move back, and pulls X1's create at `notes/b.md`. */
function restartAndPullX(rig: Rig): void {
  rig.respondTransfer = serveContents(new Map([["R101", C3]]));
  rig.boot();
  const [move] = rig.lastOps();
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      { operationId: move?.operationId as never, outcome: "retry-later" },
    ]),
  });
  const created = entry({ seq: 101, file: X1, path: B_MD, content: C3, kind: "create" });
  rig.input({ kind: "response", response: page(rig.counter(), [created]) });
  rig.run();
  rig.deliverEvents();
}

/** F1's file vanished from `notes/b.md` while down; the device wrote X1 there after the restart. */
function writtenOverMissing(): Rig {
  const rig = movedThenDown();
  rig.vault.userDelete(B_MD);
  rig.vault.settle();
  rig.vault.takeEvents();
  restartAndPullX(rig);
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: B_MD, holdId: null }]);
  assert.equal(rig.read(B_MD), C3, "the pulled file is written at the empty path");
  assert.equal(rig.bindingOf(X1)?.path, B_MD);
  assert.equal(rig.bindingOf(F1)?.path, B_MD, "the missing file is still bound there");
  return rig;
}

test("FR-020: a save at a path where the device wrote a file over a missing one is an edit of the written file (seed 920)", () => {
  const rig = writtenOverMissing();
  rig.vault.userSave(B_MD, text("the user's change of the written file"));
  rig.deliverEvents();
  rig.run();
  const edit = rig.queue().find((q) => q.kind === "edit");
  assert.deepEqual(edit?.target, { kind: "file", file: X1 });
});

test("FR-018: a rename from a path where the device wrote a file over a missing one moves the written file (seed 920)", () => {
  const rig = writtenOverMissing();
  rig.vault.userRename(B_MD, Z_MD);
  rig.deliverEvents();
  rig.run();
  const moves = rig
    .queue()
    .filter((q) => q.kind === "move")
    .map((q) =>
      q.target.kind === "members" ? q.target.members.map((m) => [m.target, m.toPath]) : [],
    );
  assert.deepEqual(moves.at(-1), [[{ kind: "file", file: X1 }, Z_MD]]);
  assert.equal(rig.bindingOf(X1)?.path, Z_MD);
  assert.equal(rig.bindingOf(F1)?.path, B_MD, "the missing file is not moved again");
});

test("near miss: the moved file really is there, so a save there is its edit", () => {
  const rig = movedThenDown();
  restartAndPullX(rig);
  assert.deepEqual(rig.snapshot().missing, []);
  assert.equal(rig.read(B_MD), C1, "the user's file is kept; nothing is written over it");
  rig.vault.userSave(B_MD, text(C2));
  rig.deliverEvents();
  rig.run();
  const edit = rig.queue().find((q) => q.kind === "edit");
  assert.equal(edit?.contentHash, hashOf(C2));
  assert.deepEqual(edit?.target, { kind: "file", file: F1 });
});

// Owner decision AA (2026-11-23) changed this case: the device is running and reports F1 missing at
// the path, so a file the user saves there is a new file. Before, it was recorded as F1's edit.
test("near miss (decision AA): the user saves a new file where the moved file is missing, and no file was written there: it is a new file", () => {
  const rig = movedThenDown();
  rig.vault.userDelete(B_MD);
  rig.vault.settle();
  rig.vault.takeEvents();
  rig.boot();
  const [move] = rig.lastOps();
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      { operationId: move?.operationId as never, outcome: "retry-later" },
    ]),
  });
  rig.answerPulls();
  rig.vault.userSave(B_MD, text(C2));
  rig.deliverEvents();
  rig.run();
  const saved = rig.queue().find((q) => q.contentHash === hashOf(C2));
  assert.equal(saved?.kind, "create");
  assert.deepEqual(saved?.target, { kind: "path", path: B_MD });
  assert.deepEqual(
    rig.snapshot().missing,
    [{ fileId: F1, path: B_MD, holdId: null }],
    "the missing file keeps its missing item",
  );
});

test("FR-044, FR-020: a refused move's blocked item for the missing file does not hide a save of the file written there (seed 920)", () => {
  const rig = Rig.synced().ready();
  rig.vault.userRename(A_MD, B_MD);
  rig.deliverEvents();
  const [move] = rig.queue();
  assert.ok(move?.kind === "move" && move.status === "sent");
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      { operationId: move.operationId, outcome: "path-collision", collidingPaths: [B_MD] },
    ]),
  });
  rig.answerPulls();
  assert.equal(rig.snapshot().blocked.length, 1, "the refused move is blocked at notes/b.md");
  rig.crash();
  rig.vault.userDelete(B_MD);
  rig.vault.settle();
  rig.vault.takeEvents();
  rig.respondTransfer = serveContents(new Map([["R101", C3]]));
  rig.boot();
  const created = entry({ seq: 101, file: X1, path: B_MD, content: C3, kind: "create" });
  rig.input({ kind: "response", response: page(rig.counter(), [created]) });
  rig.run();
  rig.deliverEvents();
  assert.equal(rig.read(B_MD), C3, "the pulled file is written at the empty path");
  rig.vault.userSave(B_MD, text("the user's change of the written file"));
  rig.deliverEvents();
  rig.run();
  const edit = rig.queue().find((q) => q.kind === "edit");
  assert.deepEqual(edit?.target, { kind: "file", file: X1 }, "the save is recorded for X1");
  assert.deepEqual(
    rig.snapshot().blocked.map((b) => [b.path, b.fileId, b.reason]),
    [[B_MD, F1, "path-collision"]],
    "the refusal still stands for the missing file (owner decision B2)",
  );
});
