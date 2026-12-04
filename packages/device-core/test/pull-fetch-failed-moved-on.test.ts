/**
 * FR-049 (seed 5075): while a pull page is applied, a never-held file is bound at a path its own write
 * found taken, so its fetch waits for the next pull. A later entry of the same page gives the file
 * another path. The wait was for the first path: the file is fetched now, and is not left bound with
 * no local file and no item until some later pull.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  A_MD,
  B_MD,
  binding,
  C1,
  C2,
  entry,
  fileId,
  hashOf,
  page,
  path,
  Rig,
  rev,
  seq,
  serveContents,
} from "./harness.js";

const X1 = fileId("X1");
const TODO = path("todo.md");

/**
 * X1, never held, is bound at todo.md. One page moves it to notes/a.md, where a kept file of other
 * content stands, and then to `last`.
 */
function pulled(last: typeof TODO): Rig {
  const rig = Rig.synced();
  rig.store.commit({
    putBindings: [
      binding({
        fileId: X1,
        path: TODO,
        base: rev("RX1"),
        baseHash: hashOf(C2),
        heldContentSeq: seq(0),
        lastAck: null,
        appliedSeq: seq(100),
        needsCurrent: true,
      }),
    ],
  });
  rig.boot();
  assert.equal(rig.state.awaiting?.kind, "pull");
  rig.respondTransfer = serveContents(
    new Map([
      ["RX2", C2],
      ["RX3", C2],
    ]),
    { revision: rev("RX3"), path: last, content: C2 },
  );
  const at = (n: number, to: typeof TODO, revision: string) =>
    entry({
      seq: n,
      kind: "restore",
      file: X1,
      path: to,
      content: C2,
      revision,
      changes: ["path"],
    });
  rig.input({
    kind: "response",
    response: page(rig.counter(), [at(101, A_MD, "RX2"), at(102, last, "RX3")]),
  });
  return rig;
}

test("seed 5075: a file whose taken path a later entry of the page gave up is fetched at its new path", () => {
  const rig = pulled(TODO);
  assert.equal(rig.read(TODO), C2, "the file is written where the server holds it");
  assert.equal(rig.bindingOf(X1)?.needsCurrent, false);
  assert.equal(rig.read(A_MD), C1, "the kept file is untouched");
});

test("seed 5075: the same at a third path", () => {
  const rig = pulled(B_MD);
  assert.equal(rig.read(B_MD), C2);
  assert.equal(rig.bindingOf(X1)?.path, B_MD);
});

test("seed 5075 near miss: a file whose path stays taken is not fetched again before the next pull", () => {
  const rig = pulled(A_MD);
  const current = rig.transfers.filter((t) => t.kind === "download" && "current" in t.source);
  assert.equal(current.length, 0);
  assert.equal(rig.read(A_MD), C1);
  assert.equal(rig.bindingOf(X1)?.needsCurrent, true);
});
