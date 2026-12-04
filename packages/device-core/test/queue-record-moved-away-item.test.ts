/**
 * Decision AY (2026-11-28), FR-044 (seed 289): a blocked item that names a file bound at another
 * path withholds a new file's save at the item's path only while that file's move away can still
 * be decided. Once the move away is itself refused, nothing will clear the item and the save is
 * recorded as the new file it is.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Operation } from "@obsidockd/protocol";
import {
  A_MD,
  B_MD,
  binding,
  C2,
  F1,
  fileId,
  path,
  pos,
  pushResult,
  Rig,
  text,
} from "./harness.js";

const P = path("notes/p.md");
const ELSEWHERE = path("inbox.md");

function lastMove(rig: Rig): Operation {
  const ops = rig.lastOps();
  const op = ops[ops.length - 1];
  assert.ok(op !== undefined && op.kind === "move");
  return op;
}

function refuse(rig: Rig, sent: Operation, at: typeof P): void {
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      { operationId: sent.operationId, outcome: "path-collision", collidingPaths: [at] },
    ]),
  });
}

/** F1 is moved onto P and the server refuses it: an item for F1 stands at P. */
function f1Refused(rig: Rig): void {
  rig.vault.userRename(A_MD, P);
  rig.deliverEvents();
  refuse(rig, lastMove(rig), P);
  rig.answerPulls(pos(101));
  assert.deepEqual(
    rig.snapshot().blocked.map((b) => [b.fileId, b.path]),
    [[F1, P]],
  );
}

function creates(rig: Rig): number {
  return rig.queue().filter((q) => q.kind === "create").length;
}

test("decision AY, seed 289: a new file saved at the old path of a refused file whose move away is refused too is recorded", () => {
  const rig = Rig.synced().ready();
  f1Refused(rig);
  rig.vault.userRename(P, ELSEWHERE);
  rig.deliverEvents();
  refuse(rig, lastMove(rig), ELSEWHERE);
  rig.answerPulls(pos(102));
  assert.ok(
    rig.snapshot().blocked.some((b) => b.fileId === F1 && b.path === P),
    "the item for F1 still names P",
  );
  assert.equal(rig.bindingOf(F1)?.path, ELSEWHERE);
  const before = creates(rig);
  rig.vault.userSave(P, text(C2));
  rig.deliverEvents();
  rig.run();
  assert.equal(creates(rig), before + 1, "the new file is recorded as a create");
});

test("decision AY, near miss: while the move away is queued and not refused the save is withheld", () => {
  const rig = Rig.synced().ready();
  f1Refused(rig);
  rig.vault.userRename(P, ELSEWHERE);
  rig.deliverEvents();
  assert.equal(rig.bindingOf(F1)?.path, ELSEWHERE);
  rig.vault.userSave(P, text(C2));
  rig.deliverEvents();
  rig.run();
  assert.equal(creates(rig), 0);
});

test("decision AY, near miss: a refused create's item still withholds a new save at its path", () => {
  const rig = Rig.synced().ready();
  rig.crash();
  rig.store.commit({
    putBlocked: [
      {
        path: P,
        reason: "path-collision",
        fileId: null,
        operationId: null,
        contentHash: null,
        targetPath: null,
      },
    ],
  });
  rig.boot();
  rig.vault.userSave(P, text(C2));
  rig.deliverEvents();
  rig.run();
  assert.equal(creates(rig), 0);
});

test("decision AY, near miss: a refused file still bound at the path still withholds a new save there", () => {
  const rig = Rig.synced().ready();
  f1Refused(rig);
  rig.vault.userDelete(P);
  rig.deliverEvents();
  rig.vault.userSave(P, text(C2));
  rig.deliverEvents();
  rig.run();
  assert.equal(creates(rig), 0);
});

test("decision AY, seed 833: a save withheld while the move away is queued is recorded when that move is refused", () => {
  const rig = Rig.synced().ready();
  f1Refused(rig);
  rig.vault.userRename(P, ELSEWHERE);
  rig.deliverEvents();
  const away = lastMove(rig);
  rig.vault.userSave(P, text(C2));
  rig.deliverEvents();
  rig.run();
  assert.equal(creates(rig), 0, "withheld while the move away can still be decided");
  refuse(rig, away, ELSEWHERE);
  rig.answerPulls(pos(102));
  assert.equal(creates(rig), 1, "the refusal reads the path again and records the new file");
});

test("decision AY, near miss: refusing a move of a file with no item at the source path records nothing there", () => {
  const F2 = fileId("F2");
  const rig = Rig.synced({}, [binding({ fileId: F2, path: B_MD })]).ready();
  f1Refused(rig);
  rig.vault.userRename(B_MD, ELSEWHERE);
  rig.deliverEvents();
  const away = lastMove(rig);
  rig.vault.userSave(P, text(C2));
  rig.deliverEvents();
  rig.run();
  refuse(rig, away, ELSEWHERE);
  rig.answerPulls(pos(102));
  assert.equal(creates(rig), 0, "F1's item at P still withholds");
});

const THIRD = path("daily/t.md");

function answerStale(rig: Rig, sent: Operation, currentPath?: typeof P): void {
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      {
        operationId: sent.operationId,
        outcome: "move-stale",
        file: F1,
        ...(currentPath === undefined ? {} : { currentPath }),
      },
    ]),
  });
}

