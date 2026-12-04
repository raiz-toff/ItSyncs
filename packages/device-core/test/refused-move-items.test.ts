/**
 * Blocked items of moves the server refused for their path (FR-044, data-model 3.5, owner
 * decisions B2 and B3): only an acknowledged delete, move or folder move of the file ends the
 * refusal, so nothing else may clear its item or leave its queue entry without one.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Operation, OperationResult, QueueItem, RevisionRef } from "@obsidockd/protocol";
import { ScriptedMergePolicy } from "@obsidockd/protocol/testing";
import {
  A_MD,
  B_MD,
  C1,
  C2,
  C3,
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

const C4 = "content four, merged";

function answer(rig: Rig, results: OperationResult[], seen = pos(101)): void {
  rig.input({ kind: "response", response: pushResult(rig.counter(), results, seen) });
}

function lastOp(rig: Rig): Operation {
  const ops = rig.lastOps();
  assert.equal(ops.length, 1);
  return ops[0] as Operation;
}

function server(revisions: Record<string, string>, current: RevisionRef, content: string) {
  return serveContents(new Map(Object.entries(revisions)), {
    revision: current,
    path: A_MD,
    content,
  });
}

/**
 * F1's move from notes/a.md to notes/b.md is refused (`path-collision`); an edit the user made at
 * notes/b.md before the refusal is sent and answered `stale`, and its merge is outstanding.
 */
function refusedThenMerging(): { rig: Rig; refused: QueueItem; merge: Operation } {
  const rig = Rig.synced().ready();
  rig.vault.userRename(A_MD, B_MD);
  rig.deliverEvents();
  rig.vault.userSave(B_MD, text(C2));
  rig.deliverEvents();
  const refused = rig.queue().find((q) => q.kind === "move");
  assert.ok(refused !== undefined);
  answer(rig, [
    { operationId: refused.operationId, outcome: "path-collision", collidingPaths: [B_MD] },
  ]);
  rig.answerPulls(pos(101));
  const edit = rig.queue().find((q) => q.kind === "edit");
  assert.ok(edit !== undefined && edit.status === "sent");
  rig.mergePolicy = new ScriptedMergePolicy({
    merges: [
      {
        input: { path: B_MD, base: text(C1), device: text(C2), server: text(C3) },
        result: { kind: "merged", content: text(C4) },
      },
    ],
  });
  rig.respondTransfer = server({ R1: C1 }, rev("R3"), C3);
  answer(rig, [{ operationId: edit.operationId, outcome: "stale", revision: rev("R3"), file: F1 }]);
  rig.answerPulls(pos(101));
  const merge = lastOp(rig);
  assert.equal(merge.kind, "merge");
  return { rig, refused, merge };
}

/** Answers a periodic pull with `entries`, serving their contents by revision. */
function pullIn(
  rig: Rig,
  entries: ReturnType<typeof entry>[],
  contents: Record<string, string>,
): void {
  rig.respondTransfer = serveContents(new Map(Object.entries(contents)));
  rig.input({ kind: "timer", purpose: "periodic-pull" });
  const sync = rig.snapshot().state;
  const last = entries[entries.length - 1];
  assert.ok(last !== undefined && sync.cursor !== null);
  rig.input({
    kind: "response",
    response: page(rig.counter(), entries, { start: sync.cursor, end: pos(last.seq) }),
  });
}

/** A ready device whose move of F1 to notes/b.md the server refused (SP-100). */
function refusedMoveRig(): { rig: Rig; refused: QueueItem } {
  const rig = Rig.synced().ready();
  rig.vault.userRename(A_MD, B_MD);
  rig.deliverEvents();
  const [refused] = rig.queue();
  assert.ok(refused?.kind === "move");
  answer(rig, [
    { operationId: refused.operationId, outcome: "path-collision", collidingPaths: [B_MD] },
  ]);
  rig.answerPulls(pos(101));
  assert.equal(rig.snapshot().blocked.length, 1, "F1 is blocked at notes/b.md");
  return { rig, refused };
}

function assertRefusalStands(rig: Rig, refused: QueueItem): void {
  assert.equal(rig.bindingOf(F1)?.path, B_MD);
  assert.equal(rig.read(A_MD), null);
  assert.deepEqual(
    rig.snapshot().blocked.map((b) => [b.path, b.fileId, b.reason, b.operationId]),
    [[B_MD, F1, "path-collision", refused.operationId]],
    "a write is not a fix of the path",
  );
  assert.ok(
    rig.queue().some((q) => q.operationId === refused.operationId && q.status === "blocked"),
    "the refused move stays blocked with its item",
  );
}

