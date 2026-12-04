/**
 * A conflict copy ends the refused move of its original (FR-030, FR-044), and the original is bound
 * again where the refused move took it from. The server may have moved it from there since, so a
 * held file standing there does not keep it from being fetched (decision AR; seed 5523).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { BlockedItem, Operation, QueueItem } from "@obsidockd/protocol";
import {
  A_MD,
  B_MD,
  binding,
  C1,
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
  seq,
  serveContents,
  text,
} from "./harness.js";

const G1 = fileId("G1");
const X1 = fileId("X1");
const COPY_MD = path("archive/b (conflict).md");
const ARCHIVE_B = path("archive/b.md");
const HELD = "the other file";

function refusal(file: typeof F1, at: typeof A_MD, operationId: string | null): BlockedItem {
  return {
    path: at,
    reason: "path-collision",
    fileId: file,
    operationId: operationId as never,
    contentHash: null,
    targetPath: null,
  };
}

/**
 * F1's move from notes/a.md to notes/b.md was refused, and X1 stands at notes/a.md, where the user
 * moved it with a move the server refused too. The save of F1 the user made before becomes a conflict copy, and
 * the server holds F1 at `serverPath`.
 */
function copied(serverPath: typeof A_MD): Rig {
  const rig = new Rig();
  rig.seed([
    binding({ fileId: F1, path: B_MD, appliedSeq: seq(100) }),
    binding({
      fileId: X1,
      path: A_MD,
      base: rev("RX"),
      baseHash: hashOf(HELD),
      heldContentSeq: seq(100),
      appliedSeq: seq(100),
    }),
  ]);
  const move = {
    operationId: "AAAAAAAAAAAAAAAAAAAAAA",
    position: 0,
    kind: "move",
    status: "blocked",
    target: {
      kind: "members",
      members: [
        {
          target: { kind: "file", file: F1 },
          base: rev("R1"),
          toPath: B_MD,
          derivedFromPath: A_MD,
        },
      ],
    },
    base: rev("R1"),
    contentHash: null,
    contentSize: null,
    deviceVersionHash: null,
    deviceVersionSize: null,
    derivedFromHash: null,
    derivedFromPath: A_MD,
    staleRounds: 0,
    movedOutOfSyncedSet: false,
    fromQueuedOperation: false,
  } as unknown as QueueItem;
  const save = {
    ...move,
    operationId: "BBBBBBBBBBBBBBBBBBBBBB",
    position: 1,
    kind: "edit",
    status: "recorded",
    target: { kind: "file", file: F1 },
    contentHash: hashOf(C2),
    contentSize: text(C2).length,
    derivedFromHash: hashOf(C1),
    derivedFromPath: null,
  } as unknown as QueueItem;
  rig.store.stage(hashOf(C2), text(C2));
  rig.store.commit({
    putQueue: [move, save],
    putBlocked: [refusal(F1, B_MD, move.operationId), refusal(X1, A_MD, null)],
  });
  rig.vault.seedFile(B_MD, text(C2));
  rig.vault.seedFile(A_MD, text(HELD));
  rig.respondTransfer = serveContents(new Map([["R1", C1]]), {
    revision: rev("R3"),
    path: serverPath,
    content: C3,
  });
  rig.boot();
  rig.answerPulls();
  const answer = (op: Operation, result: object) => {
    const body = { operationId: op.operationId, file: F1, ...result };
    rig.input({
      kind: "response",
      response: pushResult(rig.counter(), [body as never], pos(102)),
    });
  };
  const edit = rig.lastOps()[0] as Operation;
  assert.equal(edit.kind, "edit");
  answer(edit, { outcome: "stale", revision: rev("R3") });
  rig.answerPulls(pos(101));
  const copy = rig.lastOps()[0] as Operation;
  assert.equal(copy.kind, "conflict-copy");
  answer(copy, {
    outcome: "conflict-copy",
    copy: { file: G1, path: COPY_MD, revision: rev("RC") },
    contentHash: hashOf(C2),
    position: pos(102),
  });
  rig.answerPulls(pos(102));
  return rig;
}

test("FR-030, decision AR, seed 5523: the copied original is fetched where the server moved it, beside a held file at the path its refused move left", () => {
  const rig = copied(ARCHIVE_B);
  assert.equal(rig.read(COPY_MD), C2, "the user's bytes are the copy");
  assert.equal(rig.bindingOf(F1)?.path, ARCHIVE_B);
  assert.equal(rig.read(ARCHIVE_B), C3);
  assert.equal(rig.bindingOf(F1)?.localPathOnly, undefined);
  assert.equal(rig.read(A_MD), HELD, "the held file keeps its bytes");
  assert.equal(rig.bindingOf(X1)?.path, A_MD);
  assert.deepEqual(rig.queue(), []);
});

test("decision AR near miss: an original the server still holds at that path waits for it with an item, and the held file there keeps its bytes", () => {
  const rig = copied(A_MD);
  assert.equal(rig.read(COPY_MD), C2, "the user's bytes are the copy");
  assert.equal(rig.read(A_MD), HELD);
  assert.equal(rig.bindingOf(F1)?.path, A_MD);
  assert.equal(rig.bindingOf(F1)?.needsCurrent, true);
  const items = () => rig.snapshot().blocked.filter((b) => b.fileId === F1);
  assert.deepEqual(
    items().map((b) => [b.reason, b.targetPath]),
    [["local-obstacle", A_MD]],
  );
  const before = rig.transfers.length;
  rig.answerPulls(pos(102));
  rig.answerPulls(pos(102));
  assert.equal(rig.transfers.length, before, "it is not downloaded again while the path is taken");
});
