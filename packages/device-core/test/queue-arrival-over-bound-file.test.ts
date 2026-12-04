/**
 * Owner decision Q, FR-136 (seed 938): the user saves a file and renames its folder onto a path
 * where the device has another synced file bound. The device knew no file at the folder's source,
 * so the rename records no move, and the other file would still look like the holder of the path.
 * The saved file is the one that arrived there, not an edit of the bound file: the bound file is
 * marked as holding nothing at the path (`neverHeld`) and waits for it, and the saved bytes are
 * recorded as a new file. Evidence comes from the events alone, never from the bytes.
 *
 * Near misses: a rename whose members are known moves them and a save of one is its edit; a save
 * with no rename is an edit of the bound file.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { FileId, QueueItem } from "@obsidockd/protocol";
import { neverHeld } from "#src/core.js";
import type { DeviceEffect } from "#src/effects.js";
import {
  A_MD,
  B_MD,
  binding,
  C1,
  C2,
  C9,
  entry,
  F1,
  fileId,
  hashOf,
  page,
  path,
  Rig,
  serveContents,
  text,
} from "./harness.js";

const isKind = (kind: DeviceEffect["kind"]) => (effect: DeviceEffect) => effect.kind === kind;

const Y = fileId("Y1");
const Y_MD = path("y.md");
const NOTES = path("notes");
const ARCHIVE = path("archive");
const ARCHIVE_B = path("archive/b.md");

function eventsWait(rig: Rig): void {
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
}

/** A device stopped in the download of Y, a server file that touches no other path. */
function busy(rig: Rig): void {
  rig.respondTransfer = serveContents(new Map([["R101", C2]]));
  rig.boot();
  const created = entry({ seq: 101, file: Y, path: Y_MD, content: C2, kind: "create" });
  const stopped = rig.input(
    { kind: "response", response: page(rig.counter(), [created]) },
    isKind("transfer"),
  );
  assert.equal(stopped?.kind, "transfer", "Y's download is in flight");
}

function catchUp(rig: Rig): void {
  rig.run();
  rig.deliverEvents();
  rig.deliverEvents();
}

function refs(item: QueueItem): (FileId | "queued")[] {
  const target = item.target;
  if (target.kind === "file") return [target.file];
  if (target.kind === "queued") return ["queued"];
  if (target.kind !== "members") return [];
  return target.members.map((m) => (m.target.kind === "file" ? m.target.file : "queued"));
}

const namesFile = (rig: Rig, file: FileId): QueueItem[] =>
  rig.queue().filter((item) => refs(item).includes(file));

/**
 * F1 is bound and held at archive/b.md, whose local file is gone with no event after the start. The user saves
 * notes/b.md and renames the folder notes to archive while the core is busy.
 */
function saveThenFolderRename(): Rig {
  const rig = new Rig();
  rig.seed([binding({ fileId: F1, path: ARCHIVE_B })]);
  rig.vault.seedFile(ARCHIVE_B, text(C1));
  busy(rig);
  rig.vault.evict(ARCHIVE_B);
  rig.vault.userSave(B_MD, text(C9));
  eventsWait(rig);
  rig.vault.userRenameFolder(NOTES, ARCHIVE);
  eventsWait(rig);
  catchUp(rig);
  return rig;
}

test("FR-136 (seed 938): a save that came to a bound file's path with its folder's rename is a new file, and the bound file holds nothing there", () => {
  const rig = saveThenFolderRename();
  assert.equal(rig.read(ARCHIVE_B), C9, "the user's file is at the path");
  assert.deepEqual(namesFile(rig, F1), [], "nothing is recorded as an edit or move of F1");
  const creates = rig.queue().filter((q) => q.contentHash === hashOf(C9));
  assert.deepEqual(
    creates.map((q) => [q.kind, q.target]),
    [["create", { kind: "path", path: ARCHIVE_B }]],
    "the saved bytes are a new file's create",
  );
  const f1 = rig.bindingOf(F1);
  assert.ok(f1 !== undefined && neverHeld(f1), "F1 holds no content at the path (decision Q)");
  assert.equal(f1.path, ARCHIVE_B, "F1 keeps its path and is fetched once the path is free");
  assert.deepEqual(rig.snapshot().missing, [], "F1 is not reported missing");
});

test("FR-136 (seed 938): the same holds when the scan the rename calls for finds the file first", () => {
  // The scan lists the saved file at the bound path while the save still waits as a vault event.
  const rig = new Rig();
  rig.seed([binding({ fileId: F1, path: ARCHIVE_B })]);
  rig.vault.seedFile(ARCHIVE_B, text(C1));
  busy(rig);
  rig.vault.evict(ARCHIVE_B);
  rig.vault.userSave(B_MD, text(C9));
  rig.vault.userRenameFolder(NOTES, ARCHIVE);
  eventsWait(rig);
  catchUp(rig);
  assert.deepEqual(namesFile(rig, F1), [], "no edit of F1 is recorded");
  assert.equal(
    rig.queue().filter((q) => q.kind === "create" && q.contentHash === hashOf(C9)).length,
    1,
    "the saved bytes are recorded once, as a create",
  );
});

test("FR-136: a folder rename whose members are known still moves them, and a save of one is its edit", () => {
  const rig = new Rig();
  rig.seed([binding({ fileId: F1, path: B_MD })]);
  rig.vault.seedFile(B_MD, text(C1));
  busy(rig);
  rig.vault.userSave(B_MD, text(C9));
  eventsWait(rig);
  rig.vault.userRenameFolder(NOTES, ARCHIVE);
  eventsWait(rig);
  catchUp(rig);
  const f1 = rig.bindingOf(F1);
  assert.ok(f1 !== undefined && !neverHeld(f1), "F1 holds its file");
  assert.equal(f1.path, ARCHIVE_B);
  assert.deepEqual(
    namesFile(rig, F1).map((q) => [q.kind, q.contentHash === hashOf(C9) ? "C9" : null]),
    [
      ["folder-move", null],
      ["edit", "C9"],
    ],
    "the folder move and F1's edit",
  );
  assert.deepEqual(
    rig.queue().filter((q) => q.kind === "create"),
    [],
    "no new file is recorded",
  );
});

test("FR-136: a save of a bound file with no rename is still an edit of it", () => {
  const rig = Rig.synced();
  busy(rig);
  rig.vault.userSave(A_MD, text(C9));
  eventsWait(rig);
  catchUp(rig);
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, refs(q)]),
    [["edit", [F1]]],
  );
  const f1 = rig.bindingOf(F1);
  assert.ok(f1 !== undefined && !neverHeld(f1));
});
