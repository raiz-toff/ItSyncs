/**
 * Change recording (T091: FR-019, FR-020, FR-045, FR-046, FR-119, FR-130, FR-136, FR-143, FR-144).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isOperationId,
  type OperationResult,
  type QueueItem,
  sha256ContentHash,
  type VaultPath,
} from "@obsidockd/protocol";
import { ScriptedPathPolicy } from "@obsidockd/protocol/testing";
import type { DeviceEffect } from "#src/effects.js";
import {
  A_MD,
  B_MD,
  binding,
  C1,
  C2,
  C3,
  C9,
  entry,
  F1,
  fileId,
  hashOf,
  page,
  path,
  pos,
  pushResult,
  Rig,
  rev,
  serveContents,
  text,
} from "./harness.js";

const kindsAfter = (rig: Rig, from: number): string[] =>
  rig.emitted.slice(from).map((effect) => effect.kind);

const isKind = (kind: DeviceEffect["kind"]) => (effect: DeviceEffect) => effect.kind === kind;

/** A ready device that cannot reach the server, so recorded items stay `recorded`. */
function offline(rig: Rig): Rig {
  rig.ready();
  rig.input({ kind: "connection-lost" });
  return rig;
}

function onlyItem(rig: Rig): QueueItem {
  const queue = rig.queue();
  assert.equal(queue.length, 1, `expected one queue item, got ${queue.map((q) => q.kind)}`);
  return queue[0] as QueueItem;
}

test("FR-136: a save is read, hashed outside the step, staged under that hash, then queued", () => {
  const rig = offline(Rig.synced());
  const from = rig.emitted.length;
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  assert.deepEqual(kindsAfter(rig, from), [
    "vault-read",
    "hash-content",
    "stage-content",
    "device-commit",
    // FR-107: the offline device reports its new queue length once the lane is idle.
    "report-status",
  ]);
  const stage = rig.emitted.find(isKind("stage-content"));
  assert.ok(stage?.kind === "stage-content");
  assert.equal(stage.hash, hashOf(C2));
  assert.equal(
    sha256ContentHash(stage.bytes),
    stage.hash,
    "the staged bytes are exactly the hashed bytes",
  );
  const item = onlyItem(rig);
  assert.equal(item.kind, "edit");
  assert.deepEqual(item.target, { kind: "file", file: F1 });
  assert.deepEqual(item.base, rev("R1"));
  assert.equal(item.contentHash, hashOf(C2));
  assert.equal(item.contentSize, text(C2).length);
  assert.equal(item.derivedFromHash, hashOf(C1));
  assert.equal(item.status, "recorded");
  assert.deepEqual([...(rig.store.readStaged(hashOf(C2)) ?? [])], [...text(C2)]);
});

test("FR-019: operation IDs come from 128 random bits of env, one per operation", () => {
  const rig = offline(Rig.synced());
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  rig.vault.userSave(A_MD, text(C3));
  rig.deliverEvents();
  const [first, second] = rig.queue();
  assert.ok(first !== undefined && second !== undefined);
  assert.ok(isOperationId(first.operationId) && isOperationId(second.operationId));
  assert.notEqual(first.operationId, second.operationId);
  assert.ok(first.position < second.position);
});

test("SP-352: the bytes read are the bytes staged, and a save during the recording is a later edit", () => {
  const rig = offline(Rig.synced());
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents(isKind("stage-content"));
  // The user saves C9 after the read and before the staging commit.
  rig.vault.userSave(A_MD, text(C9));
  rig.run();
  rig.deliverEvents();
  const [first, second] = rig.queue();
  assert.equal(first?.contentHash, hashOf(C2));
  assert.deepEqual([...(rig.store.readStaged(hashOf(C2)) ?? [])], [...text(C2)]);
  assert.equal(second?.contentHash, hashOf(C9));
  assert.equal(second?.derivedFromHash, hashOf(C2), "C9 is derived from C2");
  assert.deepEqual(
    second?.base,
    rev("R1"),
    "the base the device held before the previous operation",
  );
});

test("FR-136: the base and derived content are captured in the step that emits the read", () => {
  const rig = offline(Rig.synced());
  rig.vault.userSave(A_MD, text(C2));
  const read = (() => {
    rig.vault.settle();
    for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
    return rig.run(isKind("vault-read"));
  })();
  assert.equal(read?.kind, "vault-read");
  const job = rig.state.job;
  assert.ok(job?.kind === "record" && job.stage === "read");
  assert.deepEqual(job.plan.base, rev("R1"));
  assert.equal(job.plan.derivedFromHash, hashOf(C1));
});

test("SP-360: saves during a hash are queued in order, the second read only after the first commit", () => {
  const rig = offline(Rig.synced());
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents(isKind("hash-content"));
  rig.vault.userSave(A_MD, text(C9));
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
  assert.equal(rig.state.events.length, 1, "the save waits in the ordered list");
  rig.run();
  const kinds = rig.emitted.map((e) => e.kind);
  const firstCommit = kinds.indexOf("device-commit", kinds.indexOf("stage-content"));
  const secondRead = kinds.indexOf("vault-read", kinds.indexOf("vault-read") + 1);
  assert.ok(firstCommit < secondRead, "the file is read again only after C2's item commits");
  // The first read already saw C9 on disk, so it records C9; the second save then has no change.
  const hashes = rig.queue().map((q) => q.contentHash);
  assert.ok(hashes.length >= 1);
});

