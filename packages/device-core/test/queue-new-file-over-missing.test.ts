/**
 * Owner decision AA (2026-11-23, seeds 228, 9, 69, 85, 200, 248, 711): the device is running and
 * reports bound file F missing at a path (its local file went with no delete event). A save there,
 * or a move of another file onto that path, is a new file: it is sent as a create, never as an edit
 * or a move of F, and F keeps its missing item. Decision F2 is unchanged: a file the startup scan
 * finds at the path of a file that left while the device was down is that file's content.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  A_MD,
  B_MD,
  binding,
  C2,
  C3,
  C9,
  F1,
  fileId,
  hashOf,
  path,
  pushResult,
  Rig,
  text,
} from "./harness.js";

const F2 = fileId("F2");
const Z_MD = path("notes/z.md");
const MISSING_F1 = [{ fileId: F1, path: A_MD, holdId: null }];

/** F1's local file went while the device was down; the running device reports it missing. */
function missingWhileRunning(extra: readonly ReturnType<typeof binding>[] = []): Rig {
  const rig = Rig.synced({}, extra);
  rig.vault.evict(A_MD);
  rig.ready();
  assert.deepEqual(rig.snapshot().missing, MISSING_F1);
  rig.input({ kind: "connection-lost" });
  return rig;
}

function ofFile(rig: Rig, file: typeof F1) {
  return rig.queue().filter((q) => {
    if (q.target.kind === "file") return q.target.file === file;
    if (q.target.kind !== "members") return false;
    return q.target.members.some((m) => m.target.kind === "file" && m.target.file === file);
  });
}

test("decision AA: a save at a missing file's path is a new file, sent as a create", () => {
  const rig = missingWhileRunning();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.target, q.contentHash]),
    [["create", { kind: "path", path: A_MD }, hashOf(C2)]],
  );
  assert.deepEqual(rig.snapshot().missing, MISSING_F1, "F keeps its missing item");
  rig.vault.userSave(A_MD, text(C3));
  rig.deliverEvents();
  const queue = rig.queue();
  assert.deepEqual(
    queue.map((q) => [q.kind, q.target.kind, q.contentHash]),
    [
      ["create", "path", hashOf(C2)],
      ["edit", "queued", hashOf(C3)],
    ],
    "a later save continues the new file",
  );
  assert.deepEqual(ofFile(rig, F1), [], "nothing is recorded for the missing file");
  assert.deepEqual(rig.snapshot().missing, MISSING_F1);
});

test("decision AA: a new file moved onto a missing file's path stays its own create", () => {
  const rig = missingWhileRunning();
  rig.vault.userSave(B_MD, text(C2));
  rig.deliverEvents();
  rig.vault.userRename(B_MD, A_MD);
  rig.deliverEvents();
  rig.vault.userSave(A_MD, text(C3));
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.target.kind]),
    [
      ["create", "path"],
      ["move", "members"],
      ["edit", "queued"],
    ],
  );
  assert.deepEqual(ofFile(rig, F1), [], "no edit or move of the missing file");
  assert.deepEqual(rig.snapshot().missing, MISSING_F1);
  assert.equal(rig.bindingOf(F1)?.path, A_MD);
});

test("decision AA: a file the device has no record of, moved onto a missing file's path, is a new file", () => {
  const rig = missingWhileRunning();
  // A rename from a path the device knows no file at: the file there was never recorded.
  rig.vault.seedFile(Z_MD, text(C9));
  rig.vault.userRename(Z_MD, A_MD);
  rig.deliverEvents();
  const queue = rig.queue().filter((q) => q.contentHash === hashOf(C9));
  assert.deepEqual(
    queue.map((q) => [q.kind, q.target]),
    [["create", { kind: "path", path: A_MD }]],
  );
  assert.deepEqual(ofFile(rig, F1), []);
  assert.deepEqual(rig.snapshot().missing, MISSING_F1);
});

test("decision AA: a synced file moved onto a missing file's path is moved as itself", () => {
  const rig = missingWhileRunning([binding({ fileId: F2, path: B_MD })]);
  rig.vault.userRename(B_MD, A_MD);
  rig.deliverEvents();
  rig.vault.userSave(A_MD, text(C3));
  rig.deliverEvents();
  const ofMoved = ofFile(rig, F2).map((q) => q.operationId);
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, ofMoved.includes(q.operationId)]),
    [
      ["move", true],
      ["edit", true],
    ],
    "the move and the save are the moved file's",
  );
  assert.deepEqual(ofFile(rig, F1), []);
  assert.deepEqual(rig.snapshot().missing, MISSING_F1, "the missing file keeps its item");
  assert.equal(rig.bindingOf(F1)?.path, A_MD);
});

