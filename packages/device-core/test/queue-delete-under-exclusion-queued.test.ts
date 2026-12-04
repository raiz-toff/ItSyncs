/**
 * FR-045, FR-119, FR-042 (owner decisions AA and AC; seeds 263, 511): a bound file with queued
 * operations whose local file the user deleted under an excluded folder stays bound, because its
 * queued work is still sent. The deleted local file is recorded as a missing item, so a file the
 * user then puts at the path is a new file when the folder is included again, never an edit of
 * the old binding.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { A_MD, C2, C3, F1, hashOf, path, Rig, text } from "./harness.js";

const NOTES = path("notes");

function exclude(rig: Rig, folders: readonly string[]): void {
  rig.capabilities.setRules({ excludedFolders: folders.map((f) => path(f)) });
  rig.input({ kind: "selective-sync-changed" });
  rig.run();
}

/** F1 bound at A_MD with one unsent edit, and the folder then excluded. */
function editedThenExcluded(): Rig {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  exclude(rig, [NOTES]);
  return rig;
}

test("decision AC: a delete under an exclusion of a file with a queued edit records it missing and keeps the edit", () => {
  const rig = editedThenExcluded();
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["edit"],
    "the queued edit is kept and no delete is recorded",
  );
  assert.equal(rig.bindingOf(F1)?.tombstone, undefined, "the file stays bound (FR-042)");
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: A_MD, holdId: null }]);
  assert.deepEqual(rig.snapshot().exclusions, []);
});

test("decisions AA and AC: a different file put there under the exclusion is a new file when the folder is included again", () => {
  const rig = editedThenExcluded();
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  rig.vault.userSave(A_MD, text(C3));
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["edit"],
    "nothing is recorded under the exclusion",
  );
  exclude(rig, []);
  rig.deliverEvents();
  const queue = rig.queue();
  assert.deepEqual(
    queue.map((q) => q.kind),
    ["edit", "create"],
  );
  assert.deepEqual(
    [queue[1]?.contentHash, queue[1]?.target],
    [hashOf(C3), { kind: "path", path: A_MD }],
  );
  assert.equal(rig.read(A_MD), C3, "the user's file is not overwritten");
});

test("FR-042: the queued edit of the deleted file is still sent, and the missing item stays", () => {
  const rig = editedThenExcluded();
  const edit = rig.queue()[0];
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  rig.crash();
  rig.boot();
  rig.answerPulls();
  assert.deepEqual(
    rig.lastOps().map((op) => [op.kind, op.operationId]),
    [["edit", edit?.operationId]],
  );
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: A_MD, holdId: null }]);
});

test("near miss: a delete and a save at the same path before the check is the same file saved again, and records nothing missing (FR-130)", () => {
  const rig = editedThenExcluded();
  rig.vault.userDelete(A_MD);
  rig.vault.userSave(A_MD, text(C3));
  rig.deliverEvents();
  assert.deepEqual(rig.snapshot().missing, []);
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["edit"],
  );
});

test("near miss: a bound file with an empty queue deleted under an exclusion still leaves the synced set", () => {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  exclude(rig, [NOTES]);
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  assert.deepEqual(rig.snapshot().missing, []);
  assert.deepEqual(
    rig.snapshot().exclusions.map((e) => [e.fileId, e.path, e.kind]),
    [[F1, A_MD, "excluded"]],
  );
});