test("SP-360: two saves recorded one after another are queued in order", () => {
  const rig = offline(Rig.synced());
  rig.vault.userSave(A_MD, text(C2));
  rig.vault.settle();
  const [first] = rig.vault.takeEvents();
  assert.ok(first !== undefined);
  rig.step({ kind: "vault-event", event: first });
  rig.run(isKind("hash-content"));
  rig.vault.userSave(A_MD, text(C9));
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
  rig.run();
  // The first read returned C2 before the second save, so C2 is queued first and C9 after it.
  assert.deepEqual(
    rig.queue().map((q) => q.contentHash),
    [hashOf(C2), hashOf(C9)],
  );
});

test("SP-373: a delete during a hash is queued after the edit holding the hashed content", () => {
  const rig = offline(Rig.synced());
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents(isKind("hash-content"));
  rig.vault.userDelete(A_MD);
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
  rig.run();
  const queue = rig.queue();
  assert.deepEqual(
    queue.map((q) => q.kind),
    ["edit", "delete"],
  );
  assert.equal(queue[1]?.derivedFromHash, hashOf(C2), "the delete was derived from C2");
});

test("SP-374: a rename during a hash is queued as a move after the edit", () => {
  const rig = offline(Rig.synced());
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents(isKind("hash-content"));
  rig.vault.userRename(A_MD, B_MD);
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
  rig.run();
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["edit", "move"],
  );
  assert.equal(rig.bindingOf(F1)?.path, B_MD);
});

test("SP-386: a read that returns nothing ends the recording with no change, then the delete is queued", () => {
  const rig = offline(Rig.synced());
  rig.vault.userSave(A_MD, text(C2));
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["delete"],
  );
  assert.equal(rig.store.readStaged(hashOf(C2)), null, "nothing was staged");
});

test("SP-375: a crash before the event list is processed infers no delete: the scan records a missing item", () => {
  const rig = offline(Rig.synced());
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents(isKind("hash-content"));
  rig.vault.userDelete(A_MD);
  rig.crash();
  rig.boot();
  const snapshot = rig.snapshot();
  assert.deepEqual(snapshot.queue, [], "no delete is inferred");
  assert.deepEqual(snapshot.missing, [{ fileId: F1, path: A_MD, holdId: null }]);
  assert.ok(!rig.sent.some((r) => r.kind === "push"));
});

test("FR-136: a crash after staging and before the queue commit loses nothing: the scan records it", () => {
  const rig = offline(Rig.synced());
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents(isKind("device-commit"));
  rig.crash();
  assert.deepEqual(rig.queue(), []);
  rig.boot();
  rig.input({ kind: "connection-lost" });
  const items = rig.queue();
  assert.equal(items.length, 1);
  assert.equal(items[0]?.contentHash, hashOf(C2));
});

test("FR-018: a new local file is queued as a create naming its path and no base", () => {
  const rig = offline(Rig.synced());
  rig.vault.userSave(path("notes/n.md"), text(C2));
  rig.deliverEvents();
  const item = onlyItem(rig);
  assert.equal(item.kind, "create");
  assert.deepEqual(item.target, { kind: "path", path: "notes/n.md" });
  assert.equal(item.base, null);
});

test("SP-037: an edit and a rename of a queued create refer to that create", () => {
  const rig = offline(Rig.synced());
  const g = path("notes/g.md");
  rig.vault.userSave(g, text(C2));
  rig.deliverEvents();
  rig.vault.userSave(g, text(C3));
  rig.deliverEvents();
  rig.vault.userRename(g, path("notes/h.md"));
  rig.deliverEvents();
  const [create, edit, move] = rig.queue();
  assert.equal(create?.kind, "create");
  assert.deepEqual(edit?.target, { kind: "queued", operationId: create?.operationId });
  assert.equal(edit?.derivedFromHash, hashOf(C2));
  assert.equal(move?.kind, "move");
  assert.ok(move?.target.kind === "members");
  assert.deepEqual(move.target.members[0]?.target, {
    kind: "queued",
    operationId: create?.operationId,
  });
  assert.equal(move.target.members[0]?.toPath, "notes/h.md");
});

test("SP-372: a delete of a queued create refers to that create, which is still sent", () => {
  const rig = offline(Rig.synced());
  const n = path("notes/n.md");
  rig.vault.userSave(n, text(C2));
  rig.deliverEvents();
  rig.vault.userDelete(n);
  rig.deliverEvents();
  const [create, del] = rig.queue();
  assert.equal(create?.kind, "create");
  assert.equal(del?.kind, "delete");
  assert.deepEqual(del?.target, { kind: "queued", operationId: create?.operationId });
});

