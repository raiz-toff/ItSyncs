/**
 * FR-044 (seed 3560): a file's move is refused, the user saves the file at the refused path, which
 * records nothing, and then moves the file on. The fix was acknowledged and only the refused path was
 * read again, where the file no longer stands, so the save stayed unsent. The file is read where the
 * rename put it: no item withholds its saves there.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { OperationResult, VaultPath } from "@obsidockd/protocol";
import {
  A_MD,
  B_MD,
  C1,
  C2,
  F1,
  hashOf,
  path,
  pos,
  pushResult,
  Rig,
  rev,
  text,
} from "./harness.js";

const ON = path("daily/c.md");
const OFF = path("daily/d.md");

function answer(rig: Rig, results: OperationResult[]): void {
  rig.input({ kind: "response", response: pushResult(rig.counter(), results, pos(101)) });
}

/** A ready device whose move of F1 from `A_MD` to `B_MD` the server refused. */
function refusedRig(): Rig {
  const rig = Rig.synced().ready();
  rig.vault.userRename(A_MD, B_MD);
  rig.deliverEvents();
  const [refused] = rig.queue();
  assert.ok(refused?.kind === "move");
  answer(rig, [
    { operationId: refused.operationId, outcome: "path-collision", collidingPaths: [B_MD] },
  ]);
  rig.answerPulls(pos(101));
  assert.equal(rig.snapshot().blocked.length, 1, "F1 is blocked at notes/b.md");
  return rig;
}

function save(rig: Rig, at: VaultPath): void {
  rig.vault.userSave(at, text(C2));
  rig.deliverEvents();
}

function rename(rig: Rig, from: VaultPath, to: VaultPath): void {
  rig.vault.userRename(from, to);
  rig.deliverEvents();
}

const edits = (rig: Rig) =>
  rig
    .queue()
    .filter((q) => q.kind === "edit")
    .map((q) => [q.target.kind === "file" ? q.target.file : null, q.contentHash]);

test("seed 3560: a save a refusal withheld is recorded when the user moves the file on", () => {
  const rig = refusedRig();
  save(rig, B_MD);
  assert.deepEqual(edits(rig), [], "withheld at the refused path");
  rename(rig, B_MD, ON);
  assert.deepEqual(edits(rig), [[F1, hashOf(C2)]]);
  assert.equal(rig.read(ON), C2);
});

test("seed 3560: so is one the user moved back to where the server holds the file", () => {
  const rig = refusedRig();
  save(rig, B_MD);
  rename(rig, B_MD, A_MD);
  assert.deepEqual(edits(rig), [[F1, hashOf(C2)]]);
});

test("seed 3560: a save withheld in a folder the user renames is recorded where the folder put it", () => {
  const rig = refusedRig();
  save(rig, B_MD);
  rig.vault.userRenameFolder(path("notes"), path("work"));
  rig.deliverEvents();
  assert.deepEqual(edits(rig), [[F1, hashOf(C2)]]);
});

test("near miss: a refused file moved on with the content it had is only moved", () => {
  const rig = refusedRig();
  rename(rig, B_MD, ON);
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["move", "move"],
  );
});

test("near miss: a save at the refused path that the user does not move on stays withheld", () => {
  const rig = refusedRig();
  save(rig, B_MD);
  assert.deepEqual(edits(rig), []);
  assert.equal(rig.read(B_MD), C2);
});

test("near miss: a file no refusal stands for is not read when it is renamed", () => {
  const rig = Rig.synced().ready();
  rig.vault.userRename(A_MD, ON);
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
  assert.equal(
    rig.run((effect) => effect.kind === "vault-read"),
    null,
  );
  assert.equal(rig.read(OFF), null);
  assert.deepEqual(rig.bindingOf(F1)?.base, rev("R1"));
  assert.equal(rig.read(ON), C1);
});
