/**
 * FR-119, FR-050 rule 2, decision AA (seeds 3423 and 4204, a run that never becomes quiet): the
 * device reports a member of a pulled folder move missing at its path, and the user has put a new
 * file there. Recording takes those bytes for the new file's create, so the member's entry must not
 * read them as the member's own change and ask for them to be recorded again and again.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { HoldId, OperationId, PresentedEntry, QueueItem } from "@obsidockd/protocol";
import {
  A_MD,
  C1,
  C2,
  C9,
  F1,
  hashOf,
  page,
  path,
  pushResult,
  Rig,
  rev,
  seq,
  serveContents,
  text,
} from "./harness.js";

const A_NEW = path("archive/a.md");

const folderEntry: PresentedEntry = {
  kind: "folder-move",
  seq: seq(101),
  file: null,
  revisions: [
    {
      file: F1,
      revision: rev("M1"),
      hash: hashOf(C1),
      size: text(C1).length,
      path: A_NEW,
      state: "live",
      changes: ["path"],
      role: "current",
    },
  ],
  members: [{ file: F1, revision: rev("M1"), fromPath: A_MD, toPath: A_NEW }],
  holdId: null,
  autoMerged: false,
  envelope: null,
};

/** F1 is gone from its path, and the user's new file there is queued as a create. */
function goneRig(holdId: HoldId | null): Rig {
  const rig = new Rig();
  rig.seed();
  rig.store.commit({
    putBindings: [
      {
        fileId: F1,
        path: A_MD,
        canonicalKey: A_MD.toLowerCase() as never,
        base: rev("R1"),
        baseHash: hashOf(C1),
        heldContentSeq: seq(100),
        lastAck: null,
        appliedSeq: seq(100),
        needsCurrent: false,
        pending: null,
      },
    ],
    putMissing: [{ fileId: F1, path: A_MD, holdId }],
  });
  rig.respondTransfer = serveContents(new Map([["M1", C1]]));
  rig.boot();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["create"],
  );
  return rig;
}

function checkCreateKept(rig: Rig): void {
  assert.equal(rig.read(A_MD), C2, "the new file stays where the user put it");
  assert.notEqual(rig.read(A_NEW), C2, "its bytes are not moved as the member's");
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.contentHash]),
    [["create", hashOf(C2)]],
    "nothing but the create is recorded",
  );
}

test("FR-119, decision AA: a folder-move member missing at a path a new file took is absent there", () => {
  const rig = goneRig(null);
  rig.input({ kind: "response", response: page(rig.counter(), [folderEntry]) });
  checkCreateKept(rig);
  assert.equal(rig.bindingOf(F1)?.needsCurrent, true, "the member is fetched again");
});

test("FR-074: a folder-move member whose delete is held keeps the missing item that names the hold", () => {
  const hold = "HOLD" as HoldId;
  const rig = goneRig(hold);
  rig.input({ kind: "response", response: page(rig.counter(), [folderEntry]) });
  checkCreateKept(rig);
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: A_MD, holdId: hold }]);
});

test("FR-050 rule 2: a recording the member's entry asked for that records nothing is not asked for again", () => {
  // The device wrote C1 over the file since its queued edit of it was recorded (seed 132), so the
  // bytes at the path are what it holds, though the newest queued content differs.
  const rig = Rig.synced();
  rig.store.stage(hashOf(C9), text(C9));
  const item: QueueItem = {
    operationId: "EEEEEEEEEEEEEEEEEEEEEE" as OperationId,
    position: 0 as never,
    kind: "edit",
    status: "recorded",
    target: { kind: "file", file: F1 },
    base: rev("R0"),
    contentHash: hashOf(C9),
    contentSize: text(C9).length as never,
    deviceVersionHash: null,
    deviceVersionSize: null,
    derivedFromHash: hashOf(C2),
    derivedFromPath: null,
    staleRounds: 0 as never,
    movedOutOfSyncedSet: false,
    fromQueuedOperation: false,
  };
  rig.store.commit({ putQueue: [item] });
  rig.boot();
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      {
        operationId: item.operationId,
        outcome: "missing-content",
        contentHash: hashOf(C9),
      } as never,
    ]),
  });
  rig.input({ kind: "timer", purpose: "retry" } as never);
  for (let i = 0; i < 5 && rig.lastSent().kind !== "pull"; i++) rig.answerPulls();
  assert.equal(rig.lastSent().kind, "pull");
  rig.input({ kind: "response", response: page(rig.counter(), [folderEntry]) });
  assert.equal(rig.read(A_NEW), C1, "rule 3 moves the kept bytes with their file");
  assert.ok(
    rig.queue().some((q) => q.contentHash === hashOf(C9)),
    "the queued edit is kept",
  );
});

test("FR-050 near miss: the user's own edit of a member that is there is recorded and goes with it", () => {
  const rig = Rig.synced();
  rig.boot();
  rig.vault.userSave(A_MD, text(C2));
  // The entry finds the edit before its event is delivered.
  rig.input({ kind: "response", response: page(rig.counter(), [folderEntry]) });
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.contentHash]),
    [["edit", hashOf(C2)]],
  );
  assert.equal(rig.read(A_NEW), C2);
  assert.equal(rig.read(A_MD), null);
});
