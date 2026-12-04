/**
 * Owner decision Q (2026-11-23, seed 338): file X needs the server's current revision, and
 * another file the device holds stands at X's path, which is also where the server holds X. The
 * fetch finds the other file's bytes there, so X has no local file. From that commit X is marked
 * as holding no content (`neverHeld`): it waits for the path and is not downloaded again on every
 * sync, and the other file's bytes are never taken for it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { neverHeld } from "#src/core.js";
import {
  binding,
  C1,
  C2,
  fileId,
  hashOf,
  path,
  Rig,
  rev,
  seq,
  serveContents,
  text,
} from "./harness.js";

const X1 = fileId("X1");
const F2 = fileId("F2");
const A1 = path("a/1.md");
const A2 = path("a/2.md");

/** X1 needs its current revision; F2 holds the bytes at X1's path. */
function displaced(serverPath: typeof A1): Rig {
  const rig = new Rig();
  rig.seed([
    binding({
      fileId: X1,
      path: A1,
      base: rev("RX1"),
      baseHash: hashOf(C2),
      lastAck: { revisionId: "RX1" as never, seq: seq(90) },
      needsCurrent: true,
    }),
    binding({ fileId: F2, path: A1, baseHash: hashOf(C1) }),
  ]);
  rig.vault.seedFile(A1, text(C1));
  rig.respondTransfer = serveContents(new Map(), {
    revision: rev("RX2"),
    path: serverPath,
    content: C2,
  });
  rig.boot();
  rig.answerPulls();
  return rig;
}

function downloadsOfCurrent(rig: Rig): number {
  return rig.transfers.filter((t) => t.kind === "download" && "current" in t.source).length;
}

test("decision Q: a file whose own server path another held file occupies is marked not held and waits", () => {
  const rig = displaced(A1);
  const x = rig.bindingOf(X1);
  assert.ok(x !== undefined && neverHeld(x), "X1 holds no content locally");
  assert.equal(x.path, A1);
  assert.deepEqual(x.base, rev("RX1"), "its base is not rewritten");
  assert.equal(rig.read(A1), C1, "the other file's bytes are untouched");
  assert.deepEqual(rig.queue(), [], "nothing is recorded as an edit of X1");
  assert.deepEqual(
    rig
      .snapshot()
      .blocked.filter((b) => b.fileId === X1)
      .map((b) => [b.reason, b.targetPath]),
    [["local-obstacle", A1]],
    "its rule 2a item reports the occupied path",
  );
  const before = downloadsOfCurrent(rig);
  assert.equal(before, 1);
  rig.crash();
  rig.boot();
  rig.answerPulls();
  assert.equal(
    downloadsOfCurrent(rig),
    before,
    "it is not downloaded again while the path is taken",
  );
  assert.deepEqual(rig.queue(), []);
  assert.deepEqual(rig.snapshot().missing, []);
});

test("decision Q near miss: the server holds the file elsewhere, so it is fetched there and held", () => {
  const rig = displaced(A2);
  const x = rig.bindingOf(X1);
  assert.equal(x?.path, A2);
  assert.ok(x !== undefined && !neverHeld(x) && !x.needsCurrent);
  assert.equal(rig.read(A2), C2);
  assert.equal(rig.read(A1), C1);
});
