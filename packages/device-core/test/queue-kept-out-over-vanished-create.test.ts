/**
 * FR-045, FR-119 (seed 309): a queued create's file vanished while the device was down. The user
 * then moves a synced file onto that path, out of the synced set, so the device keeps it there
 * unsynced, and later renames it back into the set. That rename is about the kept-out file, which
 * comes back as a new file; it is never a move of the queued create, whose file is not there.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { A_MD, C1, C2, F1, hashOf, path, Rig, text } from "./harness.js";

const ARCHIVE_N = path("archive/n.md");
const N_MD = path("notes/n.md");
const Z_MD = path("notes/z.md");

function exclude(rig: Rig, folders: readonly string[]): void {
  rig.capabilities.setRules({ excludedFolders: folders.map((f) => path(f)) });
  rig.input({ kind: "selective-sync-changed" });
  rig.run();
}

/** A queued create at `archive/n.md` whose file vanished while down; `archive` is then excluded. */
function vanishedCreateThenExcluded(): Rig {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userSave(ARCHIVE_N, text(C2));
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["create"],
  );
  rig.crash();
  rig.vault.userDelete(ARCHIVE_N);
  rig.vault.settle();
  rig.vault.takeEvents();
  rig.boot();
  rig.input({ kind: "connection-lost" });
  exclude(rig, ["archive"]);
  return rig;
}

test("FR-045: a kept-out file renamed back into the synced set from a vanished create's path is a new file, not a move of the create (seed 309)", () => {
  const rig = vanishedCreateThenExcluded();
  // The user moves synced F1 out of the set, onto the vanished create's path.
  rig.vault.userRename(A_MD, ARCHIVE_N);
  rig.deliverEvents();
  assert.deepEqual(
    rig.snapshot().exclusions.map((e) => [e.fileId, e.path, e.kind]),
    [[F1, ARCHIVE_N, "excluded"]],
    "the moved-out file is kept there unsynced",
  );
  // A save of the kept-out file there is not the vanished create's file coming back.
  rig.vault.userSave(ARCHIVE_N, text(C1));
  rig.deliverEvents();
  // The user brings it back under a new name.
  rig.vault.userRename(ARCHIVE_N, Z_MD);
  rig.deliverEvents();
  rig.run();
  assert.equal(rig.read(Z_MD), C1);
  assert.ok(
    rig.queue().every((q) => q.kind !== "move" && q.kind !== "folder-move"),
    `no move is queued: ${rig.queue().map((q) => q.kind)}`,
  );
  const creates = rig.queue().filter((q) => q.kind === "create");
  assert.deepEqual(
    creates.map((q) => [q.target, q.contentHash]),
    [
      [{ kind: "path", path: ARCHIVE_N }, hashOf(C2)],
      [{ kind: "path", path: Z_MD }, hashOf(C1)],
    ],
    "the vanished create stays as it was, and the returned file is a new create",
  );
  assert.deepEqual(rig.snapshot().exclusions, [], "the exclusion ends when the file comes back");
});

test("near miss: a rename of a queued create whose file is there is a move of that create", () => {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userSave(N_MD, text(C2));
  rig.deliverEvents();
  rig.crash();
  rig.boot();
  rig.input({ kind: "connection-lost" });
  rig.vault.userRename(N_MD, Z_MD);
  rig.deliverEvents();
  rig.run();
  const [create, move] = rig.queue();
  assert.ok(create?.kind === "create" && move?.kind === "move");
  assert.ok(move.target.kind === "members");
  assert.deepEqual(move.target.members[0]?.target, {
    kind: "queued",
    operationId: create.operationId,
  });
});

test("FR-045, FR-119: the same when the file went out with its folder and was saved there before the device recorded the rename (seed 309)", () => {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userSave(path("archive/a.md"), text(C2));
  rig.deliverEvents();
  rig.crash();
  rig.vault.userDelete(path("archive/a.md"));
  rig.vault.settle();
  rig.vault.takeEvents();
  rig.boot();
  rig.input({ kind: "connection-lost" });
  exclude(rig, ["archive"]);
  // The folder goes out of the set, and the user saves the file there, while the device is still
  // recording an earlier save: both events wait.
  rig.vault.userSave(path("inbox.md"), text("another file"));
  rig.vault.userRenameFolder(path("notes"), path("archive"));
  rig.vault.userSave(path("archive/a.md"), text(C1));
  rig.deliverEvents();
  rig.run();
  rig.vault.userRename(path("archive/a.md"), Z_MD);
  rig.deliverEvents();
  rig.run();
  assert.ok(
    rig.queue().every((q) => q.kind !== "move" && q.kind !== "folder-move"),
    `no move is queued: ${rig.queue().map((q) => q.kind)}`,
  );
  const creates = rig
    .queue()
    .filter((q) => q.kind === "create" && q.contentHash !== hashOf("another file"));
  assert.deepEqual(
    creates.map((q) => [q.target, q.contentHash]),
    [
      [{ kind: "path", path: path("archive/a.md") }, hashOf(C2)],
      [{ kind: "path", path: Z_MD }, hashOf(C1)],
    ],
  );
});

test("FR-119: a rename from a vanished create's path of a file no event announced is a new file, not a move of the create (seed 309)", () => {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userSave(N_MD, text(C2));
  rig.deliverEvents();
  rig.crash();
  rig.vault.userDelete(N_MD);
  rig.vault.settle();
  rig.vault.takeEvents();
  rig.boot();
  rig.input({ kind: "connection-lost" });
  // A file comes to the path with no event the device can act on, and the user renames it.
  rig.vault.seedFile(N_MD, text(C1));
  rig.vault.userRename(N_MD, Z_MD);
  rig.deliverEvents();
  rig.run();
  assert.ok(
    rig.queue().every((q) => q.kind !== "move" && q.kind !== "folder-move"),
    `no move is queued: ${rig.queue().map((q) => q.kind)}`,
  );
  assert.deepEqual(
    rig
      .queue()
      .filter((q) => q.kind === "create")
      .map((q) => [q.target, q.contentHash]),
    [
      [{ kind: "path", path: N_MD }, hashOf(C2)],
      [{ kind: "path", path: Z_MD }, hashOf(C1)],
    ],
  );
});
