/**
 * Rule 3 and FR-045 for a file the device does not hold (seed 1523 at full length, device C). The
 * user deleted the file here while an edit of it was queued; the edit's acknowledgement left the file
 * bound as one the device does not hold, with the delete still queued. Its next entry must not put the
 * file back: the delete was then held on the server, and the file stood beside its missing item, old
 * for ever.
 *
 * Near miss: with no delete queued, the entry's content is written.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  A_MD,
  binding,
  C2,
  entry,
  F1,
  page,
  pushResult,
  Rig,
  seq,
  serveContents,
} from "./harness.js";

/** F1 is bound as never held, with a delete of it queued when `deleted`; its edit is pulled. */
function pulled(deleted: boolean): Rig {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  if (deleted) {
    rig.vault.userDelete(A_MD);
    rig.deliverEvents();
    assert.deepEqual(
      rig.queue().map((q) => q.kind),
      ["delete"],
    );
  }
  rig.crash();
  if (!deleted) {
    rig.vault.userDelete(A_MD);
    rig.vault.settle();
    rig.vault.takeEvents();
  }
  rig.store.commit({
    putBindings: [
      binding({
        fileId: F1,
        path: A_MD,
        heldContentSeq: seq(0),
        appliedSeq: seq(100),
        lastAck: null,
        needsCurrent: true,
      }),
    ],
  });
  rig.respondTransfer = serveContents(new Map([["R101", C2]]));
  rig.boot();
  if (deleted) {
    const [sent] = rig.lastOps();
    rig.input({
      kind: "response",
      response: pushResult(rig.counter(), [
        { operationId: sent?.operationId as never, outcome: "retry-later" },
      ]),
    });
  }
  rig.input({
    kind: "response",
    response: page(rig.counter(), [entry({ seq: 101, content: C2 })]),
  });
  rig.run();
  rig.deliverEvents();
  rig.run();
  return rig;
}

test("FR-045, seed 1523: an entry of a file not held writes nothing while the user's delete of it is queued", () => {
  const rig = pulled(true);
  assert.equal(rig.read(A_MD), null, "the file the user deleted is not put back");
  assert.equal(rig.bindingOf(F1)?.appliedSeq, 101n);
  assert.equal(rig.bindingOf(F1)?.needsCurrent, true, "it waits for the delete's outcome");
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["delete"],
  );
});

test("near miss: with no delete queued, the entry's content is written", () => {
  const rig = pulled(false);
  assert.equal(rig.read(A_MD), C2);
});
