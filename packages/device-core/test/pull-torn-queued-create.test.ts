/**
 * Seed 980 at 231 actions (INV-7 `conflicting-link`), FR-125: a write of a never-held server file
 * crashed, and the bytes the resumed write finds at the path are the content of a create the user
 * had queued there. That content is already accounted for by the create, so no conflict copy of it
 * is recorded as a copy of the file being written. Different bytes are still copied.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { OperationId, QueueItem, VaultPath } from "@obsidockd/protocol";
import {
  B_MD,
  C2,
  C3,
  C9,
  entry,
  fileId,
  hashOf,
  page,
  Rig,
  serveContents,
  text,
} from "./harness.js";

const F2 = fileId("F2");
const CREATE_ID = "CCCCCCCCCCCCCCCCCCCCCC" as OperationId;

function createItem(bytes: string): QueueItem {
  return {
    operationId: CREATE_ID,
    position: 0 as never,
    kind: "create",
    status: "recorded",
    target: { kind: "path", path: B_MD as VaultPath },
    base: null,
    contentHash: hashOf(bytes),
    contentSize: text(bytes).length as never,
    deviceVersionHash: null,
    deviceVersionSize: null,
    derivedFromHash: null,
    derivedFromPath: null,
    staleRounds: 0 as never,
    movedOutOfSyncedSet: false,
    fromQueuedOperation: false,
  };
}

/**
 * A write of the never-held server file F2 to notes/b.md crashes; the vault then holds `found`
 * there, and the device restarts with `queued` as a queued create at that path (or none).
 */
function resumed(found: string, queued: string | null): Rig {
  const rig = Rig.synced();
  rig.respondTransfer = serveContents(new Map([["R101", C2]]));
  rig.boot();
  rig.vault.tearNextWrite(4);
  assert.throws(
    () =>
      rig.input({
        kind: "response",
        response: page(rig.counter(), [
          entry({ seq: 101, kind: "create", file: F2, path: B_MD, content: C2 }),
        ]),
      }),
    (error: Error) => error.name === "SimulatedVaultCrash",
  );
  rig.crash();
  rig.vault.userSave(B_MD, text(found));
  if (queued !== null) {
    rig.store.stage(hashOf(queued), text(queued));
    rig.store.commit({ putQueue: [createItem(queued)] });
  }
  rig.boot();
  rig.deliverEvents();
  return rig;
}

function copies(rig: Rig): QueueItem[] {
  return rig.queue().filter((q) => q.kind === "conflict-copy");
}

test("FR-125, seed 980: bytes a queued create already carries are not recorded as a copy of the file being written", () => {
  const rig = resumed(C9, C9);
  assert.deepEqual(copies(rig), [], "no conflict copy");
  assert.ok(
    rig.queue().some((q) => q.kind === "create" && q.contentHash === hashOf(C9)),
    "the create still carries the content",
  );
  assert.deepEqual(
    rig.snapshot().intents.filter((i) => i.awaitingCopy),
    [],
    "the write does not wait for a copy that is never made",
  );
});

test("FR-125 near miss: bytes that differ from the queued create's are still copied", () => {
  const rig = resumed(C3, C9);
  assert.equal(copies(rig).length, 1);
});

test("FR-125 near miss: with no queued create the torn bytes are copied as before", () => {
  const rig = resumed(C9, null);
  assert.equal(copies(rig).length, 1);
});

test("FR-125, seed 980: a resumed write never overwrites the user's unsent create; the write ends and the file waits", () => {
  // Owner rule: never overwrite unsent user content (2026-11-28).
  const rig = resumed(C9, C9);
  assert.equal(rig.read(B_MD), C9, "the user's file keeps its path and its content");
  assert.deepEqual(rig.snapshot().intents, [], "the write ends and is not resumed");
  assert.equal(
    rig.queue().filter((q) => q.kind === "create" && q.contentHash === hashOf(C9)).length,
    1,
    "the create is still queued with the user's content",
  );
  const waiting = rig.bindingOf(F2);
  assert.equal(waiting?.pending, null);
  assert.equal(waiting?.needsCurrent, true, "the pulled file waits for its current content");
  assert.equal(waiting?.heldContentSeq, 0n, "and stays never held");
});
