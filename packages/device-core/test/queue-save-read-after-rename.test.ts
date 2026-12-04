/**
 * FR-136, FR-002: the user saves a file and renames it, or a folder above it, before the device reads
 * the save. The read finds no file, and the rename's event comes after the read started or after it
 * returned. A rename is no save of its own, so the save is read where the rename put the file: without
 * that the content stays unsent until the next start.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { VaultEvent, VaultPath } from "@obsidockd/protocol";
import { A_MD, binding, C1, C2, F1, fileId, hashOf, path, Rig, text } from "./harness.js";

const NEW_MD = path("notes/new.md");

function taken(rig: Rig): VaultEvent[] {
  rig.vault.settle();
  return [...rig.vault.takeEvents()];
}

function give(rig: Rig, events: readonly VaultEvent[]): void {
  for (const event of events) rig.step({ kind: "vault-event", event });
}

/** The user saves `at` and then acts. The save's event comes first, and the rest late or in flight. */
function saveThen(rig: Rig, at: VaultPath, when: string, act: () => void): void {
  rig.vault.userSave(at, text(C2));
  const saved = taken(rig);
  act();
  const rest = taken(rig);
  give(rig, saved);
  if (when === "late") rig.run();
  give(rig, rest);
  rig.run();
}

for (const when of ["in flight", "late"]) {
  test(`a save of a file whose folder was renamed before the read is sent (${when})`, () => {
    const rig = Rig.synced().ready();
    saveThen(rig, A_MD, when, () => rig.vault.userRenameFolder(path("notes"), path("mid")));
    const queue = rig.queue();
    assert.deepEqual(
      queue.map((q) => q.kind),
      ["folder-move", "edit"],
    );
    assert.deepEqual(queue[1]?.target, { kind: "file", file: F1 });
    assert.equal(queue[1]?.contentHash, hashOf(C2));
  });

  test(`a new file whose folder was renamed before the read is sent (${when})`, () => {
    const rig = Rig.synced().ready();
    saveThen(rig, NEW_MD, when, () => rig.vault.userRenameFolder(path("notes"), path("mid")));
    const create = rig.queue().find((q) => q.kind === "create");
    assert.deepEqual(create?.target, { kind: "path", path: path("mid/new.md") });
    assert.equal(create?.contentHash, hashOf(C2));
  });

  test(`a save of a file renamed before the read is sent as its edit (${when})`, () => {
    const rig = Rig.synced().ready();
    saveThen(rig, A_MD, when, () => rig.vault.userRename(A_MD, path("moved.md")));
    const queue = rig.queue();
    assert.deepEqual(
      queue.map((q) => q.kind),
      ["move", "edit"],
    );
    assert.equal(queue[1]?.contentHash, hashOf(C2));
  });

  test(`a save is read after two renames of its folder (${when})`, () => {
    const rig = Rig.synced().ready();
    saveThen(rig, NEW_MD, when, () => {
      rig.vault.userRenameFolder(path("notes"), path("mid"));
      rig.vault.userRenameFolder(path("mid"), path("last"));
    });
    const creates = rig.queue().filter((q) => q.kind === "create");
    assert.deepEqual(
      creates.map((q) => [q.target, q.contentHash]),
      [[{ kind: "path", path: path("last/new.md") }, hashOf(C2)]],
    );
    assert.equal(rig.bindingOf(F1)?.path, "last/a.md");
  });

  test(`near miss: a save whose file the user then deleted sends no content (${when})`, () => {
    const rig = Rig.synced({}, [binding({ fileId: fileId("F2"), path: path("notes/b.md") })]);
    rig.ready();
    saveThen(rig, A_MD, when, () => rig.vault.userDelete(A_MD));
    assert.deepEqual(
      rig.queue().map((q) => [q.kind, q.target]),
      [["delete", { kind: "file", file: F1 }]],
    );
  });

  test(`near miss: a save that stands where it was made is one edit (${when})`, () => {
    const rig = Rig.synced({}, [binding({ fileId: fileId("F2"), path: path("notes/b.md") })]);
    rig.ready();
    saveThen(rig, A_MD, when, () => rig.vault.userRename(path("notes/b.md"), path("other.md")));
    assert.deepEqual(
      rig
        .queue()
        .map((q) => q.kind)
        .sort(),
      ["edit", "move"],
    );
    assert.equal(hashOf(C1) === rig.queue().find((q) => q.kind === "edit")?.contentHash, false);
  });
}

/** The device starts with a file it has not recorded; the user renames its folder while it starts. */
function renamedAtStart(at: VaultPath, when: "in flight" | "read"): Rig {
  const rig = Rig.synced().ready();
  rig.crash();
  rig.vault.seedFile(at, text(C2));
  taken(rig);
  // The listing is made, and the read of the file is asked for but not answered yet.
  rig.boot((effect) => effect.kind === "vault-read" && effect.path === at);
  rig.vault.userRenameFolder(path("notes"), path("mid"));
  const renamed = taken(rig);
  if (when === "in flight") give(rig, renamed);
  rig.run();
  if (when !== "in flight") give(rig, renamed);
  rig.run();
  rig.answerPulls();
  return rig;
}

for (const when of ["in flight", "read"] as const) {
  test(`a new file the startup scan listed, whose folder was renamed before the read, is sent (${when})`, () => {
    const create = renamedAtStart(NEW_MD, when)
      .queue()
      .find((q) => q.kind === "create");
    assert.deepEqual(create?.target, { kind: "path", path: path("mid/new.md") });
    assert.equal(create?.contentHash, hashOf(C2));
  });

  test(`a file changed while the device was down is sent as its edit then (${when})`, () => {
    const queue = renamedAtStart(A_MD, when).queue();
    const edit = queue.find((q) => q.kind === "edit");
    assert.deepEqual(edit?.target, { kind: "file", file: F1 });
    assert.equal(edit?.contentHash, hashOf(C2));
  });
}