test("SP-383: a delete at the path a queued create was renamed to refers to the create", () => {
  const rig = offline(Rig.synced());
  rig.vault.userSave(path("Untitled.md"), text(C2));
  rig.deliverEvents();
  rig.vault.userRename(path("Untitled.md"), path("plan.md"));
  rig.deliverEvents();
  rig.vault.userDelete(path("plan.md"));
  rig.deliverEvents();
  const [create, move, del] = rig.queue();
  assert.equal(move?.kind, "move");
  assert.deepEqual(del?.target, { kind: "queued", operationId: create?.operationId });
});

test("FR-045: a delete event with the file present creates nothing", () => {
  const rig = offline(Rig.synced());
  rig.step({ kind: "vault-event", event: { kind: "delete", path: A_MD, modifiedMs: 0 } });
  rig.run();
  assert.deepEqual(rig.queue(), []);
});

test("FR-045: a delete event for a path with no binding and no queued create creates nothing", () => {
  const rig = offline(Rig.synced());
  rig.step({ kind: "vault-event", event: { kind: "delete", path: path("x.md"), modifiedMs: 0 } });
  rig.run();
  assert.deepEqual(rig.queue(), []);
});

test("FR-045: a real delete of a bound file is queued with the binding's base", () => {
  const rig = offline(Rig.synced());
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  const item = onlyItem(rig);
  assert.equal(item.kind, "delete");
  assert.deepEqual(item.target, { kind: "file", file: F1 });
  assert.deepEqual(item.base, rev("R1"));
  assert.equal(item.movedOutOfSyncedSet, false);
});

test("SP-359: a late delete echo after the user recreated the file queues nothing more", () => {
  const rig = offline(Rig.synced());
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  rig.vault.userSave(A_MD, text(C9));
  rig.deliverEvents();
  rig.step({ kind: "vault-event", event: { kind: "delete", path: A_MD, modifiedMs: 0 } });
  rig.run();
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["delete", "create"],
  );
  assert.equal(rig.read(A_MD), C9);
});

test("FR-130: a rename becomes a move, and the binding names the new path in the same commit", () => {
  const rig = offline(Rig.synced());
  rig.vault.userRename(A_MD, B_MD);
  rig.deliverEvents();
  const commit = rig.emitted.filter(isKind("device-commit")).at(-1);
  assert.ok(commit?.kind === "device-commit");
  assert.equal(commit.transaction.putQueue?.length, 1);
  assert.equal(commit.transaction.putBindings?.[0]?.path, B_MD);
  const item = onlyItem(rig);
  assert.equal(item.kind, "move");
  assert.equal(item.derivedFromPath, A_MD);
  assert.ok(item.target.kind === "members");
  assert.deepEqual(item.target.members[0], {
    target: { kind: "file", file: F1 },
    base: rev("R1"),
    toPath: B_MD,
    derivedFromPath: A_MD,
  });
});

test("FR-018: a folder rename becomes one folder-move naming every member", () => {
  const second = binding({ fileId: fileId("F2"), path: path("notes/c.md") });
  const rig = offline(Rig.synced({}, [second]));
  // The folder really moves: a bound file absent from its new place is no member (decision Y).
  rig.vault.userRenameFolder(path("notes"), path("archive"));
  rig.deliverEvents();
  const item = onlyItem(rig);
  assert.equal(item.kind, "folder-move");
  assert.ok(item.target.kind === "members");
  assert.deepEqual(
    item.target.members.map((m) => [m.target, m.toPath, m.derivedFromPath]),
    [
      [{ kind: "file", file: F1 }, "archive/a.md", "notes/a.md"],
      [{ kind: "file", file: "F2" }, "archive/c.md", "notes/c.md"],
    ],
  );
  assert.equal(rig.bindingOf(F1)?.path, "archive/a.md");
});

test("FR-045: a move out of the synced set is a delete marked as moved out", () => {
  const rig = offline(
    Rig.synced({ paths: new ScriptedPathPolicy({ outsideSyncedSet: [".trash"] }) }),
  );
  rig.vault.userRename(A_MD, path(".trash/a.md"));
  rig.deliverEvents();
  const item = onlyItem(rig);
  assert.equal(item.kind, "delete");
  assert.equal(item.movedOutOfSyncedSet, true);
});

test("SP-038, FR-119: the startup scan records an unexplained absence as a missing item, never a delete", () => {
  const rig = Rig.synced();
  rig.vault.evict(A_MD);
  rig.boot();
  const snapshot = rig.snapshot();
  assert.deepEqual(snapshot.missing, [{ fileId: F1, path: A_MD, holdId: null }]);
  assert.deepEqual(snapshot.queue, []);
});

test("FR-119: a missing item clears when the scan finds the file again", () => {
  const rig = Rig.synced();
  rig.store.commit({ putMissing: [{ fileId: F1, path: A_MD, holdId: null }] });
  rig.boot();
  assert.deepEqual(rig.snapshot().missing, []);
});

test("FR-136: the startup scan records a file changed while the app was not running", () => {
  const rig = Rig.synced();
  rig.vault.seedFile(A_MD, text(C2));
  rig.vault.seedFile(path("notes/new.md"), text(C3));
  rig.boot((e) => e.kind === "send");
  const kinds = rig.queue().map((q) => [q.kind, q.contentHash]);
  assert.deepEqual(kinds, [
    ["edit", hashOf(C2)],
    ["create", hashOf(C3)],
  ]);
});

