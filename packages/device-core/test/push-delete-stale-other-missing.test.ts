/**
 * Seed 98 (high-sequence, 199 actions, device A): the user deleted F's local file and the delete
 * came back `delete-stale`, while another file Q is bound at the same path with a missing item and
 * no local file. Q holds nothing there, so F's binding holds no local file either (`neverHeld`)
 * until its content is downloaded, and a file the user saves at the path right after the answer
 * is a new file, a create, never an edit of F (decisions Z and AA, INV-7 G3). When the other
 * binding's local file is present, the binding keeps what it holds (SP-367).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { neverHeld } from "#src/core.js";
import {
  A_MD,
  binding,
  C1,
  C3,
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

const C5 = "content five";
const Q1 = fileId("Q1");

/** F1 and Q1 are bound at notes/a.md; Q1's local file is gone (missing) or, if not, `qFile` says. */
function answeredStale(qMissing: boolean): Rig {
  const rig = new Rig();
  rig.seed([
    binding({ fileId: F1, path: A_MD }),
    binding({
      fileId: Q1,
      path: A_MD,
      base: rev("R7"),
      baseHash: hashOf(C3),
      heldContentSeq: seq(90),
    }),
  ]);
  if (qMissing) rig.store.commit({ putMissing: [{ fileId: Q1, path: A_MD, holdId: null }] });
  rig.vault.seedFile(A_MD, text(C1));
  rig.ready();
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  const del = rig.lastOps().find((o) => o.kind === "delete");
  assert.ok(del !== undefined);
  rig.respondTransfer = serveContents(new Map([["R1", C1]]), {
    revision: rev("R3"),
    path: A_MD,
    content: C3,
  });
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      { operationId: del.operationId, outcome: "delete-stale", revision: rev("R3"), file: F1 },
    ]),
  });
  return rig;
}

test("seed 98: a save at the path after delete-stale is a create when the other binding there has no local file", () => {
  const rig = answeredStale(true);
  const f = rig.bindingOf(F1);
  assert.ok(f !== undefined && neverHeld(f), "F holds no local file");
  rig.vault.userSave(A_MD, text(C5));
  rig.deliverEvents();
  const recorded = rig.queue().filter((q) => q.contentHash === hashOf(C5));
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]?.kind, "create", "the new file is no edit of F");
  assert.equal(rig.queue().filter((q) => q.target.kind === "file").length, 0);
});

test("seed 98 near miss: when the other binding's local file is present, the file keeps what it holds (SP-367)", () => {
  const rig = answeredStale(false);
  const f = rig.bindingOf(F1);
  assert.ok(f?.needsCurrent && !neverHeld(f));
});

function besideNeverHeld(currentPath: ReturnType<typeof path>): Rig {
  const rig = new Rig();
  rig.seed([
    binding({ fileId: F1, path: A_MD }),
    binding({
      fileId: Q1,
      path: A_MD,
      base: rev("R7"),
      baseHash: hashOf(C3),
      heldContentSeq: seq(0),
      needsCurrent: true,
    }),
  ]);
  rig.vault.seedFile(A_MD, text(C1));
  rig.ready();
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  const del = rig.lastOps().find((o) => o.kind === "delete");
  assert.ok(del !== undefined);
  rig.input(
    {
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
    },
    (effect) => effect.kind !== "device-commit",
  );
  return rig;
}

test("seed 1631: the server holds the stale file elsewhere and the device never held the other file at the path, so the stale file holds nothing", () => {
  const f = besideNeverHeld(path("notes/moved.md")).bindingOf(F1);
  assert.ok(f !== undefined && neverHeld(f), "F holds no local file and is to be fetched");
});

test("seed 1631 near miss: the server holds the stale file at that path, so it keeps what it holds (SP-367)", () => {
  const f = besideNeverHeld(A_MD).bindingOf(F1);
  assert.ok(f?.needsCurrent && !neverHeld(f));
});
