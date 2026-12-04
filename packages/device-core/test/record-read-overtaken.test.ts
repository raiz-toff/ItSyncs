/**
 * FR-136, FR-045 (seed 4976): the content read for a save is in flight when the user renames another
 * file onto its path. The bytes that come back may be the renamed file's. Recorded as the save's,
 * they made a create of the renamed file's content, and a delete waiting behind the save deleted it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { A_MD, B_MD, C1, C2, C3, F1, hashOf, path, Rig, text } from "./harness.js";

const OTHER = path("notes/other.md");

function step(rig: Rig): void {
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
}

/** The user's new file at notes/b.md is being read: its read (or hash) is open. */
function reading(open: "vault-read" | "hash-content"): Rig {
  const rig = Rig.synced().ready();
  rig.vault.userSave(B_MD, text(C2));
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
  rig.run((effect) => effect.kind === open);
  assert.equal(rig.open?.kind, open);
  return rig;
}

function recorded(rig: Rig): unknown[] {
  return rig.queue().map((q) => [q.kind, q.contentHash]);
}

test("FR-136: a read that a rename onto its path overtook records nothing of the renamed file's bytes", () => {
  const rig = reading("vault-read");
  rig.vault.userDelete(B_MD);
  rig.vault.userRename(A_MD, B_MD);
  step(rig);
  rig.run();
  assert.deepEqual(recorded(rig), [["move", null]], "the rename of F1 is all the user did");
  assert.equal(rig.bindingOf(F1)?.path, B_MD);
});

test("FR-136: what the user saved in the renamed file since is recorded as its edit", () => {
  const rig = reading("vault-read");
  rig.vault.userDelete(B_MD);
  rig.vault.userRename(A_MD, B_MD);
  rig.vault.userSave(B_MD, text(C3));
  step(rig);
  rig.run();
  assert.deepEqual(recorded(rig), [
    ["move", null],
    ["edit", hashOf(C3)],
  ]);
});

test("FR-136: a folder rename that covers the path overtakes the read too", () => {
  const rig = reading("vault-read");
  rig.step({
    kind: "vault-event",
    event: { kind: "rename", path: path("drafts"), toPath: path("notes"), modifiedMs: 1 } as never,
  });
  const job = rig.state.job;
  assert.ok(job?.kind === "record" && job.stage === "read" && job.overtaken === true);
});

test("near miss: content read before the rename arrived is the save's and is recorded", () => {
  const rig = reading("hash-content");
  rig.vault.userDelete(B_MD);
  rig.vault.userRename(A_MD, B_MD);
  step(rig);
  rig.run();
  assert.deepEqual(recorded(rig).slice(0, 1), [["create", hashOf(C2)]]);
});

test("near miss: a rename onto another path leaves the read alone", () => {
  const rig = reading("vault-read");
  rig.vault.userRename(A_MD, OTHER);
  step(rig);
  rig.run();
  assert.deepEqual(recorded(rig), [
    ["create", hashOf(C2)],
    ["move", null],
  ]);
});

test("near miss: a later save at the path leaves the read alone", () => {
  const rig = reading("vault-read");
  rig.vault.userSave(B_MD, text(C1));
  step(rig);
  rig.run();
  assert.deepEqual(recorded(rig), [["create", hashOf(C1)]]);
});
