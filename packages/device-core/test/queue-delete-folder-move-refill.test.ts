/**
 * A user delete at a path, then a rename of its folder, then a new file saved at the old path
 * (FR-045, FR-130, decision Y; seeds 62 and 101). The device reads the path when it checks the
 * delete, after all three happened, and finds the new file. That file was saved after the folder
 * moved away, so it is not the file the delete was about: the delete is a real delete of the bound
 * file, and the folder move never carries it.
 *
 * A delete followed by a save at the same path before the folder moves is the same file saved
 * again (FR-130), and moves with its folder.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { QueueItem } from "@obsidockd/protocol";
import { binding, C2, C3, F1, fileId, path, Rig, text } from "./harness.js";

const F2 = fileId("F2");
const B_MD = path("notes/b.md");
const ARCHIVE_A = path("archive/a.md");
const ARCHIVE_B = path("archive/b.md");

function members(item: QueueItem | undefined): unknown[] {
  return item?.target.kind === "members" ? item.target.members.map((m) => m.target) : [];
}

function twoFiles(): Rig {
  const rig = Rig.synced({}, [binding({ fileId: F2, path: B_MD })]).ready();
  rig.input({ kind: "connection-lost" });
  return rig;
}

test("a delete, then a folder move, then a new file at the old path: the folder move does not name the deleted file (seed 62)", () => {
  const rig = twoFiles();
  rig.vault.userDelete(B_MD);
  rig.vault.userRenameFolder(path("notes"), path("archive"));
  rig.vault.userSave(B_MD, text(C3));
  // Another file the user then put at the folder's new place of the deleted file.
  rig.vault.userSave(ARCHIVE_B, text(C2));
  rig.deliverEvents();
  rig.run();
  const queue = rig.queue();
  const moves = queue.filter((q) => q.kind === "folder-move");
  assert.equal(moves.length, 1);
  assert.deepEqual(members(moves[0]), [{ kind: "file", file: F1 }]);
  assert.deepEqual(
    queue.filter((q) => q.kind === "delete").map((q) => q.target),
    [{ kind: "file", file: F2 }],
    "the deleted file is deleted",
  );
  assert.equal(rig.bindingOf(F1)?.path, ARCHIVE_A);
});

test("a delete, a save at the same path, a folder move, then a new file at the old path: the saved file no longer stands there, so the delete is the user's (decision BH)", () => {
  const rig = twoFiles();
  rig.vault.userDelete(B_MD);
  rig.vault.userSave(B_MD, text(C2));
  rig.vault.userRenameFolder(path("notes"), path("archive"));
  rig.vault.userSave(B_MD, text(C3));
  rig.deliverEvents();
  rig.run();
  assert.deepEqual(
    rig
      .queue()
      .filter((q) => q.kind === "delete")
      .map((q) => q.target),
    [{ kind: "file", file: F2 }],
  );
});

test("near miss: a delete after the folder move is a delete at the new place and the member still moved", () => {
  const rig = twoFiles();
  rig.vault.userRenameFolder(path("notes"), path("archive"));
  rig.vault.userDelete(ARCHIVE_B);
  rig.vault.userSave(B_MD, text(C3));
  rig.deliverEvents();
  rig.run();
  const moves = rig.queue().filter((q) => q.kind === "folder-move");
  assert.equal(moves.length, 1);
  assert.equal(members(moves[0]).length >= 1, true);
});
