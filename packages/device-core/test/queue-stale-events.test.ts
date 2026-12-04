/**
 * Vault events that waited while the core was busy are recorded against the file they were about,
 * not against whatever the vault holds at their path when they are processed (FR-136, FR-002,
 * FR-050, FR-130).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { VaultPath } from "@obsidockd/protocol";
import type { DeviceEffect } from "#src/effects.js";
import {
  A_MD,
  B_MD,
  C1,
  C2,
  C3,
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

const X = fileId("X1");
const INBOX = path("inbox.md");

/** Hands every due vault event to the core as an input, without performing anything. */
function eventsWait(rig: Rig): void {
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
}

/** A ready device that cannot reach the server, so recorded items stay `recorded`. */
function offline(rig: Rig): Rig {
  rig.ready();
  rig.input({ kind: "connection-lost" });
  return rig;
}

/** A device pulling server file X, new to it, at `at`, stopped before the download. */
function downloadingX(at: VaultPath): Rig {
  const rig = Rig.synced();
  rig.respondTransfer = serveContents(new Map([["R101", C2]]));
  rig.boot();
  const created = entry({ seq: 101, file: X, path: at, content: C2, kind: "create" });
  const stopped = rig.input(
    { kind: "response", response: page(rig.counter(), [created]) },
    isKind("transfer"),
  );
  assert.equal(stopped?.kind, "transfer", "the download is in flight");
  return rig;
}

const describe = (rig: Rig) =>
  rig.queue().map((q) => {
    const t = q.target;
    const where =
      t.kind === "path"
        ? `at ${t.path}`
        : t.kind === "members"
          ? t.members.map((m) => `-> ${m.toPath}`).join(",")
          : t.kind === "file"
            ? `of ${t.file}`
            : `of queued`;
    return `${q.kind} ${where}`;
  });

test("FR-136, FR-050: a pulled file's occupied path is recorded after a waiting rename onto it, as that move only", () => {
  const rig = downloadingX(B_MD);
  // The user moves F1 onto the path X is being downloaded for; the event waits for the pull.
  rig.vault.userRename(A_MD, B_MD);
  eventsWait(rig);
  rig.run();
  rig.deliverEvents();
  assert.equal(rig.read(B_MD), C1, "F1's file is never overwritten");
  assert.deepEqual(describe(rig), ["move -> notes/b.md"], "F1's move, and no create of its bytes");
  const move = rig.queue()[0];
  assert.ok(move?.target.kind === "members");
  assert.deepEqual(move.target.members[0]?.target, { kind: "file", file: F1 });
});

test("FR-136, FR-002: a waiting rename from a path a pulled write then found empty moves the user's file, not the pulled one", () => {
  const rig = downloadingX(B_MD);
  // The user saves a file of their own at notes/b.md and moves it to inbox.md; both events wait.
  rig.vault.userSave(B_MD, text(C9));
  rig.vault.userRename(B_MD, INBOX);
  eventsWait(rig);
  rig.run();
  rig.deliverEvents();
  assert.equal(rig.read(B_MD), C2, "X's write found its path empty and landed");
  assert.equal(rig.bindingOf(X)?.path, B_MD, "X stays where it was written");
  assert.deepEqual(
    describe(rig),
    ["create at inbox.md"],
    "the user's file is a create, X is not moved",
  );
  assert.equal(rig.queue()[0]?.contentHash, hashOf(C9));
});

test("FR-136, FR-002: a waiting create ahead of a rename of its path is recorded at the path its file moved to", () => {
  const rig = offline(Rig.synced());
  const n = path("notes/n.md");
  // A save of another file keeps the core busy while the later events wait.
  rig.vault.userSave(path("other.md"), text(C3));
  rig.vault.userSave(n, text(C2));
  rig.vault.userRename(n, INBOX);
  rig.vault.userSave(n, text(C9));
  eventsWait(rig);
  rig.run();
  rig.deliverEvents();
  const creates = rig
    .queue()
    .filter((q) => q.kind === "create")
    .map((q) => [q.target.kind === "path" ? q.target.path : null, q.contentHash]);
  assert.deepEqual(
    creates,
    [
      ["other.md", hashOf(C3)],
      ["inbox.md", hashOf(C2)],
      ["notes/n.md", hashOf(C9)],
    ],
    "each file is created once, with its own bytes",
  );
  assert.equal(
    rig.queue().some((q) => q.kind === "move"),
    false,
    "no create is moved onto another file's bytes",
  );
});

