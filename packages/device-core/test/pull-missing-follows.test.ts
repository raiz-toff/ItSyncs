/**
 * A bound file absent locally with no delete event is missing, and its binding follows the server's
 * path (FR-119, FR-042, FR-052; owner decision F of 2026-11-22).
 *
 * The device was down while the user deleted F, with an edit of F queued. The edit is not cleared:
 * its staged bytes are still sent. When a pulled entry moves F, F gets a missing item and its
 * binding and item move to the server's path, so a file another device then creates at F's old
 * path is never taken for F.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { subjectAt } from "#src/queue/record.js";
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

const K1 = fileId("K1");
const Z_MD = path("notes/z.md");

/** Another device moved F to notes/b.md at 101. */
const moveFields = {
  seq: 101,
  kind: "move",
  revision: "R101",
  content: C1,
  path: B_MD,
  changes: ["path"],
} as const;
const moveF = entry({ ...moveFields, changes: [...moveFields.changes] });

/** Another device created K at notes/a.md at 102. */
const createK = entry({ seq: 102, kind: "create", file: K1, revision: "RK", content: C3 });

/** Answers the outstanding pull with `entries`, ending at the last one. */
function pullWith(rig: Rig, entries: ReturnType<typeof entry>[]): void {
  assert.equal(rig.state.awaiting?.kind, "pull");
  const end = pos(entries[entries.length - 1]?.seq ?? 100);
  const start = rig.snapshot().state.cursor ?? pos(100);
  rig.input({
    kind: "response",
    response: page(rig.counter(), entries, { start, end, head: end }),
  });
}

/** F's edit to C2 is queued and unsent; the device goes down and the user deletes F meanwhile. */
function deletedWhileDown(): Rig {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["edit"],
  );
  rig.crash();
  rig.vault.userDelete(A_MD);
  rig.vault.settle();
  rig.vault.takeEvents();
  rig.respondTransfer = serveContents(new Map([["RK", C3]]));
  rig.boot();
  // The edit is sent at start and deferred, so it is still unacknowledged when the pull arrives.
  const [edit] = rig.lastOps();
  assert.equal(edit?.kind, "edit");
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      { operationId: edit.operationId, outcome: "retry-later", reason: "busy" },
    ]),
  });
  return rig;
}

test("FR-119, FR-042: a pulled move of a file deleted while down with an edit queued gives a missing item at the server's path", () => {
  const rig = deletedWhileDown();
  pullWith(rig, [moveF]);
  const snapshot = rig.snapshot();
  assert.deepEqual(snapshot.missing, [{ fileId: F1, path: B_MD, holdId: null }]);
  assert.equal(rig.bindingOf(F1)?.path, B_MD, "the binding follows the pulled move");
  assert.equal(rig.read(A_MD), null);
  assert.equal(rig.read(B_MD), null, "nothing is written for a missing file");
  assert.ok(
    rig.queue().some((q) => q.kind === "edit"),
    "the queued edit is never silently cleared",
  );
  assert.ok(!rig.queue().some((q) => q.kind === "delete"), "no delete is inferred");
});

test("FR-119: a file another device then creates at the old path is its own, never the missing file's", () => {
  const rig = deletedWhileDown();
  pullWith(rig, [moveF, createK]);
  rig.answerPulls(pos(102));
  assert.equal(rig.read(A_MD), C3, "K is written at its path");
  assert.equal(rig.bindingOf(K1)?.path, A_MD);
  assert.equal(rig.bindingOf(F1)?.path, B_MD);
  const at = subjectAt(rig.snapshot(), A_MD);
  assert.ok(at.kind === "file" && at.binding.fileId === K1, "the bytes at notes/a.md are K's");
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: B_MD, holdId: null }]);
});

test("FR-041, FR-119: the queued edit's acknowledgement keeps the missing item and moves no file", () => {
  const rig = deletedWhileDown();
  pullWith(rig, [moveF]);
  rig.answerPulls(pos(101));
  rig.input({ kind: "timer", purpose: "retry" });
  const edit = rig.queue().find((q) => q.kind === "edit");
  assert.ok(edit !== undefined && edit.status === "sent", "the edit is sent with its staged bytes");
  rig.input({
    kind: "response",
    response: pushResult(
      rig.counter(),
      [
        {
          operationId: edit.operationId,
          outcome: "committed",
          revision: rev("R103"),
          contentHash: hashOf(C2),
          position: pos(103),
          file: F1,
          currentPath: Z_MD,
        },
      ],
      pos(103),
    ),
  });
  assert.equal(rig.bindingOf(F1)?.path, Z_MD, "the binding follows the acknowledged path");
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: Z_MD, holdId: null }]);
  assert.deepEqual(rig.snapshot().intents, [], "there is no local file to move");
  assert.equal(rig.read(Z_MD), null);
  assert.equal(rig.read(B_MD), null);
});

