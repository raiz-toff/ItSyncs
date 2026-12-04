/**
 * Decision BO (2026-11-30, FR-044, FR-119; extends AY and BM): a new file the user saves at the path
 * of a refused file the device reports missing there is not withheld. It is recorded and sent as a
 * create, and the missing file keeps its item and its refusal. Every place that asks whether an item
 * withholds what stands at a path does the same: the running device, the startup scan, a pulled entry
 * that meets the path and a folder rename over it (seed 2882).
 *
 * Near misses: a save of the refused file itself, the refused file returning while the device was
 * down, and a path another refused file's item still withholds.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { PresentedEntry, QueueItem, VaultPath } from "@obsidockd/protocol";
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
  page,
  path,
  pos,
  pushResult,
  Rig,
  rev,
  seq,
  serveContents,
  text,
} from "./harness.js";

const F2 = fileId("F2");
const N1 = fileId("N1");
const P = path("other/p.md");

function sent(rig: Rig, kind: QueueItem["kind"]): QueueItem {
  const op = rig.queue().find((q) => q.kind === kind && q.status === "sent");
  assert.ok(op !== undefined, `the ${kind} is sent`);
  return op;
}

function answer(rig: Rig, result: object, at = 101): void {
  rig.input({ kind: "response", response: pushResult(rig.counter(), [result as never], pos(at)) });
}

function refuseMove(rig: Rig, from: VaultPath): void {
  rig.vault.userRename(from, P);
  rig.deliverEvents();
  answer(rig, {
    operationId: sent(rig, "move").operationId,
    outcome: "path-collision",
    collidingPaths: [P],
  });
  rig.answerPulls();
}

function stillMissing(rig: Rig): void {
  assert.deepEqual(
    rig.snapshot().missing.map((m) => [m.fileId, m.path, m.holdId]),
    [[F1, P, null]],
  );
  assert.ok(rig.snapshot().blocked.some((b) => b.fileId === F1 && b.path === P));
}

/** F1's move onto P is refused, and its local file is gone from there when the device starts. */
function missingAtP(more: ReturnType<typeof binding>[] = []): Rig {
  const rig = Rig.synced({}, more).ready();
  refuseMove(rig, A_MD);
  rig.vault.evict(P);
  rig.crash();
  rig.boot();
  rig.answerPulls();
  stillMissing(rig);
  return rig;
}

function saveNew(rig: Rig, at: VaultPath = P, content = C2): void {
  rig.vault.userSave(at, text(content));
  rig.deliverEvents();
  rig.answerPulls();
}

const recorded = (rig: Rig, content = C2): unknown[] =>
  rig
    .queue()
    .filter((q) => q.contentHash === hashOf(content))
    .map((q) => [q.kind, q.target]);

const created = (at: VaultPath) => [["create", { kind: "path", path: at }]];

function commitNew(rig: Rig, at = 101): void {
  const result = {
    operationId: sent(rig, "create").operationId,
    outcome: "committed",
    revision: rev("RN"),
    contentHash: hashOf(C2),
    position: pos(at),
    file: N1,
    currentPath: P,
  };
  answer(rig, result, at);
  rig.answerPulls(pos(at));
  assert.equal(rig.bindingOf(N1)?.path, P);
}

test("a new file saved at the path of a refused file missing there is recorded as a create", () => {
  const rig = missingAtP();
  saveNew(rig);
  assert.deepEqual(recorded(rig), created(P));
  stillMissing(rig);
});

test("the same with the bytes the missing file had", () => {
  const rig = missingAtP();
  saveNew(rig, P, C1);
  assert.deepEqual(recorded(rig, C1), created(P));
  stillMissing(rig);
});

test("the new file's create is acknowledged, and its next save and delete are its own", () => {
  const rig = missingAtP();
  saveNew(rig);
  commitNew(rig);
  saveNew(rig, P, C3);
  assert.deepEqual(recorded(rig, C3), [["edit", { kind: "file", file: N1 }]]);
  stillMissing(rig);
  rig.vault.userDelete(P);
  rig.deliverEvents();
  assert.deepEqual(
    rig
      .queue()
      .filter((q) => q.kind === "delete")
      .map((q) => q.target),
    [{ kind: "file", file: N1 }],
  );
});

test("a later save of the queued new file, lost with the event list, is found by the startup scan", () => {
  const rig = missingAtP();
  saveNew(rig);
  const create = sent(rig, "create");
  rig.crash();
  rig.vault.seedFile(P, text(C3));
  rig.boot();
  rig.answerPulls();
  assert.deepEqual(recorded(rig, C3), [
    ["edit", { kind: "queued", operationId: create.operationId }],
  ]);
  stillMissing(rig);
});