test("FR-136: a waiting save of a known file ahead of its rename is recorded as an edit after the move", () => {
  const rig = offline(Rig.synced());
  rig.vault.userSave(path("other.md"), text(C3));
  rig.vault.userSave(A_MD, text(C2));
  rig.vault.userRename(A_MD, B_MD);
  eventsWait(rig);
  rig.run();
  rig.deliverEvents();
  assert.deepEqual(describe(rig), ["create at other.md", "move -> notes/b.md", `edit of ${F1}`]);
  const edit = rig.queue()[2];
  assert.equal(edit?.contentHash, hashOf(C2), "the save is not lost");
  assert.equal(edit?.derivedFromHash, hashOf(C1));
});

test("FR-130, FR-002: of two queued creates at one path, the one the user moved there last is the one a later rename moves", () => {
  const rig = offline(Rig.synced());
  const g = path("notes/g.md");
  const h = path("notes/h.md");
  const k = path("notes/k.md");
  rig.vault.userSave(g, text(C2));
  rig.vault.userSave(h, text(C3));
  rig.deliverEvents();
  // While the core is busy, the user deletes g, moves h onto g, moves it on to k, and saves a new
  // g. The delete's check finds the new g there, but the user's rename of h onto g waits behind
  // the delete, so the delete is real (FR-130, owner decision AI of 2026-11-24). Until AI it
  // created nothing and the new g continued the first create.
  rig.vault.userSave(path("other.md"), text(C1));
  rig.vault.userDelete(g);
  rig.vault.userRename(h, g);
  rig.vault.userRename(g, k);
  rig.vault.userSave(g, text(C9));
  eventsWait(rig);
  rig.run();
  rig.deliverEvents();
  const [first, second] = rig.queue();
  const moves = rig
    .queue()
    .filter((q) => q.kind === "move")
    .map((q) =>
      q.target.kind === "members"
        ? [q.target.members[0]?.target, q.target.members[0]?.toPath]
        : null,
    );
  const ofH = { kind: "queued", operationId: second?.operationId };
  assert.deepEqual(moves, [
    [ofH, g],
    [ofH, k],
  ]);
  assert.equal(first?.kind, "create");
  assert.deepEqual(
    rig
      .queue()
      .filter((q) => q.kind === "delete")
      .map((q) => q.target),
    [{ kind: "queued", operationId: first?.operationId }],
    "the first create's file was deleted",
  );
  assert.equal(
    rig.queue().some((q) => q.kind === "create" && q.contentHash === hashOf(C9)),
    true,
    "the new g is its own new file",
  );
});

test("FR-136, FR-130: a waiting save of a file deleted later in the list is not read as the file saved after the delete", () => {
  const rig = offline(Rig.synced());
  rig.vault.userSave(path("other.md"), text(C3));
  rig.vault.userSave(A_MD, text(C2));
  rig.vault.userDelete(A_MD);
  rig.vault.userSave(A_MD, text(C9));
  const from = rig.emitted.length;
  eventsWait(rig);
  rig.run();
  rig.deliverEvents();
  const atA = rig.emitted
    .slice(from)
    .filter((e) => (e.kind === "vault-read" || e.kind === "vault-hash") && e.path === A_MD)
    .map((e) => e.kind);
  assert.deepEqual(
    atA,
    ["vault-hash", "vault-read"],
    "the delete is checked first, then the file saved after it is read once",
  );
  // FR-130: the delete's check finds the new file, so it creates nothing, and the new file is
  // sent as an edit of the deleted one.
  assert.deepEqual(describe(rig), ["create at other.md", `edit of ${F1}`]);
  assert.equal(rig.queue()[1]?.contentHash, hashOf(C9));
});

