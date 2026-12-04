/**
 * FR-045, data-model 3.10 (seed 5128): a save and then a rename of its file wait when the user excludes the
 * folder the file was renamed into, and the user saves the file there again before the device has read it.
 * The save from before the change is recorded after the rename (FR-136), at the file's new path, and its read
 * returned the later save's bytes, which were sent although the user made them in an excluded folder. It
 * waits with the later save for the rules, as a save that was never renamed does (user-choices seed 26).
 *
 * Near misses: the rename itself is recorded, it was made while both folders were synced; with another
 * folder excluded the later content is recorded once; with nothing saved since, the save is recorded.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { A_MD, C2, C9, hashOf, path, Rig, text } from "./harness.js";

const BUSY = path("todo.md");
const TO = path("daily/a.md");

function receive(rig: Rig): void {
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
}

/** A save of notes/a.md and its rename to daily/a.md wait when `excluded` is excluded. */
function queued(excluded: string, again: boolean): string[] {
  const rig = Rig.synced().ready();
  rig.vault.userSave(BUSY, text("busy"));
  receive(rig);
  assert.equal(rig.open?.kind, "vault-read", "the device reads the busy file");
  rig.vault.userSave(A_MD, text(C2));
  receive(rig);
  rig.vault.userRename(A_MD, TO);
  receive(rig);
  rig.capabilities.setRules({ excludedFolders: [path(excluded)] });
  rig.step({ kind: "selective-sync-changed" });
  if (again) rig.vault.userSave(TO, text(C9));
  receive(rig);
  rig.run();
  return rig.queue().map((q) => `${q.kind} ${q.contentHash}`);
}

test("seed 5128: what the user saved in the folder after excluding it is not recorded for the renamed file's earlier save", () => {
  const items = queued("daily", true);
  assert.ok(!items.some((item) => item.includes(hashOf(C9))), items.join(", "));
  assert.ok(
    items.some((item) => item.startsWith("move ")),
    "the rename is recorded",
  );
});

test("near miss: with another folder excluded the later content is recorded once", () => {
  const items = queued("archive", true);
  assert.equal(items.filter((item) => item === `edit ${hashOf(C9)}`).length, 1, items.join(", "));
});

test("near miss: the save made before the change is recorded when nothing was saved there since", () => {
  const items = queued("daily", false);
  assert.ok(items.includes(`edit ${hashOf(C2)}`), items.join(", "));
});
