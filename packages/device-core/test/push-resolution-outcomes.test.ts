/**
 * Outcomes of resolutions and deletes (T132: FR-029, FR-030, FR-041, FR-119, FR-143): `merged`,
 * `conflict-copy`, `revived`, `already-present`, `delete-held` and `delete-stale`.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Operation, OperationResult, QueueItem, RevisionRef } from "@obsidockd/protocol";
import { ScriptedMergePolicy } from "@obsidockd/protocol/testing";
import { nextActionFacts } from "#src/next-action.js";
import {
  A_MD,
  B_MD,
  C1,
  C2,
  C3,
  C9,
  F1,
  fileId,
  hashOf,
  path,
  pos,
  pushResult,
  Rig,
  rev,
  serveContents,
  text,
} from "./harness.js";

const C4 = "content four, merged";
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

function server(revisions: Record<string, string>, current: RevisionRef, content: string) {
  return serveContents(new Map(Object.entries(revisions)), {
    revision: current,
    path: A_MD,
    content,
  });
}

/** A ready device whose edit of F from C1 to C2 came back stale and now has `kind` outstanding. */
function resolvedRig(kind: "merge" | "conflict-copy"): { rig: Rig; op: Operation } {
  const rig = Rig.synced().ready();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  const [edit] = rig.queue();
  assert.ok(edit !== undefined);
  if (kind === "merge") {
    rig.mergePolicy = new ScriptedMergePolicy({
      merges: [
        {
          input: { path: A_MD, base: text(C1), device: text(C2), server: text(C3) },
          result: { kind: "merged", content: text(C4) },
        },
      ],
    });
  }
  rig.respondTransfer = server({ R1: C1 }, rev("R3"), C3);
  answer(rig, [{ operationId: edit.operationId, outcome: "stale", revision: rev("R3"), file: F1 }]);
  rig.answerPulls();
  const op = lastOp(rig);
  assert.equal(op.kind, kind);
  return { rig, op };
}

function merged(op: Operation, fields: Partial<OperationResult> = {}): OperationResult {
  return {
    operationId: op.operationId,
    outcome: "merged",
    revision: rev("RM"),
    deviceVersionRevision: rev("RD"),
    contentHash: hashOf(C4),
    position: pos(101),
    file: F1,
    currentPath: A_MD,
    ...fields,
  };
}

function copied(op: Operation, fields: Partial<OperationResult> = {}): OperationResult {
  return {
    operationId: op.operationId,
    outcome: "conflict-copy",
    copy: { file: G1, path: COPY_MD, revision: rev("RC") },
    contentHash: hashOf(C2),
    position: pos(101),
    file: F1,
    ...fields,
  };
}

test("FR-029, Table O: after merged with the local file unchanged, the merged content is written", () => {
  const { rig, op } = resolvedRig("merge");
  answer(rig, [merged(op)]);
  assert.deepEqual(rig.queue(), []);
  const bound = rig.bindingOf(F1);
  assert.deepEqual(bound?.base, rev("RD"), "the device-version revision is the base");
  assert.equal(bound?.baseHash, hashOf(C2));
  rig.respondTransfer = server({}, rev("RM"), C4);
  rig.answerPulls(pos(101));
  assert.equal(rig.read(A_MD), C4);
  assert.deepEqual(rig.bindingOf(F1)?.base, rev("RM"));
  assert.equal(rig.store.readStaged(hashOf(C2)), null, "nothing names the device version now");
});

test("SP-074, FR-029: local content changed since the merge input was read is kept and goes on from the device-version revision", () => {
  const { rig, op } = resolvedRig("merge");
  rig.vault.userSave(A_MD, text(C5));
  rig.deliverEvents();
  const later = rig.queue().find((q) => q.kind === "edit");
  assert.equal(
    later?.derivedFromHash,
    hashOf(C2),
    "the local file held the device version, not the merged content",
  );
  rig.respondTransfer = server({}, rev("RM"), C4);
  answer(rig, [merged(op)]);
  rig.answerPulls(pos(101));
  assert.equal(rig.read(A_MD), C5, "the merged content is not written over C5");
  const edit = lastOp(rig);
  assert.ok(edit.kind === "edit");
  assert.equal(edit.content.hash, hashOf(C5));
  assert.deepEqual(edit.base, rev("RD"), "based on the history revision holding C2");
});

