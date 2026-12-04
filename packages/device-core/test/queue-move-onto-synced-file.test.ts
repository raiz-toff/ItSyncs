/**
 * Owner decision Q (2026-11-23, seed 364): the user moves file F onto the path where another
 * synced file X is, replacing X's bytes locally. The move is sent and the server refuses it with
 * `path-collision`; its blocked item stands until the user fixes the path (owner decision B2).
 * From the commit that records the move, X holds no content on this device (`neverHeld`): nothing
 * at the path is taken for X, nothing is sent to the server for X, and X is fetched back to its
 * path once the user moves F away.
 *
 * The vault double refuses a rename onto an occupied path, so the replacing move is scripted as the
 * replaced file leaving with no event, followed by the rename: what a rename that overwrites its
 * target looks like to the device.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { OperationResult } from "@obsidockd/protocol";
import { neverHeld } from "#src/core.js";
import {
  A_MD,
  B_MD,
  binding,
  C1,
  C2,
  C3,
  C9,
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

const X1 = fileId("X1");
const Z_MD = path("notes/z.md");

function answer(rig: Rig, results: OperationResult[], seen = pos(101)): void {
  rig.input({ kind: "response", response: pushResult(rig.counter(), results, seen) });
}

/** F1 holds C1 at notes/a.md and X1 holds C2 at notes/b.md, both in step with the server. */
function twoFiles(): Rig {
  const rig = new Rig();
  rig.seed([
    binding({ fileId: F1, path: A_MD }),
    binding({ fileId: X1, path: B_MD, base: rev("R2"), baseHash: hashOf(C2) }),
  ]);
  rig.vault.seedFile(A_MD, text(C1));
  rig.vault.seedFile(B_MD, text(C2));
  return rig.ready();
}

/** The user moves the file at `from` onto `to`, replacing the file there. */
function replacingMove(rig: Rig, from = A_MD, to = B_MD): void {
  rig.vault.evict(to);
  rig.vault.userRename(from, to);
  rig.deliverEvents();
}

function downloadsOfCurrent(rig: Rig): number {
  return rig.transfers.filter((t) => t.kind === "download" && "current" in t.source).length;
}

function sentFor(rig: Rig, file: typeof X1): number {
  return rig.sent.filter(
    (r) => r.kind === "push" && r.operations.some((o) => "file" in o && o.file === file),
  ).length;
}

test("decision Q: a move onto another synced file's path marks that file not held in the same commit", () => {
  const rig = twoFiles();
  replacingMove(rig);
  const x = rig.bindingOf(X1);
  assert.ok(x !== undefined && neverHeld(x), "X holds no content locally");
  assert.equal(x.path, B_MD, "X stays bound at its server path");
  assert.deepEqual(x.base, rev("R2"), "X's base is not rewritten");
  assert.equal(rig.bindingOf(F1)?.path, B_MD);
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["move"],
    "only F's move is queued: nothing is sent for X",
  );
  assert.equal(rig.snapshot().missing.length, 0, "X is not reported missing");
});

test("decision Q: the move stays refused with its blocked item, and nothing at the path is taken for X", () => {
  const rig = twoFiles();
  replacingMove(rig);
  const [move] = rig.queue();
  assert.ok(move !== undefined && move.status === "sent");
  answer(rig, [
    { operationId: move.operationId, outcome: "path-collision", collidingPaths: [B_MD] },
  ]);
  rig.answerPulls(pos(101));
  assert.deepEqual(
    rig.snapshot().blocked.map((b) => [b.path, b.fileId, b.reason]),
    [[B_MD, F1, "path-collision"]],
    "the refusal stands for F (owner decision B2)",
  );
  assert.equal(rig.queue()[0]?.status, "blocked");
  const x = rig.bindingOf(X1);
  assert.ok(x !== undefined && neverHeld(x));
  assert.equal(downloadsOfCurrent(rig), 0, "X waits for its path: it is not downloaded");
  rig.vault.userSave(B_MD, text(C9));
  rig.deliverEvents();
  assert.equal(
    rig.queue().filter((q) => q.target.kind === "file" && q.target.file === X1).length,
    0,
    "a save at the path is never recorded as an edit of X",
  );
  assert.equal(rig.read(B_MD), C9, "the user's file is not overwritten");
  rig.crash();
  rig.ready();
  assert.equal(rig.snapshot().missing.length, 0, "a restart does not report X missing");
  assert.equal(rig.queue().filter((q) => q.target.kind === "file").length, 0);
  assert.equal(sentFor(rig, X1), 0, "nothing is sent to the server for X");
});

