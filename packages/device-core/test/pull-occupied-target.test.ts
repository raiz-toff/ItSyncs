/**
 * Rule 2a when the local file stays put (FR-049 exception 2, machine-interface 5.5 rule 2a, owner
 * decision of 2026-11-22).
 *
 * The device keeps G1 at notes/b.md: the user moved it there and the server refused that move
 * (`path-collision`, FR-044). The server then gives F1, which the device holds at notes/a.md, the
 * path notes/b.md. F1 cannot go there without overwriting G1 (FR-050), so F1 stays at notes/a.md and
 * gets a blocked item of its own there naming notes/b.md. Once G1 leaves notes/b.md, F1's item
 * clears and F1 takes the server's path and content.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { BlockedItem, OperationResult, VaultPath } from "@obsidockd/protocol";
import {
  A_MD,
  B_MD,
  binding,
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

const G1 = fileId("G1");
const KEPT = "the user's other file";
const G_MOVED = path("notes/g.md");

/** F1's own item: at its current local path, naming the occupied target. */
const F1_ITEM: BlockedItem = {
  path: A_MD,
  reason: "local-obstacle",
  fileId: F1,
  operationId: null,
  contentHash: null,
  targetPath: B_MD,
};

/** A synced device keeping G1 at notes/b.md, whose move there the server refused. */
function keepingG(fields: Partial<Parameters<typeof binding>[0]> = {}): Rig {
  const rig = Rig.synced();
  rig.vault.seedFile(B_MD, text(KEPT));
  rig.store.commit({
    putBindings: [
      binding({ fileId: F1, path: A_MD, ...fields }),
      binding({ fileId: G1, path: B_MD, baseHash: hashOf(KEPT) }),
    ],
    putBlocked: [
      {
        path: B_MD,
        reason: "path-collision",
        fileId: G1,
        operationId: null,
        contentHash: null,
        targetPath: null,
      },
    ],
  });
  return rig;
}

const downloads = (rig: Rig): number => rig.transfers.filter((t) => t.kind === "download").length;
const itemsOf = (rig: Rig, file = F1): BlockedItem[] =>
  rig.snapshot().blocked.filter((b) => b.fileId === file);
const blockedNotices = (rig: Rig): number => rig.notices.filter((n) => n === "blocked-item").length;

/** More syncs while G1 stays: further pulls and retry timers. */
function syncAgain(rig: Rig, times = 3): void {
  for (let i = 0; i < times; i++) {
    rig.input({ kind: "timer", purpose: "retry" });
    rig.input({ kind: "timer", purpose: "periodic-pull" });
    rig.answerPulls();
  }
}

/** The user moves G1 out of the way, and the server commits that move. */
function userMovesGAway(rig: Rig, seen = pos(102)): void {
  rig.vault.userRename(B_MD, G_MOVED);
  rig.deliverEvents();
  const move = rig.queue().find((q) => q.kind === "move");
  assert.ok(move !== undefined && move.status === "sent", "G1's move is sent");
  const result: OperationResult = {
    operationId: move.operationId,
    outcome: "committed",
    revision: rev("RG"),
    position: seen,
    file: G1,
    currentPath: G_MOVED,
  };
  rig.input({ kind: "response", response: pushResult(rig.counter(), [result], seen) });
  rig.answerPulls(seen);
}

function assertGKept(rig: Rig, at: VaultPath = B_MD): void {
  assert.equal(rig.read(at), KEPT, "G1's file is never overwritten (FR-050)");
}

test("rule 2a, FR-049: a fetched revision whose path a kept file holds records one item for the file, at its own path", () => {
  const rig = keepingG({ needsCurrent: true });
  rig.respondTransfer = serveContents(new Map(), { revision: rev("R7"), path: B_MD, content: C3 });
  rig.ready();
  assert.deepEqual(itemsOf(rig), [F1_ITEM]);
  assert.equal(itemsOf(rig, G1).length, 1, "G1's own item stays at notes/b.md");
  assert.equal(blockedNotices(rig), 1, "the user is told once");
  assert.equal(downloads(rig), 1);
  assert.equal(rig.read(A_MD), C1, "F1 stays at its old path with its old content");
  assert.equal(rig.bindingOf(F1)?.needsCurrent, true);
  assertGKept(rig);
  syncAgain(rig);
  assert.equal(downloads(rig), 1, "nothing is downloaded again while notes/b.md stays taken");
  assert.deepEqual(itemsOf(rig), [F1_ITEM], "the item is recorded once");
  assert.equal(blockedNotices(rig), 1, "and reported once");
  assertGKept(rig);
});