test("FR-041: a merged result naming another current path moves the local file there", () => {
  const { rig, op } = resolvedRig("merge");
  const moved = path("notes/moved.md");
  answer(rig, [merged(op, { currentPath: moved })]);
  assert.equal(rig.read(moved), C2);
  assert.equal(rig.read(A_MD), null);
  assert.equal(rig.bindingOf(F1)?.path, moved);
});

test("FR-044, owner decision of 2026-11-22: a merged result naming the old path of a file whose move was refused leaves the file where the user put it", () => {
  const rig = Rig.synced().ready();
  rig.vault.userRename(A_MD, B_MD);
  rig.deliverEvents();
  // The user edits the moved file before the refusal arrives, so the edit is recorded behind the move.
  rig.vault.userSave(B_MD, text(C2));
  rig.deliverEvents();
  const refused = rig.queue().find((q) => q.kind === "move");
  assert.ok(refused !== undefined);
  answer(rig, [
    { operationId: refused.operationId, outcome: "path-collision", collidingPaths: [B_MD] },
  ]);
  rig.answerPulls(pos(101));
  const edit = rig.queue().find((q) => q.kind === "edit");
  assert.ok(edit !== undefined && edit.status === "sent");
  rig.mergePolicy = new ScriptedMergePolicy({
    merges: [
      {
        input: { path: B_MD, base: text(C1), device: text(C2), server: text(C3) },
        result: { kind: "merged", content: text(C4) },
      },
    ],
  });
  rig.respondTransfer = server({ R1: C1 }, rev("R3"), C3);
  answer(rig, [{ operationId: edit.operationId, outcome: "stale", revision: rev("R3"), file: F1 }]);
  rig.answerPulls(pos(101));
  const op = lastOp(rig);
  assert.equal(op.kind, "merge");
  answer(rig, [merged(op, { currentPath: A_MD })]);
  assert.equal(rig.read(B_MD), C2, "the local file is not moved back");
  assert.equal(rig.read(A_MD), null);
  assert.equal(rig.bindingOf(F1)?.path, B_MD);
  assert.equal(rig.snapshot().blocked.length, 1, "only a fix of the path clears the item");
});

test("FR-044, owner decision of 2026-11-22: a revived result naming another path for a file whose move was refused leaves the file where the user put it", () => {
  const rig = Rig.synced().ready();
  rig.vault.userRename(A_MD, B_MD);
  rig.deliverEvents();
  rig.vault.userSave(B_MD, text(C2));
  rig.deliverEvents();
  const refused = rig.queue().find((q) => q.kind === "move");
  assert.ok(refused !== undefined);
  answer(rig, [
    { operationId: refused.operationId, outcome: "path-collision", collidingPaths: [B_MD] },
  ]);
  rig.answerPulls(pos(101));
  const edit = rig.queue().find((q) => q.kind === "edit");
  assert.ok(edit !== undefined && edit.status === "sent");
  answer(rig, [
    {
      operationId: edit.operationId,
      outcome: "revived",
      revision: rev("RV"),
      contentHash: hashOf(C2),
      position: pos(101),
      file: F1,
      currentPath: A_MD,
    },
  ]);
  assert.equal(rig.read(B_MD), C2, "the local file is not moved");
  assert.equal(rig.read(A_MD), null);
  assert.equal(rig.bindingOf(F1)?.path, B_MD);
  assert.equal(rig.snapshot().blocked.length, 1, "only a fix of the path clears the item");
});

