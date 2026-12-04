/**
 * Decision AN (2026-11-24), FR-044, Table O, seeds 2 and 31: the user moved file X onto a path, the
 * server refused the move, and the user deleted X's local file. The delete's answer ends the
 * refusal, whatever it is: on `delete-stale` the file lives on and is downloaded again at the path
 * the server holds it at, with no item left for a move that has nothing to stand for.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { QueueItem } from "@obsidockd/protocol";
import { neverHeld } from "#src/core.js";
import type { DeviceEffect } from "#src/effects.js";
import {
  A_MD,
  B_MD,
  binding,
  C1,
  C2,
  C3,
  F1,
  fileId,
  hashOf,
  path,
  pos,
  pushResult,
  Rig,
  rev,
  serveContents,
  text,
} from "./harness.js";

const F2 = fileId("F2");
const P = path("notes/p.md");

const isCurrentDownload = (effect: DeviceEffect): boolean =>
  effect.kind === "transfer" &&
  effect.request.kind === "download" &&
  "current" in effect.request.source;

function ofKind(rig: Rig, kind: QueueItem["kind"]): QueueItem {
  const op = rig.queue().find((q) => q.kind === kind && q.status === "sent");
  assert.ok(op !== undefined, `the ${kind} is sent`);
  return op;
}

/** F1 moved onto `to`, refused, its local file deleted, and the delete answered `delete-stale`. */
function refusedThenStale(rig: Rig, to: typeof P, serverPath: typeof P): void {
  // A file the device keeps at the target has its bytes replaced by the move (FR-044).
  if (rig.vault.read(to) !== null) rig.vault.evict(to);
  rig.vault.userRename(A_MD, to);
  rig.deliverEvents();
  const move = ofKind(rig, "move");
  rig.vault.userDelete(to);
  rig.deliverEvents();
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      { operationId: move.operationId, outcome: "path-collision", collidingPaths: [to] },
    ]),
  });
  rig.answerPulls(pos(101));
  assert.equal(rig.snapshot().blocked.length, 1, "the refused move's item stands");
  const del = ofKind(rig, "delete");
  rig.respondTransfer = serveContents(new Map([["R1", C1]]), {
    revision: rev("R3"),
    path: serverPath,
    content: C3,
  });
  rig.input(
    {
      kind: "response",
      response: pushResult(rig.counter(), [
        {
          operationId: del.operationId,
          outcome: "delete-stale",
          revision: rev("R3"),
          file: F1,
          currentPath: serverPath,
        },
      ]),
    },
    isCurrentDownload,
  );
}

test("decision AN, seed 2: a delete answered delete-stale ends the refusal of the file's move and the file is downloaded at the server's path", () => {
  const rig = Rig.synced().ready();
  refusedThenStale(rig, P, A_MD);
  rig.answerPulls(pos(101));
  assert.deepEqual(rig.snapshot().blocked, [], "the refused move's item is gone");
  assert.equal(
    rig.queue().some((q) => q.kind === "move"),
    false,
    "the refused move is out",
  );
  assert.equal(rig.read(A_MD), C3, "the file is downloaded where the server holds it");
  assert.equal(rig.bindingOf(F1)?.path, A_MD);
  assert.equal(rig.bindingOf(F1)?.needsCurrent, false);
});

test("decision AN: with another file standing at the refused path, that file and its items are untouched", () => {
  const rig = Rig.synced({}, [binding({ fileId: F2, path: B_MD })]).ready();
  refusedThenStale(rig, B_MD, A_MD);
  // The server holds F2 at notes/b.md, so a fetch of any file names that path for F2.
  const serveF1 = rig.respondTransfer;
  rig.respondTransfer = (request) => {
    const source = request.kind === "download" ? request.source : null;
    if (source !== null && "current" in source && source.file === F2) {
      return serveContents(new Map(), {
        revision: rev("RF2"),
        path: B_MD,
        content: C1,
      })(request);
    }
    return serveF1(request);
  };
  rig.answerPulls(pos(101));
  assert.deepEqual(rig.snapshot().blocked, []);
  assert.equal(rig.read(A_MD), C3, "the file is downloaded at the server's path");
  assert.equal(rig.bindingOf(F2)?.path, B_MD);
  assert.equal(rig.bindingOf(F2)?.needsCurrent, false);
  assert.equal(
    rig.queue().some((q) => JSON.stringify(q.target).includes("F2")),
    false,
    "nothing is queued for the other file",
  );
});

test("Table O, near miss: a delete answered delete-stale for a file with no refused move behaves as before", () => {
  const rig = Rig.synced().ready();
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  const del = ofKind(rig, "delete");
  rig.respondTransfer = serveContents(new Map([["R1", C1]]), {
    revision: rev("R3"),
    path: A_MD,
    content: C3,
  });
  rig.input(
    {
      kind: "response",
      response: pushResult(rig.counter(), [
        { operationId: del.operationId, outcome: "delete-stale", revision: rev("R3"), file: F1 },
      ]),
    },
    isCurrentDownload,
  );
  rig.answerPulls(pos(101));
  assert.deepEqual(rig.snapshot().blocked, []);
  assert.equal(rig.read(A_MD), C3);
  assert.equal(rig.queue().length, 0);
  void hashOf;
  void text;
});

