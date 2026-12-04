/**
 * FR-041, FR-052: an acknowledgement names the file's current path, and the local file follows it.
 *
 * The server can commit this device's edit after another device moved the file, before this device
 * pulled that move. The acknowledgement names a later revision than the move's, so FR-052 skips the
 * move's path change when the entry is pulled: the acknowledgement is what moves the local file.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Operation, OperationResult, QueueItem } from "@obsidockd/protocol";
import { ScriptedMergePolicy } from "@obsidockd/protocol/testing";
import {
  A_MD,
  B_MD,
  C1,
  C2,
  C3,
  entry,
  F1,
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

/** A ready device whose edit of F to C2 is outstanding. */
function editRig(): { rig: Rig; op: QueueItem } {
  const rig = Rig.synced().ready();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  const [op] = rig.queue();
  assert.ok(op !== undefined && op.status === "sent");
  return { rig, op };
}

/** The edit committed at 102, after another device moved F to `notes/b.md` at 101. */
function committedAfterMove(op: QueueItem): OperationResult {
  return {
    operationId: op.operationId,
    outcome: "committed",
    revision: rev("R102"),
    contentHash: hashOf(C2),
    position: pos(102),
    file: F1,
    currentPath: B_MD,
  };
}

const otherMove = entry({
  seq: 101,
  kind: "move",
  revision: "R101",
  content: C1,
  path: B_MD,
  changes: ["path"],
});

test("FR-041: a committed edit naming another current path moves the local file there", () => {
  const { rig, op } = editRig();
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [committedAfterMove(op)], pos(102)),
  });
  assert.equal(rig.read(B_MD), C2, "the local file follows the acknowledgement");
  assert.equal(rig.read(A_MD), null);
  assert.equal(rig.bindingOf(F1)?.path, B_MD);
  // FR-052: the other device's move, pulled afterwards, is skipped and changes nothing.
  rig.answerPulls(pos(100));
  if (rig.state.awaiting?.kind === "pull") {
    rig.input({
      kind: "response",
      response: page(rig.counter(), [otherMove], { end: pos(102), head: pos(102) }),
    });
  }
  rig.answerPulls(pos(102));
  assert.equal(rig.read(B_MD), C2);
  assert.equal(rig.read(A_MD), null);
  assert.equal(rig.bindingOf(F1)?.path, B_MD);
  assert.equal(rig.bindingOf(F1)?.baseHash, hashOf(C2));
});

test("FR-041, FR-050: a committed edit does not move a file the user moved again since", () => {
  const { rig, op } = editRig();
  const z = path("notes/z.md");
  rig.vault.userRename(A_MD, z);
  rig.deliverEvents();
  assert.ok(
    rig.queue().some((q) => q.kind === "move"),
    "the user's move is queued",
  );
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [committedAfterMove(op)], pos(102)),
  });
  assert.equal(rig.read(z), C2, "the user's newer path stands");
  assert.equal(rig.read(B_MD), null);
});

test("FR-041: a committed edit naming the file's own path moves nothing", () => {
  const { rig, op } = editRig();
  rig.input({
    kind: "response",
    response: pushResult(
      rig.counter(),
      [{ ...committedAfterMove(op), currentPath: A_MD }],
      pos(102),
    ),
  });
  assert.equal(rig.read(A_MD), C2);
  assert.equal(rig.bindingOf(F1)?.path, A_MD);
});

const C4 = "content four, merged";

/** A ready device whose edit of F to C2 was answered `stale`, and whose merge is outstanding. */
function mergeRig(): { rig: Rig; merge: Operation } {
  const { rig, op } = editRig();
  rig.mergePolicy = new ScriptedMergePolicy({
    merges: [
      {
        input: { path: A_MD, base: text(C1), device: text(C2), server: text(C3) },
        result: { kind: "merged", content: text(C4) },
      },
    ],
  });
  rig.respondTransfer = serveContents(new Map([["R1", C1]]), {
    revision: rev("R3"),
    path: A_MD,
    content: C3,
  });
  rig.input({
    kind: "response",
    response: pushResult(
      rig.counter(),
      [{ operationId: op.operationId, outcome: "stale", revision: rev("R3"), file: F1 }],
      pos(101),
    ),
  });
  rig.answerPulls(pos(101));
  const ops = rig.lastOps();
  assert.equal(ops.length, 1);
  const merge = ops[0] as Operation;
  assert.equal(merge.kind, "merge");
  return { rig, merge };
}

/** The merge committed at 103, after another device moved F to `notes/b.md`. */
function mergedAfterMove(merge: Operation): OperationResult {
  return {
    operationId: merge.operationId,
    outcome: "merged",
    revision: rev("RM"),
    deviceVersionRevision: rev("RD"),
    contentHash: hashOf(C4),
    position: pos(103),
    file: F1,
    currentPath: B_MD,
  };
}

test("FR-041: a merged acknowledgement naming another current path moves the local file there", () => {
  const { rig, merge } = mergeRig();
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [mergedAfterMove(merge)], pos(103)),
  });
  assert.equal(rig.read(B_MD), C2, "the local file follows the acknowledgement");
  assert.equal(rig.read(A_MD), null);
  assert.equal(rig.bindingOf(F1)?.path, B_MD);
});

test("FR-041, FR-050: a merged acknowledgement does not move a file the user moved again since (seed 142)", () => {
  const { rig, merge } = mergeRig();
  const z = path("notes/z.md");
  rig.vault.userRename(A_MD, z);
  rig.deliverEvents();
  assert.ok(
    rig.queue().some((q) => q.kind === "move"),
    "the user's move is queued",
  );
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [mergedAfterMove(merge)], pos(103)),
  });
  assert.equal(rig.read(z), C2, "the user's newer path stands");
  assert.equal(rig.read(B_MD), null);
  assert.equal(rig.bindingOf(F1)?.path, z);
  assert.ok(
    rig.queue().some((q) => q.kind === "move"),
    "the user's move is still queued and decides on its own",
  );
});
