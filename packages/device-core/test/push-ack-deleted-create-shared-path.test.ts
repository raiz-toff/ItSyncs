/**
 * An acknowledged create whose file the user already deleted, at a path another file now holds
 * (FR-026, FR-045, FR-130, FR-143, data-model 3.2; seed 877, profile restore).
 *
 * The user creates a file, moves it and deletes it, all before the create is answered. A pull then
 * writes another device's file at the path the deleted file last had. The create's acknowledgement
 * must bind the server file, with its acknowledgement, because its queued move and delete still
 * have to be sent. But that file has no local file, so it must not stand as a second file holding
 * the other file's path: it is bound holding no content, the other file is the one that holds the
 * path whatever the store order, and its delete is still sent.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Operation, OperationResult } from "@obsidockd/protocol";
import { isLive } from "#src/core.js";
import { holderAt, subjectAt } from "#src/queue/record.js";
import {
  C2,
  C9,
  entry,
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

const OTHER = fileId("F9");
const MINE = fileId("G1");
const Q_MD = path("daily/q.md");
const P_MD = path("notes/p.md");

/**
 * The create of Q is sent and put off. Meanwhile the user moves Q to P and deletes it. With
 * `other`, a pull then writes another device's file at P.
 */
function deletedCreate(other: boolean): Rig {
  const rig = Rig.synced().ready();
  rig.respondTransfer = serveContents(new Map([["R101", C9]]));
  rig.vault.userSave(Q_MD, text(C2));
  rig.deliverEvents();
  const [create] = rig.lastOps();
  assert.equal(create?.kind, "create");
  rig.vault.userRename(Q_MD, P_MD);
  rig.deliverEvents();
  rig.vault.userDelete(P_MD);
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["create", "move", "delete"],
  );
  rig.input({
    kind: "response",
    response: pushResult(
      rig.counter(),
      [{ operationId: create.operationId, outcome: "retry-later", reason: "busy" }],
      pos(101),
    ),
  });
  assert.equal(rig.lastSent().kind, "pull");
  rig.input({
    kind: "response",
    response: page(
      rig.counter(),
      other
        ? [
            entry({
              seq: 101,
              file: OTHER,
              revision: "R101",
              content: C9,
              path: P_MD,
              kind: "create",
            }),
          ]
        : [],
      { end: pos(101) },
    ),
  });
  if (other) assert.equal(rig.read(P_MD), C9, "the other device's file is written at P");
  return rig;
}

/** Sends the create again and answers it committed at Q, where the server holds the new file. */
function acknowledgeCreate(rig: Rig): void {
  rig.input({ kind: "timer", purpose: "retry" });
  rig.answerPulls(pos(101));
  const [create] = rig.lastOps();
  assert.equal(create?.kind, "create", "the create is sent again");
  const result: OperationResult = {
    operationId: create.operationId,
    outcome: "committed",
    revision: rev("RQ"),
    contentHash: hashOf(C2),
    position: pos(102),
    file: MINE,
    currentPath: Q_MD,
  };
  rig.input({ kind: "response", response: pushResult(rig.counter(), [result], pos(102)) });
}

/** The file that holds `at`, read with the bindings in store order and in the reverse order. */
function holdersAt(rig: Rig, at: typeof P_MD): (string | null)[] {
  const store = rig.snapshot();
  const reversed = { ...store, bindings: [...store.bindings].reverse() };
  return [store, reversed].map((s) => holderAt(s, at)?.fileId ?? null);
}

/** Answers every operation the device sends for its own file until the queue is empty. */
function drain(rig: Rig): Operation[] {
  const seen: Operation[] = [];
  let at = 103;
  for (let guard = 0; guard < 10 && rig.queue().length > 0; guard++) {
    rig.answerPulls(pos(at - 1));
    if (rig.state.awaiting?.kind !== "push") break;
    const ops = rig.lastOps();
    seen.push(...ops);
    const results: OperationResult[] = ops.map((op) => ({
      operationId: op.operationId,
      outcome: "committed",
      revision: rev(`R${at}`),
      position: pos(at),
      file: MINE,
      currentPath: op.kind === "move" ? P_MD : Q_MD,
    }));
    rig.input({ kind: "response", response: pushResult(rig.counter(), results, pos(at)) });
    at++;
  }
  return seen;
}

test("seed 877: a create acknowledged after its file was deleted never holds another file's path", () => {
  const rig = deletedCreate(true);
  acknowledgeCreate(rig);
  assert.deepEqual(holdersAt(rig, P_MD), [OTHER, OTHER], "one file holds the path, in any order");
  const mine = rig.bindingOf(MINE);
  assert.ok(mine && isLive(mine), "the acknowledged file is bound, for its queued move and delete");
  assert.equal(mine.needsCurrent, true, "it holds no local file");
  assert.equal(mine.heldContentSeq, 0n);
  assert.deepEqual(mine.lastAck, { revisionId: rev("RQ").revision, seq: pos(102).seq });
  // A user action at the path names the other file, whatever the store order.
  const store = rig.snapshot();
  for (const bindings of [store.bindings, [...store.bindings].reverse()]) {
    const subject = subjectAt({ ...store, bindings }, P_MD);
    assert.equal(subject.kind, "file");
    assert.equal(subject.kind === "file" ? subject.binding.fileId : null, OTHER);
  }
  assert.equal(rig.read(P_MD), C9, "the other file's bytes are untouched");
});

test("FR-045: the acknowledged file's queued delete is still sent, and the other file keeps its path", () => {
  const rig = deletedCreate(true);
  acknowledgeCreate(rig);
  const sent = drain(rig);
  const del = sent.find((op) => op.kind === "delete");
  assert.ok(del, "the delete is sent");
  assert.equal("file" in del ? del.file : null, MINE);
  assert.equal(rig.queue().length, 0, "nothing stays queued");
  assert.equal(rig.bindingOf(MINE)?.tombstone, true, "the deleted file ends as a tombstone");
  assert.deepEqual(holdersAt(rig, P_MD), [OTHER, OTHER]);
  assert.equal(rig.read(P_MD), C9, "no local file was removed or rewritten");
  assert.equal(rig.read(Q_MD), null, "the deleted file is never written back");
});

test("near miss: with no other file at its path, the acknowledged deleted create is bound as before and its delete is sent", () => {
  const rig = deletedCreate(false);
  acknowledgeCreate(rig);
  const mine = rig.bindingOf(MINE);
  assert.ok(mine && isLive(mine));
  assert.equal(mine.path, P_MD);
  assert.equal(mine.needsCurrent, false, "bound as a file the device holds, as before");
  assert.deepEqual(mine.lastAck, { revisionId: rev("RQ").revision, seq: pos(102).seq });
  const sent = drain(rig);
  assert.ok(sent.some((op) => op.kind === "delete" && "file" in op && op.file === MINE));
  assert.equal(rig.bindingOf(MINE)?.tombstone, true);
});
