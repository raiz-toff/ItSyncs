/**
 * Decision BE (FR-045) in every place a rename takes a file from one path outside the synced set
 * to another: a file whose create is still queued, and a file that came with a folder that is
 * itself synced. The rename queues nothing for it: no move, and no delete the user did not make.
 * As for a file deleted there (decisions M, AC and X), a queued create is recorded absent and is
 * still sent, and a bound file leaves the synced set on this device.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { QueueItem } from "@obsidockd/protocol";
import { binding, C1, C2, C3, F1, fileId, path, Rig, text } from "./harness.js";

const F2 = fileId("F2");
const NEW = path("notes/new.md");
const NEWER = path("notes/newer.md");

function setExcluded(rig: Rig, folders: readonly string[]): void {
  rig.capabilities.setRules({ excludedFolders: folders.map((f) => path(f)) });
  rig.input({ kind: "selective-sync-changed" });
  rig.run();
  rig.deliverEvents();
}

const kinds = (rig: Rig, kind: QueueItem["kind"]): QueueItem[] =>
  rig.queue().filter((q) => q.kind === kind);

/** A file created offline at notes/new.md, its create queued, and `notes` then excluded. */
function queuedThenExcluded(): Rig {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userSave(NEW, text(C2));
  rig.deliverEvents();
  assert.equal(kinds(rig, "create").length, 1);
  setExcluded(rig, ["notes"]);
  return rig;
}

test("decision BE: a file with its create queued, renamed inside a folder excluded since, has no delete queued and its create is recorded absent", () => {
  const rig = queuedThenExcluded();
  rig.vault.userRename(NEW, NEWER);
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.foundAbsent]),
    [["create", true]],
  );
  // A save there stays local, and a file found there once the folder is included is a new file.
  rig.vault.userSave(NEWER, text(C3));
  rig.deliverEvents();
  assert.equal(rig.queue().length, 1);
  setExcluded(rig, []);
  assert.deepEqual(kinds(rig, "delete"), []);
  assert.deepEqual(
    kinds(rig, "create").map((q) => q.target),
    [
      { kind: "path", path: NEW },
      { kind: "path", path: NEWER },
    ],
  );
  assert.equal(rig.read(NEWER), C3);
});

test("decision BE: the same for a subfolder renamed inside the excluded folder", () => {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userSave(path("notes/sub/new.md"), text(C2));
  rig.deliverEvents();
  setExcluded(rig, ["notes"]);
  rig.vault.userRenameFolder(path("notes/sub"), path("notes/sub2"));
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.foundAbsent]),
    [["create", true]],
  );
});

test("near miss: a file with its create queued, renamed inside the synced set, queues its move", () => {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userSave(NEW, text(C2));
  rig.deliverEvents();
  rig.vault.userRename(NEW, NEWER);
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.foundAbsent]),
    [
      ["create", undefined],
      ["move", undefined],
    ],
  );
});

test("near miss: a file with its create queued, renamed out of the synced set, has its moved-out delete queued (SP-115, FR-143)", () => {
  const rig = Rig.synced({
    capabilities: { rules: { excludedFolders: [path("secret")] } },
  }).ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userSave(NEW, text(C2));
  rig.deliverEvents();
  rig.vault.userRename(NEW, path("secret/new.md"));
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.movedOutOfSyncedSet]),
    [
      ["create", false],
      ["delete", true],
    ],
  );
});

/** F1 at big/x/a.md and F2 at big/y.md, both synced, and `folders` then excluded. */
function mixedFolder(folders: readonly string[]): Rig {
  const rig = new Rig();
  rig.seed([
    binding({ fileId: F1, path: path("big/x/a.md") }),
    binding({ fileId: F2, path: path("big/y.md") }),
  ]);
  rig.vault.seedFile(path("big/x/a.md"), text(C1));
  rig.vault.seedFile(path("big/y.md"), text(C1));
  rig.ready();
  rig.input({ kind: "connection-lost" });
  setExcluded(rig, folders);
  return rig;
}

test("decision BE: a synced folder renamed into an excluded one deletes only its synced members, not the member already excluded", () => {
  const rig = mixedFolder(["big/x", "secret"]);
  rig.vault.userRenameFolder(path("big"), path("secret/big"));
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.target, q.movedOutOfSyncedSet]),
    [["delete", { kind: "file", file: F2 }, true]],
  );
  assert.equal(rig.bindingOf(F1), undefined);
  assert.equal(
    rig.snapshot().exclusions.find((e) => e.fileId === F1)?.path,
    path("big/x/a.md"),
    "the server file is fetched again when the rules include its path",
  );
});

test("decision BE: a synced folder renamed to another synced one carries no member that is excluded on both sides", () => {
  const rig = mixedFolder(["big/x", "keep/x"]);
  rig.vault.userRenameFolder(path("big"), path("keep"));
  rig.deliverEvents();
  const moved = rig
    .queue()
    .flatMap((q) => (q.target.kind === "members" ? q.target.members.map((m) => m.target) : []));
  assert.deepEqual(moved, [{ kind: "file", file: F2 }]);
  assert.deepEqual(kinds(rig, "delete"), []);
  assert.equal(rig.bindingOf(F1), undefined);
  assert.equal(rig.bindingOf(F2)?.path, path("keep/y.md"));
});

test("near miss: an excluded member that the folder's rename brings into the synced set is still carried", () => {
  const rig = mixedFolder(["big/x"]);
  rig.vault.userRenameFolder(path("big"), path("keep"));
  rig.deliverEvents();
  const moved = rig
    .queue()
    .flatMap((q) => (q.target.kind === "members" ? q.target.members.map((m) => m.target) : []));
  assert.deepEqual(moved, [
    { kind: "file", file: F1 },
    { kind: "file", file: F2 },
  ]);
  assert.equal(rig.bindingOf(F1)?.path, path("keep/x/a.md"));
});