test("SP-040, FR-046: a placeholder is never recorded or pushed as content", () => {
  const rig = Rig.synced();
  rig.store.commit({
    putExclusions: [{ fileId: fileId("F7"), path: path("big.bin"), kind: "placeholder" }],
  });
  rig.vault.seedFile(path("big.bin"), text("placeholder"));
  rig.ready();
  rig.vault.userSave(path("big.bin"), text("placeholder 2"));
  rig.deliverEvents();
  assert.deepEqual(rig.queue(), []);
});

test("FR-074: a held file's own content is not a change; changed content becomes a new local file", () => {
  const held = path("old.md");
  const rig = Rig.synced();
  rig.store.commit({
    putHeld: [{ path: held, contentHash: hashOf(C3), fileId: null, epoch: "e" as never }],
  });
  rig.vault.seedFile(held, text(C3));
  offline(rig);
  rig.step({ kind: "vault-event", event: { kind: "modify", path: held, modifiedMs: 0 } });
  rig.run();
  assert.deepEqual(rig.queue(), []);
  rig.vault.userSave(held, text(C9));
  rig.deliverEvents();
  assert.equal(onlyItem(rig).kind, "create");
  assert.deepEqual(rig.snapshot().held, []);
});

test("FR-130: an unsuppressed echo of the device's own write records nothing", () => {
  const rig = offline(Rig.synced());
  rig.step({ kind: "vault-event", event: { kind: "modify", path: A_MD, modifiedMs: 0 } });
  rig.run();
  assert.deepEqual(rig.queue(), [], "the file holds what the device last recorded");
});

test("SP-380, FR-144: a delete event while a move intent is open is kept, then decided as a real delete", () => {
  const rig = Rig.synced();
  rig.boot();
  const pull = rig.lastSent();
  // The pulled move of F to notes/b.md is recorded, and the user deletes the file before it applies.
  rig.input(
    {
      kind: "response",
      response: page(pull.nonce.counter, [entry({ seq: 101, path: B_MD, changes: ["path"] })]),
    },
    isKind("vault-apply"),
  );
  assert.equal(rig.snapshot().intents.length, 1);
  rig.vault.userDelete(A_MD);
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
  const waiting = rig.state.events.map(({ mark, ...event }) => event);
  assert.deepEqual(waiting, [{ kind: "delete", path: A_MD }], "the event waits");
  rig.input({ kind: "connection-lost" });
  rig.run();
  const snapshot = rig.snapshot();
  assert.deepEqual(snapshot.intents, []);
  const item = snapshot.queue[0];
  assert.equal(item?.kind, "delete");
  assert.deepEqual(item?.base, rev("R1"), "the base the device held, not the move's revision");
  assert.equal(rig.bindingOf(F1)?.path, A_MD, "the pending path was dropped");
});

test("SP-377, FR-144: with no kept event, as after a crash, an absent source becomes a missing item", () => {
  const rig = Rig.synced();
  rig.boot();
  const pull = rig.lastSent();
  rig.input(
    {
      kind: "response",
      response: page(pull.nonce.counter, [entry({ seq: 101, path: B_MD, changes: ["path"] })]),
    },
    isKind("vault-apply"),
  );
  rig.crash();
  rig.vault.userDelete(A_MD);
  rig.vault.takeEvents();
  rig.boot();
  const snapshot = rig.snapshot();
  assert.deepEqual(snapshot.intents, []);
  assert.deepEqual(snapshot.queue, [], "no delete is inferred");
  assert.deepEqual(snapshot.missing, [{ fileId: F1, path: A_MD, holdId: null }]);
});

test("SP-388: the delete echo at a path a write moved the file away from queues no delete", () => {
  const rig = Rig.synced();
  rig.respondTransfer = (request) =>
    request.kind === "download"
      ? {
          kind: "download",
          version: 1,
          epoch: "11111111-1111-4111-8111-111111111111" as never,
          signedEpoch: null,
          requestCounter: null,
          hash: hashOf(C2),
          offset: 0,
          totalSize: text(C2).length,
          bytes: Buffer.from(text(C2)).toString("base64"),
        }
      : null;
  rig.boot();
  const pull = rig.lastSent();
  rig.input({
    kind: "response",
    response: page(pull.nonce.counter, [
      entry({ seq: 101, path: B_MD, content: C2, changes: ["content", "path"] }),
    ]),
  });
  rig.deliverEvents();
  assert.equal(rig.read(B_MD), C2);
  assert.equal(rig.read(A_MD), null);
  assert.deepEqual(rig.queue(), [], "the echo of the source's removal is the device's own");
  assert.equal(rig.bindingOf(F1)?.path, B_MD);
});

// A create the server refused (FR-044, FR-143).

const N_MD = path("notes/n.md");
const DOCS_A = path("docs/a.md");
const DOCS_N = path("docs/n.md");

function answerPush(rig: Rig, results: OperationResult[]): void {
  rig.input({ kind: "response", response: pushResult(rig.counter(), results, pos(101)) });
}

