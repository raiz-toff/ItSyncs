/**
 * Seed 132 (mixed, 58 actions), device A. The device holds file F with an edit queued, and F's
 * local file vanishes while the device is down (FR-119: missing, the queued edit is still sent).
 * The server then deletes F and brings it back with other content S, and the device writes S,
 * because nothing is there locally. Those bytes are the device's own write (FR-052): the next
 * entry of F, a startup scan or a vault event at the path must not record them as a user edit,
 * though they differ from the content of the edit still queued (FR-050 rule 2 compares the local
 * file with the last content this device recorded).
 *
 * Still recorded: a user save over the written content, and a save back to exactly the written
 * content after that.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  A_MD,
  C2,
  C3,
  C9,
  entry,
  F1,
  hashOf,
  page,
  pos,
  pushResult,
  Rig,
  rev,
  serveContents,
  text,
} from "./harness.js";

const USER = "the user's change after the device's write";

/** F has an edit of C2 queued, vanished while down, was deleted and revived with C3, written. */
function writtenOverQueuedEdit(): Rig {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.contentHash]),
    [["edit", hashOf(C2)]],
  );
  rig.crash();
  rig.vault.userDelete(A_MD);
  rig.vault.settle();
  rig.vault.takeEvents();
  rig.respondTransfer = serveContents(
    new Map([
      ["R102", C3],
      ["R103", C9],
    ]),
  );
  rig.boot();
  const [edit] = rig.lastOps();
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      { operationId: edit?.operationId as never, outcome: "retry-later" },
    ]),
  });
  const gone = entry({ seq: 101, state: "deleted" });
  const back = entry({ seq: 102, content: C3, kind: "revival" });
  rig.input({ kind: "response", response: page(rig.counter(), [gone, back]) });
  rig.run();
  rig.deliverEvents();
  rig.run();
  // Changed 2026-11-23 (seed 645): the revived file is no longer written while the edit is queued.
  // It is bound as a file the device does not hold, and fetched once the edit is decided.
  assert.equal(rig.read(A_MD), null, "nothing is written while the edit of the file is queued");
  assert.equal(rig.bindingOf(F1)?.needsCurrent, true);
  assert.equal(rig.bindingOf(F1)?.heldContentSeq, 0n);
  return rig;
}

function contents(rig: Rig): (string | null)[] {
  return rig
    .queue()
    .filter((q) => q.kind === "edit" || q.kind === "conflict-copy" || q.kind === "create")
    .map((q) => q.contentHash);
}

test("FR-042, FR-052: the queued edit's acknowledgement leaves the file to be fetched, and the local file then holds the acknowledged content", () => {
  const rig = writtenOverQueuedEdit();
  rig.respondTransfer = serveContents(new Map(), {
    revision: rev("R103"),
    path: A_MD,
    content: C2,
  });
  rig.input({ kind: "timer", purpose: "retry" });
  const edit = rig.queue().find((q) => q.kind === "edit");
  assert.ok(edit !== undefined && edit.status === "sent");
  rig.input({
    kind: "response",
    response: pushResult(
      rig.counter(),
      [
        {
          operationId: edit.operationId,
          outcome: "committed",
          revision: rev("R103"),
          contentHash: hashOf(C2),
          position: pos(103),
          file: F1,
          currentPath: A_MD,
        },
      ],
      pos(103),
    ),
  });
  rig.answerPulls(pos(103));
  rig.run();
  assert.equal(rig.read(A_MD), C2, "the local file holds the content the server acknowledged");
  const bound = rig.bindingOf(F1);
  assert.equal(bound?.baseHash, hashOf(C2));
  assert.equal(bound?.needsCurrent, false);
  assert.deepEqual(rig.queue(), []);
});

test("FR-052: the next entry of a file never records the device's own write as an edit, though an older edit is queued", () => {
  const rig = writtenOverQueuedEdit();
  const next = entry({ seq: 103, content: C9 });
  rig.input({ kind: "timer", purpose: "periodic-pull" });
  assert.equal(rig.lastSent().kind, "pull");
  rig.input({
    kind: "response",
    response: page(rig.counter(), [next], { start: pos(102) }),
  });
  rig.run();
  rig.deliverEvents();
  rig.run();
  assert.ok((rig.bindingOf(F1)?.appliedSeq ?? 0n) >= 103n, "the entry was decided");
  assert.ok(!contents(rig).includes(hashOf(C3)), "no queue item holds the bytes the device wrote");
  assert.ok(contents(rig).includes(hashOf(C2)), "the user's queued edit is still there");
});

test("FR-052, FR-136: a startup scan never records the device's own write as an edit", () => {
  const rig = writtenOverQueuedEdit();
  rig.crash();
  rig.boot();
  rig.deliverEvents();
  rig.run();
  assert.ok(!contents(rig).includes(hashOf(C3)));
  assert.ok(contents(rig).includes(hashOf(C2)));
});

test("near miss: a user save over the content the device wrote is recorded", () => {
  const rig = writtenOverQueuedEdit();
  rig.vault.userSave(A_MD, text(USER));
  rig.deliverEvents();
  rig.run();
  assert.ok(contents(rig).includes(hashOf(USER)));
});

test("near miss: a user save back to exactly the content the device wrote, after another save, is recorded", () => {
  const rig = writtenOverQueuedEdit();
  rig.vault.userSave(A_MD, text(USER));
  rig.deliverEvents();
  rig.run();
  rig.vault.userSave(A_MD, text(C3));
  rig.deliverEvents();
  rig.run();
  const after = contents(rig);
  assert.equal(after.at(-1), hashOf(C3), "the save back is the newest recorded content");
  assert.ok(after.includes(hashOf(USER)));
});

test("near miss: with no write of the device's, a save back to the base content over a queued edit is recorded", () => {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  const base = rig.bindingOf(F1)?.baseHash;
  assert.ok(base !== undefined);
  rig.vault.userSave(A_MD, text("content one"));
  rig.deliverEvents();
  rig.run();
  assert.deepEqual(contents(rig), [hashOf(C2), base]);
});