test("SP-073, FR-030: after a conflict copy, a later edit of the copied content targets the copy, and the original is fetched", () => {
  const { rig, op } = resolvedRig("conflict-copy");
  rig.vault.userSave(A_MD, text(C5));
  rig.deliverEvents();
  rig.respondTransfer = server({}, rev("R3"), C9);
  answer(rig, [copied(op)]);
  assert.equal(rig.read(COPY_MD), C5, "the local file is the copy and carries the user's save");
  const pending = rig.queue();
  assert.equal(pending.length, 1);
  assert.deepEqual(pending[0]?.target, { kind: "file", file: G1 });
  assert.deepEqual(pending[0]?.base, rev("RC"), "the copy's revision holds the copied content");
  rig.answerPulls(pos(101));
  const edit = lastOp(rig);
  assert.ok(edit.kind === "edit");
  assert.equal(edit.file, G1);
  assert.equal(edit.content.hash, hashOf(C5));
  // The original keeps the server's current content at its own path.
  answer(rig, [
    {
      operationId: edit.operationId,
      outcome: "committed",
      revision: rev("RC2"),
      contentHash: hashOf(C5),
      position: pos(102),
      file: G1,
      currentPath: COPY_MD,
    },
  ]);
  rig.answerPulls(pos(102));
  assert.equal(rig.read(A_MD), C9);
  assert.deepEqual(rig.bindingOf(F1)?.base, rev("R3"));
  assert.equal(rig.bindingOf(G1)?.path, COPY_MD);
});

test("FR-030, FR-143: a delete recorded behind a conflict copy is retargeted to the copy file", () => {
  const { rig, op } = resolvedRig("conflict-copy");
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  rig.respondTransfer = server({}, rev("R3"), C9);
  answer(rig, [copied(op)]);
  const [del] = rig.queue();
  assert.ok(del?.kind === "delete");
  assert.deepEqual(del.target, { kind: "file", file: G1 });
  assert.deepEqual(del.base, rev("RC"));
  // The copy is bound where the server holds it, with no local file: its delete is queued.
  assert.equal(rig.bindingOf(G1)?.path, COPY_MD);
  assert.equal(rig.read(COPY_MD), null, "no local file is written for the copy");
  assert.equal(rig.bindingOf(F1)?.needsCurrent, true, "the original is never changed here");
});

test("SP-071, FR-030: already-present naming a live copy makes the local file that copy", () => {
  const { rig, op } = resolvedRig("conflict-copy");
  answer(rig, [
    {
      operationId: op.operationId,
      outcome: "already-present",
      copy: { file: G1, path: COPY_MD, revision: rev("RC") },
      contentHash: hashOf(C2),
      currentPath: COPY_MD,
    },
  ]);
  assert.deepEqual(rig.queue(), []);
  assert.equal(rig.read(COPY_MD), C2);
  assert.deepEqual(rig.bindingOf(G1)?.base, rev("RC"));
  assert.equal(rig.bindingOf(F1)?.needsCurrent, true);
});

test("SP-072, FR-030: already-present naming the file's current revision adopts it and makes no copy", () => {
  const { rig, op } = resolvedRig("conflict-copy");
  answer(rig, [
    {
      operationId: op.operationId,
      outcome: "already-present",
      revision: rev("R4"),
      file: F1,
      contentHash: hashOf(C2),
      currentPath: A_MD,
    },
  ]);
  assert.deepEqual(rig.queue(), []);
  assert.deepEqual(rig.bindingOf(F1)?.base, rev("R4"));
  assert.equal(rig.bindingOf(F1)?.baseHash, hashOf(C2));
  assert.equal(rig.bindingOf(G1), undefined);
  assert.equal(rig.read(A_MD), C2);
});

test("SP-064, Table E row 2: revived makes the file live with the pushed content, at the path the server names", () => {
  const rig = Rig.synced().ready();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  const [edit] = rig.queue();
  assert.ok(edit !== undefined);
  rig.respondTransfer = serveContents(new Map(), {
    revision: rev("RX"),
    path: A_MD,
    content: "",
    state: "deleted",
  });
  answer(rig, [{ operationId: edit.operationId, outcome: "stale", revision: rev("RX"), file: F1 }]);
  rig.answerPulls();
  const pushed = lastOp(rig);
  assert.ok(pushed.kind === "edit");
  const revivedAt = path("notes/a (revived).md");
  answer(rig, [
    {
      operationId: pushed.operationId,
      outcome: "revived",
      revision: rev("RV"),
      contentHash: hashOf(C2),
      position: pos(101),
      file: F1,
      currentPath: revivedAt,
    },
  ]);
  assert.deepEqual(rig.queue(), []);
  const bound = rig.bindingOf(F1);
  assert.notEqual(bound?.tombstone, true);
  assert.deepEqual(bound?.base, rev("RV"));
  assert.equal(rig.read(revivedAt), C2, "the local file follows to the revived path");
});

