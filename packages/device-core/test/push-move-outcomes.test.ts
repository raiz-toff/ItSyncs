/** Move outcomes (T142: FR-032, FR-041). */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { OperationResult, QueueItem } from "@obsidockd/protocol";
import type { DeviceEffect } from "#src/effects.js";
import {
  A_MD,
  B_MD,
  binding,
  C1,
  C2,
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
  seq,
  serveContents,
  text,
} from "./harness.js";

const C_MD = path("notes/c.md");
const D_MD = path("notes/d.md");
const F2 = fileId("F2");
const isKind = (kind: DeviceEffect["kind"]) => (effect: DeviceEffect) => effect.kind === kind;

function answer(rig: Rig, results: OperationResult[]): void {
  rig.input({ kind: "response", response: pushResult(rig.counter(), results, pos(100)) });
}

/** A ready device whose move of F1 from notes/a.md to notes/c.md is outstanding. */
function moveRig(): { rig: Rig; op: QueueItem } {
  const rig = Rig.synced().ready();
  rig.vault.userRename(A_MD, C_MD);
  rig.deliverEvents();
  const [op] = rig.queue();
  assert.ok(op?.kind === "move" && op.status === "sent");
  return { rig, op };
}

const moveStale = (op: QueueItem, currentPath?: string): OperationResult => ({
  operationId: op.operationId,
  outcome: "move-stale",
  file: F1,
  ...(currentPath === undefined ? {} : { currentPath: path(currentPath) }),
});

test("SP-096, FR-032, FR-041: on move-stale the local file moves to the server's path in the step that clears the move", () => {
  const { rig, op } = moveRig();
  const from = rig.emitted.length;
  answer(rig, [moveStale(op, B_MD)]);
  const commit = rig.emitted.slice(from).find(isKind("device-commit"));
  assert.ok(commit?.kind === "device-commit");
  assert.deepEqual(commit.transaction.removeQueue, [op.operationId]);
  const intent = commit.transaction.putIntents?.[0];
  assert.ok(intent !== undefined, "the move is journaled as an intent in the same commit");
  assert.equal(intent.action, "move");
  assert.equal(intent.path, C_MD);
  assert.equal(intent.toPath, B_MD);
  assert.equal(intent.expectedSource, hashOf(C1));
  assert.equal(commit.transaction.putBindings?.[0]?.pending?.path, B_MD);
  rig.answerPulls();
  assert.deepEqual(rig.queue(), []);
  assert.equal(rig.read(B_MD), C1, "the local file is at the server's path");
  assert.equal(rig.read(C_MD), null);
  assert.equal(rig.bindingOf(F1)?.path, B_MD);
  assert.deepEqual(rig.snapshot().intents, []);
  assert.ok(rig.notices.includes("move-stale"), "the user is told");
  assert.ok(
    !rig.queue().some((q) => q.kind === "move"),
    "following the server queues no move of its own",
  );
});

test("FR-041: a local file that already sits at the server's path does not move", () => {
  const { rig, op } = moveRig();
  const from = rig.emitted.length;
  answer(rig, [moveStale(op, C_MD)]);
  const commit = rig.emitted.slice(from).find(isKind("device-commit"));
  assert.ok(commit?.kind === "device-commit");
  assert.equal(commit.transaction.putIntents?.length ?? 0, 0);
  assert.equal(rig.read(C_MD), C1);
  assert.ok(rig.notices.includes("move-stale"));
});

test("SP-099, FR-032: move-stale for a deleted file moves nothing and fetches the server's state", () => {
  const { rig, op } = moveRig();
  const from = rig.emitted.length;
  answer(rig, [moveStale(op)]);
  const commit = rig.emitted.slice(from).find(isKind("device-commit"));
  assert.ok(commit?.kind === "device-commit");
  assert.equal(commit.transaction.putIntents?.length ?? 0, 0, "no path to follow");
  assert.deepEqual(rig.queue(), []);
  assert.equal(rig.bindingOf(F1)?.needsCurrent, true, "the server's current state is fetched");
  assert.ok(rig.notices.includes("move-stale"));
});

test("FR-041, FR-050: an unsent edit follows its file to the server's path and stays queued", () => {
  const { rig, op } = moveRig();
  rig.vault.userSave(C_MD, text(C2));
  rig.deliverEvents();
  const edit = rig.queue().find((q) => q.kind === "edit");
  assert.ok(edit !== undefined);
  const from = rig.emitted.length;
  answer(rig, [moveStale(op, B_MD)]);
  const commit = rig.emitted.slice(from).find(isKind("device-commit"));
  assert.ok(commit?.kind === "device-commit");
  const intent = commit.transaction.putIntents?.[0];
  assert.equal(intent?.expectedSource, hashOf(C2), "the move expects the unsent content");
  rig.answerPulls();
  assert.equal(rig.read(B_MD), C2, "the user's content moved with the file");
  assert.equal(rig.read(C_MD), null);
  assert.equal(rig.bindingOf(F1)?.path, B_MD);
  assert.ok(
    rig.queue().some((q) => q.operationId === edit.operationId),
    "the edit is never cleared by the move (FR-042)",
  );
});

test("FR-032: a later move by the user is their newer choice, so move-stale does not move the file back", () => {
  const { rig, op } = moveRig();
  rig.vault.userRename(C_MD, D_MD);
  rig.deliverEvents();
  const from = rig.emitted.length;
  answer(rig, [moveStale(op, B_MD)]);
  const commit = rig.emitted.slice(from).find(isKind("device-commit"));
  assert.ok(commit?.kind === "device-commit");
  assert.equal(commit.transaction.putIntents?.length ?? 0, 0);
  assert.equal(rig.read(D_MD), C1);
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["move"],
    "the later move is kept and decided on its own",
  );
  assert.ok(rig.notices.includes("move-stale"));
});