test("decision Q: X is fetched back to its path once the user moves the other file away", () => {
  const rig = twoFiles();
  replacingMove(rig);
  const [move] = rig.queue();
  assert.ok(move !== undefined);
  answer(rig, [
    { operationId: move.operationId, outcome: "path-collision", collidingPaths: [B_MD] },
  ]);
  rig.answerPulls(pos(101));
  rig.respondTransfer = serveContents(new Map([["R2", C2]]), {
    revision: rev("R2"),
    path: B_MD,
    content: C2,
  });
  rig.vault.userRename(B_MD, Z_MD);
  rig.deliverEvents();
  const fix = rig.queue().find((q) => q.kind === "move" && q.status !== "blocked");
  assert.ok(fix !== undefined, "the user's fix is a move of F");
  answer(
    rig,
    [
      {
        operationId: fix.operationId,
        outcome: "committed",
        revision: rev("R102"),
        position: pos(102),
        file: F1,
        currentPath: Z_MD,
      },
    ],
    pos(102),
  );
  rig.answerPulls(pos(102));
  assert.deepEqual(rig.snapshot().blocked, [], "the acknowledged fix ends the refusal");
  assert.equal(rig.bindingOf(F1)?.path, Z_MD);
  assert.equal(rig.read(Z_MD), C1, "F's bytes are where the user put them");
  assert.equal(rig.read(B_MD), C2, "X is written back at its path");
  const x = rig.bindingOf(X1);
  assert.ok(x !== undefined && !x.needsCurrent && !neverHeld(x) && x.baseHash === hashOf(C2));
  assert.equal(sentFor(rig, X1), 0, "nothing was ever sent to the server for X");
});

test("decision Q near miss: a move onto an empty path leaves every other file held", () => {
  const rig = twoFiles();
  rig.vault.userRename(A_MD, Z_MD);
  rig.deliverEvents();
  const x = rig.bindingOf(X1);
  assert.ok(x !== undefined && !x.needsCurrent && !neverHeld(x));
  assert.equal(rig.bindingOf(F1)?.path, Z_MD);
});

test("decision Q near miss: an unsent edit of the replaced file is kept and sent as its edit", () => {
  const rig = twoFiles();
  rig.vault.userSave(B_MD, text(C3));
  rig.deliverEvents();
  const edit = rig.queue().find((q) => q.kind === "edit");
  assert.ok(edit !== undefined && edit.status === "sent", "X's edit is unacknowledged");
  replacingMove(rig);
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.contentHash]),
    [
      ["edit", hashOf(C3)],
      ["move", null],
    ],
    "X's queued edit keeps its staged content",
  );
  assert.notEqual(rig.store.readStaged(hashOf(C3)), null, "the edit's bytes stay staged");
  answer(rig, [
    {
      operationId: edit.operationId,
      outcome: "committed",
      revision: rev("R102"),
      contentHash: hashOf(C3),
      position: pos(102),
      file: X1,
      currentPath: B_MD,
    },
  ]);
  const x = rig.bindingOf(X1);
  assert.ok(x !== undefined && neverHeld(x), "the acknowledgement leaves X holding no content");
  assert.deepEqual(x.base, rev("R102"), "X's base is the acknowledged revision");
  assert.equal(rig.read(B_MD), C1, "the moved file's bytes are untouched");
  assert.equal(downloadsOfCurrent(rig), 0, "X is not fetched over the file the user put there");
});

