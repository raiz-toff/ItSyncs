/**
 * Rule 2a, FR-049 (seed 50, mixed, device A). A file the device never held is bound at an old path
 * with its own blocked item there naming the taken path the server holds it at (seed 329). Another
 * file the device holds stands at that old path. A pulled entry of the never-held file then finds
 * a local file that is not its own, so the device binds the file at the server's path, still
 * holding nothing of it. From then on the file waits at the very path the kept file occupies,
 * where the occupier's own item stands for it (owner decision B: a never-held file gets no item).
 * The item at the old path must end with the old binding: left there, it tells the user of a
 * blocked file at a path where none of this file is and another file stands.
 *
 * Near misses: other files' items are left alone, and a file written at a free path keeps none. A
 * file that stays bound at its old path keeps its item: `pull-never-held-target.test.ts`.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { BlockedItem } from "@obsidockd/protocol";
import {
  binding,
  C1,
  C2,
  C3,
  entry,
  fileId,
  hashOf,
  page,
  path,
  pos,
  Rig,
  rev,
  seq,
  serveContents,
  text,
} from "./harness.js";

const F2 = fileId("F2");
const X1 = fileId("X1");
const INBOX = path("inbox.md");
const NOTES_C = path("notes/c.md");
const ELSEWHERE = path("archive/x.md");
const G3 = fileId("G3");
const E4 = fileId("E4");
const NEWER = "newer content";

const itemsOf = (rig: Rig): (readonly [string, string | null])[] =>
  rig
    .snapshot()
    .blocked.filter((b) => b.fileId === X1)
    .map((b) => [b.path, b.targetPath] as const);

/**
 * X1, never held, bound at inbox.md with its item naming notes/c.md, where kept F2 stands. Unless
 * `shared` is false, held file E4 stands at inbox.md too.
 */
function waitingAtOldPath(shared = true): Rig {
  const rig = new Rig();
  const item: BlockedItem = {
    path: INBOX,
    reason: "local-obstacle",
    fileId: X1,
    operationId: null,
    contentHash: null,
    targetPath: NOTES_C,
  };
  rig.seed([
    binding({ fileId: F2, path: NOTES_C }),
    ...(shared ? [binding({ fileId: E4, path: INBOX, baseHash: hashOf(C3) })] : []),
    binding({
      fileId: X1,
      path: INBOX,
      base: rev("RX1"),
      baseHash: hashOf(C2),
      heldContentSeq: seq(0),
      lastAck: null,
      needsCurrent: true,
    }),
  ]);
  rig.store.commit({ putBlocked: [item] });
  rig.vault.seedFile(NOTES_C, text(C1));
  if (shared) rig.vault.seedFile(INBOX, text(C3));
  return rig;
}

/** The server's next entry is an edit of X1 at `at`. */
function editAt(rig: Rig, at: typeof INBOX): void {
  rig.boot();
  if (rig.state.awaiting?.kind !== "pull") rig.input({ kind: "timer", purpose: "periodic-pull" });
  assert.equal(rig.state.awaiting?.kind, "pull");
  const next = entry({ seq: 101, file: X1, path: at, content: NEWER, revision: "RX2" });
  rig.input({ kind: "response", response: page(rig.counter(), [next]) });
  rig.answerPulls(pos(101));
}

test("rule 2a, FR-049, seed 50: an entry that binds a never-held file at its taken server path ends its item at the old path", () => {
  const rig = waitingAtOldPath();
  editAt(rig, NOTES_C);
  assert.equal(rig.bindingOf(X1)?.path, NOTES_C, "the file is bound where the server holds it");
  assert.equal(rig.bindingOf(X1)?.heldContentSeq, seq(0), "and still holds nothing");
  assert.equal(rig.read(NOTES_C), C1, "the kept file is untouched (FR-050)");
  assert.equal(rig.read(INBOX), C3, "and so is the file at the old path");
  assert.deepEqual(itemsOf(rig), [], "no item is left at inbox.md, where none of the file is");
});

test("rule 2a, FR-049, seed 50: the same when the entry's own write finds the server path taken", () => {
  const rig = waitingAtOldPath(false);
  rig.respondTransfer = serveContents(new Map([["RX2", NEWER]]));
  editAt(rig, NOTES_C);
  assert.equal(rig.bindingOf(X1)?.path, NOTES_C, "the file is bound where the server holds it");
  assert.equal(rig.bindingOf(X1)?.heldContentSeq, seq(0), "and still holds nothing");
  assert.equal(rig.read(NOTES_C), C1, "the kept file is untouched (FR-050)");
  assert.deepEqual(itemsOf(rig), [], "no item is left at inbox.md, where none of the file is");
});

test("rule 2a, FR-049: near miss, other files' items are left alone", () => {
  const rig = waitingAtOldPath();
  const refused: BlockedItem = {
    path: NOTES_C,
    reason: "path-collision",
    fileId: F2,
    operationId: null,
    contentHash: null,
    targetPath: null,
  };
  const waiting: BlockedItem = {
    path: ELSEWHERE,
    reason: "local-obstacle",
    fileId: G3,
    operationId: null,
    contentHash: null,
    targetPath: NOTES_C,
  };
  rig.store.commit({
    putBindings: [binding({ fileId: G3, path: ELSEWHERE, needsCurrent: true })],
    putBlocked: [refused, waiting],
  });
  rig.vault.seedFile(ELSEWHERE, text(C1));
  editAt(rig, NOTES_C);
  const others = rig
    .snapshot()
    .blocked.filter((b) => b.fileId !== X1)
    .map((b) => [b.fileId, b.path, b.targetPath]);
  assert.equal(rig.bindingOf(X1)?.path, NOTES_C);
  assert.deepEqual(others, [
    [F2, NOTES_C, null],
    [G3, ELSEWHERE, NOTES_C],
  ]);
});

test("rule 2a, FR-049: near miss, an entry at a free path writes the file there and leaves no item", () => {
  const rig = waitingAtOldPath(false);
  rig.respondTransfer = serveContents(new Map([["RX2", NEWER]]));
  editAt(rig, ELSEWHERE);
  assert.equal(rig.read(ELSEWHERE), NEWER, "the file is written where the server holds it");
  assert.equal(rig.bindingOf(X1)?.path, ELSEWHERE);
  assert.equal(rig.read(NOTES_C), C1, "the kept file is untouched (FR-050)");
  assert.deepEqual(itemsOf(rig), []);
});