test("FR-119, rule 1c: a missing file's binding and item follow a later pulled move", () => {
  const rig = Rig.synced().ready();
  rig.crash();
  rig.vault.userDelete(A_MD);
  rig.vault.settle();
  rig.vault.takeEvents();
  rig.boot();
  pullWith(rig, [entry({ seq: 101, content: C2 })]);
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: A_MD, holdId: null }]);
  rig.answerPulls(pos(101));
  rig.input({ kind: "timer", purpose: "periodic-pull" });
  pullWith(rig, [entry({ ...moveFields, changes: ["path"], seq: 102 })]);
  assert.equal(rig.bindingOf(F1)?.path, B_MD);
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: B_MD, holdId: null }]);
  assert.equal(rig.read(B_MD), null);
});

test("FR-041, FR-049: an acknowledged path a queued create occupies leaves the missing file marked, and it is placed once the path is free", () => {
  const rig = deletedWhileDown();
  pullWith(rig, [moveF]);
  rig.answerPulls(pos(101));
  rig.input({ kind: "timer", purpose: "retry" });
  const edit = rig.queue().find((q) => q.kind === "edit");
  assert.ok(edit !== undefined && edit.status === "sent");
  // The user creates another file at the path the server will name for F.
  rig.vault.userSave(Z_MD, text(C3));
  rig.deliverEvents();
  assert.ok(rig.queue().some((q) => q.kind === "create"));
  rig.respondTransfer = serveContents(new Map(), {
    revision: rev("R103"),
    path: Z_MD,
    content: C2,
  });
  rig.input({
    kind: "response",
    response: pushResult(
      rig.counter(),
      [
        {
          operationId: edit.operationId,
          outcome: "committed",
          revision: rev("R103"),
          contentHash: hashOf(C2),
          position: pos(103),
          file: F1,
          currentPath: Z_MD,
        },
      ],
      pos(103),
    ),
  });
  // The binding cannot follow: the user's new file is at the path. F stays, marked and reported.
  const kept = rig.bindingOf(F1);
  assert.equal(kept?.path, B_MD);
  assert.equal(kept?.needsCurrent, true, "the file is not in step: the server has left its path");
  assert.deepEqual(
    rig.snapshot().blocked.filter((b) => b.fileId === F1),
    [
      {
        path: B_MD,
        reason: "local-obstacle",
        fileId: F1,
        operationId: null,
        contentHash: null,
        targetPath: Z_MD,
      },
    ],
  );
  assert.equal(rig.read(Z_MD), C3, "the user's new file is never overwritten");
  // The user takes the new file away again, so the path is free and F is fetched there.
  rig.vault.userDelete(Z_MD);
  rig.deliverEvents();
  rig.answerPulls(pos(103));
  const [create] = rig.lastOps();
  assert.equal(create?.kind, "create");
  rig.input({
    kind: "response",
    response: pushResult(
      rig.counter(),
      [
        {
          operationId: create.operationId,
          outcome: "committed",
          revision: rev("RK"),
          contentHash: hashOf(C3),
          position: pos(104),
          file: K1,
        },
      ],
      pos(104),
    ),
  });
  rig.answerPulls(pos(104));
  const [del] = rig.lastOps();
  assert.equal(del?.kind, "delete");
  rig.input({
    kind: "response",
    response: pushResult(
      rig.counter(),
      [
        {
          operationId: del.operationId,
          outcome: "committed",
          revision: rev("RK2"),
          position: pos(105),
          file: K1,
        },
      ],
      pos(105),
    ),
  });
  rig.answerPulls(pos(105));
  rig.input({ kind: "timer", purpose: "periodic-pull" });
  rig.answerPulls(pos(105));
  assert.equal(rig.bindingOf(F1)?.path, Z_MD, "the file is placed where the server holds it");
  assert.equal(rig.read(Z_MD), C2);
  assert.deepEqual(rig.snapshot().blocked, []);
  assert.deepEqual(rig.snapshot().missing, []);
});
