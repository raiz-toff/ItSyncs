/**
 * Rule 2a (owner decision B) with FR-125, seeds 1242 and 2740: a file the device never held is bound
 * at its old path, and an entry gives it a path where the user's own file stands. The local file
 * compared is the one at the entry's path, so no write is planned there: a write recorded as started
 * before a crash would make the restart take the user's file for that write's torn bytes, send it as
 * a conflict copy of the server's file and replace it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { neverHeld } from "#src/core.js";
import {
  binding,
  C1,
  C2,
  C9,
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

const X1 = fileId("X1");
const OLD = path("notes/b.md");
const NEW = path("notes/c.md");

/** X1, never held, is bound at notes/b.md, and a delivered move names notes/c.md. */
function rigWith(files: ReadonlyMap<typeof OLD, string>): Rig {
  const rig = new Rig();
  rig.seed([
    binding({
      fileId: X1,
      path: OLD,
      base: rev("RX1"),
      baseHash: hashOf(C2),
      heldContentSeq: seq(0),
      lastAck: null,
      needsCurrent: true,
    }),
  ]);
  for (const [at, content] of files) rig.vault.seedFile(at, text(content));
  rig.respondTransfer = serveContents(new Map([["MX1", C2]]), {
    revision: rev("MX1"),
    path: NEW,
    content: C2,
  });
  return rig;
}

/** Boots up to the first pull, which is answered with the move. */
function deliverMove(rig: Rig): void {
  rig.boot((effect) => effect.kind === "transfer");
  const moved = entry({
    seq: 110,
    file: X1,
    revision: "MX1",
    content: C2,
    path: NEW,
    kind: "move",
    changes: ["path"],
  });
  rig.input({ kind: "response", response: page(rig.counter(), [moved], { end: pos(110) }) });
}

test("rule 2a, FR-125: no write is ever planned where the user's own file stands (seeds 1242, 2740)", () => {
  const rig = rigWith(new Map([[NEW, C9]]));
  deliverMove(rig);
  const planned = rig.emitted.some(
    (e) => e.kind === "device-commit" && (e.transaction.putIntents ?? []).length > 0,
  );
  assert.equal(planned, false, "nothing a crash could leave half done");
  assert.equal(rig.read(NEW), C9, "the user's file is untouched");
  const x = rig.bindingOf(X1);
  assert.ok(x !== undefined && neverHeld(x));
  assert.equal(x.path, NEW, "the file waits at the path the server holds it at");
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.contentHash]),
    [["create", hashOf(C9)]],
    "the user's file is its own create",
  );
});

test("rule 2a: bytes at the old path equal to the entry's content bind nothing at the entry's path", () => {
  const rig = rigWith(new Map([[OLD, C2]]));
  deliverMove(rig);
  assert.equal(rig.read(OLD), C2, "the file at the old path is another file");
  assert.equal(rig.read(NEW), C2, "the content was written at the entry's path");
  const x = rig.bindingOf(X1);
  assert.ok(x !== undefined && !neverHeld(x));
  assert.equal(x.path, NEW);
});

test("rule 2a near miss: the entry's path is free, so the file is written there", () => {
  const rig = rigWith(new Map([[path("todo.md"), C1]]));
  deliverMove(rig);
  assert.equal(rig.read(NEW), C2);
  assert.equal(rig.bindingOf(X1)?.needsCurrent, false);
});

test("rule 2a near miss: the entry's path holds exactly the entry's content, so it is bound there", () => {
  const rig = rigWith(new Map([[NEW, C2]]));
  deliverMove(rig);
  assert.equal(rig.bindingOf(X1)?.path, NEW);
  assert.equal(rig.bindingOf(X1)?.needsCurrent, false);
});
