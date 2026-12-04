/**
 * Seed 168 (high-sequence, 167 actions, device C): the user deleted H's local file at a path (the
 * delete is queued), then moved another file U onto the path and deleted it, so U's newest queued
 * operation is a delete. The server answered H's delete `delete-stale`. U's local file is gone and
 * holds nothing at the path, so H's binding holds no local file either (`neverHeld`) until it is
 * downloaded, and a file the user saves at the path afterwards is a new file, a create, never an
 * edit of H (decisions Z and AA, INV-7 G3). When U's newest queued operation is a live move, U
 * still holds the path and H keeps what it holds (SP-367).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { neverHeld } from "#src/core.js";
import {
  A_MD,
  B_MD,
  binding,
  C1,
  C3,
  F1,
  fileId,
  hashOf,
  pushResult,
  Rig,
  rev,
  serveContents,
  text,
} from "./harness.js";

const C5 = "content five";
const U1 = fileId("U1");

/** H (F1) deleted at notes/a.md, U1 moved there; U1 is deleted again when `deleteU`. */
function answeredStale(deleteU: boolean): Rig {
  const rig = new Rig();
  rig.seed([
    binding({ fileId: F1, path: A_MD }),
    binding({ fileId: U1, path: B_MD, base: rev("R7"), baseHash: hashOf(C3) }),
  ]);
  rig.vault.seedFile(A_MD, text(C1));
  rig.vault.seedFile(B_MD, text(C3));
  rig.ready();
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  const del = rig.lastOps().find((o) => o.kind === "delete");
  assert.ok(del !== undefined);
  rig.vault.userRename(B_MD, A_MD);
  rig.deliverEvents();
  if (deleteU) {
    rig.vault.userDelete(A_MD);
    rig.deliverEvents();
  }
  rig.respondTransfer = serveContents(new Map([["R1", C1]]), {
    revision: rev("R3"),
    path: A_MD,
    content: C1,
  });
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      { operationId: del.operationId, outcome: "delete-stale", revision: rev("R3"), file: F1 },
    ]),
  });
  return rig;
}

test("seed 168: H holds no local file after delete-stale when the other binding at its path has a delete queued", () => {
  const rig = answeredStale(true);
  const h = rig.bindingOf(F1);
  assert.ok(h !== undefined && neverHeld(h), "H holds no local file");
});

test("seed 168: a save at the path after a crash is a new file, never an edit of H", () => {
  const rig = answeredStale(true);
  rig.crash();
  rig.vault.userSave(A_MD, text(C5));
  rig.boot();
  rig.answerPulls();
  rig.deliverEvents();
  const recorded = rig.queue().filter((q) => q.contentHash === hashOf(C5));
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]?.kind, "create", "the new file is no edit of H");
});

test("seed 168 near miss: when the other binding's newest queued operation is a live move, H keeps what it holds (SP-367)", () => {
  const rig = answeredStale(false);
  const h = rig.bindingOf(F1);
  assert.ok(h?.needsCurrent && !neverHeld(h));
});
