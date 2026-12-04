/**
 * FR-119, FR-049 (seed 5279): a conflict copy the device holds no content of is bound at the copy's
 * path, and the user's queued move follows it (owner decision C). The move is acknowledged. The file
 * is still one the device never held, so its move's entry binds it where the server holds it and it
 * is fetched there. Taken for a held one, its absent local file was reported missing.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { operationIdFromBytes, type QueueItem } from "@obsidockd/protocol";
import { neverHeld } from "#src/core.js";
import {
  binding,
  C1,
  C2,
  entry,
  F1,
  hashOf,
  page,
  path,
  pos,
  pushResult,
  Rig,
  rev,
  seq,
  serveContents,
  text,
} from "./harness.js";

const COPY = path("notes/b-copy.md");
const MOVED = path("notes/c.md");
const MOVE = operationIdFromBytes(new Uint8Array(16).fill(2));

const move: QueueItem = {
  operationId: MOVE,
  position: 0 as never,
  kind: "move",
  status: "recorded",
  target: {
    kind: "members",
    members: [
      {
        target: { kind: "file", file: F1 },
        base: rev("R1"),
        toPath: MOVED,
        derivedFromPath: COPY,
      },
    ],
  },
  base: rev("R1"),
  contentHash: null,
  contentSize: null,
  deviceVersionHash: null,
  deviceVersionSize: null,
  derivedFromHash: null,
  derivedFromPath: COPY,
  staleRounds: 0 as never,
  movedOutOfSyncedSet: false,
  fromQueuedOperation: false,
};

function acknowledged(held: boolean, behind: QueueItem[] = []): Rig {
  const rig = new Rig();
  rig.seed([
    binding({
      fileId: F1,
      path: held ? MOVED : COPY,
      ...(held
        ? {}
        : { heldContentSeq: seq(0), lastAck: null, needsCurrent: true, appliedSeq: seq(100) }),
    }),
  ]);
  if (held) rig.vault.seedFile(MOVED, text(C1));
  rig.store.stage(hashOf(C2), text(C2));
  rig.store.commit({ putQueue: [move, ...behind] });
  rig.boot();
  rig.answerPulls(pos(100));
  assert.equal(rig.state.awaiting?.kind, "push");
  rig.respondTransfer = serveContents(new Map([["R2", C1]]), {
    revision: rev("R2"),
    path: MOVED,
    content: C1,
  });
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      {
        operationId: MOVE,
        outcome: "committed",
        revision: rev("R2"),
        position: pos(101),
        file: F1,
        currentPath: MOVED,
      },
    ]),
  });
  return rig;
}

function pulled(rig: Rig): void {
  if (rig.state.awaiting?.kind !== "pull") rig.input({ kind: "timer", purpose: "periodic-pull" });
  const moved = entry({ seq: 101, kind: "move", path: MOVED, revision: "R2", changes: ["path"] });
  rig.input({ kind: "response", response: page(rig.counter(), [moved]) });
  rig.answerPulls(pos(101));
}

test("seed 5279: a file never held stays so when its own move is acknowledged, and is fetched where it moved", () => {
  const rig = acknowledged(false);
  assert.equal(rig.bindingOf(F1)?.lastAck, null);
  pulled(rig);
  assert.deepEqual(rig.snapshot().missing, [], "it was never here to go missing");
  assert.equal(rig.read(MOVED), C1);
  const after = rig.bindingOf(F1);
  assert.ok(after !== undefined && !neverHeld(after) && after.path === MOVED);
});

test("seed 5279 near miss: a held file's acknowledged move is marked as the device's own", () => {
  const rig = acknowledged(true);
  assert.equal(rig.bindingOf(F1)?.lastAck?.revisionId, "R2");
  pulled(rig);
  assert.equal(rig.read(MOVED), C1);
  assert.deepEqual(rig.snapshot().missing, []);
});

test("seed 5279 near miss: with an edit of the file still queued the move is marked, for the edit's base", () => {
  const edit: QueueItem = {
    ...move,
    operationId: operationIdFromBytes(new Uint8Array(16).fill(3)),
    position: 1 as never,
    kind: "edit",
    target: { kind: "file", file: F1 },
    contentHash: hashOf(C2),
    contentSize: text(C2).length as never,
    derivedFromHash: hashOf(C1),
    derivedFromPath: null,
  };
  const rig = acknowledged(false, [edit]);
  assert.equal(rig.bindingOf(F1)?.lastAck?.revisionId, "R2");
});