test("FR-044, owner decision B2: writing another device's pulled edit of a file whose move was refused keeps the refusal's blocked item", () => {
  const { rig, refused } = refusedMoveRig();
  pullIn(rig, [entry({ seq: 102, revision: "R102", content: C3, path: A_MD })], { R102: C3 });
  assert.equal(rig.read(B_MD), C3, "the pulled content is written where the user put the file");
  assertRefusalStands(rig, refused);
});

test("FR-044, owner decision B2: writing the merged content of a file whose move was refused keeps the refusal's blocked item", () => {
  const { rig, refused, merge } = refusedThenMerging();
  answer(
    rig,
    [
      {
        operationId: merge.operationId,
        outcome: "merged",
        revision: rev("RM"),
        deviceVersionRevision: rev("RD"),
        contentHash: hashOf(C4),
        position: pos(102),
        file: F1,
        currentPath: A_MD,
      },
    ],
    pos(102),
  );
  pullIn(rig, [entry({ seq: 102, revision: "RM", content: C4, path: A_MD })], { RM: C4 });
  assert.equal(rig.read(B_MD), C4, "the merged content is written where the user put the file");
  assertRefusalStands(rig, refused);
});

test("FR-044, data-model 3.5: when two refused moves of one file stand at one path, the acknowledged fix ends both", () => {
  const rig = Rig.synced().ready();
  const c = path("notes/c.md");
  const d = path("notes/d.md");
  rig.vault.userRename(A_MD, B_MD);
  rig.deliverEvents();
  rig.vault.userRename(B_MD, c);
  rig.deliverEvents();
  const [first, second] = rig.queue();
  assert.ok(first?.kind === "move" && first.status === "sent" && second?.kind === "move");
  answer(rig, [
    { operationId: first.operationId, outcome: "path-collision", collidingPaths: [B_MD] },
  ]);
  rig.answerPulls(pos(101));
  const resent = lastOp(rig);
  assert.equal(resent.operationId, second.operationId, "the later move is sent");
  answer(rig, [
    { operationId: second.operationId, outcome: "path-collision", collidingPaths: [c] },
  ]);
  rig.answerPulls(pos(101));
  assert.equal(rig.read(c), C1, "the file stays where the user put it");
  assert.deepEqual(
    rig.queue().map((q) => [q.operationId, q.status]),
    [
      [first.operationId, "blocked"],
      [second.operationId, "blocked"],
    ],
  );
  // One item at the path tells the user what to do; it stands for the later refusal.
  assert.deepEqual(
    rig.snapshot().blocked.map((b) => [b.path, b.fileId, b.operationId]),
    [[c, F1, second.operationId]],
  );
  rig.vault.userRename(c, d);
  rig.deliverEvents();
  const fix = lastOp(rig);
  assert.ok(fix.kind === "move" && fix.toPath === d);
  answer(
    rig,
    [
      {
        operationId: fix.operationId,
        outcome: "committed",
        revision: rev("R3"),
        position: pos(102),
        file: F1,
        currentPath: d,
      },
    ],
    pos(102),
  );
  rig.answerPulls(pos(102));
  assert.deepEqual(rig.snapshot().blocked, [], "the item is cleared");
  assert.deepEqual(rig.queue(), [], "both refused moves leave the queue");
  assert.equal(rig.read(d), C1);
  assert.equal(rig.bindingOf(F1)?.path, d);
});

const G1 = fileId("G1");
const X1 = fileId("X1");
const COPY_MD = path("notes/b (conflict).md");

/**
 * F1's move from notes/a.md to notes/b.md is refused (`path-collision`), so F1 stays at notes/b.md
 * with its item; the user's edit there comes back `stale`, the merge finds a conflict, and the
 * conflict copy is outstanding.
 */
function refusedThenCopying(): { rig: Rig; refused: QueueItem; copy: Operation } {
  const rig = Rig.synced().ready();
  rig.vault.userRename(A_MD, B_MD);
  rig.deliverEvents();
  rig.vault.userSave(B_MD, text(C2));
  rig.deliverEvents();
  const refused = rig.queue().find((q) => q.kind === "move");
  assert.ok(refused !== undefined);
  answer(rig, [
    { operationId: refused.operationId, outcome: "path-collision", collidingPaths: [B_MD] },
  ]);
  rig.answerPulls(pos(101));
  const edit = rig.queue().find((q) => q.kind === "edit");
  assert.ok(edit !== undefined && edit.status === "sent");
  rig.respondTransfer = server({ R1: C1 }, rev("R3"), C3);
  answer(rig, [{ operationId: edit.operationId, outcome: "stale", revision: rev("R3"), file: F1 }]);
  rig.answerPulls(pos(101));
  const copy = lastOp(rig);
  assert.equal(copy.kind, "conflict-copy");
  assert.equal(rig.snapshot().blocked.length, 1, "the refusal still stands");
  return { rig, refused, copy };
}