test("FR-136, FR-002: a waiting folder rename from a folder whose path a pulled write then found empty moves the user's files, not the pulled one", () => {
  // Seed 609 (mixed-version, 13 actions), device A: X is downloaded for notes/b.md while the user
  // saves a file of their own there and moves the folder notes to archive; both events wait.
  const rig = downloadingX(B_MD);
  rig.vault.userSave(B_MD, text(C9));
  rig.vault.userRenameFolder(path("notes"), path("archive"));
  eventsWait(rig);
  rig.run();
  rig.deliverEvents();
  assert.equal(rig.read(B_MD), C2, "X's write found its path empty and landed");
  assert.equal(rig.bindingOf(X)?.path, B_MD, "X stays where it was written");
  assert.equal(rig.bindingOf(F1)?.path, path("archive/a.md"), "F1 moved with the folder");
  assert.deepEqual(
    describe(rig).sort(),
    ["create at archive/b.md", "folder-move -> archive/a.md"],
    "the folder move takes F1 only, and the user's file is a create at its new path",
  );
  const create = rig.queue().find((q) => q.kind === "create");
  assert.equal(create?.contentHash, hashOf(C9));
  const move = rig.queue().find((q) => q.kind === "folder-move");
  assert.ok(move?.target.kind === "members");
  assert.deepEqual(
    move.target.members.map((m) => m.target),
    [{ kind: "file", file: F1 }],
  );
});

test("near miss: a folder rename that did not hold the written path still moves every file under it", () => {
  const rig = downloadingX(INBOX);
  rig.vault.userSave(B_MD, text(C9));
  rig.vault.userRenameFolder(path("notes"), path("archive"));
  eventsWait(rig);
  rig.run();
  rig.deliverEvents();
  assert.equal(rig.read(INBOX), C2);
  assert.equal(rig.bindingOf(X)?.path, INBOX);
  assert.equal(rig.bindingOf(F1)?.path, path("archive/a.md"));
  assert.deepEqual(describe(rig).sort(), ["create at archive/b.md", "folder-move -> archive/a.md"]);
});

/**
 * Seed 60 (mixed, 67 actions), device C: a queued create's file at g is deleted and, before the
 * delete is handled, the user moves synced file F1 onto g (FR-130: the delete finds a file there
 * and creates nothing). The moved file holds g, so its saves are F1's edits. Each save at g, also
 * one after the first edit of F1 is queued behind its move, is recorded against F1, never against
 * the create whose file the user deleted.
 */
function movedOntoDeletedCreate(): { rig: Rig; g: VaultPath } {
  const rig = offline(Rig.synced());
  const g = path("notes/g.md");
  rig.vault.userSave(g, text(C2));
  rig.deliverEvents();
  rig.vault.userSave(path("other.md"), text(C1));
  rig.vault.userDelete(g);
  rig.vault.userRename(A_MD, g);
  eventsWait(rig);
  rig.run();
  rig.deliverEvents();
  return { rig, g };
}

test("FR-130, FR-002: every save at a path a known file was moved onto after a queued create there was deleted is that file's edit", () => {
  const { rig, g } = movedOntoDeletedCreate();
  rig.vault.userSave(g, text(C3));
  rig.deliverEvents();
  rig.vault.userSave(g, text(C9));
  rig.deliverEvents();
  const edits = rig
    .queue()
    .filter((q) => q.kind === "edit")
    .map((q) => [q.target.kind === "file" ? q.target.file : q.target.kind, q.contentHash]);
  assert.deepEqual(
    edits,
    [
      [F1, hashOf(C3)],
      [F1, hashOf(C9)],
    ],
    "both saves are F1's; none is recorded on the deleted create",
  );
});

test("near miss: a save at the path a known file left again after its move there goes to the create there", () => {
  const { rig, g } = movedOntoDeletedCreate();
  rig.vault.userSave(g, text(C3));
  rig.deliverEvents();
  rig.vault.userRename(g, B_MD);
  rig.deliverEvents();
  rig.vault.userSave(g, text(C9));
  rig.deliverEvents();
  const last = rig.queue().at(-1);
  assert.equal(last?.contentHash, hashOf(C9));
  assert.notEqual(
    last?.target.kind === "file" ? last.target.file : null,
    F1,
    "F1 is at notes/b.md now; the new file at g is not its edit",
  );
});
