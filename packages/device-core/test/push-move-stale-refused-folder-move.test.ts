/**
 * FR-044, Table O `move-stale` (plugin-host-e2e storm seed 8, 10 kills): the user renames a folder and
 * then renames a file in it. The server refuses the folder move for that file (`path-collision`) and
 * answers the file's own move `move-stale`, because the file never left its old path on the server.
 *
 * The answer moved the local file back to the server's path and marked it to be fetched, while the
 * refused folder move and its blocked item stayed, the item at the path the file had just left. The
 * fetch then waited for good behind the refused move (`canFetch`), nothing at the item's path was left
 * for the user to act on, and the status said "syncing" for ever, also after a restart.
 *
 * The stale move was the user's last word on where the file goes, and its answer leaves the file to
 * the server's state, as decision AN rules for a delete answered `delete-stale`. So the file's earlier
 * refused move ends with the answer: the folder move loses this member, the blocked item goes, the
 * file is fetched where the server holds it, and the device is synced. The user is told `move-stale`.
 * Nothing is sent that the user did not make, and no content is lost.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { OperationResult, QueueItem } from "@obsidockd/protocol";
import { deviceStatus } from "#src/status.js";
import {
  A_MD,
  binding,
  C1,
  F1,
  fileId,
  path,
  pos,
  pushResult,
  Rig,
  rev,
  serveContents,
} from "./harness.js";

const F2 = fileId("F2");
const C_MD = path("notes/c.md");

const IN_NEW_FOLDER = path("archive/a.md");
const USERS = path("moved/r.md");

function sentOp(rig: Rig, kind: QueueItem["kind"]): QueueItem {
  const op = rig.queue().find((q) => q.kind === kind && q.status === "sent");
  assert.ok(op !== undefined, `the ${kind} is sent`);
  return op;
}

function answer(rig: Rig, results: OperationResult[]): void {
  rig.input({ kind: "response", response: pushResult(rig.counter(), results, pos(100)) });
}

/** The folder move of `notes` to `archive` is out; `then` runs before its refusal arrives. */
function refusedFolderMove(then: (rig: Rig) => void): Rig {
  const rig = Rig.synced().ready();
  rig.respondTransfer = serveContents(new Map([["R1", C1]]), {
    revision: rev("R1"),
    path: A_MD,
    content: C1,
  });
  rig.vault.userRenameFolder(path("notes"), path("archive"));
  rig.deliverEvents();
  const folderMove = sentOp(rig, "folder-move");
  then(rig);
  answer(rig, [
    { operationId: folderMove.operationId, outcome: "path-collision", collidingPaths: [A_MD] },
  ]);
  return rig;
}

/** The file's own move is answered `move-stale`: the server still holds the file at notes/a.md. */
function answerStale(rig: Rig): void {
  const move = sentOp(rig, "move");
  answer(rig, [
    {
      operationId: move.operationId,
      outcome: "move-stale",
      revision: rev("R1"),
      file: F1,
      currentPath: A_MD,
    },
  ]);
  rig.answerPulls(pos(100));
  rig.deliverEvents();
  rig.answerPulls(pos(100));
}

function followsServer(rig: Rig, others: readonly string[] = []): void {
  assert.equal(rig.read(A_MD), C1, "the file is where the server holds it");
  assert.equal(rig.read(USERS), null);
  assert.equal(rig.bindingOf(F1)?.path, A_MD);
  assert.equal(rig.bindingOf(F1)?.needsCurrent, false, "the fetch ran");
  assert.deepEqual(
    rig.snapshot().blocked.map((b) => `${b.fileId} ${b.path}`),
    others,
    "the file's refusal ended",
  );
  assert.ok(rig.notices.includes("move-stale"), "the user is told");
  const pushed = rig.sent.flatMap((r) =>
    r.kind === "push" ? r.operations.map((o) => o.kind) : [],
  );
  assert.deepEqual(pushed, ["folder-move", "move"], "nothing else was sent");
}

