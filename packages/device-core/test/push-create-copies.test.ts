/**
 * Conflict copies of creates (Table O, FR-030, INV-1). The local file becomes at most one copy and
 * moves to that copy's path. A copy whose local file is gone, or already became another copy, is
 * bound where the server holds it and fetched there, never left bound at the original path.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { OperationId, QueueItem, VaultPath } from "@obsidockd/protocol";
import {
  C1,
  C2,
  fileId,
  hashOf,
  path,
  pos,
  pushResult,
  Rig,
  rev,
  serveContents,
  text,
} from "./harness.js";

const INBOX = path("inbox.md");
const N1 = fileId("N1");
const G1 = fileId("G1");
const G2 = fileId("G2");
const COPY1 = path("inbox-RC1.md");
const COPY2 = path("inbox-RC2.md");

function create(id: string, position: number, at: VaultPath): QueueItem {
  return {
    operationId: id as OperationId,
    position: position as never,
    kind: "create",
    status: "recorded",
    target: { kind: "path", path: at },
    base: null,
    contentHash: hashOf(C2),
    contentSize: text(C2).length as never,
    deviceVersionHash: null,
    deviceVersionSize: null,
    derivedFromHash: null,
    derivedFromPath: null,
    staleRounds: 0 as never,
    movedOutOfSyncedSet: false,
    fromQueuedOperation: false,
  };
}

test("Table O, INV-1: two creates of one local file both copied: the second copy is bound at its own path and fetched there", () => {
  const rig = new Rig();
  rig.seed();
  rig.store.stage(hashOf(C2), text(C2));
  rig.store.commit({
    putQueue: [
      create("AAAAAAAAAAAAAAAAAAAAAA", 0, INBOX),
      create("BBBBBBBBBBBBBBBBBBBBBB", 1, INBOX),
    ],
  });
  rig.vault.seedFile(INBOX, text(C2));
  rig.respondTransfer = serveContents(new Map([["RC2", C2]]), {
    revision: rev("RC2"),
    path: COPY2,
    content: C2,
  });
  rig.boot();
  rig.answerPulls();
  const ops = rig.lastOps();
  assert.equal(ops.length, 2);
  const copyOf = (op: (typeof ops)[number], file: typeof G1, at: VaultPath, r: string) => ({
    operationId: op.operationId,
    outcome: "conflict-copy" as const,
    copy: { file, path: at, revision: rev(r) },
    contentHash: hashOf(C2),
    position: pos(101),
    file: N1,
  });
  rig.input(
    {
      kind: "response",
      response: pushResult(rig.counter(), [
        copyOf(ops[0] as never, G1, COPY1, "RC1"),
        copyOf(ops[1] as never, G2, COPY2, "RC2"),
      ]),
    },
    (effect) => effect.kind === "transfer",
  );
  // Before anything is fetched: the second copy is already bound where the server holds it, so a
  // file the next pull writes at the original path is never read as this copy's.
  const early = rig.bindingOf(G2);
  assert.equal(early?.path, COPY2, "the second copy is bound at its own path");
  assert.equal(early?.needsCurrent, true, "and is fetched there");
  assert.deepEqual(rig.snapshot().missing, [], "nothing is missing");
  rig.run();
  rig.answerPulls();
  assert.equal(rig.bindingOf(G1)?.path, COPY1, "the local file became the first copy");
  assert.equal(rig.read(COPY1), C2);
  assert.equal(
    rig.bindingOf(G2)?.path,
    COPY2,
    "the second copy is bound where the server holds it",
  );
  assert.equal(rig.read(COPY2), C2, "and fetched there");
  assert.deepEqual(rig.snapshot().missing, [], "nothing is missing");
  assert.ok(
    !rig
      .snapshot()
      .bindings.some((b) => b.path === INBOX && b.tombstone !== true && b.fileId !== N1),
    "no copy stays bound at the original path",
  );
  void C1;
});
