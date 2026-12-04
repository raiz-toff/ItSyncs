/**
 * Delete audit, cases R4 and R5, for a pulled FOLDER move (FR-136, FR-018, FR-045). A single-file
 * move of the device's own marks the vault events that waited at its target as not about the file
 * it brought there (`forgetEventsBeforeMove`); each step of a folder-move group that finds its
 * target empty does the same, with the events received before that step (`forgetEventsBeforeStep`).
 *
 * Near misses: the user's own rename or delete of a member after its step is the member's, also
 * when a later step of the group is still to come.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { FileId, PresentedEntry, QueueItem, VaultPath } from "@obsidockd/protocol";
import type { DeviceEffect } from "#src/effects.js";
import { binding, C1, C2, C9, fileId, hashOf, page, path, Rig, rev, seq, text } from "./harness.js";

const F2 = fileId("F2");
const F3 = fileId("F3");
const FILES: readonly (readonly [FileId, VaultPath, VaultPath])[] = [
  [F2, path("notes/b.md"), path("archive/b.md")],
  [F3, path("notes/c.md"), path("archive/c.md")],
];
const P_MD = path("archive/b.md");
const R_MD = path("other/r.md");

const isKind = (kind: DeviceEffect["kind"]) => (effect: DeviceEffect) => effect.kind === kind;
const isApply = isKind("vault-apply");

function folderEntry(
  members: readonly (readonly [FileId, VaultPath, VaultPath])[],
  at = 101,
): PresentedEntry {
  return {
    kind: "folder-move",
    seq: seq(at),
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
  };
}

/** Vault events reach the core's list while its current work is still open. */
function arrive(rig: Rig): void {
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
}

function finish(rig: Rig): void {
  rig.run();
  rig.deliverEvents();
  rig.run();
}

function names(item: QueueItem, file: FileId): boolean {
  const target = item.target;
  if (target.kind === "file") return target.file === file;
  if (target.kind === "members") {
    return target.members.some((m) => m.target.kind === "file" && m.target.file === file);
  }
  return false;
}

const kindsOn = (rig: Rig, file: FileId): string[] =>
  rig
    .queue()
    .filter((q) => names(q, file))
    .map((q) => q.kind);

/** F2 and F3 under notes/, with the pulled folder move to archive/ still deciding. */
function decidingFolderMove(): Rig {
  const rig = new Rig();
  rig.seed(FILES.map(([file, from]) => binding({ fileId: file, path: from })));
  for (const [, from] of FILES) rig.vault.seedFile(from, text(C1));
  rig.boot();
  const read = rig.input(
    { kind: "response", response: page(rig.counter(), [folderEntry(FILES)]) },
    isKind("vault-hash"),
  );
  assert.ok(read !== null, "the folder move is being decided and no step is handed to the vault");
  return rig;
}

test("FR-136, FR-018 (audit R5, folder move): a waiting rename of a new file from the target of a folder-move member is not a move of that member", () => {
  const rig = decidingFolderMove();
  // The user makes a new file at the member's target and renames it, before any step is applied.
  rig.vault.userSave(P_MD, text(C9));
  rig.vault.userRename(P_MD, R_MD);
  arrive(rig);
  finish(rig);
  assert.equal(rig.read(P_MD), C1, "F2's local file is at the path the server moved it to");
  assert.equal(rig.read(R_MD), C9);
  assert.deepEqual(kindsOn(rig, F2), [], "the user never moved or edited F2");
  assert.equal(rig.bindingOf(F2)?.path, P_MD, "F2 stays bound where its local file is");
});

test("FR-045, FR-136 (audit R4, folder move): a waiting delete of an earlier file at the target of a folder-move member is not the delete of that member", () => {
  const rig = decidingFolderMove();
  // The user saved and deleted a file of their own at the member's target before any step.
  rig.vault.userSave(P_MD, text(C9));
  rig.vault.userDelete(P_MD);
  arrive(rig);
  const apply = rig.run(isApply);
  assert.ok(apply !== null && apply.kind === "vault-apply");
  assert.equal(apply.intent.steps?.[apply.intent.nextStep]?.toPath, P_MD, "F2's step is first");
  const result = rig.perform(apply);
  // F2 now stands at the path, and the user renames it before the waiting delete is checked.
  rig.vault.userRename(P_MD, R_MD);
  rig.open = null;
  rig.step({ kind: "effect-result", id: apply.id, result });
  arrive(rig);
  finish(rig);
  assert.deepEqual(
    kindsOn(rig, F2).filter((k) => k === "delete"),
    [],
    "the delete event removed the user's earlier file: F2 was only renamed",
  );
});

const C_TO = path("archive/c.md");

/** Runs to the group's step for `to`, applies it, and returns the result still to be delivered. */
function applyStepTo(rig: Rig, to: VaultPath): () => void {
  for (;;) {
    const apply = rig.run(isApply);
    assert.ok(apply !== null && apply.kind === "vault-apply", `a step to ${to}`);
    const step = apply.intent.steps?.[apply.intent.nextStep];
    const result = rig.perform(apply);
    rig.open = null;
    const deliver = () => rig.step({ kind: "effect-result", id: apply.id, result });
    if (step?.toPath === to) return deliver;
    deliver();
  }
}

