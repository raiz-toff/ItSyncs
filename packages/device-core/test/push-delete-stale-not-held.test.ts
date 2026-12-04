/**
 * `delete-stale` (Table O: clear the operation and download the file; SP-080), seed 838
 * (high-sequence, 17 actions). The user deleted F's local file and the delete came back stale, so
 * the device downloads F's current version to its path. Until it does, the device holds no local
 * file of F there, and its binding says so (`neverHeld`): a file the user saves at that path before
 * the download is a new file, recorded as a create, never as an edit of F.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Binding, QueueItem } from "@obsidockd/protocol";
import { neverHeld } from "#src/core.js";
import type { DeviceEffect } from "#src/effects.js";
import {
  A_MD,
  binding,
  C1,
  C3,
  C9,
  F1,
  fileId,
  hashOf,
  pushResult,
  Rig,
  rev,
  seq,
  serveContents,
  text,
} from "./harness.js";

const C5 = "content five";

const isCurrentDownload = (effect: DeviceEffect): boolean =>
  effect.kind === "transfer" &&
  effect.request.kind === "download" &&
  "current" in effect.request.source;

function deleteStale(): Rig {
  const rig = Rig.synced().ready();
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  const del = rig.lastOps()[0];
  assert.equal(del?.kind, "delete");
  rig.respondTransfer = serveContents(new Map([["R1", C1]]), {
    revision: rev("R3"),
    path: A_MD,
    content: C3,
  });
  rig.input(
    {
      kind: "response",
      response: pushResult(rig.counter(), [
        { operationId: del.operationId, outcome: "delete-stale", revision: rev("R3"), file: F1 },
      ]),
    },
    isCurrentDownload,
  );
  return rig;
}

test("Table O delete-stale: until F is downloaded again, its binding holds no local file", () => {
  const rig = deleteStale();
  const f = rig.bindingOf(F1);
  assert.equal(f?.path, A_MD);
  assert.ok(f !== undefined && neverHeld(f), "the device holds no local file of F");
  assert.deepEqual(rig.queue(), []);
});

test("Table O delete-stale: a file the user saves at F's path before the download is a create", () => {
  const rig = deleteStale();
  rig.vault.userSave(A_MD, text(C5));
  rig.deliverEvents(isCurrentDownload);
  const recorded = rig.queue().filter((item) => item.contentHash === hashOf(C5));
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]?.kind, "create", "the new file is no edit of F");
  assert.deepEqual(recorded[0]?.target, { kind: "path", path: A_MD });
});

test("Table O delete-stale: F's current version is downloaded back to its path (SP-080)", () => {
  const rig = deleteStale();
  rig.run();
  rig.answerPulls();
  assert.equal(rig.read(A_MD), C3);
  const f = rig.bindingOf(F1);
  assert.ok(f !== undefined && !f.needsCurrent && f.baseHash === hashOf(C3));
});

// Owner decision Z (2026-11-23, seed 21): the user deleted F and saved a new file at its path
// before the delete came back stale, while another server file the device was told about and never
// wrote is bound at that path too.

const Q1 = fileId("Q1");

/** F1 and never-held Q1 are both bound at notes/a.md; the user's delete of F1 is sent. */
function sharedPathDeleteSent(qFields: Partial<Binding> = {}): {
  rig: Rig;
  del: QueueItem["operationId"];
} {
  const rig = new Rig();
  rig.seed([
    binding({ fileId: F1, path: A_MD }),
    binding({
      fileId: Q1,
      path: A_MD,
      base: rev("R7"),
      baseHash: hashOf(C3),
      needsCurrent: true,
      heldContentSeq: seq(0),
      ...qFields,
    }),
  ]);
  rig.vault.seedFile(A_MD, text(C1));
  rig.ready();
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  const del = rig.lastOps()[0];
  assert.equal(del?.kind, "delete");
  return { rig, del: del.operationId };
}

