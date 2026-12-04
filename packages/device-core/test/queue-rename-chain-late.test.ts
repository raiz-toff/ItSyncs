/**
 * FR-018, FR-045, FR-136: a folder renamed twice, the event of the second rename reaching the core
 * only after the listing taken for the first one (decision Y). That listing shows the files at
 * neither the first new place nor the old one, so the first rename finds each of them missing. The
 * second event is stamped with the very files it moves, and records one move of each from where the
 * server has it to where it is now. Without that stamp, or without the file at its last place, the
 * safe result stays: the file is reported missing, and what stands there is a new file.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { QueueItem, VaultEvent } from "@obsidockd/protocol";
import { ScriptedPathPolicy } from "@obsidockd/protocol/testing";
import {
  A_MD,
  binding,
  C1,
  C2,
  C3,
  F1,
  fileId,
  hashOf,
  path,
  Rig,
  type RigOptions,
  text,
} from "./harness.js";

const F2 = fileId("F2");
const B_MD = path("notes/b.md");
const NOTES = path("notes");
const MID = path("mid");
const LAST = path("last");
const OUTSIDE: RigOptions = { paths: new ScriptedPathPolicy({ outsideSyncedSet: ["outside"] }) };

/** F1 at notes/a.md and F2 at notes/b.md, both in step, and the startup scan done. */
function two(options: RigOptions = {}): Rig {
  return Rig.synced(options, [binding({ fileId: F2, path: B_MD })]).ready();
}

function taken(rig: Rig): VaultEvent[] {
  rig.vault.settle();
  return [...rig.vault.takeEvents()];
}

/** Each event reaches the core only after the result of the effect the one before it started. */
function deliverLate(rig: Rig, events: readonly VaultEvent[]): void {
  for (const event of events) {
    rig.step({ kind: "vault-event", event });
    const effect = rig.open;
    if (effect === null) continue;
    const result = rig.perform(effect);
    rig.open = null;
    rig.step({ kind: "effect-result", id: effect.id, result });
  }
  rig.run();
}

function shape(queue: readonly QueueItem[]): unknown[] {
  return queue.map((q) => [
    q.kind,
    q.target.kind === "members"
      ? q.target.members.map((m) => [
          m.target.kind === "file" ? m.target.file : m.target.kind,
          m.derivedFromPath,
          m.toPath,
        ])
      : q.target.kind === "file"
        ? q.target.file
        : q.target.kind,
  ]);
}

const CHAINED = [
  [
    "folder-move",
    [
      [F1, "notes/a.md", "last/a.md"],
      [F2, "notes/b.md", "last/b.md"],
    ],
  ],
];

test("a folder renamed twice is one move of each file from its first path to its last", () => {
  const rig = two();
  rig.vault.userRenameFolder(NOTES, MID);
  rig.vault.userRenameFolder(MID, LAST);
  deliverLate(rig, taken(rig));
  assert.deepEqual(shape(rig.queue()), CHAINED);
  assert.deepEqual(rig.snapshot().missing, []);
  assert.equal(rig.bindingOf(F1)?.path, "last/a.md");
  assert.equal(rig.bindingOf(F2)?.path, "last/b.md");
});

test("a folder renamed three times, every event late, ends at its last path", () => {
  const rig = two();
  rig.vault.userRenameFolder(NOTES, MID);
  rig.vault.userRenameFolder(MID, path("third"));
  rig.vault.userRenameFolder(path("third"), LAST);
  deliverLate(rig, taken(rig));
  // The third event waits while the second is recorded, so each is one move after the first.
  assert.deepEqual(shape(rig.queue()), [
    [
      "folder-move",
      [
        [F1, "notes/a.md", "third/a.md"],
        [F2, "notes/b.md", "third/b.md"],
      ],
    ],
    [
      "folder-move",
      [
        [F1, "third/a.md", "last/a.md"],
        [F2, "third/b.md", "last/b.md"],
      ],
    ],
  ]);
  assert.deepEqual(rig.snapshot().missing, []);
});

test("a folder renamed and then the folder above it: the files are where the stamps say", () => {
  const deep = path("up/one/a.md");
  const rig = new Rig();
  rig.seed([binding({ fileId: F1, path: deep })]);
  rig.vault.seedFile(deep, text(C1));
  rig.ready();
  rig.vault.userRenameFolder(path("up/one"), path("up/two"));
  rig.vault.userRenameFolder(path("up"), path("top"));
  deliverLate(rig, taken(rig));
  assert.deepEqual(shape(rig.queue()), [["folder-move", [[F1, "up/one/a.md", "top/two/a.md"]]]]);
  assert.deepEqual(rig.snapshot().missing, []);
});

test("a file of the renamed folder renamed on alone is one move of that file", () => {
  const rig = two();
  rig.vault.userRenameFolder(NOTES, MID);
  rig.vault.userRename(path("mid/a.md"), path("alone.md"));
  deliverLate(rig, taken(rig));
  assert.deepEqual(shape(rig.queue()), [
    ["folder-move", [[F2, "notes/b.md", "mid/b.md"]]],
    ["move", [[F1, "notes/a.md", "alone.md"]]],
  ]);
  assert.deepEqual(rig.snapshot().missing, []);
});

