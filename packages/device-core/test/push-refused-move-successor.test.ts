/**
 * A move queued behind a refused move of the same file (FR-026, FR-044, owner decisions B3 and C).
 *
 * Seed 2 at 37 actions: the user saves a new file, moves it, then moves it again. Both moves name
 * the queued create, so neither has a base yet (SP-037). The create ends as a conflict copy, so the
 * first move follows the copy and takes the copy's revision (decision C). The second move's source
 * path is not the copy's path, so it waits for the first move's outcome. The first move is refused:
 * the outcome names no revision, so the second move keeps the base the device held before the
 * first move (FR-026), and it is the user's fix of the refused path (FR-044, decision B3).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Operation, OperationResult, QueueItem } from "@obsidockd/protocol";
import { nextAction, nextActionFacts } from "#src/next-action.js";
import { pushBatch } from "#src/push/send.js";
import { C2, fileId, hashOf, path, pos, pushResult, Rig, rev, text } from "./harness.js";

const G1 = fileId("G1");
const CREATED = path("notes/n.md");
const INBOX = path("inbox.md");
const ARCHIVE = path("archive/n.md");
const COPY = path("notes/n (conflict).md");

function answer(rig: Rig, results: OperationResult[], seen = pos(101)): void {
  rig.input({ kind: "response", response: pushResult(rig.counter(), results, seen) });
}

function onlyOp(rig: Rig): Operation {
  const ops = rig.lastOps();
  assert.equal(ops.length, 1);
  return ops[0] as Operation;
}

/** The create came back as a conflict copy and the first move, now aimed at the copy, is refused. */
function refusedFirstMove(): { rig: Rig; first: QueueItem; second: QueueItem } {
  const rig = Rig.synced().ready();
  rig.vault.userSave(CREATED, text(C2));
  rig.deliverEvents();
  const [create] = rig.queue();
  assert.ok(create?.kind === "create" && create.status === "sent");
  rig.vault.userRename(CREATED, INBOX);
  rig.deliverEvents();
  rig.vault.userRename(INBOX, ARCHIVE);
  rig.deliverEvents();
  answer(rig, [
    {
      operationId: create.operationId,
      outcome: "conflict-copy",
      copy: { file: G1, path: COPY, revision: rev("RC") },
      contentHash: hashOf(C2),
      position: pos(101),
      file: fileId("X1"),
    },
  ]);
  rig.answerPulls(pos(101));
  const sent = onlyOp(rig);
  assert.ok(sent.kind === "move" && sent.toPath === INBOX, "the first move is sent alone");
  assert.deepEqual(sent.base, rev("RC"));
  answer(rig, [
    { operationId: sent.operationId, outcome: "path-collision", collidingPaths: [INBOX] },
  ]);
  const [first, second] = rig.queue();
  assert.ok(first !== undefined && second !== undefined);
  return { rig, first, second };
}

test("FR-026: a move queued behind a refused move takes the base the device held before the refused move", () => {
  const { rig, first, second } = refusedFirstMove();
  assert.equal(first.status, "blocked");
  assert.ok(second.kind === "move" && second.target.kind === "members");
  assert.deepEqual(second.target.members[0]?.target, { kind: "file", file: G1 });
  assert.deepEqual(second.target.members[0]?.base, rev("RC"), "the refused move's base");
  assert.deepEqual(second.base, rev("RC"));
  rig.answerPulls(pos(101));
  const sent = onlyOp(rig);
  assert.ok(sent.kind === "move");
  assert.equal(sent.operationId, second.operationId);
  assert.equal(sent.file, G1);
  assert.deepEqual(sent.base, rev("RC"));
  assert.equal(sent.toPath, ARCHIVE);
});

test("FR-044, decision B3: the later move acknowledged is the path fix, so the refused move and its item clear", () => {
  const { rig, first, second } = refusedFirstMove();
  rig.answerPulls(pos(101));
  answer(
    rig,
    [
      {
        operationId: second.operationId,
        outcome: "committed",
        revision: rev("RC2"),
        position: pos(102),
        file: G1,
        currentPath: ARCHIVE,
      },
    ],
    pos(102),
  );
  rig.answerPulls(pos(102));
  assert.deepEqual(rig.snapshot().blocked, [], "the refused move's item is cleared");
  assert.equal(
    rig.queue().some((q) => q.operationId === first.operationId),
    false,
    "the refused move leaves the queue",
  );
  assert.deepEqual(rig.queue(), []);
  assert.equal(rig.read(ARCHIVE), C2, "the user's content is at the user's path");
  assert.equal(rig.bindingOf(G1)?.path, ARCHIVE);
});

test("machine-interface 5.3: an item that cannot be built is not sendable, so other work such as an upload goes on", () => {
  const { rig, second } = refusedFirstMove();
  // The state seed 2 reached before the fix: the later move has no base and cannot be built,
  // and an upload is waiting.
  const state = rig.state;
  assert.ok(state.store !== null && second.target.kind === "members");
  const unbuildable: QueueItem = {
    ...second,
    status: "recorded",
    base: null,
    target: {
      kind: "members",
      members: second.target.members.map((m) => ({ ...m, base: null })),
    },
  };
  const stuck = {
    ...state,
    awaiting: null,
    store: {
      ...state.store,
      state: { ...state.store.state, outstanding: null },
      queue: state.store.queue.map((q) => (q.operationId === second.operationId ? unbuildable : q)),
    },
    work: {
      ...state.work,
      startOps: [],
      uploads: [hashOf("bytes the server lacks")],
      uploadWaiting: false,
    },
  };
  assert.deepEqual(pushBatch(stuck, "queued"), [], "nothing buildable is sendable");
  const facts = nextActionFacts(stuck);
  assert.equal(facts["send-queued"], false);
  assert.equal(nextAction(facts).kind, "upload-missing");
});
