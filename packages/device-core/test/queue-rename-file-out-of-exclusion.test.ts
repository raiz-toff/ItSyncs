/**
 * FR-045, decision M (seed 778): a file the device holds in a folder the rules exclude is saved
 * there, which records nothing, and the user then renames it to a synced path. The rename was
 * recorded and the save never, so it stayed unsent. The file is read where the rename put it, as a
 * folder renamed out of an excluded name is scanned (`queue-rename-folder-out-of-exclusion`).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { binding, C1, C2, fileId, hashOf, path, Rig, rev, text } from "./harness.js";

const F2 = fileId("F2");
const INSIDE = path("archive/c.md");
const TO = path("work/c.md");

function deliver(rig: Rig): number {
  rig.vault.settle();
  let reads = 0;
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
  while (rig.run((effect) => effect.kind === "vault-read") !== null) {
    reads += 1;
    rig.run((effect) => effect.kind !== "vault-read");
  }
  return reads;
}

function holding(at = INSIDE): Rig {
  return Rig.synced({ capabilities: { rules: { excludedFolders: [path("archive")] } } }, [
    binding({ fileId: F2, path: at, base: rev("R8"), baseHash: hashOf(C1) }),
  ]).ready();
}

const recorded = (rig: Rig) => rig.queue().map((item) => [item.kind, item.contentHash]);

test("seed 778: a save made under the rules is recorded when the file is renamed to a synced path", () => {
  const rig = holding();
  rig.vault.userSave(INSIDE, text(C2));
  assert.equal(deliver(rig), 0, "nothing is read under the exclusion");
  assert.deepEqual(recorded(rig), []);
  rig.vault.userRename(INSIDE, TO);
  deliver(rig);
  assert.deepEqual(recorded(rig), [
    ["move", null],
    ["edit", hashOf(C2)],
  ]);
});

test("near miss: a file renamed out of the exclusion with the content it had is only moved", () => {
  const rig = holding();
  rig.vault.userRename(INSIDE, TO);
  deliver(rig);
  assert.deepEqual(recorded(rig), [["move", null]]);
});

test("near miss: a rename inside the synced set reads nothing", () => {
  const rig = holding(path("notes/c.md"));
  rig.vault.userRename(path("notes/c.md"), TO);
  assert.equal(deliver(rig), 0);
  assert.deepEqual(recorded(rig), [["move", null]]);
});
