/**
 * FR-030, FR-045 (seed 978, high-sequence, full length, device C). The device's edit of F comes
 * back stale and its content is acknowledged as conflict copy G. The local file becomes the copy
 * and moves to the copy's path; F stays bound at its own path, to be fetched there. Until that
 * fetch the device holds no local file of F, so its binding says so (`neverHeld`), as when a move
 * follows the copy (seed 848): a file the user saves at that path is a new file, and a delete of
 * that new file is never a delete of F.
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

/** F's current download is held back, so the device has not yet fetched F at its path. */
const isCurrentDownload = (effect: DeviceEffect): boolean =>
  effect.kind === "transfer" &&
  effect.request.kind === "download" &&
  "current" in effect.request.source;

/** The edit of F is stale and its copy is acknowledged; `stop` says where the run halts. */
function copyAcknowledged(stop: (effect: DeviceEffect) => boolean): Rig {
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
    stop,
  );
  return rig;
}

test("FR-030: once the local file moved to the copy's path, F's binding holds no local file until it is fetched", () => {
  const rig = copyAcknowledged(isCurrentDownload);
  assert.equal(rig.read(COPY_MD), C2, "the local file became the copy");
  assert.equal(rig.read(A_MD), null);
  assert.equal(rig.bindingOf(G1)?.path, COPY_MD);
  const f = rig.bindingOf(F1);
  assert.equal(f?.path, A_MD, "F is bound where the server holds it");
  assert.ok(f !== undefined && neverHeld(f), "the device holds no local file of F there");
});

test("FR-045 (seed 978): a new file saved at F's path and deleted before F is fetched never deletes F", () => {
  const rig = copyAcknowledged(isCurrentDownload);
  rig.vault.userSave(A_MD, text(C5));
  rig.vault.userDelete(A_MD);
  rig.deliverEvents(isCurrentDownload);
  const deletes = rig.queue().filter((item) => item.kind === "delete");
  assert.deepEqual(deletes, [], "the user deleted a file of their own, never F");
  assert.equal(rig.bindingOf(F1)?.tombstone === true, false);
});

test("FR-030: a file the user saves at F's path before F is fetched is a create, never an edit of F", () => {
  const rig = copyAcknowledged(isCurrentDownload);
  rig.vault.userSave(A_MD, text(C5));
  rig.deliverEvents(isCurrentDownload);
  const recorded = rig.queue().filter((item) => item.contentHash === hashOf(C5));
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]?.kind, "create", "the new file is no edit of F");
  assert.deepEqual(recorded[0]?.target, { kind: "path", path: A_MD });
});

test("near miss: once F is fetched at its path, a delete there is F's delete", () => {
  const rig = copyAcknowledged(() => false);
  rig.answerPulls(pos(100));
  assert.equal(rig.state.awaiting?.kind, undefined, `still waiting: ${rig.state.awaiting?.kind}`);
  assert.equal(rig.read(A_MD), C3, "F's current content is fetched");
  const f = rig.bindingOf(F1);
  assert.ok(f !== undefined && !neverHeld(f));
  rig.vault.userDelete(A_MD);
  rig.deliverEvents();
  const deletes = rig.queue().filter((item) => item.kind === "delete");
  assert.deepEqual(
    deletes.map((item) => item.target),
    [{ kind: "file", file: F1 }],
  );
});

test("near miss: a save while the local file still waits to move to the copy's path is an edit of the copy", () => {
  const rig = copyAcknowledged((effect) => effect.kind === "vault-apply");
  const g = rig.bindingOf(G1);
  assert.ok(g !== undefined && !neverHeld(g), "the copy is the local file the device holds");
  assert.equal(rig.read(A_MD), C2);
});
