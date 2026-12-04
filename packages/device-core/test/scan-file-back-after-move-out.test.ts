/**
 * FR-045 (user-choices seed 368): the user moved a folder out of the synced set and back, both before the
 * device recorded it, and the rule had ended by then. The delete of the moved-out file is queued, and a scan
 * finds the same bytes at its old path again. They are a new file: the server deletes the one it was.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { A_MD, C2, hashOf, path, Rig, text } from "./harness.js";

const DAILY = path("daily");
const OUT = path("daily/a.md");

/** F1 was moved to an excluded folder and its delete waits; `back` stands at its old path, unseen. */
function scanned(back: string | null, recorded = false): Rig {
  const rig = new Rig({ capabilities: { rules: { excludedFolders: [DAILY] } } });
  const synced = Rig.synced();
  rig.seed([...synced.snapshot().bindings]);
  rig.vault.seedFile(A_MD, text(C2));
  rig.store.commit({
    putBindings: [{ ...synced.snapshot().bindings[0], baseHash: hashOf(C2) } as never],
  });
  rig.ready();
  rig.vault.userRename(A_MD, OUT);
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.movedOutOfSyncedSet]),
    [["delete", true]],
  );
  if (back !== null && !recorded) rig.vault.seedFile(A_MD, text(back));
  if (back !== null && recorded) rig.vault.userSave(A_MD, text(back));
  rig.deliverEvents();
  rig.vault.seedFile(path("archive/z.md"), text("z"));
  rig.capabilities.setRules({ excludedFolders: [] });
  rig.vault.evict(OUT);
  rig.input({ kind: "selective-sync-changed" });
  rig.run();
  return rig;
}

const createsAt = (rig: Rig) =>
  rig
    .queue()
    .filter((q) => q.kind === "create" && q.target.kind === "path" && q.target.path === A_MD);

test("user-choices seed 368: the same bytes found at the moved-out file's old path are a new file", () => {
  const rig = scanned(C2);
  assert.deepEqual(
    createsAt(rig).map((q) => q.contentHash),
    [hashOf(C2)],
  );
});

test("near miss: other bytes there are one new file, as before", () => {
  assert.equal(createsAt(scanned("other bytes")).length, 1);
});

test("near miss: with nothing there, no new file", () => {
  assert.equal(createsAt(scanned(null)).length, 0);
});

test("near miss: a new file already recorded there is not recorded twice", () => {
  assert.equal(createsAt(scanned(C2, true)).length, 1);
});