/** A ready device whose delete of F is outstanding. */
function deleteRig(): { rig: Rig; op: QueueItem } {
  const rig = Rig.synced().ready();
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  const [op] = rig.queue();
  assert.ok(op?.kind === "delete" && op.status === "sent");
  return { rig, op };
}

test("FR-119, FR-037: delete-held clears the delete, records a missing item with the hold ID and blocks the fetch", () => {
  const { rig, op } = deleteRig();
  rig.respondTransfer = server({}, rev("R1"), C1);
  answer(rig, [
    { operationId: op.operationId, outcome: "delete-held", holdId: "H1" as never, file: F1 },
  ]);
  rig.answerPulls();
  assert.deepEqual(rig.queue(), []);
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: A_MD, holdId: "H1" }]);
  assert.equal(rig.read(A_MD), null, "the file stays deleted while the owner decides");
  assert.equal(nextActionFacts(rig.state)["fetch-current"], false);
  assert.ok(!rig.transfers.some((t) => t.kind === "download"));
});

test("Table O: delete-stale clears the delete and downloads the file again", () => {
  const { rig, op } = deleteRig();
  rig.respondTransfer = server({}, rev("R3"), C3);
  answer(rig, [
    {
      operationId: op.operationId,
      outcome: "delete-stale",
      revision: rev("R3"),
      position: pos(101),
      file: F1,
      currentPath: A_MD,
    },
  ]);
  rig.answerPulls(pos(101));
  assert.deepEqual(rig.queue(), []);
  assert.equal(rig.read(A_MD), C3);
  assert.deepEqual(rig.bindingOf(F1)?.base, rev("R3"));
  assert.equal(rig.bindingOf(F1)?.needsCurrent, false);
});

// FR-030 (2026-11-22): a move queued behind an operation that ends as a conflict copy follows the
// copy. The user's content ends at the path the user chose, and the original stays where it is.

const ARCHIVE_MD = path("archive/a.md");

/** The edit's conflict copy is outstanding and the user has moved the file to archive/a.md. */
function movedBehindCopy(): { rig: Rig; op: Operation } {
  const { rig, op } = resolvedRig("conflict-copy");
  rig.vault.userRename(A_MD, ARCHIVE_MD);
  rig.deliverEvents();
  const queued = rig.queue();
  assert.equal(queued.length, 2);
  assert.equal(queued[1]?.kind, "move");
  return { rig, op };
}

function sentMove(rig: Rig): Extract<Operation, { kind: "move" }> {
  const move = lastOp(rig);
  assert.ok(move.kind === "move");
  return move;
}

test("FR-030, FR-026: a move queued behind an edit that ends as a conflict copy moves the copy to the user's path", () => {
  const { rig, op } = movedBehindCopy();
  rig.respondTransfer = server({}, rev("R3"), C9);
  answer(rig, [copied(op)]);
  const [move] = rig.queue();
  assert.ok(move?.kind === "move" && move.target.kind === "members");
  assert.deepEqual(move.target.members[0]?.target, { kind: "file", file: G1 });
  assert.deepEqual(move.base, rev("RC"), "the copy's revision is the move's base");
  assert.equal(rig.read(ARCHIVE_MD), C2, "the user's content stays at the user's path");
  assert.equal(rig.read(COPY_MD), null, "nothing is left at the copy's name");
  assert.equal(rig.bindingOf(G1)?.path, ARCHIVE_MD);
  assert.equal(rig.bindingOf(F1)?.path, A_MD, "the original stays at its own path");
  assert.equal(rig.bindingOf(F1)?.needsCurrent, true);
  rig.answerPulls(pos(101));
  const sent = sentMove(rig);
  assert.equal(sent.file, G1);
  assert.deepEqual(sent.base, rev("RC"));
  assert.equal(sent.toPath, ARCHIVE_MD);
  answer(rig, [
    {
      operationId: sent.operationId,
      outcome: "committed",
      revision: rev("RC2"),
      position: pos(102),
      file: G1,
      currentPath: ARCHIVE_MD,
    },
  ]);
  rig.answerPulls(pos(102));
  assert.deepEqual(rig.queue(), []);
  assert.equal(rig.read(ARCHIVE_MD), C2);
  assert.equal(rig.read(A_MD), C9, "the other device's version is fetched at its own path");
  assert.equal(rig.read(COPY_MD), null);
  assert.equal(rig.bindingOf(G1)?.path, ARCHIVE_MD);
});