test("SP-111, FR-033: a folder move whose members all moved elsewhere fetches each member's state and tells the user", () => {
  const rig = Rig.synced({}, [binding({ fileId: F2, path: path("notes/e.md") })]).ready();
  rig.vault.userRenameFolder(path("notes"), path("moved"));
  rig.deliverEvents();
  const [op] = rig.queue();
  assert.ok(op?.kind === "folder-move");
  const from = rig.emitted.length;
  answer(rig, [{ operationId: op.operationId, outcome: "move-stale" }]);
  const commit = rig.emitted.slice(from).find(isKind("device-commit"));
  assert.ok(commit?.kind === "device-commit");
  assert.equal(commit.transaction.putIntents?.length ?? 0, 0, "pulled entries move the members");
  assert.deepEqual(rig.queue(), []);
  assert.equal(rig.bindingOf(F1)?.needsCurrent, true);
  assert.equal(rig.bindingOf(F2)?.needsCurrent, true);
  assert.ok(rig.notices.includes("move-stale"));
});

const X = fileId("X");
const Y = fileId("Y");
const X_OLD = path("old/x.md");
const Y_OLD = path("old/y.md");
const X_NEW = path("new/x.md");
const Y_NEW = path("new/y.md");
const X_OTHER = path("other/x.md");

function oldFolder(): Rig {
  const rig = new Rig();
  rig.seed([
    binding({ fileId: X, path: X_OLD, baseHash: hashOf(C1) }),
    binding({ fileId: Y, path: Y_OLD, baseHash: hashOf(C2), base: rev("RY") }),
  ]);
  rig.vault.seedFile(X_OLD, text(C1));
  rig.vault.seedFile(Y_OLD, text(C2));
  return rig;
}

function folderMoveCommitted(rig: Rig, operationId: QueueItem["operationId"]): void {
  const result: OperationResult = {
    operationId,
    outcome: "committed",
    revision: rev("MY"),
    position: pos(102),
    file: Y,
    currentPath: Y_NEW,
    skippedMembers: [X],
  };
  rig.input({ kind: "response", response: pushResult(rig.counter(), [result], pos(102)) });
}

test("SP-107, FR-033, FR-041: a folder-move member the server skipped, pinned while another device's move of it was pulled, follows the server's path", () => {
  const rig = oldFolder();
  rig.boot(); // the start pull is outstanding
  rig.vault.userRenameFolder(path("old"), path("new"));
  rig.deliverEvents();
  assert.equal(rig.queue()[0]?.kind, "folder-move");
  // The start pull returns B's move of X to other/x.md, committed before A's folder move was sent.
  // X is pinned by the queued folder move, so it stays at new/x.md and takes the new base.
  rig.input({
    kind: "response",
    response: page(rig.counter(), [
      entry({
        seq: 101,
        kind: "move",
        file: X,
        revision: "RXM",
        path: X_OTHER,
        content: C1,
        changes: ["path"],
      }),
    ]),
  });
  const fm = rig.lastOps().find((o) => o.kind === "folder-move");
  assert.ok(fm !== undefined, "the folder move is sent");
  rig.respondTransfer = serveContents(new Map([["RXM", C1]]), {
    revision: rev("RXM"),
    path: X_OTHER,
    content: C1,
  });
  folderMoveCommitted(rig, fm.operationId);
  assert.ok(rig.notices.includes("move-stale"), "the user is told X did not move");
  assert.deepEqual(rig.queue(), []);
  assert.equal(rig.bindingOf(X)?.needsCurrent, true);
  // The pull that follows brings A's own folder move, which moves only Y.
  rig.input({
    kind: "response",
    response: page(
      rig.counter(),
      [
        {
          kind: "folder-move",
          seq: seq(102),
          file: null,
          revisions: [
            {
              file: Y,
              revision: rev("MY"),
              hash: hashOf(C2),
              size: text(C2).length,
              path: Y_NEW,
              state: "live",
              changes: ["path"],
              role: "current",
            },
          ],
          members: [{ file: Y, revision: rev("MY"), fromPath: Y_OLD, toPath: Y_NEW }],
          holdId: null,
          autoMerged: false,
          envelope: null,
        },
      ],
      { start: pos(101), end: pos(102), head: pos(102) },
    ),
  });
  rig.answerPulls(pos(102));
  for (let i = 0; i < 5; i++) rig.deliverEvents();
  assert.equal(rig.bindingOf(X)?.path, X_OTHER, "X follows the server to other/x.md");
  assert.equal(rig.bindingOf(X)?.needsCurrent, false);
  assert.equal(rig.read(X_OTHER), C1);
  assert.equal(rig.read(X_NEW), null);
  assert.equal(rig.bindingOf(Y)?.path, Y_NEW);
  assert.deepEqual(rig.queue(), []);
});

test("SP-107, FR-032: a skipped member the user has moved again since keeps the user's newer move queued", () => {
  const rig = oldFolder().ready();
  rig.vault.userRenameFolder(path("old"), path("new"));
  rig.deliverEvents();
  const fm = rig.lastOps().find((o) => o.kind === "folder-move");
  assert.ok(fm !== undefined, "the folder move is sent");
  rig.vault.userRename(X_NEW, X_OTHER);
  rig.deliverEvents();
  folderMoveCommitted(rig, fm.operationId);
  assert.equal(rig.bindingOf(X)?.needsCurrent, true, "X takes the server's state once settled");
  assert.equal(rig.bindingOf(X)?.path, X_OTHER, "the local file stays where the user put it");
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["move"],
    "the user's newer move stays queued, to be decided on its own",
  );
  assert.ok(rig.notices.includes("move-stale"));
});
