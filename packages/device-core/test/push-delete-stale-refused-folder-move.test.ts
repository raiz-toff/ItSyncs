/**
 * Decision AN (2026-11-24), FR-044, Table O, seeds 31 and 601 (mixed): the user moved a folder, the
 * server refused the folder move for its members, and the user deleted one member's local file. The
 * delete answered `delete-stale` ends that member's refusal. The folder move still stands for the
 * other members, but it no longer holds back the member whose refusal ended: that member is
 * downloaded at the path the server holds it at, with its own item if a kept local file occupies
 * that path (rule 2a). It is never left at the path the user put it with no item to explain it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { OperationResult, QueueItem } from "@obsidockd/protocol";
import type { DeviceEffect } from "#src/effects.js";
import {
  A_MD,
  binding,
  C1,
  C3,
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
const MOVED_A = path("archive/a.md");
const MOVED_C = path("archive/c.md");
const SERVER_A = path("docs/a.md");

const isCurrentDownload = (effect: DeviceEffect): boolean =>
  effect.kind === "transfer" &&
  effect.request.kind === "download" &&
  "current" in effect.request.source;

function sentOp(rig: Rig, kind: QueueItem["kind"]): QueueItem {
  const op = rig.queue().find((q) => q.kind === kind && q.status === "sent");
  assert.ok(op !== undefined, `the ${kind} is sent`);
  return op;
}

function answer(rig: Rig, results: OperationResult[]): void {
  rig.input({ kind: "response", response: pushResult(rig.counter(), results, pos(101)) });
}

/**
 * F1 at notes/a.md and F2 at notes/c.md; the user renames `notes` to `archive`; the server refuses
 * the folder move for both members; the user deleted F1's local file while the move was out.
 * Returns the rig with the delete of F1 sent.
 */
function refusedFolderMove(extra: readonly ReturnType<typeof binding>[] = []): Rig {
  const rig = Rig.synced({}, [binding({ fileId: F2, path: C_MD }), ...extra]).ready();
  rig.vault.userRenameFolder(path("notes"), path("archive"));
  rig.deliverEvents();
  const folderMove = sentOp(rig, "folder-move");
  rig.vault.userDelete(MOVED_A);
  rig.deliverEvents();
  answer(rig, [
    {
      operationId: folderMove.operationId,
      outcome: "path-collision",
      collidingPaths: [MOVED_A, MOVED_C],
    },
  ]);
  rig.answerPulls(pos(101));
  assert.deepEqual(
    rig
      .snapshot()
      .blocked.map((b) => [b.fileId, b.path])
      .sort(),
    [
      [F1, MOVED_A],
      [F2, MOVED_C],
    ],
    "both members are refused where the user put them",
  );
  return rig;
}

/** The server answers the delete of F1 `delete-stale`, and holds F1 at `serverPath`. */
function answerStale(rig: Rig, serverPath: ReturnType<typeof path>): void {
  const del = sentOp(rig, "delete");
  rig.respondTransfer = serveContents(new Map([["R1", C1]]), {
    revision: rev("R3"),
    path: serverPath,
    content: C3,
  });
  rig.input(
    {
      kind: "response",
      response: pushResult(rig.counter(), [
        {
          operationId: del.operationId,
          outcome: "delete-stale",
          revision: rev("R3"),
          file: F1,
          currentPath: serverPath,
        },
      ]),
    },
    isCurrentDownload,
  );
  rig.answerPulls(pos(101));
  rig.run();
}

test("decision AN, seeds 31 and 601: a deleted member whose delete is answered delete-stale is downloaded at the server's path while the folder move stands for the other member", () => {
  const rig = refusedFolderMove();
  answerStale(rig, SERVER_A);
  assert.equal(rig.read(SERVER_A), C3, "the member is downloaded where the server holds it");
  assert.equal(rig.bindingOf(F1)?.path, SERVER_A);
  assert.equal(rig.bindingOf(F1)?.needsCurrent, false);
  assert.deepEqual(
    rig.snapshot().blocked.map((b) => [b.fileId, b.path, b.reason]),
    [[F2, MOVED_C, "path-collision"]],
    "only the other member's item is left",
  );
  const folderMove = rig.queue().find((q) => q.kind === "folder-move");
  assert.ok(folderMove?.status === "blocked", "the folder move still stands for the other member");
  assert.ok(folderMove.target.kind === "members");
  assert.deepEqual(
    folderMove.target.members.map((m) => m.target),
    [{ kind: "file", file: F2 }],
    "the member whose refusal ended is no longer named by it",
  );
  assert.equal(rig.read(MOVED_C), C1, "the other member stays where the user put it");
  assert.equal(rig.bindingOf(F2)?.path, MOVED_C);
});

test("decision AN, rule 2a: the same where a kept local file occupies the server's path, the member gets an item of its own", () => {
  const F3 = fileId("F3");
  const OCCUPIED = path("docs/a.md");
  const rig = refusedFolderMove([binding({ fileId: F3, path: OCCUPIED })]);
  answerStale(rig, OCCUPIED);
  assert.equal(rig.read(OCCUPIED), C1, "the kept local file is untouched");
  const own = rig.snapshot().blocked.filter((b) => b.fileId === F1);
  assert.deepEqual(
    own.map((b) => [b.reason, b.targetPath]),
    [["local-obstacle", OCCUPIED]],
    "the member reports why it is not at the server's path",
  );
  assert.deepEqual(
    rig
      .snapshot()
      .blocked.filter((b) => b.fileId === F2)
      .map((b) => b.reason),
    ["path-collision"],
    "the other member's item stands",
  );
  assert.ok(
    rig.queue().some((q) => q.kind === "folder-move" && q.status === "blocked"),
    "the folder move stands for the other member",
  );
});

test("FR-044, near miss: a refused folder move with no member deleted changes nothing and fetches nothing", () => {
  const rig = Rig.synced({}, [binding({ fileId: F2, path: C_MD })]).ready();
  rig.vault.userRenameFolder(path("notes"), path("archive"));
  rig.deliverEvents();
  const folderMove = sentOp(rig, "folder-move");
  answer(rig, [
    {
      operationId: folderMove.operationId,
      outcome: "path-collision",
      collidingPaths: [MOVED_A, MOVED_C],
    },
  ]);
  rig.answerPulls(pos(101));
  rig.run();
  const refused = rig.queue().find((q) => q.kind === "folder-move");
  assert.ok(refused?.status === "blocked");
  assert.ok(refused.target.kind === "members");
  assert.equal(refused.target.members.length, 2, "both members stay named");
  assert.equal(rig.snapshot().blocked.length, 2, "both items stand");
  assert.equal(rig.read(MOVED_A), C1);
  assert.equal(rig.read(MOVED_C), C1);
  assert.equal(
    rig.transfers.some((t) => t.kind === "download"),
    false,
    "nothing is downloaded",
  );
  assert.equal(rig.bindingOf(F1)?.path, MOVED_A);
  assert.equal(rig.bindingOf(F1)?.needsCurrent, false);
  void A_MD;
});