test("decision AA: deleting or renaming the new file never deletes or moves the missing file", () => {
  const renamed = missingWhileRunning();
  renamed.vault.userSave(A_MD, text(C2));
  renamed.deliverEvents();
  renamed.vault.userRename(A_MD, Z_MD);
  renamed.deliverEvents();
  assert.deepEqual(
    renamed.queue().map((q) => [q.kind, q.target.kind]),
    [
      ["create", "path"],
      ["move", "members"],
    ],
  );
  assert.deepEqual(ofFile(renamed, F1), [], "the rename moved the new file");
  assert.deepEqual(renamed.snapshot().missing, MISSING_F1);
  assert.equal(renamed.bindingOf(F1)?.path, A_MD);

  const deleted = missingWhileRunning();
  deleted.vault.userSave(A_MD, text(C2));
  deleted.deliverEvents();
  deleted.vault.userDelete(A_MD);
  deleted.deliverEvents();
  assert.deepEqual(ofFile(deleted, F1), [], "no delete of the missing file is sent");
  assert.deepEqual(deleted.snapshot().missing, MISSING_F1);
});

test("decision AA: after a restart the new file still holds the path and the missing file stays missing", () => {
  const rig = missingWhileRunning();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  rig.crash();
  rig.vault.userSave(A_MD, text(C3));
  rig.vault.settle();
  rig.vault.takeEvents();
  rig.boot();
  rig.input({ kind: "connection-lost" });
  rig.run();
  assert.deepEqual(rig.snapshot().missing, MISSING_F1, "the file there is not F returning");
  assert.deepEqual(ofFile(rig, F1), []);
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.target.kind, q.contentHash]),
    [
      ["create", "path", hashOf(C2)],
      ["edit", "queued", hashOf(C3)],
    ],
    "the save made while down continues the new file",
  );
});

test("decision AA near miss (F2 unchanged): a file found at the path by the startup scan is the missing file returning", () => {
  const rig = missingWhileRunning();
  rig.crash();
  rig.vault.userSave(A_MD, text(C2));
  rig.vault.settle();
  rig.vault.takeEvents();
  rig.boot();
  rig.input({ kind: "connection-lost" });
  rig.run();
  assert.deepEqual(rig.snapshot().missing, [], "FR-119: the file returned");
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.target, q.contentHash]),
    [["edit", { kind: "file", file: F1 }, hashOf(C2)]],
  );
});

test("decision AA near miss: the file is there, so a save is its edit", () => {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.target]),
    [["edit", { kind: "file", file: F1 }]],
  );
  assert.equal(rig.read(A_MD), C2);
});

test("decision AA: a save at the path of a file whose delete is held is a new file", () => {
  // Seed 69: the user deleted F, the server holds the delete (FR-074), and the user saves a new
  // file at the path while the owner decides.
  const rig = Rig.synced().ready();
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  const del = rig.lastOps()[0];
  assert.equal(del?.kind, "delete");
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      { operationId: del.operationId, outcome: "delete-held", holdId: "H1" as never, file: F1 },
    ]),
  });
  rig.answerPulls();
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: A_MD, holdId: "H1" }]);
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  const saved = rig.queue().filter((q) => q.contentHash === hashOf(C2));
  assert.deepEqual(
    saved.map((q) => [q.kind, q.target]),
    [["create", { kind: "path", path: A_MD }]],
  );
  assert.deepEqual(ofFile(rig, F1), [], "nothing is recorded for the file whose delete is held");
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: A_MD, holdId: "H1" }]);
});

/** The user deleted F, the server holds the delete (FR-074): its missing item names the hold. */
const HELD_F1 = [{ fileId: F1, path: A_MD, holdId: "H1" as never }];

/**
 * F is a file the device holds only from the server, so before this rule it came before a queued
 * create at its path (`heldOverCreate`).
 */
