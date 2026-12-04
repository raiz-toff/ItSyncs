/**
 * Rule 2a (owner decision B) for a never-held file whose server path another file the device
 * keeps occupies (seed 329, mixed-version, device C). The file is bound at its old path with no
 * local file. The fetch writes its bytes at the server path, the write finds that path taken
 * (`expectation-failed`), and the file must then report why it is not there: a blocked item at
 * its path naming the occupied path, as a file the device once held gets (FR-049). The occupier's
 * own item does not stand for it, because that item is at the occupied path, not the file's.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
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

const F2 = fileId("F2");
const X1 = fileId("X1");
const INBOX = path("inbox.md");
const NOTES_C = path("notes/c.md");

/** X1, never held, bound at inbox.md; the server holds it at notes/c.md. */
function neverHeldRig(occupier: boolean, bound: boolean): Rig {
  const rig = new Rig();
  rig.seed([
    ...(occupier && bound ? [binding({ fileId: F2, path: NOTES_C })] : []),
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
  if (occupier) rig.vault.seedFile(NOTES_C, text(C1));
  rig.respondTransfer = serveContents(new Map(), {
    revision: rev("RX2"),
    path: NOTES_C,
    content: C2,
  });
  return rig;
}

function itemsOf(rig: Rig): (readonly [string, string | null])[] {
  return rig
    .snapshot()
    .blocked.filter((b) => b.fileId === X1)
    .map((b) => [b.reason, b.targetPath] as const);
}

test("FR-049, rule 2a, seed 329: a never-held file whose write finds its server path taken by a kept file gets an item naming that path", () => {
  const rig = neverHeldRig(true, true);
  rig.boot();
  rig.answerPulls();
  assert.equal(rig.read(NOTES_C), C1, "the kept file is untouched");
  assert.equal(rig.bindingOf(X1)?.path, INBOX, "the file stays at its path");
  assert.equal(rig.bindingOf(X1)?.needsCurrent, true, "and is fetched when the path is free");
  assert.deepEqual(itemsOf(rig), [["local-obstacle", NOTES_C]]);
});

test("FR-049, rule 2a, seed 329: the file is downloaded once while the path stays taken", () => {
  const rig = neverHeldRig(true, true);
  rig.boot();
  rig.answerPulls();
  rig.answerPulls();
  const downloads = rig.transfers.filter((t) => t.kind === "download").length;
  assert.equal(downloads, 1, "not again while the kept file stands there");
  assert.deepEqual(itemsOf(rig), [["local-obstacle", NOTES_C]]);
});

test("FR-049, rule 2a: near miss, the server path is free, so the file is written there with no item", () => {
  const rig = neverHeldRig(false, false);
  rig.boot();
  rig.answerPulls();
  assert.equal(rig.read(NOTES_C), C2);
  assert.deepEqual(itemsOf(rig), []);
});

test("FR-050, rule 2a: near miss, bytes at the server path that no bound file owns are recorded as a new file and the file gets no item of this kind", () => {
  const rig = neverHeldRig(true, false);
  rig.boot();
  rig.answerPulls();
  assert.equal(rig.read(NOTES_C), C1, "the user's bytes are kept");
  assert.deepEqual(itemsOf(rig), []);
});
