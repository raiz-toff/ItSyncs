/**
 * FR-045 (owner decisions M and AC of 2026-11-23): a delete event at a path under a folder the
 * device's selective-sync rules now exclude records nothing. A change of the rules never creates a
 * delete, and exclusion wins. A queued create recorded there before the rules changed is still
 * sent, and the file it binds is later a missing item (FR-119).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { OperationResult, QueueItem } from "@obsidockd/protocol";
import {
  A_MD,
  C2,
  C3,
  F1,
  fileId,
  hashOf,
  path,
  pos,
  pushResult,
  Rig,
  rev,
  text,
} from "./harness.js";

const G1 = fileId("G1");
const N_MD = path("notes/n.md");

function exclude(rig: Rig, folders: readonly string[]): void {
  rig.capabilities.setRules({ excludedFolders: folders.map((f) => path(f)) });
  rig.input({ kind: "selective-sync-changed" });
  rig.run();
}

/** A device with a queued create at `notes/n.md`, its file there, and the push not yet answered. */
function queuedCreate(): Rig {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userSave(N_MD, text(C2));
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["create"],
  );
  return rig;
}

function committedCreate(operationId: string): OperationResult {
  return {
    operationId: operationId as never,
    outcome: "committed",
    revision: rev("RN"),
    contentHash: hashOf(C2),
    position: pos(101),
    file: G1,
    currentPath: N_MD,
  };
}

test("FR-045, decision AC: a delete event under a folder the device now excludes records nothing, and the queued create there is still sent", () => {
  const rig = queuedCreate();
  exclude(rig, ["notes"]);
  rig.vault.userDelete(N_MD);
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["create"],
    "no delete is recorded for the create made before the exclusion",
  );
  // A restart: the create is sent again, and the file it binds is missing.
  rig.crash();
  rig.boot();
  rig.answerPulls();
  const create = rig.queue()[0] as QueueItem;
  assert.deepEqual(
    rig.lastOps().map((op) => [op.kind, op.operationId]),
    [["create", create.operationId]],
    "the create is still sent, and nothing else",
  );
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [committedCreate(create.operationId)]),
  });
  assert.equal(rig.bindingOf(G1)?.path, N_MD);
  assert.deepEqual(rig.snapshot().missing, [{ fileId: G1, path: N_MD, holdId: null }]);
  assert.ok(!rig.queue().some((q) => q.kind === "delete"));
});

test("FR-045, decision AC: a delete event for a bound file under a folder the device now excludes records no delete: the file leaves the synced set here", () => {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  exclude(rig, ["notes"]);
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  assert.deepEqual(rig.queue(), [], "no delete of the server file is recorded");
  assert.deepEqual(
    rig.snapshot().exclusions.map((e) => [e.fileId, e.path, e.kind, e.pulled !== undefined]),
    [[F1, A_MD, "excluded", true]],
    "the device records that it no longer syncs the file, with the revision it held",
  );
  assert.deepEqual(rig.snapshot().missing, []);
  assert.ok(
    rig.snapshot().bindings.every((b) => b.fileId !== F1 || b.tombstone === true),
    "the binding ends",
  );
});

test("decisions AC and I: a file saved there under the exclusion is its own new file when the folder is included again", () => {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  exclude(rig, ["notes"]);
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  rig.vault.userSave(A_MD, text(C3));
  rig.deliverEvents();
  assert.deepEqual(rig.queue(), [], "nothing is recorded under the exclusion");
  exclude(rig, []);
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.contentHash, q.target]),
    [["create", hashOf(C3), { kind: "path", path: A_MD }]],
    "the file found there is a new file, never an edit of the file the user deleted",
  );
  assert.equal(rig.read(A_MD), C3, "the user's file is not overwritten");
  const again = rig.bindingOf(F1);
  assert.equal(again?.path, A_MD, "the server file is bound again where it is");
  assert.equal(again?.needsCurrent, true, "and is fetched when the path is free");
  assert.deepEqual(rig.snapshot().exclusions, []);
});

test("near miss: a bound file with an unsent edit stays bound when its local copy is deleted under an exclusion", () => {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  exclude(rig, ["notes"]);
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["edit"],
    "the queued edit is kept and no delete is recorded",
  );
  assert.equal(rig.bindingOf(F1)?.tombstone, undefined, "the file stays bound (FR-042)");
  assert.deepEqual(rig.snapshot().exclusions, []);
});

test("near miss: the same delete with the folder not excluded deletes the queued create", () => {
  const rig = queuedCreate();
  exclude(rig, ["archive"]);
  const create = rig.queue()[0] as QueueItem;
  rig.vault.userDelete(N_MD);
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.target]),
    [
      ["create", { kind: "path", path: N_MD }],
      ["delete", { kind: "queued", operationId: create.operationId }],
    ],
  );
});

test("near miss: the same delete of a bound file with the folder not excluded is a delete of that file", () => {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  exclude(rig, ["archive"]);
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.target]),
    [["delete", { kind: "file", file: F1 }]],
  );
});

test("near miss: a delete made before the folder was excluded, still waiting when the rules change, is recorded", () => {
  const rig = queuedCreate();
  const create = rig.queue()[0] as QueueItem;
  rig.vault.userDelete(N_MD);
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
  exclude(rig, ["notes"]);
  rig.run();
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.target]),
    [
      ["create", { kind: "path", path: N_MD }],
      ["delete", { kind: "queued", operationId: create.operationId }],
    ],
    "the user deleted the file while it was synced",
  );
});

test("decisions AC, M and X: a file saved under the exclusion after that delete is never taken for the queued create", () => {
  const rig = queuedCreate();
  const create = rig.queue()[0] as QueueItem;
  exclude(rig, ["notes"]);
  rig.vault.userDelete(N_MD);
  rig.deliverEvents();
  assert.equal(rig.queue()[0]?.foundAbsent, true, "the create's file is recorded absent");
  // A file saved in the excluded folder stays local: it is not the create's file coming back.
  rig.vault.userSave(N_MD, text(C3));
  rig.deliverEvents();
  assert.equal(rig.queue()[0]?.foundAbsent, true);
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["create"],
    "nothing is recorded under the exclusion",
  );
  // The rules include the folder again: the file found there is its own new file.
  exclude(rig, []);
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.contentHash, q.target.kind]),
    [
      ["create", hashOf(C2), "path"],
      ["create", hashOf(C3), "path"],
    ],
    "never an edit of the create whose file the user deleted",
  );
  assert.equal(rig.queue()[0]?.operationId, create.operationId);
});