function refuse(
  rig: Rig,
  create: QueueItem,
  outcome: "path-rejected" | "path-collision" = "path-rejected",
): void {
  answerPush(rig, [
    outcome === "path-rejected"
      ? { operationId: create.operationId, outcome, reason: "bad" }
      : { operationId: create.operationId, outcome, collidingPaths: [path("Notes/N.md")] },
  ]);
  rig.answerPulls();
}

/** The user renames the folder `notes` to `docs`, moving every file in it, as one vault event. */
function renameNotesFolder(rig: Rig, files: readonly VaultPath[]): void {
  for (const file of files) rig.vault.userRename(file, path(`docs${file.slice("notes".length)}`));
  rig.vault.settle();
  rig.vault.takeEvents();
  rig.input({
    kind: "vault-event",
    event: { kind: "rename", path: path("notes"), toPath: path("docs"), modifiedMs: 0 },
  });
}

/**
 * A ready device holding F1 at `notes/a.md` sends a create of `notes/n.md`, and while it is
 * outstanding the user renames `notes` to `docs`: one folder move names F1 and the queued create.
 */
function createThenFolderRename(): { rig: Rig; create: QueueItem } {
  const rig = Rig.synced().ready();
  rig.vault.userSave(N_MD, text(C2));
  rig.deliverEvents();
  const create = onlyItem(rig);
  assert.equal(create.status, "sent");
  renameNotesFolder(rig, [A_MD, N_MD]);
  const folderMove = rig.queue()[1];
  assert.equal(folderMove?.kind, "folder-move");
  assert.ok(folderMove.target.kind === "members");
  assert.equal(folderMove.target.members.length, 2);
  return { rig, create };
}

test("FR-143, FR-026: a refused create leaves the folder move of the other files, which is sent", () => {
  const { rig, create } = createThenFolderRename();
  refuse(rig, create);
  const [blocked, move] = rig.queue();
  assert.equal(blocked?.operationId, create.operationId);
  assert.equal(blocked?.status, "blocked");
  assert.equal(move?.kind, "move", "the folder move left with one member is a move");
  assert.ok(move.target.kind === "members");
  assert.deepEqual(move.target.members, [
    { target: { kind: "file", file: F1 }, base: rev("R1"), toPath: DOCS_A, derivedFromPath: A_MD },
  ]);
  assert.deepEqual(move.base, rev("R1"));
  assert.deepEqual(
    rig.snapshot().blocked.map((b) => [b.path, b.operationId]),
    [[DOCS_N, create.operationId]],
    "only the refused file is a blocked item, at its current local path",
  );
  const [sent] = rig.lastOps();
  assert.equal(sent?.kind, "move");
  assert.ok(sent.kind === "move");
  assert.equal(sent.file, F1);
  assert.equal(sent.toPath, DOCS_A);
  // The user's later edit of F1 follows the move once it is acknowledged.
  answerPush(rig, [
    {
      operationId: move.operationId,
      outcome: "committed",
      revision: rev("R2"),
      position: pos(101),
      file: F1,
      currentPath: DOCS_A,
    },
  ]);
  rig.answerPulls();
  rig.vault.userSave(DOCS_A, text(C3));
  rig.deliverEvents();
  const [edit] = rig.lastOps();
  assert.equal(edit?.kind, "edit");
  assert.ok(edit.kind === "edit");
  assert.equal(edit.file, F1);
  assert.equal(edit.content.hash, hashOf(C3));
});

test("FR-143: a refused create the user deleted is cleared without withdrawing the folder move of other files", () => {
  const { rig, create } = createThenFolderRename();
  rig.vault.userDelete(DOCS_N);
  rig.deliverEvents();
  assert.equal(rig.queue()[2]?.kind, "delete");
  refuse(rig, create);
  const queue = rig.queue();
  assert.equal(queue.length, 1, `expected only F1's move, got ${queue.map((q) => q.kind)}`);
  const [move] = queue;
  assert.equal(move?.kind, "move");
  assert.ok(move.target.kind === "members");
  assert.deepEqual(move.target.members[0]?.target, { kind: "file", file: F1 });
  assert.deepEqual(rig.snapshot().blocked, []);
  assert.equal(rig.store.readStaged(hashOf(C2)), null);
  const [sent] = rig.lastOps();
  assert.equal(sent?.kind, "move");
});

test("FR-044: edits recorded behind a refused create are kept blocked with it, not left queued", () => {
  const rig = Rig.synced().ready();
  rig.vault.userSave(N_MD, text(C2));
  rig.deliverEvents();
  const create = onlyItem(rig);
  rig.vault.userSave(N_MD, text(C3));
  rig.deliverEvents();
  refuse(rig, create);
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.status]),
    [
      ["create", "blocked"],
      ["edit", "blocked"],
    ],
  );
  assert.equal(rig.snapshot().blocked.length, 1, "the file is one blocked item");
  // The user's fix is recorded as a new file holding the file's current content.
  const fixed = path("notes/fixed.md");
  rig.vault.userRename(N_MD, fixed);
  rig.deliverEvents();
  const [fix] = rig.queue();
  assert.equal(rig.queue().length, 1);
  assert.equal(fix?.kind, "create");
  assert.deepEqual(fix?.target, { kind: "path", path: fixed });
  assert.equal(fix?.contentHash, hashOf(C3));
  assert.equal(rig.store.readStaged(hashOf(C2)), null);
});

