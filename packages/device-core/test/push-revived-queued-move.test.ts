/**
 * FR-041, FR-050: a `revived` acknowledgement naming another current path does not move a file
 * the user moved since, while that move is still queued and not refused (seeds 371, 413, 529).
 *
 * The binding takes the revived revision as its base, and the local file stays where the user put
 * it. The queued move is sent next and settles the path. The near misses keep today's behaviour.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { OperationResult, QueueItem } from "@obsidockd/protocol";
import {
  A_MD,
  B_MD,
  C1,
  C2,
  C3,
  entry,
  F1,
  hashOf,
  page,
  path,
  pos,
  pushResult,
  Rig,
  rev,
  text,
} from "./harness.js";

const Z_MD = path("notes/z.md");

/** A ready device whose edit of F at `notes/a.md` to C2 is outstanding. */
function editRig(): { rig: Rig; edit: QueueItem } {
  const rig = Rig.synced().ready();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  const [edit] = rig.queue();
  assert.ok(edit !== undefined && edit.kind === "edit" && edit.status === "sent");
  return { rig, edit };
}

/** The edit answered `revived` at `at`. */
function revivedAt(edit: QueueItem, at = A_MD): OperationResult {
  return {
    operationId: edit.operationId,
    outcome: "revived",
    revision: rev("RV"),
    contentHash: hashOf(C2),
    position: pos(101),
    file: F1,
    currentPath: at,
  };
}

function answer(rig: Rig, results: OperationResult[], seen = pos(101)): void {
  rig.input({ kind: "response", response: pushResult(rig.counter(), results, seen) });
}

function queuedMoves(rig: Rig): QueueItem[] {
  return rig.queue().filter((q) => q.kind === "move");
}

test("FR-041, FR-050 (seed 371): a revived edit does not move back a file whose user move is still queued", () => {
  const { rig, edit } = editRig();
  rig.vault.userRename(A_MD, Z_MD);
  rig.deliverEvents();
  assert.equal(queuedMoves(rig).length, 1, "the user's move is queued behind the edit");
  answer(rig, [revivedAt(edit, A_MD)]);
  assert.equal(rig.read(Z_MD), C2, "the local file stays where the user put it");
  assert.equal(rig.read(A_MD), null, "the device does not move it back");
  const bound = rig.bindingOf(F1);
  assert.equal(bound?.path, Z_MD);
  assert.deepEqual(bound?.base, rev("RV"), "the revived revision is the base");
  assert.equal(bound?.tombstone === true, false);
  const [move] = queuedMoves(rig);
  assert.ok(move !== undefined, "the user's move is still queued");
  // The queued move is sent next, from the revived revision, to where the user put the file.
  rig.answerPulls(pos(101));
  const sent = rig.lastOps().find((op) => op.kind === "move");
  assert.ok(sent !== undefined && sent.kind === "move", "the user's move is sent");
  assert.equal(sent.file, F1);
  assert.equal(sent.toPath, Z_MD);
  assert.deepEqual(sent.base, rev("RV"));
});

test("FR-041, FR-050: a revived edit leaves the file at the user's last path when the user moved it twice", () => {
  const { rig, edit } = editRig();
  const y = path("notes/y.md");
  rig.vault.userRename(A_MD, Z_MD);
  rig.deliverEvents();
  rig.vault.userRename(Z_MD, y);
  rig.deliverEvents();
  answer(rig, [revivedAt(edit, A_MD)]);
  assert.equal(rig.read(y), C2);
  assert.equal(rig.read(A_MD), null);
  assert.equal(rig.bindingOf(F1)?.path, y);
  assert.equal(queuedMoves(rig).length, 2, "both of the user's moves are still queued");
});

// Near misses: each keeps the behaviour the device had before this change.

test("near miss, SP-064: with no queued move, a revived edit naming another path moves the local file there", () => {
  const { rig, edit } = editRig();
  answer(rig, [revivedAt(edit, B_MD)]);
  assert.equal(rig.read(B_MD), C2, "the local file follows the acknowledgement");
  assert.equal(rig.read(A_MD), null);
  assert.equal(rig.bindingOf(F1)?.path, B_MD);
  assert.deepEqual(rig.bindingOf(F1)?.base, rev("RV"));
});

test("near miss, FR-044: a revived edit does not move a file whose user move was refused", () => {
  const rig = Rig.synced().ready();
  rig.vault.userRename(A_MD, B_MD);
  rig.deliverEvents();
  rig.vault.userSave(B_MD, text(C2));
  rig.deliverEvents();
  const move = queuedMoves(rig)[0];
  assert.ok(move !== undefined);
  answer(rig, [
    { operationId: move.operationId, outcome: "path-collision", collidingPaths: [B_MD] },
  ]);
  rig.answerPulls(pos(101));
  assert.equal(queuedMoves(rig)[0]?.status, "blocked", "the user's move is refused");
  const edit = rig.queue().find((q) => q.kind === "edit");
  assert.ok(edit !== undefined && edit.status === "sent");
  answer(rig, [revivedAt(edit, A_MD)]);
  assert.equal(rig.read(B_MD), C2, "the refused file stays where the user put it");
  assert.equal(rig.read(A_MD), null);
  assert.equal(rig.bindingOf(F1)?.path, B_MD);
  assert.equal(rig.snapshot().blocked.length, 1, "only a fix of the path clears the item");
});

