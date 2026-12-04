/**
 * Seed 101 at 167 actions (INV-7 `no-provenance`), orchestrator ruling extending owner decision Y:
 * a folder rename does not carry a queued create whose local file is not at the member's target in
 * the listing taken for the rename. The create stays where it was and its own create handles it
 * (decision AH finds it absent if the file is really gone); no move of it is sent (FR-044, FR-045).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { QueueItem } from "@obsidockd/protocol";
import { A_MD, binding, C1, C2, F1, path, Rig, text } from "./harness.js";

const C_MD = path("notes/c.md");
const ARCHIVE_A = path("archive/a.md");
const ARCHIVE_C = path("archive/c.md");

function members(item: QueueItem | undefined): unknown[] {
  return item?.target.kind === "members" ? item.target.members.map((m) => m.target) : [];
}

function memberPaths(item: QueueItem | undefined): unknown[] {
  return item?.target.kind === "members" ? item.target.members.map((m) => m.toPath) : [];
}

/** F1 is bound at notes/a.md and the user's new file at notes/c.md is a queued create. */
function withCreate(): { rig: Rig; create: QueueItem } {
  const rig = Rig.synced().ready();
  rig.vault.userSave(C_MD, text(C2));
  rig.deliverEvents();
  const create = rig.queue().find((q) => q.kind === "create");
  assert.ok(create !== undefined, "the new file is a queued create");
  return { rig, create };
}

function renameNotes(rig: Rig): void {
  rig.vault.userRenameFolder(path("notes"), path("archive"));
  rig.deliverEvents();
}

test("decision Y, seed 101: a queued create whose file is not at the target in the listing is no member of the folder move", () => {
  const { rig, create } = withCreate();
  rig.vault.evict(C_MD);
  renameNotes(rig);
  const move = rig.queue().find((q) => q.kind === "folder-move");
  assert.deepEqual(members(move), [{ kind: "file", file: F1 }]);
  assert.deepEqual(memberPaths(move), [ARCHIVE_A]);
  const kept = rig.queue().find((q) => q.operationId === create.operationId);
  assert.deepEqual(kept?.target, { kind: "path", path: C_MD }, "the create stays where it was");
});

test("decision Y near miss: a queued create whose file is listed at the target moves with the folder", () => {
  const { rig, create } = withCreate();
  renameNotes(rig);
  const move = rig.queue().find((q) => q.kind === "folder-move");
  assert.deepEqual(members(move), [
    { kind: "file", file: F1 },
    { kind: "queued", operationId: create.operationId },
  ]);
  assert.deepEqual(memberPaths(move), [ARCHIVE_A, ARCHIVE_C]);
});

test("decision Y near miss: the bound file still moves when it is the only member", () => {
  const rig = Rig.synced({}, [binding({ fileId: F1, path: A_MD })]).ready();
  rig.vault.seedFile(A_MD, text(C1));
  renameNotes(rig);
  const move = rig.queue().find((q) => q.kind === "folder-move");
  assert.deepEqual(members(move), [{ kind: "file", file: F1 }]);
});