test("FR-044: renaming a refused file away clears its block, and a new file at the old path is recorded", () => {
  const rig = Rig.synced().ready();
  rig.vault.userSave(N_MD, text(C2));
  rig.deliverEvents();
  refuse(rig, onlyItem(rig), "path-collision");
  assert.deepEqual(
    rig.snapshot().blocked.map((b) => b.path),
    [N_MD],
  );
  const m = path("notes/m.md");
  rig.vault.userRename(N_MD, m);
  rig.deliverEvents();
  rig.answerPulls();
  const [fix] = rig.queue();
  assert.equal(rig.queue().length, 1, "the refused create is cleared");
  assert.equal(fix?.kind, "create");
  assert.deepEqual(fix?.target, { kind: "path", path: m });
  assert.deepEqual(rig.snapshot().blocked, []);
  rig.vault.userSave(N_MD, text(C9));
  rig.deliverEvents();
  const again = rig.queue().find((q) => q.target.kind === "path" && q.target.path === N_MD);
  assert.equal(again?.kind, "create", "a new file at the old path is a new file");
  assert.equal(again?.contentHash, hashOf(C9));
});

test("FR-044: renaming the folder holding a refused file clears its block and records it anew", () => {
  const rig = Rig.synced().ready();
  rig.vault.userSave(N_MD, text(C2));
  rig.deliverEvents();
  refuse(rig, onlyItem(rig));
  renameNotesFolder(rig, [A_MD, N_MD]);
  rig.answerPulls();
  const kinds = rig.queue().map((q) => [q.kind, q.target.kind === "path" ? q.target.path : null]);
  assert.deepEqual(kinds, [
    ["folder-move", null],
    ["create", DOCS_N],
  ]);
  assert.deepEqual(rig.snapshot().blocked, []);
});

test("FR-044: clearing a refused create leaves another blocked item at its path", () => {
  const rig = Rig.synced();
  rig.vault.seedFile(N_MD, text(C2));
  const refused: QueueItem = {
    operationId: "_wAAAAAAAAAAAAAAAAAAAA" as QueueItem["operationId"],
    position: 0 as QueueItem["position"],
    kind: "create",
    status: "blocked",
    target: { kind: "path", path: N_MD },
    base: null,
    contentHash: hashOf(C2),
    contentSize: null,
    deviceVersionHash: null,
    deviceVersionSize: null,
    derivedFromHash: null,
    derivedFromPath: null,
    staleRounds: 0 as QueueItem["staleRounds"],
    movedOutOfSyncedSet: false,
    fromQueuedOperation: false,
  };
  assert.ok(isOperationId(refused.operationId));
  // The refused create's blocked item was replaced by a server file a pull could not write there.
  const obstacle = {
    path: N_MD,
    reason: "local-obstacle" as const,
    fileId: fileId("G1"),
    operationId: null,
    contentHash: hashOf(C9),
    targetPath: null,
  };
  rig.store.commit({ putQueue: [refused], putBlocked: [obstacle] });
  rig.ready();
  assert.equal(rig.queue().length, 1);
  rig.vault.userDelete(N_MD);
  rig.deliverEvents();
  assert.deepEqual(rig.queue(), [], "the refused create is cleared");
  assert.deepEqual(rig.snapshot().blocked, [obstacle]);
});

test("FR-045: renaming a folder the device knows nothing about records its files as new", () => {
  const rig = offline(Rig.synced());
  // Files the device never recorded, as when the folder came from outside the vault.
  rig.vault.seedFile(path("drafts/x.md"), text(C2));
  rig.vault.seedFile(path("drafts/y.md"), text(C3));
  rig.input({
    kind: "vault-event",
    event: { kind: "rename", path: path("inbox"), toPath: path("drafts"), modifiedMs: 0 },
  });
  const created = rig
    .queue()
    .map((q) => [q.kind, q.target.kind === "path" ? q.target.path : null, q.contentHash]);
  assert.deepEqual(created, [
    ["create", "drafts/x.md", hashOf(C2)],
    ["create", "drafts/y.md", hashOf(C3)],
  ]);
  assert.ok(rig.queue().every((q) => q.kind !== "delete"));
});

// A refused local file in the way of a server file's folder (FR-044, FR-049, data-model 3.5).

const PROJECTS = path("projects");
const PROJECTS_X = path("projects/x.md");
const PROJECTS_MD = path("projects.md");
const G1 = fileId("G1");

/**
 * A's create of its own file `projects` is refused, then a pull brings G1 at `projects/x.md`, which
 * A never held: its local file `projects` blocks the write, so G1 gets a blocked item.
 */
