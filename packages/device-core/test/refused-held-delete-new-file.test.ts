/**
 * Decision BM (2026-11-30, FR-044, FR-074): a new file the user saves where a refused file stood,
 * whose delete the server holds, is not withheld while the owner decides. The refusal and the held
 * delete concern the old file only. Every place that meets such a path does the same: the running
 * device, a scan, a refused folder move's member, two refused files at one path, a pulled entry that
 * waits for the path, a folder rename over it, and the end of the hold. Restoring the old file never
 * touches the new one.
 *
 * Near misses: a save of the refused file itself, a save before the delete is answered, and a save at
 * a path another refused file's item still withholds stay withheld.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { HoldId, PresentedEntry, QueueItem, VaultPath } from "@obsidockd/protocol";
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
const H1 = "H1" as HoldId;
const P = path("other/p.md");

function sent(rig: Rig, kind: QueueItem["kind"]): QueueItem {
  const op = rig.queue().find((q) => q.kind === kind && q.status === "sent");
  assert.ok(op !== undefined, `the ${kind} is sent`);
  return op;
}

function answer(rig: Rig, result: object, at = 101): void {
  rig.input({ kind: "response", response: pushResult(rig.counter(), [result as never], pos(at)) });
}

function refuse(rig: Rig, kind: "move" | "folder-move", at: VaultPath): void {
  answer(rig, {
    operationId: sent(rig, kind).operationId,
    outcome: "path-collision",
    collidingPaths: [at],
  });
}

function holdDelete(rig: Rig, at: VaultPath): void {
  rig.vault.userDelete(at);
  rig.deliverEvents();
  rig.answerPulls();
  const del = sent(rig, "delete");
  answer(rig, { operationId: del.operationId, outcome: "delete-held", holdId: H1, file: F1 });
  rig.answerPulls();
  assert.ok(rig.snapshot().missing.some((m) => m.fileId === F1 && m.holdId === H1));
  assert.ok(rig.snapshot().blocked.some((b) => b.fileId === F1 && b.path === at));
}

/** F1's move onto P is refused. */
function refusedAtP(more: ReturnType<typeof binding>[] = []): Rig {
  const rig = Rig.synced({}, more).ready();
  rig.vault.userRename(A_MD, P);
  rig.deliverEvents();
  refuse(rig, "move", P);
  rig.answerPulls();
  return rig;
}

/** F1's move onto P is refused and its delete there held. */
function heldAtP(more: ReturnType<typeof binding>[] = []): Rig {
  const rig = refusedAtP(more);
  holdDelete(rig, P);
  return rig;
}

function saveNew(rig: Rig, at: VaultPath = P): void {
  rig.vault.userSave(at, text(C2));
  rig.deliverEvents();
  rig.answerPulls();
}

/** The operations that carry the new file's content. */
function recorded(rig: Rig): unknown[] {
  return rig
    .queue()
    .filter((q) => q.contentHash === hashOf(C2))
    .map((q) => [q.kind, q.target]);
}

const created = (at: VaultPath) => [["create", { kind: "path", path: at }]];

function movedFiles(rig: Rig): unknown[] {
  return rig
    .queue()
    .filter((q) => q.kind === "folder-move" && q.status !== "blocked")
    .flatMap((q) => (q.target.kind === "members" ? q.target.members : []))
    .map((m) => m.target);
}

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

function resolved(at: number): PresentedEntry {
  return {
    kind: "hold-resolved",
    seq: seq(at),
    file: F1,
    revisions: [],
    members: [],
    holdId: H1,
    autoMerged: false,
    envelope: null,
  };
}

