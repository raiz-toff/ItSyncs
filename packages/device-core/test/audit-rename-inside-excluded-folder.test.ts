/**
 * AUDIT (notes/delete-audit.md, case R1). EXPECTED TO FAIL: every test in this file shows a fault.
 *
 * FR-045, SP-039, owner decisions M and AC: a change of selective-sync rules never creates a
 * delete, and exclusion wins: what the user does to local files in an excluded folder is not
 * synced. A delete event under an excluded folder records nothing (`underExcludedFolder`), and a
 * save there records nothing (`planContent`).
 *
 * A rename has no such check. A file that was synced before the user excluded its folder stays
 * bound. When the user then renames it inside that folder, `recordRename` sees a target outside
 * the synced set and takes the rename for a move out of the synced set: it queues a delete of the
 * server file, marked "moved out of the synced set", which passes the delete guard. The user moved
 * nothing out of the synced set: the file was already outside it, by the rules.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { QueueItem } from "@obsidockd/protocol";
import { A_MD, binding, C1, F1, fileId, path, Rig, text } from "./harness.js";

const F2 = fileId("F2");

function exclude(rig: Rig, folders: readonly string[]): void {
  rig.capabilities.setRules({ excludedFolders: folders.map((f) => path(f)) });
  rig.input({ kind: "selective-sync-changed" });
  rig.run();
}

const deletes = (rig: Rig): QueueItem[] => rig.queue().filter((q) => q.kind === "delete");

test("FR-045 (audit R1): a rename of a synced file inside a folder the user has since excluded sends no delete", () => {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  exclude(rig, ["notes"]);
  rig.vault.userRename(A_MD, path("notes/renamed.md"));
  rig.deliverEvents();
  rig.run();
  assert.deepEqual(
    deletes(rig).map((q) => [q.target, q.movedOutOfSyncedSet]),
    [],
    "the file was already outside the synced set: the user moved nothing out of it",
  );
});

test("FR-045 (audit R1): a rename of a subfolder inside an excluded folder sends no delete of the files in it", () => {
  const rig = new Rig();
  const a = path("big/sub/a.md");
  const b = path("big/sub/b.md");
  rig.seed([binding({ fileId: F1, path: a }), binding({ fileId: F2, path: b })]);
  rig.vault.seedFile(a, text(C1));
  rig.vault.seedFile(b, text(C1));
  rig.ready();
  rig.input({ kind: "connection-lost" });
  exclude(rig, ["big"]);
  rig.vault.userRenameFolder(path("big/sub"), path("big/sub2"));
  rig.deliverEvents();
  rig.run();
  assert.deepEqual(
    deletes(rig).map((q) => q.target),
    [],
    "no file left the synced set by this rename",
  );
});

test("FR-045 (audit R1): the same when the rules already excluded the folder at start", () => {
  const rig = Rig.synced({
    capabilities: { rules: { excludedFolders: [path("notes")] } },
  }).ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userRename(A_MD, path("notes/renamed.md"));
  rig.deliverEvents();
  rig.run();
  assert.deepEqual(deletes(rig), [], "no delete of the server file");
});
