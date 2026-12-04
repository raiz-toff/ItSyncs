/**
 * Decisions AR and BC (seed 3149): the user's move of F1 to notes/b.md was refused, the user then
 * deleted F1, and the delete was held. Another file G1, whose own move there was refused too, stands
 * at notes/b.md. The owner restores F1. The device holds nothing of F1 and is bound where its refused
 * move put it; the server holds F1 elsewhere. F1 is fetched there and does not wait for G1.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { type BlockedItem, type HoldId, operationIdFromBytes } from "@obsidockd/protocol";
import {
  A_MD,
  B_MD,
  binding,
  C1,
  C2,
  F1,
  fileId,
  hashOf,
  page,
  pos,
  Rig,
  rev,
  seq,
  serveContents,
  text,
} from "./harness.js";

const G1 = fileId("G1");
const H1 = "H1" as HoldId;

const refused = (file: typeof F1, n: number): BlockedItem => ({
  path: B_MD,
  reason: "path-collision",
  fileId: file,
  operationId: operationIdFromBytes(new Uint8Array(16).fill(n)),
  contentHash: null,
  targetPath: null,
});

function restored(f1Refused: boolean): Rig {
  const rig = new Rig();
  rig.vault.seedFile(B_MD, text(C2));
  rig.seed([
    binding({ fileId: F1, path: B_MD }),
    binding({ fileId: G1, path: B_MD, baseHash: hashOf(C2) }),
  ]);
  rig.store.commit({
    putBlocked: f1Refused ? [refused(F1, 1), refused(G1, 2)] : [refused(G1, 2)],
    putMissing: [{ fileId: F1, path: B_MD, holdId: H1 }],
  });
  rig.respondTransfer = serveContents(new Map(), { revision: rev("R1"), path: A_MD, content: C1 });
  rig.boot();
  rig.input({
    kind: "response",
    response: page(
      rig.counter(),
      [
        {
          kind: "hold-resolved",
          seq: seq(101),
          file: F1,
          revisions: [],
          members: [],
          holdId: H1,
          autoMerged: false,
          envelope: null,
        },
      ],
      { end: pos(101) },
    ),
  });
  rig.answerPulls(pos(101));
  return rig;
}

test("seed 3149: a restored file whose move there was refused is fetched where the server holds it", () => {
  const rig = restored(true);
  assert.equal(rig.read(A_MD), C1);
  assert.equal(rig.bindingOf(F1)?.path, A_MD);
  assert.equal(rig.bindingOf(F1)?.needsCurrent, false);
  assert.equal(rig.bindingOf(F1)?.localPathOnly, undefined, "the marker ends with the write");
  assert.equal(rig.read(B_MD), C2, "the other file keeps its path and bytes");
  assert.equal(rig.snapshot().blocked.filter((b) => b.fileId === G1).length, 1);
});

test("seed 3149 near miss: a restored file at a path the server gave it waits for the file standing there", () => {
  const rig = restored(false);
  assert.equal(rig.bindingOf(F1)?.path, B_MD);
  assert.equal(rig.bindingOf(F1)?.localPathOnly, undefined);
  assert.equal(rig.read(B_MD), C2);
});
