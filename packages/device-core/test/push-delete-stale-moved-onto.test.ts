/**
 * Decision Z, seed 2088 (high-sequence, device A): the user deleted F's local file and moved
 * another synced file G onto its path. The delete came back `delete-stale`. G's local file stands
 * there by the user's own queued move, so F holds none (`neverHeld`): after the user deletes G too,
 * a file saved at the path is a new file, never an edit of F. A file that holds the path with no
 * such move keeps F's content (SP-367).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { neverHeld } from "#src/core.js";
import {
  A_MD,
  B_MD,
  binding,
  C1,
  C2,
  C3,
  C9,
  F1,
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

const G1 = fileId("G1");

function answered(moves: boolean, currentPath: ReturnType<typeof path>): Rig {
  const rig = new Rig();
  rig.seed([
    binding({ fileId: F1, path: A_MD }),
    binding({
      fileId: G1,
      path: moves ? B_MD : A_MD,
      base: rev("R7"),
      baseHash: hashOf(C2),
      heldContentSeq: seq(90),
    }),
  ]);
  rig.vault.seedFile(A_MD, text(C1));
  if (moves) rig.vault.seedFile(B_MD, text(C2));
  rig.ready();
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  const del = rig.lastOps().find((o) => o.kind === "delete");
  assert.ok(del !== undefined);
  if (moves) {
    rig.vault.userRename(B_MD, A_MD);
    rig.deliverEvents();
  }
  rig.respondTransfer = serveContents(new Map([["R1", C1]]), {
    revision: rev("R3"),
    path: currentPath,
    content: C3,
  });
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      {
        operationId: del.operationId,
        outcome: "delete-stale",
        revision: rev("R3"),
        file: F1,
        currentPath,
      },
    ]),
  });
  return rig;
}

test("decision Z (seed 2088): the user's queued move put another file at the path, so the stale file holds no content", () => {
  const rig = answered(true, A_MD);
  const f = rig.bindingOf(F1);
  assert.ok(f !== undefined && neverHeld(f), "the device holds no local file of F");
  assert.equal(rig.read(A_MD), C2, "the moved file is untouched");
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  rig.vault.userSave(A_MD, text(C9));
  rig.deliverEvents();
  const edits = rig.queue().filter((q) => q.target.kind === "file" && q.target.file === F1);
  assert.deepEqual(edits, [], "the new file is no edit of F");
});

test("decision Z (seed 2088): the answer names another path, so the stale file is fetched there", () => {
  const moved = path("notes/moved.md");
  const rig = answered(true, moved);
  rig.answerPulls();
  assert.equal(rig.bindingOf(F1)?.path, moved);
  assert.equal(rig.read(A_MD), C2, "the moved file is untouched");
});

test("decision Z near miss: a file that holds the path with no move of the user's leaves the stale file its content (SP-367)", () => {
  const rig = answered(false, A_MD);
  const f = rig.bindingOf(F1);
  assert.ok(f?.needsCurrent && !neverHeld(f));
});
