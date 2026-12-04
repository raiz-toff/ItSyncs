/**
 * Rule 2a, seed 1110: file X is to be fetched, another file the device holds stands at X's path, and
 * the server holds X at a third path where the user's own new file stands. The fetch moves X's
 * binding there, but X never had a local file at that path: the file found there is the user's own
 * and is never recorded as an edit of X, and X waits for the path.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { neverHeld } from "#src/core.js";
import {
  binding,
  C1,
  C2,
  C3,
  C9,
  fileId,
  hashOf,
  path,
  pushResult,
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

/** X1 held once, now fetched again; F2 holds the bytes at X1's path. The server has X1 at A2. */
function displacedRig(): Rig {
  const rig = new Rig();
  rig.seed([
    binding({
      fileId: X1,
      path: A1,
      base: rev("RX1"),
      baseHash: hashOf(C2),
      heldContentSeq: seq(80),
      needsCurrent: true,
    }),
    binding({ fileId: F2, path: A1, baseHash: hashOf(C1) }),
  ]);
  rig.vault.seedFile(A1, text(C1));
  rig.respondTransfer = serveContents(new Map(), {
    revision: rev("RX2"),
    path: A2,
    content: C3,
  });
  return rig;
}

function assertWaits(rig: Rig): void {
  assert.equal(rig.read(A2), C9, "the user's file is untouched");
  assert.equal(rig.read(A1), C1);
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.target.kind, q.contentHash]),
    [["create", "path", hashOf(C9)]],
    "the user's file is its own create, never an edit of X1",
  );
  const x = rig.bindingOf(X1);
  assert.ok(x !== undefined && neverHeld(x), "X1 holds no content at the new path");
  assert.equal(x.path, A2);
}

test("rule 2a (seed 1110): a user file whose create is queued where the server holds the displaced file", () => {
  const rig = displacedRig();
  rig.vault.seedFile(A2, text(C9));
  rig.boot();
  rig.answerPulls();
  const create = rig.lastOps()[0];
  assert.equal(create?.kind, "create");
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      { operationId: create.operationId, outcome: "retry-later" },
    ]),
  });
  rig.answerPulls();
  assertWaits(rig);
  const planned = rig.emitted.some(
    (e) => e.kind === "device-commit" && (e.transaction.putIntents ?? []).length > 0,
  );
  assert.equal(planned, false, "no write is planned over the user's file");
});

test("rule 2a (seed 1110): a user file saved there just before the write lands", () => {
  const rig = displacedRig();
  const serve = rig.respondTransfer;
  rig.respondTransfer = (request) => {
    if (rig.vault.read(A2) === null) rig.vault.userSave(A2, text(C9));
    return serve(request);
  };
  rig.boot();
  rig.answerPulls();
  assert.ok(
    rig.emitted.some((e) => e.kind === "vault-apply"),
    "the write was planned",
  );
  rig.deliverEvents();
  assertWaits(rig);
});

test("rule 2a near miss: the server's path is free, so the displaced file is written and held there", () => {
  const rig = displacedRig();
  rig.boot();
  rig.answerPulls();
  assert.equal(rig.read(A2), C3);
  const x = rig.bindingOf(X1);
  assert.ok(x !== undefined && !neverHeld(x) && !x.needsCurrent);
  assert.deepEqual(rig.queue(), []);
});