test("audit R5, folder move: a file the user made and renamed away at a later member's target between two steps is not that member", () => {
  const rig = decidingFolderMove();
  applyStepTo(rig, P_MD)();
  // The second member's step is still to be applied.
  rig.vault.userSave(C_TO, text(C9));
  rig.vault.userRename(C_TO, R_MD);
  arrive(rig);
  finish(rig);
  assert.equal(rig.read(C_TO), C1);
  assert.equal(rig.read(R_MD), C9);
  assert.deepEqual(kindsOn(rig, F3), [], "the user never moved or edited F3");
  assert.equal(rig.bindingOf(F3)?.path, C_TO);
  assert.deepEqual(kindsOn(rig, F2), []);
});

test("audit R4, folder move: a delete of an earlier file at the second member's target is not the delete of that member", () => {
  const rig = decidingFolderMove();
  rig.vault.userSave(C_TO, text(C9));
  rig.vault.userDelete(C_TO);
  arrive(rig);
  const deliver = applyStepTo(rig, C_TO);
  rig.vault.userRename(C_TO, R_MD);
  deliver();
  arrive(rig);
  finish(rig);
  assert.deepEqual(
    kindsOn(rig, F3).filter((k) => k === "delete"),
    [],
  );
});

test("audit R5, folder move: a folder renamed away before the members arrived took none of them", () => {
  const rig = decidingFolderMove();
  rig.vault.userSave(P_MD, text(C9));
  rig.vault.userRenameFolder(path("archive"), path("other"));
  arrive(rig);
  finish(rig);
  assert.equal(rig.read(P_MD), C1);
  assert.equal(rig.read(C_TO), C1);
  assert.deepEqual([...kindsOn(rig, F2), ...kindsOn(rig, F3)], []);
  assert.equal(rig.bindingOf(F2)?.path, P_MD);
  assert.equal(rig.bindingOf(F3)?.path, C_TO);
});

test("near miss: the user's rename of a member after its step, before the next step, is that member's move", () => {
  const rig = decidingFolderMove();
  const deliver = applyStepTo(rig, P_MD);
  rig.vault.userRename(P_MD, R_MD);
  deliver();
  arrive(rig);
  finish(rig);
  assert.deepEqual(kindsOn(rig, F2), ["move"]);
  assert.equal(rig.bindingOf(F2)?.path, R_MD);
  assert.deepEqual(kindsOn(rig, F3), []);
});

test("near miss: the user's delete of a member after its step, before the next step, is that member's delete", () => {
  const rig = decidingFolderMove();
  const deliver = applyStepTo(rig, P_MD);
  rig.vault.userDelete(P_MD);
  deliver();
  arrive(rig);
  finish(rig);
  assert.deepEqual(kindsOn(rig, F2), ["delete"]);
  assert.deepEqual(kindsOn(rig, F3), []);
});

test("near miss: the user's rename of the folder after the first member arrived moves that member only", () => {
  const rig = decidingFolderMove();
  const deliver = applyStepTo(rig, P_MD);
  rig.vault.userRenameFolder(path("archive"), path("other"));
  deliver();
  arrive(rig);
  finish(rig);
  assert.equal(rig.read(path("other/b.md")), C1);
  assert.equal(rig.bindingOf(F2)?.path, path("other/b.md"), "F2 moved with the folder");
  assert.equal(rig.read(C_TO), C1);
  assert.deepEqual(kindsOn(rig, F3), [], "F3 came to archive/ after the rename");
  assert.equal(rig.bindingOf(F3)?.path, C_TO);
});

/** A swap: each member's target is the other's source, so F2 goes through a temporary path. */
test("audit R5, folder move: a file the user made and renamed away where a swapped member had left is no member", () => {
  const rig = new Rig();
  const [x, y] = [path("notes/b.md"), path("notes/c.md")];
  const swapped = [
    [F2, x, y],
    [F3, y, x],
  ] as const;
  rig.seed([
    binding({ fileId: F2, path: x }),
    binding({ fileId: F3, path: y, baseHash: hashOf(C2) }),
  ]);
  rig.vault.seedFile(x, text(C1));
  rig.vault.seedFile(y, text(C2));
  rig.boot();
  const entry = folderEntry(swapped);
  const revisions = entry.revisions.map((r) =>
    r.file === F3 ? { ...r, hash: hashOf(C2), size: text(C2).length } : r,
  );
  const out = rig.input(
    { kind: "response", response: page(rig.counter(), [{ ...entry, revisions }]) },
    isApply,
  );
  assert.ok(out !== null && out.kind === "vault-apply");
  const result = rig.perform(out);
  rig.open = null;
  assert.equal(rig.read(x), null, "F2 is out of the vault");
  rig.vault.userSave(x, text(C9));
  rig.vault.userRename(x, R_MD);
  rig.step({ kind: "effect-result", id: out.id, result });
  arrive(rig);
  finish(rig);
  assert.equal(rig.read(x), C2);
  assert.equal(rig.read(y), C1);
  assert.equal(rig.read(R_MD), C9);
  assert.deepEqual([...kindsOn(rig, F2), ...kindsOn(rig, F3)], []);
  assert.equal(rig.bindingOf(F2)?.path, y);
  assert.equal(rig.bindingOf(F3)?.path, x);
});
