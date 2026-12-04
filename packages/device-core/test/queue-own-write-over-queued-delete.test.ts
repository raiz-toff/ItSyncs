/**
 * FR-018, FR-045, FR-119 (seed 583): the user deleted bound file F, and the delete is still queued.
 * The device then writes another server file X at the path, which it does only because the path is
 * empty. Two live bindings name the path. The bytes there are X's: the device wrote them, so
 * finding them is never a new file. The file whose delete is queued has no local file there.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  A_MD,
  C2,
  C3,
  entry,
  fileId,
  hashOf,
  page,
  pushResult,
  Rig,
  serveContents,
  text,
} from "./harness.js";

const X1 = fileId("X1");

/** F1 deleted at `notes/a.md` with the delete queued; the device then writes X1 there. */
function writtenOverQueuedDelete(): Rig {
  const rig = deletedThenDown();
  rig.respondTransfer = serveContents(new Map([["R101", C3]]));
  rig.boot();
  holdDeleteBack(rig);
  const created = entry({ seq: 101, file: X1, path: A_MD, content: C3, kind: "create" });
  rig.input({ kind: "response", response: page(rig.counter(), [created]) });
  rig.run();
  // The vault reports the device's own write at the path, as the simulated vault does.
  rig.step({ kind: "vault-event", event: { kind: "modify", path: A_MD, modifiedMs: 1_000 } });
  rig.run();
  return rig;
}

/** F1 deleted with the delete queued; the device goes down. */
function deletedThenDown(): Rig {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["delete"],
  );
  rig.crash();
  return rig;
}

/** The server answers the queued delete with retry-later, so it stays queued. */
function holdDeleteBack(rig: Rig): void {
  const [op] = rig.lastOps();
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      { operationId: op?.operationId as never, outcome: "retry-later" },
    ]),
  });
}

test("FR-018: the bytes the device wrote at the path of a file whose delete is queued are not recorded as a new file (seed 583)", () => {
  const rig = writtenOverQueuedDelete();
  assert.equal(rig.read(A_MD), C3, "the pulled file is written at the emptied path");
  assert.equal(rig.bindingOf(X1)?.path, A_MD);
  const creates = rig.queue().filter((q) => q.kind === "create");
  assert.deepEqual(creates, [], "the device's own write is no create");
});

test("near miss: the user saves a new file at a path the device never wrote, over a queued delete: a new file", () => {
  const rig = deletedThenDown();
  rig.boot();
  holdDeleteBack(rig);
  rig.answerPulls();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  rig.run();
  const saved = rig.queue().find((q) => q.contentHash === hashOf(C2));
  assert.equal(saved?.kind, "create");
  assert.deepEqual(saved?.target, { kind: "path", path: A_MD });
});

test("near miss: the user saves other content over the written file: an edit of the written file", () => {
  const rig = writtenOverQueuedDelete();
  rig.vault.userSave(A_MD, text("the user's change of the written file"));
  rig.deliverEvents();
  rig.run();
  const edit = rig.queue().find((q) => q.kind === "edit");
  assert.deepEqual(edit?.target, { kind: "file", file: X1 });
});
