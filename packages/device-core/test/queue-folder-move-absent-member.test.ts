/**
 * Owner decision Y (2026-11-23, seeds 873, 163, 473, 570): a folder rename does not carry a bound
 * file whose local copy is really absent when the rename is recorded. The file stays bound at its
 * old path with a missing item, and no move or delete of it is sent (FR-044, FR-045, FR-119). The
 * device lists the vault before it records the folder move, so it is the real file that decides:
 * a file that did move is a member whatever the device believed about it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { QueueItem } from "@obsidockd/protocol";
import { ScriptedPathPolicy } from "@obsidockd/protocol/testing";
import {
  A_MD,
  binding,
  C1,
  C2,
  entry,
  F1,
  fileId,
  page,
  path,
  Rig,
  type RigOptions,
  serveContents,
  text,
} from "./harness.js";

const F2 = fileId("F2");
const C_MD = path("notes/c.md");
const ARCHIVE_A = path("archive/a.md");
const ARCHIVE_C = path("archive/c.md");
const OUTSIDE: RigOptions = { paths: new ScriptedPathPolicy({ outsideSyncedSet: ["archive"] }) };

function members(item: QueueItem | undefined): unknown[] {
  return item?.target.kind === "members" ? item.target.members.map((m) => m.target) : [];
}

function renameNotes(rig: Rig): void {
  rig.vault.userRenameFolder(path("notes"), path("archive"));
  rig.deliverEvents();
}

/** F1 and F2 are bound under notes/; F2's local file went with no event while the device ran. */
function oneAbsent(options: RigOptions = {}): Rig {
  const rig = Rig.synced(options, [binding({ fileId: F2, path: C_MD })]).ready();
  rig.vault.evict(C_MD);
  assert.deepEqual(rig.snapshot().missing, [], "the device has not noticed the absence yet");
  return rig;
}

test("decision Y: a bound file really absent at the rename is no member of the folder move", () => {
  const rig = oneAbsent();
  renameNotes(rig);
  const queue = rig.queue();
  assert.deepEqual(
    queue.map((q) => q.kind),
    ["folder-move"],
  );
  assert.deepEqual(members(queue[0]), [{ kind: "file", file: F1 }]);
  assert.equal(rig.bindingOf(F1)?.path, ARCHIVE_A);
  assert.equal(rig.bindingOf(F2)?.path, C_MD, "the absent file stays bound at its old path");
  assert.deepEqual(
    rig.snapshot().missing,
    [{ fileId: F2, path: C_MD, holdId: null }],
    "it is reported missing there; no delete is inferred",
  );
});

test("decision Y: an absent file gets no delete when its folder leaves the synced set", () => {
  const rig = oneAbsent(OUTSIDE);
  renameNotes(rig);
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.target, q.movedOutOfSyncedSet]),
    [["delete", { kind: "file", file: F1 }, true]],
    "only the file that was in the folder is deleted",
  );
  assert.equal(rig.bindingOf(F2)?.path, C_MD);
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F2, path: C_MD, holdId: null }]);
});

test("decision Y: a file the device holds no content of, absent at the rename, stays where it is bound", () => {
  // Seed 163: the file's local bytes became its conflict copy and moved to the copy's path, so
  // the file waits to be fetched (`needsCurrent`) with no local file when the folder is renamed.
  const waiting = binding({ fileId: F2, path: C_MD, needsCurrent: true });
  const rig = new Rig();
  rig.seed([binding({ fileId: F1, path: A_MD }), waiting]);
  rig.vault.seedFile(A_MD, text(C1));
  rig.input({ kind: "start" }, (effect) => effect.kind === "send");
  rig.vault.userRenameFolder(path("notes"), path("archive"));
  rig.deliverEvents((effect) => effect.kind === "transfer");
  const move = rig.queue().find((q) => q.kind === "folder-move");
  assert.deepEqual(members(move), [{ kind: "file", file: F1 }]);
  assert.equal(rig.bindingOf(F2)?.path, C_MD);
});

test("decision Y near miss: a file that did move is a member although a write recorded it missing meanwhile", () => {
  // As seed 18 for one file: a pulled write of F1 finds its local file gone because the user has
  // just renamed its folder, and that rename event is still waiting. F1 is recorded missing at its
  // old path; the listing taken for the rename shows it at the folder's new place.
  const rig = Rig.synced();
  rig.respondTransfer = serveContents(new Map([["R101", C2]]));
  rig.boot();
  const pull = rig.lastSent();
  rig.input(
    {
      kind: "response",
      response: page(pull.nonce.counter, [
        entry({ seq: 101, path: A_MD, content: C2, changes: ["content"] }),
      ]),
    },
    (effect) => effect.kind === "vault-apply",
  );
  rig.vault.userRenameFolder(path("notes"), path("archive"));
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
  rig.input({ kind: "connection-lost" });
  rig.run();
  const move = rig.queue().find((q) => q.kind === "folder-move");
  assert.deepEqual(members(move), [{ kind: "file", file: F1 }]);
  assert.equal(rig.bindingOf(F1)?.path, ARCHIVE_A, "the binding follows the folder");
  assert.deepEqual(rig.snapshot().missing, [], "the file is at its new path, not missing");
  assert.equal(rig.read(ARCHIVE_A), C1, "the file the user moved is untouched");
});

test("decision Y near miss: a member the user deleted right after the folder rename moved with it", () => {
  const rig = Rig.synced({}, [binding({ fileId: F2, path: C_MD })]).ready();
  rig.vault.userRenameFolder(path("notes"), path("archive"));
  rig.vault.userDelete(ARCHIVE_C);
  rig.deliverEvents();
  const queue = rig.queue();
  assert.deepEqual(
    queue.map((q) => q.kind),
    ["folder-move", "delete"],
  );
  assert.deepEqual(members(queue[0]), [
    { kind: "file", file: F1 },
    { kind: "file", file: F2 },
  ]);
  assert.deepEqual(queue[1]?.target, { kind: "file", file: F2 }, "the delete is the user's");
  assert.deepEqual(rig.snapshot().missing, []);
});

test("decision Y near miss: every member is there, so the folder move names them all", () => {
  const rig = Rig.synced({}, [binding({ fileId: F2, path: C_MD })]).ready();
  renameNotes(rig);
  assert.deepEqual(members(rig.queue()[0]), [
    { kind: "file", file: F1 },
    { kind: "file", file: F2 },
  ]);
  assert.deepEqual(rig.snapshot().missing, []);
});

test("decision Y near miss: with every bound file absent, no folder move is sent", () => {
  const rig = Rig.synced().ready();
  rig.vault.seedFile(path("notes/new.md"), text("unknown file"));
  rig.vault.evict(A_MD);
  rig.vault.userRenameFolder(path("notes"), path("archive"));
  rig.deliverEvents();
  const queue = rig.queue();
  assert.ok(!queue.some((q) => q.kind === "folder-move" || q.kind === "move"));
  assert.ok(!queue.some((q) => q.kind === "delete"));
  assert.equal(rig.bindingOf(F1)?.path, A_MD);
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: A_MD, holdId: null }]);
  assert.deepEqual(
    queue.map((q) => [q.kind, q.target]),
    [["create", { kind: "path", path: path("archive/new.md") }]],
    "the unknown file that did move is recorded as a new file",
  );
});