test("FR-030, FR-026: a folder move queued behind a conflict copy moves the copy as its member", () => {
  const { rig, op } = resolvedRig("conflict-copy");
  rig.vault.userRenameFolder(path("notes"), path("archive"));
  rig.deliverEvents();
  rig.respondTransfer = server({}, rev("R3"), C9);
  answer(rig, [copied(op)]);
  const [move] = rig.queue();
  assert.ok(move?.kind === "folder-move" && move.target.kind === "members");
  const [member] = move.target.members;
  assert.deepEqual(member?.target, { kind: "file", file: G1 });
  assert.deepEqual(member?.base, rev("RC"));
  assert.equal(member?.toPath, ARCHIVE_MD);
  assert.equal(rig.read(ARCHIVE_MD), C2);
  assert.equal(rig.read(COPY_MD), null);
  assert.equal(rig.bindingOf(F1)?.path, A_MD);
});

test("FR-030, FR-026: a move queued behind a create that ends as a conflict copy moves the copy to the user's path", () => {
  const rig = Rig.synced().ready();
  const created = path("notes/n.md");
  const chosen = path("archive/n.md");
  const copyPath = path("notes/n (conflict).md");
  rig.vault.userSave(created, text(C2));
  rig.deliverEvents();
  const [create] = rig.queue();
  assert.ok(create?.kind === "create" && create.status === "sent");
  rig.vault.userRename(created, chosen);
  rig.deliverEvents();
  assert.equal(rig.queue()[1]?.kind, "move");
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
  const [move] = rig.queue();
  assert.ok(move?.kind === "move" && move.target.kind === "members");
  assert.deepEqual(move.target.members[0]?.target, { kind: "file", file: G1 });
  assert.deepEqual(move.base, rev("RC"));
  assert.equal(rig.read(chosen), C2);
  assert.equal(rig.read(copyPath), null);
  assert.equal(rig.bindingOf(G1)?.path, chosen);
  rig.answerPulls(pos(101));
  const sent = sentMove(rig);
  assert.equal(sent.file, G1);
  assert.deepEqual(sent.base, rev("RC"));
  assert.equal(sent.toPath, chosen);
});

test("FR-030, FR-044: when the user's path is taken by the time the copy's move is sent, the move is refused and the file kept", () => {
  const { rig, op } = movedBehindCopy();
  rig.respondTransfer = server({}, rev("R3"), C9);
  answer(rig, [copied(op)]);
  rig.answerPulls(pos(101));
  const sent = sentMove(rig);
  answer(rig, [
    { operationId: sent.operationId, outcome: "path-collision", collidingPaths: [ARCHIVE_MD] },
  ]);
  const snapshot = rig.snapshot();
  assert.equal(snapshot.queue[0]?.status, "blocked");
  assert.deepEqual(snapshot.blocked, [
    {
      path: ARCHIVE_MD,
      reason: "path-collision",
      fileId: G1,
      operationId: sent.operationId,
      contentHash: null,
      targetPath: null,
    },
  ]);
  assert.equal(rig.read(ARCHIVE_MD), C2, "the user's content is not lost");
  assert.equal(rig.bindingOf(G1)?.path, ARCHIVE_MD);
  assert.ok(rig.notices.includes("blocked-item"));
});