test("the same scan where the old file's delete is held on the server (decision BM)", () => {
  const rig = Rig.synced().ready();
  refuseMove(rig, A_MD);
  rig.vault.userDelete(P);
  rig.deliverEvents();
  rig.answerPulls();
  answer(rig, {
    operationId: sent(rig, "delete").operationId,
    outcome: "delete-held",
    holdId: "H1",
    file: F1,
  });
  rig.answerPulls();
  saveNew(rig);
  const create = sent(rig, "create");
  rig.crash();
  rig.vault.seedFile(P, text(C3));
  rig.boot();
  rig.answerPulls();
  assert.deepEqual(recorded(rig, C3), [
    ["edit", { kind: "queued", operationId: create.operationId }],
  ]);
});

test("a rename of the new file moves it and not the missing file", () => {
  const rig = missingAtP();
  saveNew(rig);
  const create = sent(rig, "create");
  rig.vault.userRename(P, B_MD);
  rig.deliverEvents();
  assert.deepEqual(
    rig
      .queue()
      .filter((q) => q.kind === "move" && q.status !== "blocked")
      .flatMap((q) => (q.target.kind === "members" ? q.target.members : []))
      .map((m) => [m.target, m.toPath]),
    [[{ kind: "queued", operationId: create.operationId }, B_MD]],
  );
  stillMissing(rig);
});

test("a folder rename over the path takes the new file along and not the missing one", () => {
  const rig = missingAtP();
  saveNew(rig);
  commitNew(rig);
  rig.vault.userRenameFolder(path("other"), path("third"));
  rig.deliverEvents();
  const members = rig
    .queue()
    .filter((q) => q.kind === "folder-move" && q.status !== "blocked")
    .flatMap((q) => (q.target.kind === "members" ? q.target.members : []));
  assert.deepEqual(
    members.map((m) => [m.target, m.toPath]),
    [[{ kind: "file", file: N1 }, path("third/p.md")]],
  );
});

test("a server file moved onto the path finds the new file there and leaves it, and it is recorded", () => {
  const rig = missingAtP([binding({ fileId: F2, path: B_MD, base: rev("R2") })]);
  // The new file's vault event never arrives: the pulled move finds the file there.
  rig.vault.seedFile(P, text(C2));
  const move: PresentedEntry = {
    kind: "move",
    seq: seq(101),
    file: F2,
    revisions: [
      {
        file: F2,
        revision: rev("R3"),
        hash: hashOf(C1),
        size: text(C1).length,
        path: P,
        state: "live",
        changes: ["path"],
        role: "current",
      },
    ],
    members: [],
    holdId: null,
    autoMerged: false,
    envelope: null,
  };
  rig.input({ kind: "timer", purpose: "periodic-pull" });
  rig.input({ kind: "response", response: page(rig.counter(), [move], { end: pos(101) }) });
  rig.answerPulls(pos(101));
  rig.run();
  assert.equal(rig.read(P), C2, "the new file is not replaced");
  assert.deepEqual(recorded(rig), created(P));
});

test("the missing file fetched again leaves the new file as it is", () => {
  const rig = missingAtP();
  saveNew(rig);
  commitNew(rig);
  rig.respondTransfer = serveContents(new Map([["R1", C1]]), {
    revision: rev("R1"),
    path: A_MD,
    content: C1,
  });
  rig.input({
    kind: "user-choice",
    choice: { item: "missing", file: F1, choice: "download-again" },
  } as never);
  rig.answerPulls(pos(101));
  rig.run();
  assert.equal(rig.read(P), C2);
  assert.equal(rig.bindingOf(N1)?.path, P);
});

test("near miss: a save of the refused file itself stays withheld", () => {
  const rig = Rig.synced().ready();
  refuseMove(rig, A_MD);
  saveNew(rig);
  assert.deepEqual(recorded(rig), []);
});

test("near miss: a file the startup scan finds at the path is the refused file returning (decision F2)", () => {
  const rig = missingAtP();
  rig.crash();
  rig.vault.seedFile(P, text(C2));
  rig.boot();
  rig.answerPulls();
  assert.deepEqual(rig.snapshot().missing, []);
  assert.deepEqual(recorded(rig), [], "its own save, withheld while the refusal stands");
});

test("near miss: another refused file's item at the path still withholds", () => {
  const rig = Rig.synced({}, [binding({ fileId: F2, path: B_MD, base: rev("R2") })]).ready();
  rig.vault.seedFile(B_MD, text(C1));
  refuseMove(rig, A_MD);
  rig.store.commit({
    putBlocked: [
      {
        path: P,
        reason: "path-collision",
        fileId: F2,
        operationId: null,
        contentHash: null,
        targetPath: null,
      },
    ],
  });
  rig.vault.evict(P);
  rig.crash();
  rig.boot();
  rig.answerPulls();
  stillMissing(rig);
  saveNew(rig);
  assert.deepEqual(recorded(rig), []);
});