function deleteHeld(extra: readonly ReturnType<typeof binding>[] = []): Rig {
  const rig = Rig.synced({}, extra).ready();
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  const del = rig.lastOps()[0];
  assert.equal(del?.kind, "delete");
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      { operationId: del.operationId, outcome: "delete-held", holdId: "H1" as never, file: F1 },
    ]),
  });
  rig.answerPulls();
  assert.deepEqual(rig.snapshot().missing, HELD_F1);
  assert.equal(rig.bindingOf(F1)?.lastAck, null);
  rig.input({ kind: "connection-lost" });
  return rig;
}

test("FR-074 (seed 1921): renaming the new file at the path of a held delete moves the new file", () => {
  const rig = deleteHeld();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  rig.vault.userRename(A_MD, Z_MD);
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.target.kind]),
    [
      ["create", "path"],
      ["move", "members"],
    ],
  );
  assert.deepEqual(ofFile(rig, F1), [], "the user never moved the file whose delete is held");
  assert.deepEqual(rig.snapshot().missing, HELD_F1);
  assert.equal(rig.bindingOf(F1)?.path, A_MD);
});

test("FR-074 (seed 1921): an unrecorded file renamed from the path of a held delete is a new file", () => {
  const rig = deleteHeld();
  rig.vault.seedFile(A_MD, text(C9));
  rig.vault.userRename(A_MD, Z_MD);
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.target]),
    [["create", { kind: "path", path: Z_MD }]],
  );
  assert.deepEqual(rig.snapshot().missing, HELD_F1);
  assert.equal(rig.bindingOf(F1)?.path, A_MD);
});

test("FR-074 (seed 1921): a folder rename over a held delete moves the new file and not the held one", () => {
  const rig = deleteHeld([binding({ fileId: F2, path: B_MD })]);
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  rig.vault.userRenameFolder(path("notes"), path("moved"));
  rig.deliverEvents();
  assert.deepEqual(ofFile(rig, F1), [], "the file whose delete is held is no member");
  const moved = rig.queue().filter((q) => q.target.kind === "members");
  assert.deepEqual(
    moved.map((q) => [q.kind, q.target.kind === "members" ? q.target.members.length : 0]),
    [["folder-move", 2]],
  );
  assert.deepEqual(rig.snapshot().missing, HELD_F1);
});

test("FR-074 (seed 1921): deleting the new file at the path of a held delete deletes the new file only", () => {
  const rig = deleteHeld();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  assert.deepEqual(ofFile(rig, F1), []);
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.target.kind]),
    [
      ["create", "path"],
      ["delete", "queued"],
    ],
  );
  assert.deepEqual(rig.snapshot().missing, HELD_F1);
});

test("FR-074 (seed 1921): the events wait for the answer that holds the delete and are still the new file's", () => {
  for (const gesture of ["rename", "delete", "folder"] as const) {
    const rig = Rig.synced().ready();
    rig.vault.userDelete(A_MD);
    rig.deliverEvents();
    const del = rig.lastOps()[0];
    assert.equal(del?.kind, "delete");
    rig.vault.userSave(A_MD, text(C2));
    rig.deliverEvents();
    // The gesture reaches the core before the answer, and is recorded after it.
    if (gesture === "rename") rig.vault.userRename(A_MD, Z_MD);
    else if (gesture === "delete") rig.vault.userDelete(A_MD);
    else rig.vault.userRenameFolder(path("notes"), path("moved"));
    rig.vault.settle();
    const events = rig.vault.takeEvents();
    const response = pushResult(rig.counter(), [
      { operationId: del.operationId, outcome: "delete-held", holdId: "H1" as never, file: F1 },
    ]);
    const open = rig.input({ kind: "response", response }, (e) => e.kind === "device-commit");
    assert.equal(open?.kind, "device-commit");
    for (const event of events) rig.step({ kind: "vault-event", event });
    rig.run();
    rig.input({ kind: "connection-lost" });
    rig.run();
    assert.deepEqual(rig.snapshot().missing, HELD_F1, gesture);
    assert.deepEqual(ofFile(rig, F1), [], gesture);
    assert.equal(rig.bindingOf(F1)?.path, A_MD, gesture);
  }
});

test("FR-074 near miss: a file not deleted is moved by its own rename beside a held delete", () => {
  const rig = deleteHeld([binding({ fileId: F2, path: B_MD })]);
  rig.vault.userRename(B_MD, Z_MD);
  rig.deliverEvents();
  assert.deepEqual(
    ofFile(rig, F2).map((q) => q.kind),
    ["move"],
  );
  assert.deepEqual(ofFile(rig, F1), []);
});
