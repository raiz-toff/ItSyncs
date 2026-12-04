/**
 * Near misses of the fix for decision BE (audit R1, `audit-rename-inside-excluded-folder.test.ts`):
 * a rename whose source and target are both outside the synced set records nothing. The other
 * three cases are unchanged: out of the synced set (FR-045, SP-115), into it, and inside it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { QueueItem } from "@obsidockd/protocol";
import { A_MD, binding, C1, C2, F1, fileId, path, Rig, text } from "./harness.js";

const F2 = fileId("F2");

function setExcluded(rig: Rig, folders: readonly string[]): void {
  rig.capabilities.setRules({ excludedFolders: folders.map((f) => path(f)) });
  rig.input({ kind: "selective-sync-changed" });
  rig.run();
}

const kinds = (rig: Rig, kind: QueueItem["kind"]): QueueItem[] =>
  rig.queue().filter((q) => q.kind === kind);

test("near miss: a rename from a synced path into an excluded folder queues one moved-out delete", () => {
  const rig = Rig.synced({
    capabilities: { rules: { excludedFolders: [path("secret")] } },
  }).ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userRename(A_MD, path("secret/a.md"));
  rig.deliverEvents();
  rig.run();
  const deletes = kinds(rig, "delete");
  assert.equal(deletes.length, 1);
  assert.deepEqual(deletes[0]?.target, { kind: "file", file: F1 });
  assert.equal(deletes[0]?.movedOutOfSyncedSet, true);
  assert.deepEqual(kinds(rig, "move"), []);
});

test("near miss: a rename from a synced path to another synced path is still a move", () => {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userRename(A_MD, path("notes/renamed.md"));
  rig.deliverEvents();
  rig.run();
  assert.equal(kinds(rig, "move").length, 1);
  assert.deepEqual(kinds(rig, "delete"), []);
});

test("near miss: a folder rename from a synced folder into an excluded folder queues one moved-out delete per member", () => {
  const rig = new Rig({
    capabilities: { rules: { excludedFolders: [path("secret")] } },
  });
  const a = path("big/sub/a.md");
  const b = path("big/sub/b.md");
  rig.seed([binding({ fileId: F1, path: a }), binding({ fileId: F2, path: b })]);
  rig.vault.seedFile(a, text(C1));
  rig.vault.seedFile(b, text(C1));
  rig.ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userRenameFolder(path("big/sub"), path("secret/sub"));
  rig.deliverEvents();
  rig.run();
  const deletes = kinds(rig, "delete");
  assert.equal(deletes.length, 2);
  assert.deepEqual(
    deletes.map((q) => q.movedOutOfSyncedSet),
    [true, true],
  );
  assert.deepEqual(
    deletes.map((q) => q.target).sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y))),
    [
      { kind: "file", file: F1 },
      { kind: "file", file: F2 },
    ],
  );
  assert.deepEqual(kinds(rig, "folder-move"), []);
});

test("pinned (unchanged by the fix): a rename from inside an excluded folder to a synced path", () => {
  const rig = Rig.synced({
    capabilities: { rules: { excludedFolders: [path("notes")] } },
  }).ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userRename(A_MD, path("keep/a.md"));
  rig.deliverEvents();
  rig.run();
  // Today the rename is an ordinary move: no delete, the binding follows the file.
  assert.deepEqual(kinds(rig, "delete"), []);
  const moves = kinds(rig, "move");
  assert.equal(moves.length, 1);
  assert.equal(moves[0]?.movedOutOfSyncedSet, false);
  assert.equal(rig.bindingOf(F1)?.path, path("keep/a.md"));
});

test("decision BE: a rename inside a folder excluded and then lifted queues no delete at any point", () => {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  setExcluded(rig, ["notes"]);
  const renamed = path("notes/renamed.md");
  rig.vault.userRename(A_MD, renamed);
  rig.deliverEvents();
  rig.run();
  assert.deepEqual(kinds(rig, "delete"), [], "no delete after the rename");
  rig.capabilities.setRules({ excludedFolders: [] });
  rig.input({ kind: "selective-sync-changed" });
  rig.run();
  rig.deliverEvents();
  rig.run();
  assert.deepEqual(kinds(rig, "delete"), [], "no delete after the exclusion is lifted");
  // What the device does instead: it stops tracking the file, so the local file at the new path is
  // sent as a new file and the server file is fetched again at its old path. Nothing is deleted.
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.target]),
    [["create", { kind: "path", path: renamed }]],
  );
  assert.equal(rig.bindingOf(F1)?.path, A_MD);
});

test("decision BE (seed 448): a file with a queued edit, renamed inside a folder excluded afterwards, keeps its binding at the old path, reported missing, as one deleted there", () => {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  rig.run();
  const queuedBefore = rig.queue().length;
  assert.equal(queuedBefore, 1);
  setExcluded(rig, ["notes"]);
  rig.vault.userRename(A_MD, path("notes/c.md"));
  rig.deliverEvents();
  rig.run();
  assert.deepEqual(kinds(rig, "delete"), []);
  assert.deepEqual(kinds(rig, "move"), []);
  assert.equal(rig.queue().length, queuedBefore);
  assert.equal(rig.bindingOf(F1)?.path, A_MD);
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: A_MD, holdId: null }]);
});

test("decision BE: a file with nothing queued, renamed inside an excluded folder, ends its binding and queues nothing", () => {
  const rig = Rig.synced({
    capabilities: { rules: { excludedFolders: [path("notes")] } },
  }).ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userRename(A_MD, path("notes/c.md"));
  rig.deliverEvents();
  rig.run();
  assert.deepEqual(rig.queue(), []);
  assert.equal(rig.bindingOf(F1), undefined);
  assert.deepEqual(rig.snapshot().missing, []);
});

test("decision BE (seed 599): a rename of an unbound local file inside an excluded folder queues nothing", () => {
  const rig = Rig.synced({
    capabilities: { rules: { excludedFolders: [path("notes")] } },
  }).ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userSave(path("notes/new.md"), text(C2));
  rig.deliverEvents();
  rig.vault.userRename(path("notes/new.md"), path("notes/newer.md"));
  rig.deliverEvents();
  rig.run();
  assert.deepEqual(rig.queue(), []);
});

test("decision BE (seed 759): a file with a queued move, renamed inside an excluded folder, keeps its binding and is recorded missing at the old path", () => {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userRename(A_MD, path("notes/b.md"));
  rig.deliverEvents();
  rig.run();
  assert.equal(kinds(rig, "move").length, 1);
  setExcluded(rig, ["notes"]);
  rig.vault.userRename(path("notes/b.md"), path("notes/c.md"));
  rig.deliverEvents();
  rig.run();
  assert.deepEqual(kinds(rig, "delete"), []);
  assert.equal(kinds(rig, "move").length, 1, "the queued move is the only move");
  assert.equal(rig.bindingOf(F1)?.path, path("notes/b.md"));
  assert.deepEqual(rig.snapshot().missing, [
    { fileId: F1, path: path("notes/b.md"), holdId: null },
  ]);
});