function answerStale(rig: Rig, del: QueueItem["operationId"]): void {
  rig.respondTransfer = serveContents(new Map([["R1", C1]]), {
    revision: rev("R3"),
    path: A_MD,
    content: C3,
  });
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      { operationId: del, outcome: "delete-stale", revision: rev("R3"), file: F1 },
    ]),
  });
  rig.deliverEvents();
}

test("decision Z: a new file saved at the path before delete-stale stays its own create; the surviving file holds no content (seed 21)", () => {
  const { rig, del } = sharedPathDeleteSent();
  rig.vault.userSave(A_MD, text(C5));
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.contentHash]),
    [
      ["delete", null],
      ["create", hashOf(C5)],
    ],
  );
  answerStale(rig, del);
  const f = rig.bindingOf(F1);
  assert.ok(f !== undefined && neverHeld(f), "the device holds no local file of F");
  assert.equal(f.path, A_MD);
  assert.equal(rig.read(A_MD), C5, "the user's new file is never overwritten");
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.target, q.contentHash]),
    [["create", { kind: "path", path: A_MD }, hashOf(C5)]],
    "the new file's content is its own create, never an edit of F",
  );
  rig.vault.userSave(A_MD, text(C9));
  rig.deliverEvents();
  const edit = rig.queue().find((q) => q.contentHash === hashOf(C9));
  assert.equal(edit?.target.kind, "queued", "a later save continues the new file");
  assert.equal(rig.queue().filter((q) => q.target.kind === "file").length, 0);
});

test("decision Z near miss: no new file at the shared path, so the file keeps what it holds (SP-367)", () => {
  const { rig, del } = sharedPathDeleteSent();
  answerStale(rig, del);
  const f = rig.bindingOf(F1);
  assert.ok(f?.needsCurrent && !neverHeld(f));
  assert.deepEqual(rig.queue(), []);
});

test("decision Z near miss: the new file was deleted again before delete-stale, so it took no path", () => {
  const { rig, del } = sharedPathDeleteSent();
  rig.vault.userSave(A_MD, text(C5));
  rig.deliverEvents();
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  answerStale(rig, del);
  const f = rig.bindingOf(F1);
  assert.ok(f?.needsCurrent && !neverHeld(f));
  assert.equal(rig.queue().filter((q) => q.target.kind === "file").length, 0);
});

// Seed 861 (mixed, 230 actions, device A): the user deleted F and saved a new file at its path;
// the new file's create was acknowledged and bound at the path before the delete came back stale.
// That file holds the user's own acknowledged bytes there, so F holds none, though no create of the
// path is queued any more (decision Z).

const acknowledged = { revisionId: rev("R9").revision, seq: seq(90) };

test("decision Z (seed 861): the file the user's acknowledged create bound at the path holds it, so the stale file holds no content", () => {
  const { rig, del } = sharedPathDeleteSent({
    needsCurrent: false,
    heldContentSeq: seq(90),
    lastAck: acknowledged,
  });
  answerStale(rig, del);
  const f = rig.bindingOf(F1);
  assert.ok(f !== undefined && neverHeld(f), "the device holds no local file of F");
  assert.equal(f.path, A_MD);
  rig.vault.userSave(A_MD, text(C9));
  rig.deliverEvents();
  assert.equal(
    rig.queue().filter((q) => q.target.kind === "file" && q.target.file === F1).length,
    0,
    "the user's next save there is no edit of F",
  );
});

test("decision Z near miss (seed 861): a file that holds the path by a move, acknowledged after the content it holds, leaves the stale file its content (SP-367)", () => {
  const { rig, del } = sharedPathDeleteSent({
    needsCurrent: false,
    heldContentSeq: seq(80),
    lastAck: acknowledged,
  });
  answerStale(rig, del);
  const f = rig.bindingOf(F1);
  assert.ok(f?.needsCurrent && !neverHeld(f));
});