test("rule 2a, FR-049: once the kept file moves away, the item clears and the file takes the server's path and content", () => {
  const rig = keepingG({ needsCurrent: true });
  rig.respondTransfer = serveContents(new Map(), { revision: rev("R7"), path: B_MD, content: C3 });
  rig.ready();
  syncAgain(rig, 1);
  userMovesGAway(rig);
  assert.equal(downloads(rig), 2, "one download while blocked, one once the path is free");
  assert.equal(rig.read(B_MD), C3, "F1 is at the server's path with the server's content");
  assert.equal(rig.read(A_MD), null);
  assertGKept(rig, G_MOVED);
  const f = rig.bindingOf(F1);
  assert.equal(f?.path, B_MD);
  assert.deepEqual(f?.base, rev("R7"));
  assert.equal(f?.needsCurrent, false);
  assert.deepEqual(itemsOf(rig), [], "F1's item is cleared");
});

test("rule 2a, FR-049: a pulled move onto a kept file records the item, downloads nothing, and the file follows once the path is free", () => {
  const rig = keepingG();
  rig.respondTransfer = serveContents(new Map([["R101", C1]]), {
    revision: rev("R101"),
    path: B_MD,
    content: C1,
  });
  rig.boot();
  const move = entry({ seq: 101, path: B_MD, kind: "move", changes: ["path"] });
  rig.input({ kind: "response", response: page(rig.counter(), [move]) });
  assert.deepEqual(itemsOf(rig), [F1_ITEM]);
  assert.equal(blockedNotices(rig), 1);
  assert.equal(downloads(rig), 0, "a move with no content change downloads nothing");
  assert.equal(rig.read(A_MD), C1);
  assert.equal(rig.snapshot().state.cursor?.seq, 101n, "the cursor passes the entry");
  assertGKept(rig);
  syncAgain(rig);
  assert.equal(downloads(rig), 0, "the file is not fetched while notes/b.md stays taken");
  assert.deepEqual(itemsOf(rig), [F1_ITEM]);
  assert.equal(blockedNotices(rig), 1);
  userMovesGAway(rig);
  assert.equal(downloads(rig), 1, "fetched once the path is free");
  assert.equal(rig.read(B_MD), C1);
  assert.equal(rig.read(A_MD), null);
  assert.equal(rig.bindingOf(F1)?.path, B_MD);
  assert.equal(rig.bindingOf(F1)?.needsCurrent, false);
  assert.deepEqual(itemsOf(rig), []);
  assertGKept(rig, G_MOVED);
});

test("rule 2a, FR-050: an edit of the waiting file is recorded and sent, and stays at its path", () => {
  const rig = keepingG();
  rig.boot();
  const move = entry({ seq: 101, path: B_MD, kind: "move", changes: ["path"] });
  rig.input({ kind: "response", response: page(rig.counter(), [move]) });
  assert.deepEqual(itemsOf(rig), [F1_ITEM]);
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  const edit = rig.queue().find((q) => q.kind === "edit");
  assert.ok(edit !== undefined, "the item never stops the edit from being recorded");
  assert.equal(edit.contentHash, hashOf(C2));
  assert.deepEqual(edit.target, { kind: "file", file: F1 });
  assert.equal(edit.status, "sent");
  // The server commits the edit at F1's current path, notes/b.md, which G1 still holds (FR-041).
  const result: OperationResult = {
    operationId: edit.operationId,
    outcome: "committed",
    revision: rev("R102"),
    contentHash: hashOf(C2),
    position: pos(102),
    file: F1,
    currentPath: B_MD,
  };
  rig.input({ kind: "response", response: pushResult(rig.counter(), [result], pos(102)) });
  rig.answerPulls(pos(102));
  assert.deepEqual(rig.queue(), [], "the edit is acknowledged");
  assert.equal(rig.read(A_MD), C2, "the edit is kept at the file's path");
  assertGKept(rig);
  assert.deepEqual(itemsOf(rig), [F1_ITEM], "F1 still waits for notes/b.md");
  assert.equal(rig.bindingOf(F1)?.baseHash, hashOf(C2));
});