test("a member saved between the two events: its save is an edit of it at its last path", () => {
  const rig = two();
  rig.vault.userRenameFolder(NOTES, MID);
  rig.vault.userSave(path("mid/a.md"), text(C2));
  rig.vault.userRenameFolder(MID, LAST);
  deliverLate(rig, taken(rig));
  const queue = rig.queue();
  assert.deepEqual(shape(queue), [...CHAINED, ["edit", F1]]);
  assert.equal(queue[1]?.contentHash, hashOf(C2));
  assert.deepEqual(rig.snapshot().missing, []);
});

test("a member with an unsent save keeps it, queued before its one move", () => {
  const rig = two();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  rig.vault.userRenameFolder(NOTES, MID);
  rig.vault.userRenameFolder(MID, LAST);
  deliverLate(rig, taken(rig));
  const queue = rig.queue();
  assert.deepEqual(shape(queue), [["edit", F1], ...CHAINED]);
  assert.equal(queue[0]?.contentHash, hashOf(C2));
  assert.deepEqual(rig.snapshot().missing, []);
});

test("a member that is a queued create with no binding moves once with the rest", () => {
  const rig = two();
  rig.vault.userSave(path("notes/new.md"), text(C3));
  rig.deliverEvents();
  rig.vault.userRenameFolder(NOTES, MID);
  rig.vault.userRenameFolder(MID, LAST);
  deliverLate(rig, taken(rig));
  const queue = rig.queue();
  assert.deepEqual(
    queue.map((q) => q.kind),
    ["create", "folder-move"],
    "no second create of the same file",
  );
  const members = queue[1]?.target.kind === "members" ? queue[1].target.members : [];
  assert.deepEqual(members.map((m) => [m.derivedFromPath, m.toPath]).sort(), [
    ["notes/a.md", "last/a.md"],
    ["notes/b.md", "last/b.md"],
    ["notes/new.md", "last/new.md"],
  ]);
});

test("a file the device never recorded comes with the folder as a new file", () => {
  const rig = two();
  rig.vault.seedFile(path("notes/unknown.md"), text(C3));
  rig.vault.userRenameFolder(NOTES, MID);
  rig.vault.userRenameFolder(MID, LAST);
  deliverLate(rig, taken(rig));
  const queue = rig.queue();
  assert.deepEqual(
    queue.map((q) => q.kind),
    ["folder-move", "create"],
  );
  assert.deepEqual(queue[1]?.target, { kind: "path", path: path("last/unknown.md") });
});

test("a folder renamed away and back sends nothing and reports nothing missing", () => {
  const rig = two();
  rig.vault.userRenameFolder(NOTES, MID);
  rig.vault.userRenameFolder(MID, NOTES);
  deliverLate(rig, taken(rig));
  assert.deepEqual(rig.queue(), []);
  assert.deepEqual(rig.snapshot().missing, []);
  assert.equal(rig.bindingOf(F1)?.path, A_MD);
});

test("a new folder made at the old name between: the old files move, the new file is new", () => {
  const rig = two();
  rig.vault.userRenameFolder(NOTES, MID);
  rig.vault.userSave(A_MD, text(C3));
  rig.vault.userRenameFolder(MID, LAST);
  deliverLate(rig, taken(rig));
  const queue = rig.queue();
  assert.deepEqual(shape(queue.filter((q) => q.kind === "folder-move")), CHAINED);
  assert.deepEqual(
    queue.filter((q) => q.kind === "create").map((q) => [q.target, q.contentHash]),
    [[{ kind: "path", path: A_MD }, hashOf(C3)]],
  );
  assert.ok(!queue.some((q) => q.kind === "edit" || q.kind === "delete"));
  assert.deepEqual(rig.snapshot().missing, []);
});

test("two folders swapped through a third name: each file ends in the other folder", () => {
  const other = path("x/a.md");
  const rig = Rig.synced({}, [binding({ fileId: F2, path: other })]).ready();
  rig.vault.userRenameFolder(NOTES, path("tmp"));
  rig.vault.userRenameFolder(path("x"), NOTES);
  rig.vault.userRenameFolder(path("tmp"), path("x"));
  deliverLate(rig, taken(rig));
  assert.equal(rig.bindingOf(F1)?.path, other);
  assert.equal(rig.bindingOf(F2)?.path, A_MD);
  assert.deepEqual(rig.snapshot().missing, []);
  assert.ok(rig.queue().every((q) => q.kind === "folder-move"));
});

test("a folder renamed and then out of the synced set: one move out of each file", () => {
  const rig = two(OUTSIDE);
  rig.vault.userRenameFolder(NOTES, MID);
  rig.vault.userRenameFolder(MID, path("outside"));
  deliverLate(rig, taken(rig));
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.target, q.movedOutOfSyncedSet]),
    [
      ["delete", { kind: "file", file: F1 }, true],
      ["delete", { kind: "file", file: F2 }, true],
    ],
  );
  assert.deepEqual(rig.snapshot().missing, []);
});

