/**
 * FR-074, data-model 3.6 (seeds 5413, 140): the user deleted a file, the server holds the delete, and the
 * user saves a file with the same bytes at its path again. A new file at the path of a held delete is
 * created (decisions BM and BO), but the server still has the held file there with these bytes and answers
 * `already-present`, naming it; the hold's item stayed, and every later look at the path created the file
 * again, answered the same way, without end. Once the server has answered so, those bytes read at the path
 * again are the file returned: the missing item ends and nothing more is sent.
 *
 * Near misses: other bytes saved there after the answer (seed 140), and other bytes from the start, are a
 * new file's and leave the item; without the answer the same bytes are a new file's too (decision BM,
 * `refused-held-delete-new-file.test.ts`).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { HoldId, QueueItem } from "@obsidockd/protocol";
import { A_MD, C1, C2, F1, fileId, hashOf, pos, pushResult, Rig, rev, text } from "./harness.js";

const H1 = "H1" as HoldId;
const N1 = fileId("N1");

function sent(rig: Rig, kind: QueueItem["kind"]): QueueItem {
  const op = rig.queue().find((q) => q.kind === kind && q.status === "sent");
  assert.ok(op !== undefined, `the ${kind} is sent`);
  return op;
}

function answer(rig: Rig, result: object, at = 101): void {
  rig.input({ kind: "response", response: pushResult(rig.counter(), [result as never], pos(at)) });
}

/** F1's delete is held, and the user saves `content` at its path again. */
function savedAgain(content: string): Rig {
  const rig = Rig.synced().ready();
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  rig.answerPulls();
  answer(rig, {
    operationId: sent(rig, "delete").operationId,
    outcome: "delete-held",
    holdId: H1,
    file: F1,
  });
  rig.answerPulls();
  assert.ok(rig.snapshot().missing.some((m) => m.fileId === F1 && m.holdId === H1));
  rig.vault.userSave(A_MD, text(content));
  rig.deliverEvents();
  rig.answerPulls();
  return rig;
}

test("seed 5413: once the server answered already-present, the same bytes read there again are the file returned", () => {
  const rig = savedAgain(C1);
  const create = sent(rig, "create");
  assert.equal(
    create.contentHash,
    hashOf(C1),
    "a new file at the path of a held delete is created",
  );
  answer(rig, {
    operationId: create.operationId,
    outcome: "already-present",
    revision: rev("r1"),
    contentHash: hashOf(C1),
    file: F1,
    currentPath: A_MD,
  });
  rig.answerPulls();
  assert.ok(rig.snapshot().missing.some((m) => m.fileId === F1 && m.holdId === H1));
  // The next look at the path reads the bytes the server said the held file has there.
  rig.vault.userSave(A_MD, text(C1));
  rig.deliverEvents();
  rig.answerPulls();
  assert.deepEqual(rig.snapshot().missing, [], "the file returned: its item ends");
  assert.equal(rig.bindingOf(F1)?.path, A_MD);
  assert.equal(rig.read(A_MD), C1);
  assert.deepEqual(rig.queue(), [], "and it is not created again");
});

test("near miss (seed 140): other bytes saved there after that answer are a new file's, and the item stays", () => {
  const rig = savedAgain(C1);
  answer(rig, {
    operationId: sent(rig, "create").operationId,
    outcome: "already-present",
    revision: rev("r1"),
    contentHash: hashOf(C1),
    file: F1,
    currentPath: A_MD,
  });
  rig.answerPulls();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  rig.answerPulls();
  assert.ok(rig.snapshot().missing.some((m) => m.fileId === F1 && m.holdId === H1));
  assert.ok(rig.queue().some((q) => q.contentHash === hashOf(C2)));
});

test("near miss: other bytes at the path are a new file's, and the held delete keeps its item", () => {
  const rig = savedAgain(C2);
  const create = sent(rig, "create");
  assert.equal(create.contentHash, hashOf(C2));
  assert.ok(rig.snapshot().missing.some((m) => m.fileId === F1 && m.holdId === H1));
  answer(rig, {
    operationId: create.operationId,
    outcome: "committed",
    revision: rev("n1"),
    contentHash: hashOf(C2),
    position: pos(101),
    file: N1,
    currentPath: A_MD,
  });
  rig.answerPulls();
  assert.ok(rig.snapshot().missing.some((m) => m.fileId === F1 && m.holdId === H1));
  assert.equal(rig.bindingOf(N1)?.path, A_MD);
});