function synced(rig: Rig): void {
  assert.deepEqual(rig.queue(), []);
  assert.equal(deviceStatus(rig.state).state, "synced");
}

const renameFile = (rig: Rig): void => {
  rig.vault.userRename(IN_NEW_FOLDER, USERS);
  rig.deliverEvents();
};

test("storm seed 8: a move-stale answer to the file's own move ends the folder move's refusal of it, and the device does not stay on syncing", () => {
  const rig = refusedFolderMove(renameFile);
  rig.answerPulls(pos(100));
  answerStale(rig);
  followsServer(rig);
  synced(rig);
});

test("the same when the user renames the file after the refusal arrived, and after a restart", () => {
  const rig = refusedFolderMove(() => {});
  rig.answerPulls(pos(100));
  assert.equal(deviceStatus(rig.state).detail.nextStep, "resolve-blocked-items");
  renameFile(rig);
  answerStale(rig);
  followsServer(rig);
  synced(rig);
  rig.crash();
  rig.boot();
  rig.answerPulls(pos(100));
  synced(rig);
});

test("a refused folder move loses only that member and stands for the others", () => {
  const rig = Rig.synced({}, [binding({ fileId: F2, path: C_MD })]).ready();
  rig.respondTransfer = serveContents(new Map([["R1", C1]]), {
    revision: rev("R1"),
    path: A_MD,
    content: C1,
  });
  rig.vault.userRenameFolder(path("notes"), path("archive"));
  rig.deliverEvents();
  const folderMove = sentOp(rig, "folder-move");
  renameFile(rig);
  answer(rig, [
    {
      operationId: folderMove.operationId,
      outcome: "path-collision",
      collidingPaths: [A_MD, C_MD],
    },
  ]);
  rig.answerPulls(pos(100));
  answerStale(rig);
  followsServer(rig, [`${F2} archive/c.md`]);
  const left = rig.queue();
  assert.deepEqual(
    left.map((q) => `${q.kind} ${q.status}`),
    ["folder-move blocked"],
  );
  assert.ok(left[0]?.target.kind === "members");
  assert.deepEqual(
    left[0].target.members.map((m) => m.target),
    [{ kind: "file", file: F2 }],
  );
  assert.equal(rig.read(path("archive/c.md")), C1, "the other member stays where the user put it");
  assert.equal(deviceStatus(rig.state).detail.nextStep, "resolve-blocked-items");
});

test("near miss: a move the user made again after the stale one keeps the refusal, and is decided on its own", () => {
  const rig = refusedFolderMove(renameFile);
  rig.answerPulls(pos(100));
  rig.vault.userRename(USERS, path("moved/s.md"));
  rig.deliverEvents();
  const move = sentOp(rig, "move");
  answer(rig, [
    {
      operationId: move.operationId,
      outcome: "move-stale",
      revision: rev("R1"),
      file: F1,
      currentPath: A_MD,
    },
  ]);
  assert.equal(rig.read(path("moved/s.md")), C1, "the file stays where the user put it last");
  assert.equal(rig.snapshot().blocked.length, 1, "the refusal stands");
  assert.ok(rig.queue().some((q) => q.kind === "move" && q.status !== "blocked"));
});

test("near miss: with no refusal standing, move-stale moves the file to the server's path as before (SP-096)", () => {
  const rig = Rig.synced().ready();
  rig.vault.userRename(A_MD, USERS);
  rig.deliverEvents();
  const move = sentOp(rig, "move");
  answer(rig, [
    {
      operationId: move.operationId,
      outcome: "move-stale",
      revision: rev("R1"),
      file: F1,
      currentPath: path("docs/a.md"),
    },
  ]);
  assert.equal(rig.read(path("docs/a.md")), C1);
  assert.equal(rig.read(USERS), null);
  assert.deepEqual(rig.snapshot().blocked, []);
});