test("a folder that only passed through a name outside the synced set is one move", () => {
  const rig = two(OUTSIDE);
  rig.vault.userRenameFolder(NOTES, path("outside"));
  rig.vault.userRenameFolder(path("outside"), LAST);
  deliverLate(rig, taken(rig));
  assert.deepEqual(shape(rig.queue()), CHAINED);
  assert.deepEqual(rig.snapshot().missing, []);
});

test("one member really gone, the others renamed twice: only the others move", () => {
  const rig = two();
  rig.vault.evict(A_MD);
  rig.vault.userRenameFolder(NOTES, MID);
  rig.vault.userRenameFolder(MID, LAST);
  deliverLate(rig, taken(rig));
  assert.deepEqual(shape(rig.queue()), [["folder-move", [[F2, "notes/b.md", "last/b.md"]]]]);
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: A_MD, holdId: null }]);
});

// Near misses: these hold with and without the rule.

test("near miss: with both events waiting, the two renames are recorded one after the other", () => {
  const rig = two();
  rig.vault.userRenameFolder(NOTES, MID);
  rig.vault.userRenameFolder(MID, LAST);
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["folder-move", "folder-move"],
  );
  assert.equal(rig.bindingOf(F1)?.path, "last/a.md");
  assert.deepEqual(rig.snapshot().missing, []);
});

test("near miss: a file renamed twice, the second event late, is moved twice", () => {
  const rig = two();
  rig.vault.userRename(A_MD, path("one.md"));
  rig.vault.userRename(path("one.md"), path("two.md"));
  deliverLate(rig, taken(rig));
  assert.deepEqual(shape(rig.queue()), [
    ["move", [[F1, "notes/a.md", "one.md"]]],
    ["move", [[F1, "one.md", "two.md"]]],
  ]);
  assert.deepEqual(rig.snapshot().missing, []);
});

test("near miss: a folder renamed once with every file gone moves nothing", () => {
  const rig = two();
  rig.vault.seedFile(path("notes/unknown.md"), text(C3));
  rig.vault.evict(A_MD);
  rig.vault.evict(B_MD);
  rig.vault.userRenameFolder(NOTES, MID);
  deliverLate(rig, taken(rig));
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["create"],
  );
  assert.equal(rig.snapshot().missing.length, 2);
});

test("near miss: a file gone, and another saved at its name in the middle folder, is new", () => {
  const rig = two();
  rig.vault.evict(A_MD);
  rig.vault.userRenameFolder(NOTES, MID);
  deliverLate(rig, taken(rig));
  rig.vault.userSave(path("mid/a.md"), text(C3));
  deliverLate(rig, taken(rig));
  const create = rig.queue().find((q) => q.kind === "create");
  assert.equal(create?.contentHash, hashOf(C3));
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: A_MD, holdId: null }]);
});

test("near miss: a new folder made at the middle name after the second rename holds a new file", () => {
  const rig = two();
  rig.vault.userRenameFolder(NOTES, MID);
  rig.vault.userRenameFolder(MID, LAST);
  rig.vault.userSave(path("mid/c.md"), text(C3));
  rig.deliverEvents();
  const create = rig.queue().find((q) => q.kind === "create");
  assert.deepEqual(create?.target, { kind: "path", path: path("mid/c.md") });
  assert.equal(rig.bindingOf(F1)?.path, "last/a.md");
});

test("near miss: a second event after the files were recorded at their last path changes nothing", () => {
  // The scan the first rename asks for is done: nothing says that the new files were the old ones.
  const rig = two();
  rig.vault.userRenameFolder(NOTES, MID);
  rig.vault.userRenameFolder(MID, LAST);
  const [first, second] = taken(rig) as [VaultEvent, VaultEvent];
  rig.input({ kind: "vault-event", event: first });
  rig.input({ kind: "vault-event", event: second });
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.target]),
    [
      ["create", { kind: "path", path: path("last/a.md") }],
      ["create", { kind: "path", path: path("last/b.md") }],
    ],
  );
  assert.equal(rig.snapshot().missing.length, 2);
});

test("a file found missing while both renames of its folder waited is not missing", () => {
  // As seed 18 for one rename: a step of the device finds the file gone after the first rename.
  const rig = two();
  rig.vault.userRenameFolder(NOTES, MID);
  rig.vault.userRenameFolder(MID, LAST);
  const events = taken(rig);
  rig.step({ kind: "scan-result", files: [] } as never);
  const scan = rig.open;
  assert.equal(scan?.kind, "vault-list", "a scan is under way");
  for (const event of events) rig.step({ kind: "vault-event", event });
  rig.run();
  assert.equal(rig.bindingOf(F1)?.path, "last/a.md");
  assert.deepEqual(rig.snapshot().missing, []);
});
