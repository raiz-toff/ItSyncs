/**
 * Seed 4668 (high-sequence, device C): the user deleted F's local file, and while the delete was queued
 * the device wrote the server's file Q at that path. The delete came back `delete-stale`, naming the
 * path the server has moved F to. Q's file stands at the path, so F's binding holds no local file
 * (`neverHeld`) and is bound at the server's path, and a file the user saves at the old path once Q left
 * it is a new file, a create, never an edit of F (decision Z, INV-7 G3).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Binding } from "@obsidockd/protocol";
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
  text,
} from "./harness.js";

const Q1 = fileId("Q1");
const MOVED = path("notes/moved.md");

/** F1 deleted at notes/a.md; Q1 is bound there as `q` says; the server then answers the delete. */
function answeredStale(q: Partial<Binding>, currentPath: ReturnType<typeof path> | undefined): Rig {
  const rig = new Rig();
  rig.seed([binding({ fileId: F1, path: A_MD })]);
  rig.vault.seedFile(A_MD, text(C1));
  rig.ready();
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  const del = rig.lastOps().find((o) => o.kind === "delete");
  assert.ok(del !== undefined);
  rig.crash();
  rig.store.commit({
    putBindings: [
      binding({
        fileId: Q1,
        path: A_MD,
        base: rev("R7"),
        baseHash: hashOf(C3),
        heldContentSeq: seq(90),
        ...q,
      }),
    ],
  });
  rig.vault.seedFile(A_MD, text(C3));
  rig.boot();
  rig.answerPulls();
  rig.input(
    {
      kind: "response",
      response: pushResult(rig.counter(), [
        {
          operationId: del.operationId,
          outcome: "delete-stale",
          revision: rev("R3"),
          file: F1,
          ...(currentPath === undefined ? {} : { currentPath }),
        },
      ]),
    },
    (effect) => effect.kind !== "device-commit",
  );
  return rig;
}

const WRITTEN = { localOrder: 1 as never };

test("seed 4668: the device wrote the other file there since, so the deleted file holds nothing there", () => {
  const f = answeredStale(WRITTEN, MOVED).bindingOf(F1);
  assert.ok(f !== undefined && neverHeld(f));
  assert.equal(f.path, MOVED);
});

for (const [name, q, at] of [
  ["the server holds the deleted file at that path", WRITTEN, A_MD],
  ["the answer names no path", WRITTEN, undefined],
  ["the device has no record that it wrote the other file there", {}, MOVED],
] as const) {
  test(`near miss: ${name} (SP-367)`, () => {
    const f = answeredStale(q, at).bindingOf(F1);
    assert.ok(f?.needsCurrent && !neverHeld(f));
  });
}
