/**
 * A file the rescan finds, after a folder is included again, at the path of a bound file that had
 * a missing item before the inclusion is a new file (owner decisions I and AA of 2026-11-23,
 * seed 339). The missing file keeps its missing item. With no exclusion involved, the startup scan
 * after the device was down still takes a file found there for that file returning (decision F2).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { A_MD, C3, F1, fileId, hashOf, path, Rig, text } from "./harness.js";

function exclude(rig: Rig, folders: readonly string[]): void {
  rig.capabilities.setRules({ excludedFolders: folders.map((f) => path(f)) });
  rig.input({ kind: "selective-sync-changed" });
  rig.run();
}

/** F1 is bound at notes/a.md, and the device has recorded it missing there. */
function missingF1(): Rig {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.evict(A_MD);
  rig.crash();
  rig.boot();
  rig.answerPulls();
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: A_MD, holdId: null }]);
  return rig;
}

test("decisions I and AA: a file saved under an exclusion at a missing file's path is a new file when the folder is included again", () => {
  const rig = missingF1();
  exclude(rig, ["notes"]);
  rig.vault.userSave(A_MD, text(C3));
  rig.deliverEvents();
  assert.deepEqual(rig.queue(), [], "nothing is recorded under the exclusion");
  exclude(rig, []);
  rig.deliverEvents();
  rig.run();
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.contentHash, q.target]),
    [["create", hashOf(C3), { kind: "path", path: A_MD }]],
    "a create, never an edit of F1",
  );
  assert.deepEqual(
    rig.snapshot().missing,
    [{ fileId: F1, path: A_MD, holdId: null }],
    "F1 keeps its missing item",
  );
});

test("near miss, decision F2: with no exclusion, the startup scan takes a file found at a missing file's path for that file returning", () => {
  const rig = missingF1();
  rig.crash();
  rig.vault.userSave(A_MD, text(C3));
  rig.vault.settle();
  rig.vault.takeEvents();
  rig.boot();
  rig.answerPulls();
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.contentHash, q.target]),
    [["edit", hashOf(C3), { kind: "file", file: F1 }]],
  );
  assert.deepEqual(rig.snapshot().missing, [], "the file returned");
});

// Seed 2831: the rescan a rule change causes is of a device that ran all along, so it finds no file
// that left while the device was not running, wherever the changed folder is.

test("decision AA, FR-044 (seed 2831): a save a refusal withheld at a missing file's path is not that file returning when another folder is included again", () => {
  const rig = missingF1();
  exclude(rig, ["archive"]);
  rig.store.commit({
    putBlocked: [
      {
        path: A_MD,
        reason: "path-collision",
        fileId: fileId("F2"),
        operationId: null,
        contentHash: null,
        targetPath: null,
      },
    ],
  });
  rig.crash();
  rig.boot();
  rig.answerPulls();
  rig.input({ kind: "connection-lost" });
  rig.vault.userSave(A_MD, text(C3));
  rig.deliverEvents();
  assert.deepEqual(rig.queue(), [], "the other file's refusal withholds the new file's save");
  exclude(rig, []);
  rig.deliverEvents();
  assert.deepEqual(rig.queue(), [], "no edit of F1");
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: A_MD, holdId: null }]);
});

test("decision AA (seed 2831): a file a rescan of the running device finds at a missing file's path, outside the folder included again, is a new file", () => {
  const rig = missingF1();
  exclude(rig, ["archive"]);
  rig.vault.seedFile(A_MD, text(C3));
  exclude(rig, []);
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.contentHash, q.target]),
    [["create", hashOf(C3), { kind: "path", path: A_MD }]],
  );
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: A_MD, holdId: null }]);
});

test("near miss, decision F2: the startup scan still takes the file for the missing one when another folder is included again meanwhile", () => {
  const rig = missingF1();
  exclude(rig, ["archive"]);
  rig.crash();
  rig.vault.userSave(A_MD, text(C3));
  rig.vault.settle();
  rig.vault.takeEvents();
  rig.boot((effect) => effect.kind === "vault-list");
  rig.capabilities.setRules({ excludedFolders: [] });
  rig.step({ kind: "selective-sync-changed" });
  rig.run();
  rig.answerPulls();
  assert.ok(
    rig.queue().some((q) => q.kind === "edit" && q.contentHash === hashOf(C3)),
    "recorded as F1's edit",
  );
  assert.deepEqual(rig.snapshot().missing, [], "the file returned");
});

test("near miss: a scan the adapter's listing asked for still takes the file for the missing one", () => {
  const rig = missingF1();
  rig.vault.seedFile(A_MD, text(C3));
  rig.input({ kind: "scan-result", files: [] });
  rig.run();
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.target]),
    [["edit", { kind: "file", file: F1 }]],
  );
});