/** The conflict copy is acknowledged as G1 at the copy's path, then pulls run to `end`. */
function copyAcknowledged(rig: Rig, copy: Operation): void {
  answer(
    rig,
    [
      {
        operationId: copy.operationId,
        outcome: "conflict-copy",
        copy: { file: G1, path: COPY_MD, revision: rev("RC") },
        contentHash: hashOf(C2),
        position: pos(102),
        file: F1,
      },
    ],
    pos(102),
  );
  rig.answerPulls(pos(102));
}

function assertRefusalEndedByCopy(rig: Rig, refused: QueueItem): void {
  assert.equal(rig.read(COPY_MD), C2, "the user's bytes are the copy, at the copy's server path");
  assert.equal(rig.bindingOf(G1)?.path, COPY_MD);
  assert.deepEqual(rig.snapshot().blocked, [], "the original's refused move has ended");
  assert.equal(
    rig.queue().some((q) => q.operationId === refused.operationId),
    false,
    "the refused move leaves the queue",
  );
  assert.equal(rig.bindingOf(F1)?.path, A_MD, "the original is bound at its server path");
  assert.equal(rig.read(A_MD), C3, "the original's current content is fetched there");
}

test("FR-030, FR-044 (2026-11-22): a conflict copy of a file whose move was refused ends the refusal, and nothing is left at the refused path", () => {
  const { rig, refused, copy } = refusedThenCopying();
  rig.respondTransfer = server({}, rev("R3"), C3);
  copyAcknowledged(rig, copy);
  assertRefusalEndedByCopy(rig, refused);
  assert.equal(rig.read(B_MD), null, "no stray file at the path the user chose");
  assert.deepEqual(rig.queue(), []);
  const at = rig.snapshot().bindings.filter((b) => b.path === B_MD && b.tombstone !== true);
  assert.deepEqual(at, [], "no binding stands at the refused path");
});

test("FR-030, FR-044 (2026-11-22): after a conflict copy ends a refused move, the file that holds the path on the server is pulled there alone", () => {
  const { rig, refused, copy } = refusedThenCopying();
  rig.respondTransfer = server({}, rev("R3"), C3);
  copyAcknowledged(rig, copy);
  assertRefusalEndedByCopy(rig, refused);
  // The file the move collided with is created at notes/b.md by another device.
  pullIn(rig, [entry({ seq: 103, file: X1, revision: "RX", content: C4, path: B_MD })], {
    RX: C4,
  });
  assert.equal(rig.read(B_MD), C4, "the server's file at the path is written there");
  assert.equal(rig.read(COPY_MD), C2, "the user's bytes are not lost");
  const at = rig.snapshot().bindings.filter((b) => b.path === B_MD && b.tombstone !== true);
  assert.deepEqual(
    at.map((b) => b.fileId),
    [X1],
    "one binding at the path",
  );
});

test("FR-044, FR-030 (seed 1210): a new file saved while a refused move withheld its path is recorded when a conflict copy ends the refusal", () => {
  const { rig, copy } = refusedThenCopying();
  // The user deletes the refused file, whose delete waits behind the copy, and saves a new file at
  // the path. The refusal withholds the save: no file the device knows is there.
  rig.vault.userDelete(B_MD);
  rig.deliverEvents();
  assert.ok(
    rig.queue().some((q) => q.kind === "delete"),
    "the delete is queued",
  );
  rig.vault.userSave(B_MD, text(C4));
  rig.deliverEvents();
  const ofNew = () => rig.queue().filter((q) => q.contentHash === hashOf(C4));
  assert.deepEqual(ofNew(), [], "the save is withheld while the refusal stands");
  rig.respondTransfer = server({}, rev("R3"), C3);
  copyAcknowledged(rig, copy);
  assert.deepEqual(rig.snapshot().blocked, [], "the refusal has ended");
  assert.equal(rig.read(B_MD), C4, "the user's new file is untouched");
  assert.deepEqual(
    ofNew().map((q) => [q.kind, q.target]),
    [["create", { kind: "path", path: B_MD }]],
    "the new file is recorded as its own create",
  );
});
