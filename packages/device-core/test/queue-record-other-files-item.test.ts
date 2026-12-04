/**
 * Decision AM (2026-11-24), FR-044: a refused operation's blocked item withholds only the saves of
 * the file it names. A save of another file that stands at the path is recorded as usual, as an
 * edit of that file or onto that file's own queued create. Decision B2 stands for the refused
 * file itself (seeds 790, 812).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { FileId, Operation, QueueItem } from "@obsidockd/protocol";
import {
  A_MD,
  B_MD,
  binding,
  C2,
  F1,
  fileId,
  hashOf,
  path,
  pos,
  pushResult,
  Rig,
  text,
} from "./harness.js";

const F2 = fileId("F2");
const P = path("notes/p.md");

function lastMove(rig: Rig): Operation {
  const ops = rig.lastOps();
  const op = ops[ops.length - 1];
  assert.ok(op !== undefined && op.kind === "move");
  return op;
}

/** F1 is moved onto P and the server refuses it: an item for F1 stands at P. */
function f1Refused(rig: Rig): void {
  rig.vault.userRename(A_MD, P);
  rig.deliverEvents();
  const sent = lastMove(rig);
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      { operationId: sent.operationId, outcome: "path-collision", collidingPaths: [P] },
    ]),
  });
  rig.answerPulls(pos(101));
  assert.deepEqual(
    rig.snapshot().blocked.map((b) => [b.fileId, b.path]),
    [[F1, P]],
  );
}

function editsOf(rig: Rig, hash: string): QueueItem[] {
  return rig.queue().filter((q) => q.kind === "edit" && q.contentHash === hash);
}

test("decision AM, seed 790: a save of the file moved onto a path where another file's refused move stands is recorded as its edit", () => {
  const rig = Rig.synced({}, [binding({ fileId: F2, path: B_MD })]).ready();
  f1Refused(rig);
  rig.vault.userDelete(P);
  rig.deliverEvents();
  rig.vault.userRename(B_MD, P);
  rig.deliverEvents();
  rig.vault.userSave(P, text(C2));
  rig.deliverEvents();
  rig.run();
  const edits = editsOf(rig, hashOf(C2));
  assert.equal(edits.length, 1, "the save is recorded");
  assert.deepEqual(edits[0]?.target, { kind: "file", file: F2 as FileId });
});

test("decision AM, seed 812: a save onto a queued create at a path where another file's refused move stands is recorded onto that create", () => {
  const rig = Rig.synced().ready();
  rig.vault.userSave(P, text("a new file"));
  rig.deliverEvents();
  assert.ok(
    rig.queue().some((q) => q.kind === "create"),
    "the new file is a create",
  );
  // Another file's refused move onto the same path is then noted.
  rig.crash();
  rig.store.commit({
    putBlocked: [
      {
        path: P,
        reason: "path-collision",
        fileId: F1,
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
  const edits = editsOf(rig, hashOf(C2));
  assert.equal(edits.length, 1, "the later save is recorded");
  assert.equal(edits[0]?.target.kind, "queued");
});

test("decision B2, near miss: a save of the refused file itself at the path is still withheld", () => {
  const rig = Rig.synced().ready();
  f1Refused(rig);
  rig.vault.userSave(P, text(C2));
  rig.deliverEvents();
  rig.run();
  assert.equal(editsOf(rig, hashOf(C2)).length, 0);
});

test("FR-136, near miss: the echo of the device's own write is not recorded as an edit", () => {
  const rig = Rig.synced({}, [binding({ fileId: F2, path: B_MD })]).ready();
  f1Refused(rig);
  rig.vault.userDelete(P);
  rig.deliverEvents();
  rig.vault.userRename(B_MD, P);
  rig.deliverEvents();
  rig.run();
  const before = rig.queue().length;
  rig.deliverEvents();
  rig.run();
  assert.equal(rig.queue().length, before, "no event of its own makes an edit");
});
