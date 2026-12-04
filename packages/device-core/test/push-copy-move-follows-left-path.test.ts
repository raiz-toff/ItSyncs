/**
 * Decision C (FR-030, settled 2026-11-22), the acknowledgement-first order (seed 848, high-sequence,
 * 13 actions). The device's edit of F comes back stale and the user moves F to archive/a.md behind
 * the conflict copy. When the copy is acknowledged, the move follows the copy: the local file at
 * the user's path becomes the copy, and F is bound again at the path the user moved from, where the
 * server holds it, to be fetched. The device holds no local file of F there, so its binding says so
 * (`neverHeld`), as in the pull-first order: a file the user then saves at that path is a new file,
 * recorded as a create, never as an edit of F.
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
  serveContents,
  text,
} from "./harness.js";

const C5 = "content five";
const G1 = fileId("G1");
const COPY_MD = path("notes/a (conflict).md");
const ARCHIVE_MD = path("archive/a.md");

/** F's current download is held back, so the device has not yet fetched F at its path. */
const isCurrentDownload = (effect: DeviceEffect): boolean =>
  effect.kind === "transfer" &&
  effect.request.kind === "download" &&
  "current" in effect.request.source;

/** The edit of F is stale, the user's move waits behind the copy, and the copy is acknowledged. */
function copyAcknowledgedWithMoveBehind(): Rig {
  const rig = Rig.synced().ready();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  const [edit] = rig.queue();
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

test("FR-030, decision C: once the move follows the copy, F's binding at the path the user left holds no local file", () => {
  const rig = copyAcknowledgedWithMoveBehind();
  const f = rig.bindingOf(F1);
  assert.equal(f?.path, A_MD, "F is bound where the server holds it");
  assert.ok(f !== undefined && neverHeld(f), "the device holds no local file of F there");
  assert.equal(rig.bindingOf(G1)?.path, ARCHIVE_MD, "the copy is bound at the user's path");
  assert.equal(rig.read(ARCHIVE_MD), C2);
});

test("FR-030, decision C: a file the user saves at the path F left, before F is fetched, is a create", () => {
  const rig = copyAcknowledgedWithMoveBehind();
  rig.vault.userSave(A_MD, text(C5));
  rig.deliverEvents(isCurrentDownload);
  const recorded = rig.queue().filter((item) => item.contentHash === hashOf(C5));
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]?.kind, "create", "the new file is no edit of F");
  assert.deepEqual(recorded[0]?.target, { kind: "path", path: A_MD });
});

test("near miss: with no move behind the copy, F's file stays put and a save there is an edit of the copy", () => {
  const rig = Rig.synced().ready();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  const [edit] = rig.queue();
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
    (effect) => effect.kind === "vault-apply",
  );
  const g = rig.bindingOf(G1);
  assert.ok(g !== undefined && !neverHeld(g), "the copy is the local file the device holds");
});
