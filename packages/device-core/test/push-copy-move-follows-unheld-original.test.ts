/**
 * FR-030, INV-1 (seeds 103 at 146 actions and 230 at 235 actions). The device's queued edit of F
 * comes back stale and becomes conflict copy G, and the user's queued move follows the copy
 * (decision C). F is bound at its path but holds no content there (`needsCurrent`, held-content
 * sequence 0), so no local file of F became the copy and none stands at that path for the copy to
 * hold. The copy is bound where the server holds it, with no content, so it is fetched there; it is
 * never bound at F's path, where nothing would ever write it and the move would be refused.
 * Near miss: with F held at its path with its local file, the move still follows the copy at the
 * user's path (seeds 848, 280: `push-copy-move-follows-left-path.test.ts`).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { neverHeld } from "#src/core.js";
import type { DeviceEffect } from "#src/effects.js";
import {
  A_MD,
  C1,
  C2,
  C3,
  F1,
  fileId,
  hashOf,
  path,
  pos,
  pushResult,
  Rig,
  rev,
  seq,
  serveContents,
  text,
} from "./harness.js";

const G1 = fileId("G1");
const COPY_MD = path("notes/a (conflict).md");
const ARCHIVE_MD = path("archive/a.md");

const isCurrentDownload = (effect: DeviceEffect): boolean =>
  effect.kind === "transfer" &&
  effect.request.kind === "download" &&
  "current" in effect.request.source;

/** The stale edit becomes a copy, the user's move waits behind it, and the copy is acknowledged. */
function copyAcknowledged(originalHoldsNothing: boolean): Rig {
  const rig = Rig.synced().ready();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  const edit = rig.queue().find((q) => q.kind === "edit");
  assert.ok(edit !== undefined);
  rig.respondTransfer = serveContents(new Map([["R1", C1]]), {
    revision: rev("R3"),
    path: A_MD,
    content: C3,
  });
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      { operationId: edit.operationId, outcome: "stale", revision: rev("R3"), file: F1 },
    ]),
  });
  rig.answerPulls(pos(100));
  const copyOp = rig.lastOps()[0];
  assert.equal(copyOp?.kind, "conflict-copy");
  rig.vault.userRename(A_MD, ARCHIVE_MD);
  rig.deliverEvents();
  if (originalHoldsNothing) {
    // F holds no content at its path (a copy bound with no content that an edit was queued on):
    // the state is made durable and the device restarts on it.
    const f = rig.bindingOf(F1);
    assert.ok(f !== undefined);
    rig.crash();
    rig.store.commit({
      putBindings: [{ ...f, needsCurrent: true, heldContentSeq: seq(0), lastAck: null }],
    });
    rig.boot();
    rig.answerPulls(pos(100));
  }
  rig.input(
    {
      kind: "response",
      response: pushResult(rig.counter(), [
        {
          operationId: copyOp.operationId,
          outcome: "conflict-copy",
          copy: { file: G1, path: COPY_MD, revision: rev("RC") },
          contentHash: hashOf(C2),
          currentPath: COPY_MD,
        },
      ]),
    },
    isCurrentDownload,
  );
  return rig;
}

test("FR-030, seeds 103 and 230: a copy the user's move follows is bound at its own path when its original holds no content", () => {
  const rig = copyAcknowledged(true);
  const g = rig.bindingOf(G1);
  assert.equal(g?.path, COPY_MD, "the copy is bound where the server holds it");
  assert.equal(g?.needsCurrent, true, "and is fetched there");
  assert.equal(g?.heldContentSeq, 0n, "it holds no content");
  assert.equal(g?.lastAck, null);
  assert.equal(rig.bindingOf(F1)?.path, A_MD, "the original is not at the copy's path");
});

test("FR-030 near miss: an original held at its path with its local file still lets the move follow the copy there", () => {
  const rig = copyAcknowledged(false);
  assert.equal(rig.bindingOf(G1)?.path, ARCHIVE_MD, "the copy is bound at the user's path");
  assert.equal(rig.read(ARCHIVE_MD), C2);
  const f = rig.bindingOf(F1);
  assert.ok(f !== undefined && neverHeld(f));
});