/**
 * Seeds 31 and 601: another file Y holds the bytes at the refused path P when the delete of the
 * refused file X comes back `delete-stale`. X's local file is gone, so X holds nothing there: the
 * freed path is never read as a save of X.
 */
function otherFileHoldsPath(held: boolean): Rig {
  const rig = Rig.synced().ready();
  rig.vault.userRename(A_MD, P);
  rig.deliverEvents();
  const move = ofKind(rig, "move");
  rig.vault.userDelete(P);
  rig.deliverEvents();
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      { operationId: move.operationId, outcome: "path-collision", collidingPaths: [P] },
    ]),
  });
  rig.answerPulls(pos(101));
  // Y's bytes stand at P, and Y is bound there (`held`: Y's own save was acknowledged).
  rig.crash();
  // Another member of the same refused operation keeps it queued, as in seed 31's folder move, so
  // the refused file's arrival at P still counts when the bytes there are assigned.
  rig.store.commit({
    putBlocked: [
      {
        path: path("notes/other.md"),
        reason: "path-collision",
        fileId: fileId("F3"),
        operationId: move.operationId,
        contentHash: null,
        targetPath: null,
      },
    ],
    putBindings: [
      binding({
        fileId: F2,
        path: P,
        baseHash: hashOf(C2),
        ...(held ? { lastAck: { revisionId: rev("RY").revision, seq: 90n as never } } : {}),
      }),
    ],
  });
  rig.vault.seedFile(P, text(C2));
  rig.boot();
  rig.answerPulls(pos(101));
  const del = ofKind(rig, "delete");
  rig.respondTransfer = serveContents(new Map([["R1", C1]]), {
    revision: rev("R3"),
    path: A_MD,
    content: C3,
  });
  rig.input(
    {
      kind: "response",
      response: pushResult(rig.counter(), [
        {
          operationId: del.operationId,
          outcome: "delete-stale",
          revision: rev("R3"),
          file: F1,
          currentPath: A_MD,
        },
      ]),
    },
    isCurrentDownload,
  );
  rig.run();
  return rig;
}

for (const held of [true, false]) {
  test(`decision AN, seeds 31 and 601: the bytes of another file at the freed path are never recorded as an edit of the refused file (other file ${held ? "acknowledged" : "written from the server"})`, () => {
    const rig = otherFileHoldsPath(held);
    assert.equal(
      rig.queue().some((q) => q.kind === "edit" || q.kind === "create"),
      false,
      "nothing is recorded for the bytes at the path",
    );
    assert.equal(rig.read(P), C2, "the other file is untouched");
    assert.deepEqual(
      rig.snapshot().blocked.map((b) => b.fileId),
      [fileId("F3")],
      "only the other member's item is left",
    );
    const refused = rig.bindingOf(F1);
    assert.ok(refused !== undefined && neverHeld(refused), "the refused file holds no content");
    assert.equal(rig.bindingOf(F2)?.path, P, "the other file keeps the path");
  });
}

/**
 * Seed 790 (mixed): the file whose refused move the delete's answer ended is bound at the path the
 * user put it, where another held file F2 stands with a refused move of its own, so F2 holds that
 * path and the device does not know the server's. The answer names the path the server holds the
 * file at, and the file is bound there: it is fetched there, or waits there for a file that
 * occupies it, and is never left at the refused path with no item to explain it.
 */