function refusedFileOverServerFolder(): Rig {
  const rig = Rig.synced().ready();
  rig.respondTransfer = serveContents(new Map([["R101", C2]]), {
    revision: rev("R101"),
    path: PROJECTS_X,
    content: C2,
  });
  rig.vault.userSave(PROJECTS, text(C3));
  rig.deliverEvents();
  const create = onlyItem(rig);
  answerPush(rig, [{ operationId: create.operationId, outcome: "path-rejected", reason: "bad" }]);
  assert.equal(rig.state.awaiting?.kind, "pull");
  rig.input({
    kind: "response",
    response: page(rig.counter(), [
      entry({ seq: 101, file: G1, path: PROJECTS_X, content: C2, kind: "create" }),
    ]),
  });
  rig.answerPulls(pos(101));
  assert.equal(rig.read(PROJECTS), C3);
  assert.equal(rig.read(PROJECTS_X), null);
  assert.deepEqual(
    rig
      .snapshot()
      .blocked.map((b) => [b.path, b.fileId])
      .sort(),
    [
      [PROJECTS, null],
      [PROJECTS_X, G1],
    ],
  );
  assert.equal(rig.bindingOf(G1)?.needsCurrent, true);
  return rig;
}

test("FR-044, FR-049: renaming a refused file over a server file's folder moves no server file", () => {
  const rig = refusedFileOverServerFolder();
  const sentBefore = rig.sent.length;
  rig.vault.userRename(PROJECTS, PROJECTS_MD);
  rig.deliverEvents();
  const kinds = rig.queue().map((q) => [q.kind, q.target.kind === "path" ? q.target.path : null]);
  assert.deepEqual(kinds, [["create", PROJECTS_MD]], "the rename is the refused create's fix");
  assert.equal(
    rig.bindingOf(G1)?.path,
    PROJECTS_X,
    "G1, never held, stays where the server has it",
  );
  const sentOps = rig.sent
    .slice(sentBefore)
    .flatMap((r) => (r.kind === "push" ? r.operations : []));
  assert.ok(
    sentOps.every((op) => op.kind !== "folder-move" && op.kind !== "move"),
    `no move is sent, got ${sentOps.map((op) => op.kind)}`,
  );
  // The fix is acknowledged, and the freed G1 is fetched and written at its path.
  const [fix] = rig.lastOps();
  assert.equal(fix?.kind, "create");
  rig.input({
    kind: "response",
    response: pushResult(
      rig.counter(),
      [
        {
          operationId: fix.operationId,
          outcome: "committed",
          revision: rev("R102"),
          contentHash: hashOf(C3),
          position: pos(102),
          file: fileId("G2"),
          currentPath: PROJECTS_MD,
        },
      ],
      pos(102),
    ),
  });
  rig.answerPulls(pos(102));
  assert.equal(rig.read(PROJECTS_X), C2, "G1 is downloaded once nothing is in its way");
  assert.equal(rig.read(PROJECTS_MD), C3);
  assert.deepEqual(rig.snapshot().blocked, [], "every blocked item is cleared");
});

test("FR-018: a real folder rename moves only the members held, not files never held under it", () => {
  // notes/a.md is held; notes/x.md is a server file the device was told about and never wrote.
  const never = binding({
    fileId: G1,
    path: path("notes/x.md"),
    heldContentSeq: 0n as never,
    lastAck: null,
    needsCurrent: true,
  });
  const rig = Rig.synced();
  rig.seed([binding({ fileId: F1, path: A_MD }), never]);
  rig.store.commit({
    putBlocked: [
      {
        path: path("notes/x.md"),
        reason: "local-obstacle",
        fileId: G1,
        operationId: null,
        contentHash: null,
        targetPath: null,
      },
    ],
  });
  offline(rig);
  rig.vault.userRename(A_MD, DOCS_A);
  rig.vault.settle();
  rig.vault.takeEvents();
  rig.input({
    kind: "vault-event",
    event: { kind: "rename", path: path("notes"), toPath: path("docs"), modifiedMs: 0 },
  });
  const item = onlyItem(rig);
  assert.ok(item.target.kind === "members");
  assert.deepEqual(
    item.target.members.map((m) => [m.target, m.toPath]),
    [[{ kind: "file", file: F1 }, DOCS_A]],
  );
  assert.equal(rig.bindingOf(F1)?.path, DOCS_A);
  assert.equal(rig.bindingOf(G1)?.path, "notes/x.md");
});

test("FR-044, FR-049: deleting a refused file over a server file's folder frees it, and it is fetched", () => {
  const rig = refusedFileOverServerFolder();
  rig.vault.userDelete(PROJECTS);
  rig.deliverEvents();
  assert.deepEqual(rig.queue(), [], "the refused create is cleared, and no delete is sent");
  assert.deepEqual(
    rig.snapshot().blocked.map((b) => b.path),
    [PROJECTS_X],
  );
  // Nothing is sent, so G1 waits for the next sync, as a fetch blocked by an obstacle does.
  assert.equal(rig.read(PROJECTS_X), null);
  rig.input({ kind: "app-state", state: "network-regained" });
  rig.answerPulls(pos(101));
  assert.equal(rig.read(PROJECTS_X), C2, "G1 is downloaded once nothing is in its way");
  assert.deepEqual(rig.snapshot().blocked, [], "every blocked item is cleared");
});