test("decision Q near miss: a folder moved onto the path of another synced file marks the replaced file", () => {
  const rig = new Rig();
  const IN_A = path("inbox/a.md");
  const OUT_A = path("archive/a.md");
  rig.seed([
    binding({ fileId: F1, path: IN_A }),
    binding({ fileId: X1, path: OUT_A, base: rev("R2"), baseHash: hashOf(C2) }),
  ]);
  rig.vault.seedFile(IN_A, text(C1));
  rig.vault.seedFile(OUT_A, text(C2));
  rig.ready();
  rig.vault.evict(OUT_A);
  rig.vault.userRenameFolder(path("inbox"), path("archive"));
  rig.deliverEvents();
  const x = rig.bindingOf(X1);
  assert.ok(x !== undefined && neverHeld(x) && x.path === OUT_A);
  assert.equal(rig.bindingOf(F1)?.path, OUT_A);
  assert.equal(
    rig.queue().filter((q) => q.target.kind === "file" && q.target.file === X1).length,
    0,
  );
});

// The replaced file's create was still queued when the user moved another file onto its path
// (seeds 364 and 252): the acknowledgement binds a file the device holds no content of.

const X9 = fileId("X9");

/**
 * A new file saved at notes/b.md, its create sent and unanswered. F1 is a file this device changed
 * last (`lastAck`): a file it holds only from the server, standing at a create's path, already
 * marks that create's file absent (seed 83), which is the missing-item case, not this one.
 */
function createOutstanding(): { rig: Rig; create: OperationResult["operationId"] } {
  const rig = new Rig();
  rig.seed([
    binding({ fileId: F1, path: A_MD, lastAck: { revisionId: rev("R1").revision, seq: seq(100) } }),
  ]);
  rig.vault.seedFile(A_MD, text(C1));
  rig.ready();
  rig.vault.userSave(B_MD, text(C2));
  rig.deliverEvents();
  const [create] = rig.queue();
  assert.ok(create !== undefined && create.kind === "create" && create.status === "sent");
  return { rig, create: create.operationId };
}

function createCommitted(rig: Rig, create: OperationResult["operationId"]): void {
  answer(
    rig,
    [
      {
        operationId: create,
        outcome: "committed",
        revision: rev("R102"),
        contentHash: hashOf(C2),
        position: pos(102),
        file: X9,
        currentPath: B_MD,
      },
    ],
    pos(102),
  );
}

test("decision Q: a queued create whose path another file was moved onto binds a file not held", () => {
  const { rig, create } = createOutstanding();
  replacingMove(rig);
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["create", "move"],
    "the create keeps its staged content and is still sent",
  );
  createCommitted(rig, create);
  const x = rig.bindingOf(X9);
  assert.ok(x !== undefined && neverHeld(x), "the created file holds no content locally");
  assert.equal(x.path, B_MD);
  assert.equal(x.baseHash, hashOf(C2));
  assert.equal(rig.snapshot().missing.length, 0);
  rig.answerPulls(pos(102));
  const move = rig.queue().find((q) => q.kind === "move");
  assert.ok(move !== undefined && move.status === "sent", "F's move is sent next");
  answer(
    rig,
    [{ operationId: move.operationId, outcome: "path-collision", collidingPaths: [B_MD] }],
    pos(102),
  );
  rig.answerPulls(pos(102));
  assert.deepEqual(
    rig.snapshot().blocked.map((b) => [b.path, b.fileId, b.reason]),
    [[B_MD, F1, "path-collision"]],
  );
  assert.equal(rig.read(B_MD), C1, "the moved file's bytes stay");
  assert.equal(downloadsOfCurrent(rig), 0, "the created file waits for its path");
  rig.vault.userSave(B_MD, text(C9));
  rig.deliverEvents();
  assert.equal(sentFor(rig, X9), 0, "nothing is sent for the created file after its create");
});

test("decision Q near miss: with no file moved onto its path, an acknowledged create is held", () => {
  const { rig, create } = createOutstanding();
  createCommitted(rig, create);
  const x = rig.bindingOf(X9);
  assert.ok(x !== undefined && !neverHeld(x) && !x.needsCurrent);
  assert.equal(rig.read(B_MD), C2);
});