test("near miss, FR-130: after the device's own move of the file, nothing is queued and a revived edit moves the file", () => {
  const rig = Rig.synced();
  rig.boot();
  // Another device moved F to notes/b.md: the device moves its local file there itself.
  const moved = entry({ seq: 101, path: B_MD, kind: "move", changes: ["path"] });
  rig.input({ kind: "response", response: page(rig.counter(), [moved], { end: pos(101) }) });
  rig.deliverEvents();
  rig.answerPulls(pos(101));
  assert.equal(rig.read(B_MD), C1, "the device moved the local file");
  assert.equal(queuedMoves(rig).length, 0, "the device's own move is not queued");
  rig.vault.userSave(B_MD, text(C2));
  rig.deliverEvents();
  const [edit] = rig.queue();
  assert.ok(edit !== undefined && edit.kind === "edit" && edit.status === "sent");
  answer(rig, [revivedAt(edit, A_MD)]);
  assert.equal(rig.read(A_MD), C2, "the local file follows the acknowledgement");
  assert.equal(rig.read(B_MD), null);
  assert.equal(rig.bindingOf(F1)?.path, A_MD);
});

test("near miss: a queued folder move with the file as a member does not hold the file back", () => {
  const { rig, edit } = editRig();
  rig.vault.userRenameFolder(path("notes"), path("archive"));
  rig.deliverEvents();
  assert.ok(rig.queue().some((q) => q.kind === "folder-move"));
  assert.equal(queuedMoves(rig).length, 0);
  answer(rig, [revivedAt(edit, A_MD)]);
  assert.equal(rig.read(A_MD), C2, "the local file follows the acknowledgement, as before");
  assert.equal(rig.read(path("archive/a.md")), null);
  assert.equal(rig.bindingOf(F1)?.path, A_MD);
});

test("near miss: a move the user makes after the revived acknowledgement starts from the path the file followed to", () => {
  const { rig, edit } = editRig();
  answer(rig, [revivedAt(edit, B_MD)]);
  assert.equal(rig.read(B_MD), C2, "with no queued move, the file follows");
  rig.answerPulls(pos(101));
  rig.vault.userRename(B_MD, Z_MD);
  rig.deliverEvents();
  assert.equal(rig.read(Z_MD), C2);
  assert.equal(rig.bindingOf(F1)?.path, Z_MD);
  const sent = rig.lastOps().find((op) => op.kind === "move");
  assert.ok(sent !== undefined && sent.kind === "move", "the user's later move is sent");
  assert.equal(sent.toPath, Z_MD);
  assert.deepEqual(sent.base, rev("RV"));
  const [move] = queuedMoves(rig);
  assert.equal(move?.derivedFromPath, B_MD);
});

// Seeds 348, 592: the server revived the file at another path than the one the user moved it from.
// The queued move keeps the base it was recorded with (FR-026) and can only come back `move-stale`.

const A2_MD = path("notes/a-RV.md");

test("FR-026, FR-041 (seed 592): a revived edit at a suffixed path moves the file although the user's move is queued", () => {
  const { rig, edit } = editRig();
  rig.vault.userRename(A_MD, Z_MD);
  rig.deliverEvents();
  assert.equal(queuedMoves(rig).length, 1);
  answer(rig, [revivedAt(edit, A2_MD)]);
  assert.equal(rig.read(A2_MD), C2, "the local file follows the acknowledgement");
  assert.equal(rig.read(Z_MD), null, "the user's path is free for another file");
  assert.equal(rig.bindingOf(F1)?.path, A2_MD);
  assert.deepEqual(rig.bindingOf(F1)?.base, rev("RV"));
  const [move] = queuedMoves(rig);
  assert.ok(move !== undefined, "the user's move is still sent");
  assert.notDeepEqual(move.base, rev("RV"), "with the base it was recorded with");
});

test("FR-026, FR-041 (seed 348): the same with edits of the file queued before the move", () => {
  const { rig, edit } = editRig();
  rig.vault.userSave(A_MD, text(C3));
  rig.deliverEvents();
  rig.vault.userRename(A_MD, Z_MD);
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["edit", "edit", "move"],
  );
  answer(rig, [revivedAt(edit, A2_MD)]);
  assert.equal(rig.read(A2_MD), C3, "the local file and its later save follow");
  assert.equal(rig.read(Z_MD), null);
  assert.equal(rig.bindingOf(F1)?.path, A2_MD);
});

test("near miss (seed 371): with edits queued before the move, a revival at the path the user moved from moves nothing", () => {
  const { rig, edit } = editRig();
  rig.vault.userSave(A_MD, text(C3));
  rig.deliverEvents();
  rig.vault.userRename(A_MD, Z_MD);
  rig.deliverEvents();
  answer(rig, [revivedAt(edit, A_MD)]);
  assert.equal(rig.read(Z_MD), C3, "the local file stays where the user put it");
  assert.equal(rig.read(A_MD), null);
  assert.equal(rig.bindingOf(F1)?.path, Z_MD);
});

test("FR-026: a later move starting at the named path does not count when an earlier one does not", () => {
  const { rig, edit } = editRig();
  rig.vault.userRename(A_MD, Z_MD);
  rig.deliverEvents();
  rig.vault.userRename(Z_MD, A_MD);
  rig.deliverEvents();
  const y = path("notes/y.md");
  rig.vault.userRename(A_MD, y);
  rig.deliverEvents();
  assert.equal(queuedMoves(rig).length, 3);
  answer(rig, [revivedAt(edit, Z_MD)]);
  assert.equal(rig.read(Z_MD), C2, "the first queued move starts elsewhere, so the file follows");
  assert.equal(rig.read(y), null);
});
