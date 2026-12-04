/**
 * A never-held file bound at a path whose holder is gone from the vault and was refused there (seeds
 * 2524 and 2803; owner decision B, FR-044, FR-119). The server holds another file at the path, or
 * none, and nothing local stands there, so the file is fetched. Before the fix two live files stayed
 * off the device for good.
 *
 * Near misses: the refused file stands at the path, and a file found there at the fetch is kept. A file
 * that only went missing still holds its path (`pull-never-held.test.ts`).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { BlockedItem } from "@obsidockd/protocol";
import {
  binding,
  C1,
  C2,
  C3,
  fileId,
  path,
  Rig,
  rev,
  seq,
  serveContents,
  text,
} from "./harness.js";

const R = fileId("R");
const X = fileId("X");
const INBOX = path("inbox.md");
const MOVED = path("notes/moved.md");

const refusal: BlockedItem = {
  path: INBOX,
  reason: "path-collision",
  fileId: R,
  operationId: "OP" as never,
  contentHash: null,
  targetPath: null,
};

/** R is refused at inbox.md, where never-held X is bound too; the server has X at `serverPath`. */
function booted(options: {
  missing: boolean;
  local: string | null;
  serverPath?: typeof INBOX;
}): Rig {
  const { missing, local, serverPath = INBOX } = options;
  const rig = new Rig();
  rig.seed([
    binding({ fileId: R, path: INBOX }),
    binding({
      fileId: X,
      path: INBOX,
      heldContentSeq: seq(0),
      lastAck: null,
      needsCurrent: true,
      appliedSeq: seq(90),
    }),
  ]);
  rig.store.commit({
    putBlocked: [refusal],
    ...(missing ? { putMissing: [{ fileId: R, path: INBOX, holdId: null }] } : {}),
  });
  if (local !== null) rig.vault.seedFile(INBOX, text(local));
  rig.respondTransfer = serveContents(new Map(), {
    revision: rev("RX2"),
    path: serverPath,
    content: C2,
  });
  rig.boot();
  rig.answerPulls();
  rig.run();
  return rig;
}

test("seed 2524: a never-held file is fetched where a refused file that is gone was bound", () => {
  const rig = booted({ missing: true, local: null });
  assert.equal(rig.read(INBOX), C2);
  assert.equal(rig.bindingOf(X)?.needsCurrent, false);
});

test("seed 2524: and at the path the server holds it at", () => {
  const rig = booted({ missing: true, local: null, serverPath: MOVED });
  assert.equal(rig.read(MOVED), C2);
  assert.equal(rig.bindingOf(X)?.path, MOVED);
  assert.equal(rig.read(INBOX), null);
});

test("near miss: the refused file stands at the path, so the never-held file waits", () => {
  const rig = booted({ missing: false, local: C1 });
  assert.equal(rig.read(INBOX), C1);
  assert.equal(rig.bindingOf(X)?.needsCurrent, true);
});

test("near miss: a file found at the path by the fetch is kept", () => {
  const rig = booted({ missing: true, local: C3 });
  assert.equal(rig.read(INBOX), C3);
  assert.equal(rig.bindingOf(X)?.needsCurrent, true);
});

test("near miss (seed 152): the missing item is of another path, so the refused file still holds this one", () => {
  const rig = new Rig();
  rig.seed([
    binding({ fileId: R, path: INBOX }),
    binding({
      fileId: X,
      path: INBOX,
      heldContentSeq: seq(0),
      lastAck: null,
      needsCurrent: true,
      appliedSeq: seq(90),
    }),
  ]);
  rig.store.commit({
    putBlocked: [refusal],
    putMissing: [{ fileId: R, path: MOVED, holdId: null }],
  });
  rig.vault.seedFile(INBOX, text(C1));
  rig.respondTransfer = serveContents(new Map(), {
    revision: rev("RX2"),
    path: INBOX,
    content: C2,
  });
  rig.boot();
  rig.answerPulls();
  rig.run();
  assert.equal(rig.read(INBOX), C1);
  assert.equal(rig.bindingOf(X)?.needsCurrent, true);
});