test("rule 2a, M5: a file the device has never held gets no item of its own", () => {
  const rig = Rig.synced();
  rig.vault.seedFile(B_MD, text(KEPT));
  rig.store.commit({
    putBindings: [binding({ fileId: G1, path: B_MD, baseHash: hashOf(KEPT) })],
  });
  rig.boot();
  const created = entry({ seq: 101, file: fileId("H1"), path: B_MD, content: C3, kind: "create" });
  rig.input({ kind: "response", response: page(rig.counter(), [created]) });
  assertGKept(rig);
  assert.deepEqual(
    rig.snapshot().blocked.filter((b) => b.targetPath !== null),
    [],
    "no local path holds it, so the occupying file's own item stands for it",
  );
});

// Seed 821 at 19 actions (mixed, device B): the server moved F1 onto the kept file's path, then
// restored F1 to the path the device holds it at. F1 no longer waits for notes/b.md, so its rule 2a
// item, which names that path, ends with the entry that brings it back (FR-049).
test("rule 2a, FR-049: a pulled entry that puts the waiting file back at its own path ends its item", () => {
  const rig = keepingG();
  rig.boot();
  const away = entry({ seq: 101, path: B_MD, kind: "move", changes: ["path"] });
  rig.input({ kind: "response", response: page(rig.counter(), [away]) });
  assert.deepEqual(itemsOf(rig), [F1_ITEM]);
  const back = entry({ seq: 102, path: A_MD, kind: "restore", changes: ["path"] });
  rig.answerPulls(pos(101));
  rig.input({ kind: "timer", purpose: "periodic-pull" });
  assert.equal(rig.state.awaiting?.kind, "pull");
  rig.input({ kind: "response", response: page(rig.counter(), [back], { start: pos(101) }) });
  rig.answerPulls(pos(102));
  assert.deepEqual(itemsOf(rig), [], "F1 waits for nothing");
  assert.equal(rig.bindingOf(F1)?.path, A_MD);
  assert.equal(rig.read(A_MD), C1);
  assertGKept(rig);
  assert.equal(itemsOf(rig, G1).length, 1, "G1's own item stays");
});

// Seed 173 (mixed, device C): as above, but the waiting file has an edit the server has not
// acknowledged when the entry brings it back to its own path (rule 3 keeps the local content). The
// item must end there too: left standing, it holds the file's fetch back for as long as the other
// path stays taken, though the server no longer wants the file there.
test("rule 2a, FR-049: the entry that puts the waiting file back ends its item while an edit of it is unacknowledged", () => {
  const rig = keepingG();
  rig.boot();
  const away = entry({ seq: 101, path: B_MD, kind: "move", changes: ["path"] });
  rig.input({ kind: "response", response: page(rig.counter(), [away]) });
  assert.deepEqual(itemsOf(rig), [F1_ITEM]);
  rig.answerPulls(pos(101));
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  const edit = rig.queue().find((q) => q.kind === "edit");
  assert.ok(edit !== undefined && edit.status === "sent", "the edit is sent and unanswered");
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      { operationId: edit.operationId, outcome: "retry-later", reason: "busy" },
    ]),
  });
  const back = entry({ seq: 102, path: A_MD, kind: "restore", changes: ["path"] });
  if (rig.state.awaiting?.kind !== "pull") rig.input({ kind: "timer", purpose: "periodic-pull" });
  assert.equal(rig.state.awaiting?.kind, "pull");
  rig.input({ kind: "response", response: page(rig.counter(), [back], { start: pos(101) }) });
  rig.answerPulls(pos(102));
  assert.deepEqual(itemsOf(rig), [], "F1 waits for nothing");
  assert.equal(rig.bindingOf(F1)?.path, A_MD);
  assert.equal(rig.read(A_MD), C2, "the unacknowledged edit is kept");
  assert.ok(
    rig.queue().some((q) => q.kind === "edit" && q.contentHash === hashOf(C2)),
    "and still queued",
  );
  assertGKept(rig);
  assert.equal(itemsOf(rig, G1).length, 1, "G1's own item stays");
});