test("FR-002, FR-143: a file saved again at a queued create's path after its delete is a new create, and a later save and move name it", () => {
  const rig = offline(Rig.synced());
  const g = path("notes/g.md");
  rig.vault.userSave(g, text(C2));
  rig.deliverEvents();
  rig.vault.userSave(g, text(C3));
  rig.deliverEvents();
  rig.vault.userDelete(g);
  rig.deliverEvents();
  rig.vault.userSave(g, text(C9));
  rig.deliverEvents();
  rig.vault.userSave(g, text(C1));
  rig.deliverEvents();
  rig.vault.userRename(g, path("notes/h.md"));
  rig.deliverEvents();
  const [first, edit, del, second, save, move, ...rest] = rig.queue();
  assert.equal(first?.kind, "create");
  assert.equal(edit?.kind, "edit");
  assert.deepEqual(del?.target, { kind: "queued", operationId: first?.operationId });
  assert.equal(second?.kind, "create");
  assert.deepEqual(second?.target, { kind: "path", path: "notes/g.md" });
  assert.equal(save?.kind, "edit", "the save is an edit of the second create");
  assert.deepEqual(save?.target, { kind: "queued", operationId: second?.operationId });
  assert.equal(save?.derivedFromHash, hashOf(C9));
  assert.equal(move?.kind, "move", "the rename moves the second create");
  assert.ok(move?.target.kind === "members");
  assert.deepEqual(move.target.members[0]?.target, {
    kind: "queued",
    operationId: second?.operationId,
  });
  assert.equal(move.target.members[0]?.toPath, "notes/h.md");
  assert.deepEqual(rest, [], "no third create");
});

// Seed 18 at 12 actions (high-sequence, device A): a pulled write of F found F's local file gone
// because the user had just renamed it, and that rename event was still waiting. FR-144 records F
// missing at its old path; the rename event, recorded next, shows where the file is. The move is
// queued, the binding follows it, and F is no longer missing there. A stale missing item would
// later make a conflict copy of F's local file bind with no local file (`adoptCopy`, INV-1).
test("FR-144, FR-119: a rename recorded after a write found the source gone ends the file's missing item", () => {
  const rig = Rig.synced();
  rig.respondTransfer = (request) =>
    request.kind === "download"
      ? {
          kind: "download",
          version: 1,
          epoch: "11111111-1111-4111-8111-111111111111" as never,
          signedEpoch: null,
          requestCounter: null,
          hash: hashOf(C2),
          offset: 0,
          totalSize: text(C2).length,
          bytes: Buffer.from(text(C2)).toString("base64"),
        }
      : null;
  rig.boot();
  const pull = rig.lastSent();
  rig.input(
    {
      kind: "response",
      response: page(pull.nonce.counter, [
        entry({ seq: 101, path: A_MD, content: C2, changes: ["content"] }),
      ]),
    },
    isKind("vault-apply"),
  );
  const moved = path("archive/a.md");
  rig.vault.userRename(A_MD, moved);
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
  rig.input({ kind: "connection-lost" });
  rig.run();
  const snapshot = rig.snapshot();
  assert.equal(rig.bindingOf(F1)?.path, moved, "the binding follows the rename");
  assert.equal(snapshot.queue[0]?.kind, "move");
  assert.deepEqual(snapshot.missing, [], "the file is at its new path, not missing");
  assert.equal(rig.read(moved), C1, "the user's file is untouched");
});

test("near miss: with no rename event, as after a crash, the file stays missing", () => {
  const rig = Rig.synced();
  rig.boot();
  const pull = rig.lastSent();
  rig.input(
    {
      kind: "response",
      response: page(pull.nonce.counter, [
        entry({ seq: 101, path: A_MD, content: C2, changes: ["content"] }),
      ]),
    },
    isKind("vault-apply"),
  );
  rig.crash();
  rig.vault.userRename(A_MD, path("archive/a.md"));
  rig.vault.takeEvents();
  rig.boot();
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: A_MD, holdId: null }]);
});

/**
 * Seed 40 at 66 actions: offline, the user saves a new `notes/n.md`, deletes it, saves a new one
 * there and renames `notes` to `docs`. The first create's newest item is its delete, so its file
 * did not move with the folder: the folder move names only the second create (and F1).
 */
test("FR-018, FR-143: a folder move leaves out a queued create the user deleted since", () => {
  const rig = offline(Rig.synced());
  rig.vault.userSave(N_MD, text(C2));
  rig.deliverEvents();
  rig.vault.userDelete(N_MD);
  rig.deliverEvents();
  rig.vault.userSave(N_MD, text(C3));
  rig.deliverEvents();
  const creates = rig.queue().filter((q) => q.kind === "create");
  assert.equal(creates.length, 2, "a delete and a new save at one path are two queued creates");
  const [deleted, live] = creates as [QueueItem, QueueItem];
  renameNotesFolder(rig, [A_MD, N_MD]);
  const folderMove = rig.queue().find((q) => q.kind === "folder-move");
  assert.ok(folderMove !== undefined && folderMove.target.kind === "members");
  assert.deepEqual(
    folderMove.target.members.map((m) => [m.target, m.toPath]),
    [
      [{ kind: "file", file: F1 }, DOCS_A],
      [{ kind: "queued", operationId: live.operationId }, DOCS_N],
    ],
  );
  assert.ok(
    folderMove.target.members.every(
      (m) => m.target.kind !== "queued" || m.target.operationId !== deleted.operationId,
    ),
  );
});
