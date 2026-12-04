/**
 * FR-125, data-model 3.6 (seed 1739, device C): the device moved a local file, crashed before the
 * commit that ends the move, and the user put another file where it had been while the device was
 * down. The move had landed, so the moved file is bound where the move put it, and what stands at its
 * source is a file of its own. Before the fix the device kept the binding at the source, sent the
 * other file's bytes as an edit of the moved file, and sent the moved file as a new one.
 *
 * Near misses: the move had not landed, and the target holds other bytes; the content at the source is
 * then recorded as the bound file's own, as before.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { FileId, PresentedEntry, VaultPath } from "@obsidockd/protocol";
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
  rev,
  seq,
  serveContents,
  text,
} from "./harness.js";

const MOVE = entry({ seq: 101, content: C1, path: B_MD, changes: ["path"] });
const WRITE = entry({ seq: 101, content: C2, path: B_MD, changes: ["content", "path"] });

/** Stops `rig` just after the local step has been applied, with the commit that records it lost. */
function crashAfterApply(rig: Rig, item: PresentedEntry): void {
  let applied = false;
  rig.input({ kind: "response", response: page(rig.counter(), [item]) }, (effect) => {
    const landed = applied;
    applied = effect.kind === "vault-apply";
    return landed;
  });
  rig.crash();
}

function pulling(): Rig {
  const rig = Rig.synced();
  rig.respondTransfer = serveContents(new Map([["R101", C2]]));
  rig.boot();
  return rig;
}

function restarted(rig: Rig): Rig {
  rig.boot();
  rig.deliverEvents();
  return rig;
}

const creates = (rig: Rig) =>
  rig
    .queue()
    .filter((q) => q.kind === "create")
    .map((q) => (q.target.kind === "path" ? q.target.path : null));
const editsOf = (rig: Rig, file: FileId) =>
  rig
    .queue()
    .filter((q) => q.kind === "edit" && q.target.kind === "file" && q.target.file === file);

for (const [name, item, content] of [
  ["a move", MOVE, C1],
  ["a write to a new path", WRITE, C2],
] as const) {
  test(`seed 1739: ${name} that landed before the crash, its source refilled while the device was down`, () => {
    const rig = pulling();
    crashAfterApply(rig, item);
    assert.equal(rig.read(B_MD), content, "the step landed");
    rig.vault.userSave(A_MD, text(C9));
    restarted(rig);
    assert.equal(rig.bindingOf(F1)?.path, B_MD, "bound where the step put it");
    assert.equal(rig.bindingOf(F1)?.pending, null);
    assert.deepEqual(rig.snapshot().intents, []);
    assert.deepEqual(editsOf(rig, F1), [], "the other file's bytes are no edit of it");
    assert.deepEqual(creates(rig), [A_MD], "the file at its source is a new one");
    assert.equal(rig.read(B_MD), content);
    assert.equal(rig.read(A_MD), C9);
  });
}

test("seed 1739: a folder-move member whose step landed, its source refilled while the device was down", () => {
  const G = fileId("G");
  const members: readonly (readonly [FileId, VaultPath, VaultPath])[] = [
    [F1, A_MD, path("archive/a.md")],
    [G, B_MD, path("archive/b.md")],
  ];
  const rig = Rig.synced({}, [binding({ fileId: G, path: B_MD })]);
  rig.boot();
  crashAfterApply(rig, {
    kind: "folder-move",
    seq: seq(101),
    file: null,
    revisions: members.map(([file, , to]) => ({
      file,
      revision: rev(`M${file}`),
      hash: hashOf(C1),
      size: text(C1).length,
      path: to,
      state: "live" as const,
      changes: ["path" as const],
      role: "current" as const,
    })),
    members: members.map(([file, from, to]) => ({
      file,
      revision: rev(`M${file}`),
      fromPath: from,
      toPath: to,
    })),
    holdId: null,
    autoMerged: false,
    envelope: null,
  });
  const moved = members.find(([, from]) => rig.read(from) === null);
  assert.ok(moved !== undefined, "one member landed");
  rig.vault.userSave(moved[1], text(C9));
  restarted(rig);
  for (const [file, , to] of members) {
    assert.equal(rig.bindingOf(file)?.path, to);
    assert.equal(rig.read(to), C1);
    assert.deepEqual(editsOf(rig, file), []);
  }
  assert.deepEqual(creates(rig), [moved[1]]);
});

test("near miss: the move had not landed, so the content at the source is the bound file's edit", () => {
  const rig = pulling();
  rig.input(
    { kind: "response", response: page(rig.counter(), [MOVE]) },
    (effect) => effect.kind === "vault-apply",
  );
  rig.crash();
  assert.equal(rig.read(B_MD), null);
  rig.vault.userSave(A_MD, text(C9));
  restarted(rig);
  assert.equal(rig.bindingOf(F1)?.path, A_MD);
  assert.equal(editsOf(rig, F1).length, 1);
  assert.deepEqual(creates(rig), []);
});

test("near miss: the target holds other bytes than the move put there", () => {
  const rig = pulling();
  crashAfterApply(rig, MOVE);
  rig.vault.userSave(B_MD, text(C2));
  rig.vault.userSave(A_MD, text(C9));
  restarted(rig);
  assert.equal(rig.bindingOf(F1)?.path, A_MD);
  assert.equal(editsOf(rig, F1).length, 1);
  assert.deepEqual(creates(rig), [B_MD]);
});
