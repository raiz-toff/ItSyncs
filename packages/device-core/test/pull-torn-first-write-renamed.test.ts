/**
 * FR-125 (seeds 2469 and 2483): a first write of a file the device never held found other content at
 * its path after a restart and waits for that content's conflict copy. The user then renames what is
 * there, alone or with its folder. That is no move of the server's file: the content was never
 * recorded as it, and it may be the user's own file, saved there while the device was down.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { OperationResult, QueueItem } from "@obsidockd/protocol";
import { neverHeld } from "#src/core.js";
import {
  A_MD,
  B_MD,
  C2,
  C9,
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

const F2 = fileId("F2");
const G1 = fileId("G1");
const TO = path("daily/c.md");
const COPY = path("notes/b (conflict).md");

/** F2's first write at notes/b.md was cut by a crash; the user's C9 was there at the restart. */
function waits(): Rig {
  const rig = Rig.synced();
  rig.respondTransfer = serveContents(new Map([["R101", C2]]), {
    revision: rev("R101"),
    path: B_MD,
    content: C2,
  });
  rig.boot();
  rig.vault.tearNextWrite(4);
  assert.throws(
    () =>
      rig.input({
        kind: "response",
        response: page(rig.counter(), [
          entry({ seq: 101, kind: "create", file: F2, path: B_MD, content: C2 }),
        ]),
      }),
    (error: Error) => error.name === "SimulatedVaultCrash",
  );
  rig.crash();
  rig.vault.userSave(B_MD, text(C9));
  rig.vault.takeEvents();
  rig.boot();
  rig.deliverEvents();
  rig.input({ kind: "connection-lost" });
  assert.equal(rig.snapshot().intents.filter((i) => i.awaitingCopy).length, 1);
  return rig;
}

const kinds = (rig: Rig): string[] => rig.queue().map((q) => q.kind);
const create = (rig: Rig): QueueItem | undefined => rig.queue().find((q) => q.kind === "create");

test("FR-125 (seeds 2469, 2483): a rename of the content a first write waits over is no move of the server's file", () => {
  const rig = waits();
  rig.vault.userRename(B_MD, TO);
  rig.deliverEvents();
  assert.deepEqual(kinds(rig), ["conflict-copy", "create"], "no move, and the copy stays queued");
  assert.deepEqual(create(rig)?.target, { kind: "path", path: TO });
  assert.equal(create(rig)?.contentHash, hashOf(C9));
  const f2 = rig.bindingOf(F2);
  assert.ok(f2 !== undefined && neverHeld(f2), "the file waits as one never held");
  assert.equal(f2.path, B_MD);
  assert.deepEqual(rig.snapshot().intents, [], "nothing waits for the copy any more");
});

test("FR-125 (seed 2469): a save after the rename is the new file's, and the copy's answer brings the server's file to its path", () => {
  const rig = waits();
  rig.vault.userRename(B_MD, TO);
  rig.deliverEvents();
  rig.vault.userSave(TO, text("later"));
  rig.deliverEvents();
  assert.equal(
    rig.queue().some((q) => q.kind === "edit" && q.target.kind === "file"),
    false,
  );
  rig.input({ kind: "app-state", state: "network-regained" });
  rig.answerPulls(pos(101));
  const answers: OperationResult[] = rig.lastOps().map((op) =>
    op.kind === "conflict-copy"
      ? {
          operationId: op.operationId,
          outcome: "conflict-copy",
          copy: { file: G1, path: COPY, revision: rev("RC") },
          contentHash: hashOf(C9),
          position: pos(103),
          file: F2,
        }
      : { operationId: op.operationId, outcome: "retry-later" },
  );
  assert.equal(answers[0]?.outcome, "conflict-copy");
  rig.input({ kind: "response", response: pushResult(rig.counter(), answers, pos(103)) });
  rig.answerPulls(pos(103));
  assert.equal(rig.read(B_MD), C2, "the server's file is written at its own path");
  assert.equal(rig.read(TO), "later", "the user's file is where the user put it");
});

test("FR-125: a rename of the folder around it takes the held file along and moves no file never held", () => {
  const rig = waits();
  rig.vault.userRenameFolder(path("notes"), path("old"));
  rig.deliverEvents();
  const moved = rig
    .queue()
    .flatMap((q) => (q.target.kind === "members" ? q.target.members : []))
    .map((m) => [m.target, m.toPath]);
  assert.deepEqual(moved, [[{ kind: "file", file: F1 }, path("old/a.md")]]);
  assert.deepEqual(create(rig)?.target, { kind: "path", path: path("old/b.md") });
});

test("near miss: a rename elsewhere leaves the waiting write as it is", () => {
  const rig = waits();
  rig.vault.userRename(A_MD, path("notes/z.md"));
  rig.deliverEvents();
  assert.equal(rig.snapshot().intents.filter((i) => i.awaitingCopy).length, 1);
  assert.deepEqual(kinds(rig), ["conflict-copy", "move"]);
});

// Owner decision BP (2026-11-30): the sibling events.

const deletes = (rig: Rig): unknown[] =>
  rig.queue().flatMap((q) => (q.kind === "delete" ? [q.target] : []));

