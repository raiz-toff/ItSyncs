/**
 * INV-3, FR-045, FR-144 (seeds 368 and 32): the device holds two bindings at one path. L's bytes
 * are the ones at the path; G's local file left it with nothing the device could act on. A pulled
 * delete of L is applied as a `remove` intent: the device removes the local file itself, and the
 * platform reports that as a delete event at the path. That event is the device's own echo. It was
 * taken for the user's delete of the other file bound there, and a delete of G was sent, a file the
 * user never deleted.
 *
 * The device knows its own removal by order and count: the first delete event at the path received
 * after its `vault-apply` was emitted is the echo, whether it reaches the core before the result
 * of the step (seed 368, seed 32) or after the intent has ended. Delete events the user causes
 * are recorded as before.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { FileId, QueueItem } from "@obsidockd/protocol";
import type { DeviceEffect } from "#src/effects.js";
import {
  A_MD,
  binding,
  C1,
  C2,
  C9,
  entry,
  F1,
  fileId,
  hashOf,
  page,
  path,
  Rig,
  rev,
  serveContents,
  text,
} from "./harness.js";

const L = fileId("L");
const G = fileId("G");
const INBOX = path("inbox.md");

const isApply = (effect: DeviceEffect) => effect.kind === "vault-apply";

/** L, whose bytes stand at the path, and G, whose local file left it unseen, both bound there. */
function twoAtOnePath(): Rig {
  const rig = new Rig();
  rig.seed([
    binding({
      fileId: G,
      path: INBOX,
      base: rev("RG"),
      baseHash: hashOf(C2),
      localOrder: 1 as never,
    }),
    binding({ fileId: L, path: INBOX, localOrder: 2 as never }),
  ]);
  rig.vault.seedFile(INBOX, text(C1));
  rig.boot();
  return rig;
}

/** Another device deleted `file`; the page is applied up to `stopBefore`. */
function pullDelete(rig: Rig, file: FileId, stopBefore?: (effect: DeviceEffect) => boolean) {
  return rig.input(
    {
      kind: "response",
      response: page(rig.counter(), [entry({ seq: 101, file, path: INBOX, state: "deleted" })]),
    },
    stopBefore,
  );
}

/** Performs the open `vault-apply`, and its delete event reaches the core before its result. */
function applyWithEchoFirst(rig: Rig, apply: DeviceEffect): void {
  const result = rig.perform(apply);
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
  rig.open = null;
  rig.step({ kind: "effect-result", id: apply.id, result });
  rig.run();
}

const deletes = (rig: Rig): QueueItem[] => rig.queue().filter((q) => q.kind === "delete");

/** The file a queue item is about, as a delete of it would name it. */
function subjectOf(item: QueueItem | undefined): unknown {
  assert.ok(item !== undefined, "the save was recorded");
  return item.kind === "create" ? { kind: "queued", operationId: item.operationId } : item.target;
}

test("INV-3 (seed 368): the echo of the device's own removal, arriving before the step's result, deletes no other file bound at the path", () => {
  const rig = twoAtOnePath();
  const apply = pullDelete(rig, L, isApply);
  assert.ok(apply !== null && apply.kind === "vault-apply");
  assert.equal(apply.intent.action, "remove");
  applyWithEchoFirst(rig, apply);
  rig.deliverEvents();
  assert.equal(rig.read(INBOX), null, "the pulled delete removed the local file");
  const ended = rig.bindingOf(L);
  assert.ok(ended === undefined || ended.tombstone === true, "L ended");
  assert.deepEqual(deletes(rig), [], "no delete of G: the user deleted nothing");
  assert.equal(rig.bindingOf(G)?.tombstone, undefined, "G stays bound");
  assert.deepEqual(
    rig.snapshot().missing.map((m) => [m.fileId, m.path]),
    [[G, INBOX]],
    "the path is empty, so G is reported missing there (FR-119)",
  );
  assert.deepEqual(rig.state.events, []);
  assert.deepEqual(rig.state.ownRemoves, [], "the removal is accounted for");
});

test("INV-3 (seed 32 shape): the echo arriving after the remove intent has ended deletes no other file bound at the path", () => {
  const rig = twoAtOnePath();
  pullDelete(rig, L);
  assert.equal(rig.read(INBOX), null);
  assert.deepEqual(
    rig.state.ownRemoves,
    [{ path: INBOX, sure: true }],
    "the echo is still to come",
  );
  rig.deliverEvents();
  assert.deepEqual(deletes(rig), [], "no delete of G: the user deleted nothing");
  assert.equal(rig.bindingOf(G)?.tombstone, undefined, "G stays bound");
  assert.deepEqual(
    rig.snapshot().missing.map((m) => [m.fileId, m.path]),
    [[G, INBOX]],
    "the path is empty, so G is reported missing there (FR-119)",
  );
  assert.deepEqual(rig.state.ownRemoves, [], "the removal is accounted for");
});

test("near miss: a file the user saves at the path after the device's removal and then deletes is deleted", () => {
  const rig = twoAtOnePath();
  pullDelete(rig, L);
  rig.deliverEvents();
  rig.vault.userSave(INBOX, text(C9));
  rig.deliverEvents();
  const saved = subjectOf(rig.queue().at(-1));
  rig.vault.userDelete(INBOX);
  rig.deliverEvents();
  const last = rig.queue().at(-1);
  assert.equal(last?.kind, "delete", "the user's delete is recorded");
  assert.deepEqual(last?.target, saved, "it deletes the file the user saved there");
});

test("near miss: the user's save and delete at the path, both arriving before the device's own echo, still leave one delete of the saved file", () => {
  const rig = twoAtOnePath();
  rig.vault.holdEchoes();
  pullDelete(rig, L);
  rig.vault.userSave(INBOX, text(C9));
  rig.deliverEvents();
  const saved = subjectOf(rig.queue().at(-1));
  rig.vault.userDelete(INBOX);
  rig.deliverEvents();
  rig.vault.releaseEchoes();
  rig.deliverEvents();
  const last = rig.queue().at(-1);
  assert.equal(last?.kind, "delete", "one delete event was the echo, the other the user's");
  assert.deepEqual(last?.target, saved, "it deletes the file the user saved there");
});

test("near miss: a pulled delete of the only file bound at a path leaves nothing queued, and a later user delete there is recorded", () => {
  const rig = Rig.synced();
  rig.boot();
  rig.input({
    kind: "response",
    response: page(rig.counter(), [entry({ seq: 101, state: "deleted" })]),
  });
  rig.deliverEvents();
  assert.equal(rig.read(A_MD), null);
  assert.deepEqual(rig.queue(), []);
  rig.vault.userSave(A_MD, text(C9));
  rig.deliverEvents();
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["create", "delete"],
    "the new file and the user's delete of it",
  );
});

test("near miss (FR-144): a user delete arriving while a write intent is open at the path is a real delete", () => {
  const rig = Rig.synced();
  rig.respondTransfer = serveContents(new Map([["R101", C2]]));
  rig.boot();
  const apply = rig.input(
    { kind: "response", response: page(rig.counter(), [entry({ seq: 101, content: C2 })]) },
    isApply,
  );
  assert.ok(apply !== null && apply.kind === "vault-apply");
  assert.equal(apply.intent.action, "write");
  rig.vault.userDelete(A_MD);
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
  rig.run();
  rig.deliverEvents();
  const [del] = deletes(rig);
  assert.equal(del?.kind, "delete", "the user's delete of F1 is queued");
  assert.deepEqual(del?.target, { kind: "file", file: F1 });
  assert.deepEqual(rig.state.ownRemoves, []);
});
