/**
 * FR-045, data-model 3.10 (user-choices seed 26): a save waits when the user excludes its folder, and the user
 * saves the file there again before the device has read it. The read for the first save returned the later
 * one's content, which was sent although the user made it in an excluded folder.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { A_MD, C2, C9, hashOf, path, Rig, text } from "./harness.js";

const BUSY = path("todo.md");

function receive(rig: Rig): void {
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
}

/** A save of `at` waits behind another one when `excluded` is excluded; `after` is what the user does then. */
function queued(excluded: string, after: (rig: Rig) => void, at = A_MD): string[] {
  const rig = Rig.synced().ready();
  rig.vault.userSave(BUSY, text("busy"));
  receive(rig);
  assert.equal(rig.open?.kind, "vault-read", "the device reads the busy file");
  rig.vault.userSave(at, text(C2));
  receive(rig);
  rig.capabilities.setRules({ excludedFolders: [path(excluded)] });
  rig.step({ kind: "selective-sync-changed" });
  after(rig);
  receive(rig);
  rig.run();
  return rig.queue().map((q) => `${q.kind} ${q.contentHash}`);
}

const again = (rig: Rig, at = A_MD): void => rig.vault.userSave(at, text(C9));

test("user-choices seed 26: what the user saved in the folder after excluding it is not recorded", () => {
  assert.deepEqual(queued("notes", again), [`create ${hashOf("busy")}`]);
});

test("user-choices seed 229: nor with two saves waiting from before the change", () => {
  const rig = Rig.synced().ready();
  rig.vault.userSave(BUSY, text("busy"));
  receive(rig);
  for (const content of ["one", "two"]) {
    rig.vault.userSave(A_MD, text(content));
    receive(rig);
  }
  rig.capabilities.setRules({ excludedFolders: [path("notes")] });
  rig.step({ kind: "selective-sync-changed" });
  again(rig);
  receive(rig);
  rig.run();
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["create"],
  );
});

test("the same for a new file", () => {
  const at = path("notes/new.md");
  assert.deepEqual(
    queued("notes", (rig) => again(rig, at), at),
    [`create ${hashOf("busy")}`],
  );
});

test("near miss: the save made before the change is recorded when nothing was saved there since", () => {
  assert.deepEqual(
    queued("notes", () => {}),
    [`create ${hashOf("busy")}`, `edit ${hashOf(C2)}`],
  );
});

test("near miss: with another folder excluded the later content is recorded once", () => {
  assert.deepEqual(queued("archive", again), [`create ${hashOf("busy")}`, `edit ${hashOf(C9)}`]);
  const at = path("notes/new.md");
  assert.deepEqual(
    queued("archive", (rig) => again(rig, at), at),
    [`create ${hashOf("busy")}`, `create ${hashOf(C9)}`],
  );
});

test("near miss: after a move of the file the save made before it goes with the file", () => {
  const to = path("todo2.md");
  const moved = queued("notes", (rig) => {
    rig.vault.userRename(A_MD, to);
    rig.vault.userSave(A_MD, text(C9));
  });
  assert.ok(moved.includes(`edit ${hashOf(C2)}`));
  assert.ok(!moved.some((item) => item.includes(hashOf(C9))));
});