/** The copy is answered; everything else is answered `retry-later`. */
function copyAnswered(rig: Rig): void {
  rig.input({ kind: "app-state", state: "network-regained" });
  rig.answerPulls(pos(101));
  for (let guard = 0; guard < 10 && rig.state.awaiting?.kind === "push"; guard++) {
    const answers: OperationResult[] = rig.lastOps().map((op) =>
      op.kind === "conflict-copy"
        ? {
            operationId: op.operationId,
            outcome: "conflict-copy",
            copy: { file: G1, path: COPY, revision: rev("RC") },
            contentHash: hashOf(C9),
            position: pos(103),
            file: F2,
          }
        : { operationId: op.operationId, outcome: "retry-later" },
    );
    rig.input({ kind: "response", response: pushResult(rig.counter(), answers, pos(103)) });
    rig.answerPulls(pos(103));
  }
}

test("decision BP: a delete of the content deletes nothing of the server's, and the file is fetched again", () => {
  const rig = waits();
  rig.vault.userDelete(B_MD);
  rig.deliverEvents();
  assert.deepEqual(deletes(rig), []);
  assert.deepEqual(rig.snapshot().intents, []);
  assert.deepEqual(rig.snapshot().missing, []);
  assert.deepEqual(kinds(rig), ["conflict-copy"], "the copy stays queued (FR-042)");
  copyAnswered(rig);
  assert.equal(rig.read(B_MD), C2, "the server's file is fetched to its path");
});

test("decision BP: a file deleted and saved again before the check is a file at the path, and the wait goes on", () => {
  const rig = waits();
  rig.vault.userDelete(B_MD);
  rig.vault.userSave(B_MD, text("again"));
  rig.deliverEvents();
  assert.deepEqual(deletes(rig), []);
  assert.equal(rig.snapshot().intents.filter((i) => i.awaitingCopy).length, 1);
});

test("decision BP: each file of a deleted folder by its own event, and the held one is deleted", () => {
  const rig = waits();
  rig.vault.userDelete(A_MD);
  rig.vault.userDelete(B_MD);
  rig.deliverEvents();
  assert.deepEqual(deletes(rig), [{ kind: "file", file: F1 }]);
});

test("decision BP: a held file renamed onto the path holds it, and its later delete is its own", () => {
  const rig = waits();
  rig.vault.userDelete(B_MD);
  rig.vault.userRename(A_MD, B_MD);
  rig.deliverEvents();
  assert.deepEqual(rig.snapshot().intents, []);
  assert.deepEqual(deletes(rig), []);
  assert.equal(rig.bindingOf(F1)?.path, B_MD);
  rig.vault.userSave(B_MD, text("edited"));
  rig.deliverEvents();
  assert.ok(
    rig
      .queue()
      .some(
        (q) =>
          q.contentHash === hashOf("edited") && q.target.kind === "file" && q.target.file === F1,
      ),
    "the save is the moved file's edit",
  );
  rig.vault.userDelete(B_MD);
  rig.deliverEvents();
  assert.deepEqual(deletes(rig), [{ kind: "file", file: F1 }]);
});

test("decision BP with I: a folder excluded while the write waits is written nothing when the copy is answered", () => {
  const rig = waits();
  rig.capabilities.setRules({ excludedFolders: [path("notes")] });
  rig.input({ kind: "selective-sync-changed" });
  rig.vault.userSave(B_MD, text("under the rule"));
  rig.deliverEvents();
  copyAnswered(rig);
  assert.equal(rig.read(B_MD), "under the rule");
  assert.deepEqual(rig.snapshot().intents, []);
  assert.equal(
    rig.queue().some((q) => q.contentHash === hashOf("under the rule")),
    false,
    "what the user saves under the rule is not sent",
  );
});

test("decision BP with I: a folder excluded before the restart: the content there is not copied", () => {
  const rig = Rig.synced();
  rig.respondTransfer = serveContents(new Map([["R101", C2]]));
  rig.boot();
  rig.vault.tearNextWrite(4);
  assert.throws(
    () =>
      rig.input({
        kind: "response",
        response: page(rig.counter(), [
          entry({ seq: 101, kind: "create", file: F2, path: B_MD, content: C2 }),
        ]),
      }),
    (error: Error) => error.name === "SimulatedVaultCrash",
  );
  rig.crash();
  rig.capabilities.setRules({ excludedFolders: [path("notes")] });
  rig.vault.userSave(B_MD, text("under the rule"));
  rig.vault.takeEvents();
  rig.boot();
  assert.equal(
    rig.queue().some((q) => q.contentHash === hashOf("under the rule")),
    false,
  );
  assert.equal(rig.read(B_MD), "under the rule");
});

test("decision BP near miss: a restart leaves the wait, and the delete after it still deletes nothing", () => {
  const rig = waits();
  rig.crash();
  rig.boot();
  rig.deliverEvents();
  rig.input({ kind: "connection-lost" });
  assert.equal(rig.snapshot().intents.filter((i) => i.awaitingCopy).length, 1);
  rig.vault.userDelete(B_MD);
  rig.deliverEvents();
  assert.deepEqual(deletes(rig), []);
});

test("decision BP near miss: the delete of a held file, with no such wait, is sent", () => {
  const rig = waits();
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  assert.deepEqual(deletes(rig), [{ kind: "file", file: F1 }]);
  assert.equal(rig.snapshot().intents.filter((i) => i.awaitingCopy).length, 1);
});