test("decision AN, seed 790: the file is bound at the path the answer names, so a held file with a refused move of its own at the refused path does not strand it", () => {
  const rig = Rig.synced().ready();
  rig.vault.userRename(A_MD, P);
  rig.deliverEvents();
  const move = ofKind(rig, "move");
  rig.vault.userDelete(P);
  rig.deliverEvents();
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      { operationId: move.operationId, outcome: "path-collision", collidingPaths: [P] },
    ]),
  });
  rig.answerPulls(pos(101));
  // F2 is held at P, where the user put it, with its own refused move standing: it keeps the path.
  rig.crash();
  rig.store.commit({
    putBindings: [
      binding({
        fileId: F2,
        path: P,
        baseHash: hashOf(C2),
        lastAck: { revisionId: rev("RY").revision, seq: 90n as never },
      }),
    ],
    putQueue: [
      {
        ...move,
        operationId: "QQQQQQQQQQQQQQQQQQQQQQ" as never,
        position: 90 as never,
        status: "blocked",
        target: {
          kind: "members",
          members: [
            {
              target: { kind: "file", file: F2 },
              base: rev("RY"),
              toPath: P,
              derivedFromPath: path("notes/y.md"),
            },
          ],
        },
        base: rev("RY"),
      },
    ],
    putBlocked: [
      {
        path: P,
        reason: "path-collision",
        fileId: F2,
        operationId: "QQQQQQQQQQQQQQQQQQQQQQ" as never,
        contentHash: null,
        targetPath: null,
      },
    ],
  });
  rig.vault.seedFile(P, text(C2));
  rig.boot();
  rig.answerPulls(pos(101));
  const del = ofKind(rig, "delete");
  rig.respondTransfer = serveContents(new Map([["R1", C1]]), {
    revision: rev("R3"),
    path: A_MD,
    content: C3,
  });
  rig.input(
    {
      kind: "response",
      response: pushResult(rig.counter(), [
        {
          operationId: del.operationId,
          outcome: "delete-stale",
          revision: rev("R3"),
          file: F1,
          currentPath: A_MD,
        },
      ]),
    },
    isCurrentDownload,
  );
  rig.answerPulls(pos(101));
  rig.run();
  assert.equal(rig.bindingOf(F2)?.path, P, "the holder keeps its path");
  assert.equal(rig.read(P), C2, "and its bytes");
  assert.equal(rig.bindingOf(F1)?.path, A_MD, "the file is bound where the server holds it");
  assert.equal(rig.read(A_MD), C3, "and downloaded there");
  assert.equal(rig.bindingOf(F1)?.needsCurrent, false);
  assert.deepEqual(
    rig.snapshot().blocked.map((b) => b.fileId),
    [F2],
    "the ended refusal leaves no item; F2's item stands",
  );
});

/**
 * Decisions AM, AN and AY, seed 2228: the user deleted the refused file and saved a new file at the
 * path before the delete's answer came. The refusal withholds that save until the answer: a stale
 * delete ends the refusal, and a held one leaves it standing for the deleted file only.
 */
function newFileWithheld(
  answer: "delete-held" | "delete-stale" | null,
  hold: Parameters<Rig["input"]>[1] = undefined,
): Rig {
  const rig = Rig.synced().ready();
  rig.vault.userRename(A_MD, P);
  rig.deliverEvents();
  const move = ofKind(rig, "move");
  rig.vault.userDelete(P);
  rig.deliverEvents();
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      { operationId: move.operationId, outcome: "path-collision", collidingPaths: [P] },
    ]),
  });
  rig.answerPulls(pos(101));
  const del = ofKind(rig, "delete");
  rig.vault.userSave(P, text(C2));
  rig.deliverEvents();
  assert.equal(
    rig.queue().some((q) => q.contentHash === hashOf(C2)),
    false,
    "the save is withheld while the refusal stands",
  );
  if (answer === null) return rig;
  rig.respondTransfer = serveContents(new Map([["R1", C1]]), {
    revision: rev("R3"),
    path: A_MD,
    content: C3,
  });
  const held = { operationId: del.operationId, outcome: "delete-held", holdId: "H1", file: F1 };
  const stale = {
    operationId: del.operationId,
    outcome: "delete-stale",
    revision: rev("R3"),
    file: F1,
    currentPath: A_MD,
  };
  rig.input(
    {
      kind: "response",
      response: pushResult(rig.counter(), [(answer === "delete-held" ? held : stale) as never]),
    },
    hold,
  );
  return rig;
}

function recordedNew(rig: Rig): unknown[] {
  return rig
    .queue()
    .filter((q) => q.contentHash === hashOf(C2))
    .map((q) => [q.kind, q.target]);
}

test("decision AY, seed 2228: a delete answered delete-held withholds the new file's save no longer, and keeps the refused file's item", () => {
  const rig = newFileWithheld("delete-held");
  rig.answerPulls(pos(101));
  assert.deepEqual(recordedNew(rig), [["create", { kind: "path", path: P }]]);
  assert.deepEqual(
    rig.snapshot().blocked.map((b) => [b.fileId, b.path]),
    [[F1, P]],
    "the refusal stands until the owner decides (decision BC)",
  );
  assert.deepEqual(
    rig.snapshot().missing.map((m) => [m.fileId, m.holdId]),
    [[F1, "H1"]],
    "the held delete keeps its item",
  );
});

test("decision AN, seed 2228: a delete answered delete-stale ends the refusal, and the new file saved at its path is recorded", () => {
  const rig = newFileWithheld("delete-stale", isCurrentDownload);
  rig.run();
  rig.answerPulls(pos(101));
  assert.deepEqual(recordedNew(rig), [["create", { kind: "path", path: P }]]);
  const f = rig.bindingOf(F1);
  assert.ok(f?.path === A_MD && f.needsCurrent, "the stale file waits at the server's path");
  assert.equal(rig.read(P), C2, "the new file is untouched");
});

test("decision AN, near miss: while the delete has no answer, the refusal still withholds the save", () => {
  const rig = newFileWithheld(null);
  assert.equal(rig.snapshot().blocked.length, 1);
  assert.deepEqual(recordedNew(rig), []);
});