test("decision AY, seed 641: a save withheld while the move away is queued is recorded when that move is answered move-stale", () => {
  const rig = Rig.synced().ready();
  f1Refused(rig);
  rig.vault.userRename(P, ELSEWHERE);
  rig.deliverEvents();
  const away = lastMove(rig);
  rig.vault.userSave(P, text(C2));
  rig.deliverEvents();
  rig.run();
  assert.equal(creates(rig), 0, "withheld while the move away can still be decided");
  answerStale(rig, away, ELSEWHERE);
  rig.answerPulls(pos(102));
  // Storm seed 8: the stale move was the user's last word on F1's place, so F1's refusal ends with it.
  assert.deepEqual(rig.snapshot().blocked, [], "the item for F1 ended with the answer");
  assert.equal(rig.bindingOf(F1)?.path, ELSEWHERE);
  assert.equal(creates(rig), 1, "the answer reads the path again and records the new file");
});

test("decision AY, seed 641: a save made after the move away was answered move-stale is recorded", () => {
  const rig = Rig.synced().ready();
  f1Refused(rig);
  rig.vault.userRename(P, ELSEWHERE);
  rig.deliverEvents();
  answerStale(rig, lastMove(rig), ELSEWHERE);
  rig.answerPulls(pos(102));
  rig.vault.userSave(P, text(C2));
  rig.deliverEvents();
  rig.run();
  assert.equal(creates(rig), 1);
});

test("decision AY, near miss: a move away still sent and not answered keeps withholding a save", () => {
  const rig = Rig.synced().ready();
  f1Refused(rig);
  rig.vault.userRename(P, ELSEWHERE);
  rig.deliverEvents();
  rig.vault.userSave(P, text(C2));
  rig.deliverEvents();
  rig.run();
  rig.answerPulls(pos(102));
  assert.equal(creates(rig), 0);
});

test("decision AY, seed 133: a move-stale answer with no later move queued ends the refusal, so moves the user makes after it withhold nothing at the old path", () => {
  const rig = Rig.synced().ready();
  f1Refused(rig);
  rig.vault.userRename(P, ELSEWHERE);
  rig.deliverEvents();
  answerStale(rig, lastMove(rig), ELSEWHERE);
  rig.answerPulls(pos(102));
  // The user moves the refused file on and back: neither move names P, and neither is decided.
  rig.vault.userRename(ELSEWHERE, THIRD);
  rig.deliverEvents();
  rig.vault.userRename(THIRD, ELSEWHERE);
  rig.deliverEvents();
  assert.equal(rig.bindingOf(F1)?.path, ELSEWHERE);
  assert.ok(
    rig.queue().some((q) => q.kind === "move" && q.status !== "blocked"),
    "a move of F1 waits for its answer",
  );
  rig.vault.userSave(P, text(C2));
  rig.deliverEvents();
  rig.run();
  assert.equal(creates(rig), 1, "F1's item at P ended with the answer: the save is a new file");
});

test("decision AY, near miss, seed 133: a move-stale answer reads nothing again while a later move of the refused file is queued", () => {
  const rig = Rig.synced().ready();
  f1Refused(rig);
  rig.vault.userRename(P, ELSEWHERE);
  rig.deliverEvents();
  const away = lastMove(rig);
  rig.vault.userSave(P, text(C2));
  rig.deliverEvents();
  rig.run();
  rig.vault.userRename(ELSEWHERE, THIRD);
  rig.deliverEvents();
  rig.run();
  answerStale(rig, away, ELSEWHERE);
  rig.run();
  assert.ok(
    rig.queue().some((q) => q.kind === "move" && q.status !== "blocked"),
    "the later move of F1 waits for its answer",
  );
  assert.equal(creates(rig), 0, "the save at P stays withheld");
});

/**
 * User-choices seed 460: the refusal of F1's move onto P came when the user had moved F1 on to Q, so its
 * item stands at Q. The moves after it are answered `move-stale`. While a later move of F1 waits for its
 * answer the item stands and withholds; the answer to the last one ends it (storm seed 8), and F1 is
 * bound elsewhere for good.
 */
function itemAwayFromTarget(stale: number): Rig {
  const rig = Rig.synced().ready();
  rig.vault.userRename(A_MD, P);
  rig.deliverEvents();
  const first = lastMove(rig);
  rig.vault.userRename(P, THIRD);
  rig.deliverEvents();
  refuse(rig, first, P);
  rig.answerPulls(pos(101));
  assert.deepEqual(
    rig.snapshot().blocked.map((b) => [b.fileId, b.path]),
    [[F1, THIRD]],
  );
  rig.vault.userRename(THIRD, ELSEWHERE);
  rig.deliverEvents();
  for (let n = 0; n < stale; n++) {
    answerStale(rig, lastMove(rig), ELSEWHERE);
    rig.answerPulls(pos(101));
  }
  assert.equal(
    rig.snapshot().blocked.some((b) => b.fileId === F1 && b.path === THIRD),
    stale < 2,
  );
  assert.equal(rig.bindingOf(F1)?.path, ELSEWHERE);
  rig.vault.userSave(THIRD, text(C2));
  rig.deliverEvents();
  rig.run();
  return rig;
}

test("decision AY, user-choices seed 460: once no move of the file waits, nothing is withheld at the item's path", () => {
  assert.equal(creates(itemAwayFromTarget(2)), 1);
});

test("decision AY, near miss: such an item withholds while a move of its file waits for its answer", () => {
  assert.equal(creates(itemAwayFromTarget(1)), 0);
});
