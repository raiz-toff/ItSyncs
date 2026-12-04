/**
 * Rule 2a (seed 2349, device C): an entry of a file the device never held names a path where the
 * user's own file stands, queued as a create the device has not sent, with exactly the entry's
 * bytes. The create keeps the path: the server's file is not bound to the user's local file, where
 * its later entries would replace it and leave the create's conflict copy with no local file.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { QueueItem } from "@obsidockd/protocol";
import { neverHeld } from "#src/core.js";
import {
  B_MD,
  C2,
  C9,
  entry,
  fileId,
  hashOf,
  page,
  path,
  pos,
  pushResult,
  Rig,
  rev,
  serveContents,
  text,
} from "./harness.js";

const X1 = fileId("X1");
const G1 = fileId("G1");
const COPY = path("notes/b (conflict).md");
const CREATE = "create-1" as QueueItem["operationId"];

function createItem(status: QueueItem["status"], fields: Partial<QueueItem> = {}): QueueItem {
  return {
    operationId: CREATE,
    position: 0 as never,
    kind: "create",
    status,
    target: { kind: "path", path: B_MD },
    base: null,
    contentHash: hashOf(C2),
    contentSize: text(C2).length as never,
    deviceVersionHash: null,
    deviceVersionSize: null,
    derivedFromHash: null,
    derivedFromPath: null,
    staleRounds: 0 as never,
    movedOutOfSyncedSet: false,
    fromQueuedOperation: false,
    ...fields,
  };
}

/**
 * A device with `create` queued (or nothing) and the user's file `local` at notes/b.md pulls X1's
 * create there, with content C2, and then X1's edit to C9.
 */
function pulled(create: QueueItem | null, local: string): Rig {
  const rig = Rig.synced();
  const there = create !== null && create.foundAbsent !== true;
  if (there) rig.vault.seedFile(B_MD, text(local));
  if (create !== null) {
    rig.store.stage(hashOf(C2), text(C2));
    // As right after a reconcile: the first pull goes before every push.
    const { state } = rig.snapshot();
    rig.store.commit({ putQueue: [create], state: { ...state, firstPullPending: true } });
  }
  rig.respondTransfer = serveContents(
    new Map([
      ["X101", C2],
      ["X102", C9],
    ]),
    { revision: rev("X102"), path: B_MD, content: C9 },
  );
  rig.boot();
  // With no event and after the startup scan, nothing more is queued for the file.
  if (!there) rig.vault.seedFile(B_MD, text(local));
  rig.input({
    kind: "response",
    response: page(
      rig.counter(),
      [
        entry({ seq: 101, kind: "create", file: X1, revision: "X101", path: B_MD, content: C2 }),
        entry({ seq: 102, kind: "edit", file: X1, revision: "X102", path: B_MD, content: C9 }),
      ],
      { end: pos(102) },
    ),
  });
  return rig;
}

test("rule 2a (seed 2349): the bytes of an unsent create are never bound to the server's file, and the create's conflict copy keeps the local file", () => {
  const rig = pulled(createItem("recorded"), C2);
  assert.equal(rig.read(B_MD), C2, "the user's file is not replaced by the later entry");
  const x = rig.bindingOf(X1);
  assert.ok(x !== undefined && neverHeld(x), "the server's file waits for the path");
  const [op] = rig.lastOps();
  assert.equal(op?.kind, "create");
  rig.input({
    kind: "response",
    response: pushResult(
      rig.counter(),
      [
        {
          operationId: CREATE,
          outcome: "conflict-copy",
          contentHash: hashOf(C2),
          position: pos(103),
          file: X1,
          copy: { file: G1, path: COPY, revision: rev("G103") },
        },
      ],
      pos(103),
    ),
  });
  assert.equal(rig.read(COPY), C2, "the local file is the copy");
  assert.equal(rig.bindingOf(G1)?.path, COPY);
  assert.deepEqual(rig.snapshot().missing, [], "nothing is missing");
});

test("near miss: with no queued create the local file with the entry's bytes is the server's file, as after a crash", () => {
  const rig = pulled(null, C2);
  assert.equal(rig.bindingOf(X1)?.needsCurrent, false);
  assert.equal(rig.read(B_MD), C9);
  assert.deepEqual(rig.queue(), []);
});

test("near miss: a create already sent may be what the entry committed, so its bytes are still bound", () => {
  const rig = pulled(createItem("deferred"), C2);
  assert.equal(rig.bindingOf(X1)?.path, B_MD);
  assert.ok(!neverHeld(rig.bindingOf(X1) as never));
});

test("near miss: a create whose file was found absent holds nothing, so the bytes are the server's file", () => {
  const rig = pulled(createItem("recorded", { foundAbsent: true }), C2);
  assert.ok(!neverHeld(rig.bindingOf(X1) as never));
});