function movedOnServer(at: number): PresentedEntry {
  return {
    kind: "move",
    seq: seq(at),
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
}

function pull(rig: Rig, one: PresentedEntry, at: number): void {
  rig.input({ kind: "timer", purpose: "periodic-pull" });
  const start = rig.snapshot().state.cursor ?? pos(100);
  rig.input({ kind: "response", response: page(rig.counter(), [one], { start, end: pos(at) }) });
  rig.answerPulls(pos(at));
}

function serveF1(rig: Rig, at: VaultPath): void {
  rig.respondTransfer = serveContents(new Map([["R1", C1]]), {
    revision: rev("R9"),
    path: at,
    content: "restored",
  });
}

test("a new file saved where a refused file stood, after its delete was held, is recorded as a create", () => {
  const rig = heldAtP();
  saveNew(rig);
  assert.deepEqual(recorded(rig), created(P));
  assert.deepEqual(
    rig.snapshot().blocked.map((b) => [b.fileId, b.path]),
    [[F1, P]],
  );
  assert.deepEqual(
    rig.snapshot().missing.map((m) => [m.fileId, m.holdId]),
    [[F1, H1]],
  );
});

test("the same for one saved while the device was down, found by the startup scan", () => {
  const rig = heldAtP();
  rig.crash();
  rig.vault.seedFile(P, text(C2));
  rig.boot();
  rig.answerPulls();
  assert.deepEqual(recorded(rig), created(P));
});

test("the same for one saved while the device was down with the bytes the old file had", () => {
  const rig = heldAtP();
  rig.crash();
  rig.vault.seedFile(P, text(C1));
  rig.boot();
  rig.answerPulls();
  assert.deepEqual(
    rig
      .queue()
      .filter((q) => q.kind === "create")
      .map((q) => [q.contentHash, q.target]),
    [[hashOf(C1), { kind: "path", path: P }]],
    "whose file it is is not told from its bytes",
  );
});

test("the same at the path of a refused folder move's member; the other member's saves stay withheld", () => {
  const rig = Rig.synced({}, [binding({ fileId: F2, path: B_MD, base: rev("R2") })]).ready();
  rig.vault.userRenameFolder(path("notes"), path("other"));
  rig.deliverEvents();
  const [a, b] = [path("other/a.md"), path("other/b.md")];
  refuse(rig, "folder-move", a);
  rig.answerPulls();
  holdDelete(rig, a);
  saveNew(rig, a);
  assert.deepEqual(recorded(rig), created(a));
  rig.vault.userSave(b, text(C3));
  rig.deliverEvents();
  assert.ok(!rig.queue().some((q) => q.contentHash === hashOf(C3)), "a save of F2 itself");
});

test("the new file's create is acknowledged and its next save is its own edit", () => {
  const rig = heldAtP();
  saveNew(rig);
  commitNew(rig);
  rig.vault.userSave(P, text(C3));
  rig.deliverEvents();
  const edit = rig.queue().find((q) => q.contentHash === hashOf(C3));
  assert.deepEqual([edit?.kind, edit?.target], ["edit", { kind: "file", file: N1 }]);
});

test("a folder rename over the path takes the new file along and not the old one", () => {
  const rig = heldAtP();
  saveNew(rig);
  commitNew(rig);
  rig.vault.userRenameFolder(path("other"), path("third"));
  rig.deliverEvents();
  assert.deepEqual(movedFiles(rig), [{ kind: "file", file: N1 }]);
});

test("a folder rename over the path while the save is still withheld records the new file where it went", () => {
  const rig = refusedAtP([binding({ fileId: F2, path: path("other/k.md"), base: rev("R2") })]);
  rig.vault.userDelete(P);
  rig.deliverEvents();
  rig.answerPulls();
  saveNew(rig);
  assert.deepEqual(recorded(rig), [], "withheld until the delete is answered");
  rig.vault.userRenameFolder(path("other"), path("third"));
  rig.deliverEvents();
  assert.deepEqual(recorded(rig), created(path("third/p.md")));
  assert.deepEqual(movedFiles(rig), [{ kind: "file", file: F2 }], "the deleted file is no member");
});

test("a server file moved onto the path waits for the new file there, and the new file is recorded", () => {
  const rig = heldAtP([binding({ fileId: F2, path: B_MD, base: rev("R2") })]);
  // The new file's vault event never arrives: the pulled move finds the file there.
  rig.vault.seedFile(P, text(C2));
  pull(rig, movedOnServer(101), 101);
  rig.run();
  assert.equal(rig.read(P), C2, "the new file is not replaced");
  assert.deepEqual(recorded(rig), created(P));
});

for (const when of ["bound", "queued"] as const) {
  test(`restoring the old file leaves the new one (${when}) as it is and puts the old one where the server holds it`, () => {
    const rig = heldAtP();
    saveNew(rig);
    if (when === "bound") commitNew(rig);
    else answer(rig, { operationId: sent(rig, "create").operationId, outcome: "retry-later" });
    serveF1(rig, A_MD);
    pull(rig, resolved(102), 102);
    if (when === "queued") {
      assert.equal(rig.read(P), C2);
      rig.input({ kind: "timer", purpose: "retry" });
      rig.answerPulls(pos(102));
      commitNew(rig, 103);
    }
    rig.input({ kind: "timer", purpose: "periodic-pull" });
    rig.answerPulls(pos(103));
    assert.equal(rig.read(P), C2, "the new file is untouched");
    assert.equal(rig.bindingOf(N1)?.path, P);
    assert.equal(rig.read(A_MD), "restored");
    assert.equal(rig.bindingOf(F1)?.path, A_MD);
    assert.equal(rig.bindingOf(F1)?.needsCurrent, false);
    assert.deepEqual(rig.snapshot().blocked, []);
    assert.deepEqual(rig.snapshot().missing, []);
  });
}

test("restoring the old file with no new file there fetches it as before", () => {
  const rig = heldAtP();
  serveF1(rig, A_MD);
  pull(rig, resolved(102), 102);
  assert.equal(rig.read(A_MD), "restored");
});

test("near miss: a save of the refused file itself stays withheld", () => {
  const rig = refusedAtP();
  saveNew(rig);
  assert.deepEqual(recorded(rig), []);
});

test("near miss: while another refused file's item stands at the path, content there stays withheld", () => {
  const rig = Rig.synced({}, [binding({ fileId: F2, path: B_MD, base: rev("R2") })]).ready();
  rig.vault.userRename(B_MD, P);
  rig.deliverEvents();
  refuse(rig, "move", P);
  rig.answerPulls();
  // F1 replaces F2's local file at P and is refused there too.
  rig.vault.evict(P);
  rig.vault.userRename(A_MD, P);
  rig.deliverEvents();
  refuse(rig, "move", P);
  rig.answerPulls();
  holdDelete(rig, P);
  saveNew(rig);
  assert.ok(rig.snapshot().blocked.some((b) => b.fileId === F2 && b.path === P));
  assert.deepEqual(recorded(rig), []);
});
