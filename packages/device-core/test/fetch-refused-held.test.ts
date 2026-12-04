/**
 * FR-044, FR-049 (seed 2750 at full length, device A): the device holds a file at a path the server
 * refused, and the file is marked to be fetched because an edit arrived while the user's folder move
 * was not recorded yet. A refusal is about the path: an edit pulled later is written at the user's
 * path, and so is the current content, which before the fix never came.
 *
 * Near misses: content the user saved there and the refusal withheld is never written over, and a refused
 * file that is gone is not put back.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { BlockedItem, QueueItem } from "@obsidockd/protocol";
import {
  binding,
  C1,
  C2,
  C9,
  fileId,
  hashOf,
  path,
  Rig,
  rev,
  seq,
  serveContents,
  text,
} from "./harness.js";

const R = fileId("R");
const HERE = path("daily/r.md");
const THERE = path("archive/r.md");

const refusal: BlockedItem = {
  path: HERE,
  reason: "path-collision",
  fileId: R,
  operationId: "OP" as never,
  contentHash: null,
  targetPath: null,
};

const refusedMove = {
  operationId: "OP",
  position: 0,
  kind: "move",
  status: "blocked",
  target: {
    kind: "members",
    members: [
      {
        target: { kind: "file", file: R },
        base: rev("R1"),
        toPath: HERE,
        derivedFromPath: THERE,
      },
    ],
  },
  base: rev("R1"),
  contentHash: null,
  contentSize: null,
  deviceVersionHash: null,
  deviceVersionSize: null,
  derivedFromHash: null,
  derivedFromPath: THERE,
  staleRounds: 0,
  movedOutOfSyncedSet: false,
  fromQueuedOperation: false,
} as unknown as QueueItem;

function booted(local: string | null, missing = false): Rig {
  const rig = new Rig();
  rig.seed([binding({ fileId: R, path: HERE, needsCurrent: true, appliedSeq: seq(90) })]);
  rig.store.commit({
    putQueue: [refusedMove],
    putBlocked: [refusal],
    ...(missing ? { putMissing: [{ fileId: R, path: HERE, holdId: null }] } : {}),
  });
  if (local !== null) rig.vault.seedFile(HERE, text(local));
  rig.respondTransfer = serveContents(new Map(), {
    revision: rev("R9"),
    path: THERE,
    content: C2,
  });
  rig.boot();
  rig.answerPulls();
  rig.run();
  return rig;
}

test("seed 2750: the current content is written at the user's refused path, and the refusal stands", () => {
  const rig = booted(C1);
  assert.equal(rig.read(HERE), C2);
  assert.equal(rig.read(THERE), null);
  assert.equal(rig.bindingOf(R)?.path, HERE);
  assert.equal(rig.bindingOf(R)?.needsCurrent, false);
  assert.deepEqual(rig.snapshot().blocked, [refusal]);
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.status]),
    [["move", "blocked"]],
  );
});

test("seed 2750: the same content already there only ends the wait", () => {
  const rig = new Rig();
  rig.seed([
    binding({
      fileId: R,
      path: HERE,
      baseHash: hashOf(C2),
      needsCurrent: true,
      appliedSeq: seq(90),
    }),
  ]);
  rig.store.commit({ putQueue: [refusedMove], putBlocked: [refusal] });
  rig.vault.seedFile(HERE, text(C2));
  rig.respondTransfer = serveContents(new Map(), { revision: rev("R9"), path: THERE, content: C2 });
  rig.boot();
  rig.answerPulls();
  rig.run();
  assert.equal(rig.bindingOf(R)?.needsCurrent, false);
  assert.deepEqual(rig.snapshot().blocked, [refusal]);
});

test("near miss: a save the refusal withheld is never written over", () => {
  const rig = booted(C9);
  assert.equal(rig.read(HERE), C9);
  assert.equal(rig.bindingOf(R)?.needsCurrent, true);
});

test("near miss: a refused file that is gone is not put back", () => {
  assert.equal(booted(null).read(HERE), null);
  assert.equal(booted(null, true).read(HERE), null);
});
