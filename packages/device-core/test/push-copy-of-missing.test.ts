/**
 * A conflict copy of an edit whose local file vanished while the device was down (FR-030, FR-119,
 * FR-144; owner decision F of 2026-11-22).
 *
 * Seed 26 at 47 actions: the device sends an edit and crashes; while it is down the user deletes
 * the file; the startup scan records the file as missing; the retried edit is stale and ends as a
 * conflict copy. The local file that would become the copy is absent, so nothing moves and nothing
 * is bound at the original's path for the copy: the copy is bound where the server holds it and its
 * content is fetched there, and the original is fetched at its own path, as any copied original is.
 * No two bindings share a path (INV-1).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Binding, RevisionRef, TransferRequest } from "@obsidockd/protocol";
import {
  A_MD,
  C1,
  C2,
  C3,
  C9,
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

const G1 = fileId("G1");
const COPY_MD = path("notes/a-RC.md");

function server(current: RevisionRef, content: string) {
  return serveContents(new Map(Object.entries({ R1: C1 })), {
    revision: current,
    path: A_MD,
    content,
  });
}

/** Serves F1's current revision and, for the copy G1, the copy's revision. */
function serverWithCopy(current: RevisionRef, content: string) {
  const original = server(current, content);
  const copy = serveContents(new Map(), { revision: rev("RC"), path: COPY_MD, content: C2 });
  return (request: TransferRequest) =>
    request.kind === "download" && "file" in request.source && request.source.file === G1
      ? copy(request)
      : original(request);
}

test("FR-030, FR-119: a copy of an edit whose file vanished while down is bound at the copy's path and fetched, and the original is fetched at its own path", () => {
  const rig = Rig.synced().ready();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  const [edit] = rig.queue();
  assert.ok(edit?.kind === "edit" && edit.status === "sent");
  rig.crash();
  // While the device is down the user deletes notes/a.md, and the event never reaches the device.
  rig.vault.userDelete(A_MD);
  rig.vault.settle();
  rig.vault.takeEvents();
  rig.boot();
  rig.answerPulls();
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: A_MD, holdId: null }]);
  const [retried] = rig.lastOps();
  assert.equal(retried?.operationId, edit.operationId, "the edit is retried");
  rig.respondTransfer = server(rev("R3"), C9);
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      { operationId: edit.operationId, outcome: "stale", revision: rev("R3"), file: F1 },
    ]),
  });
  rig.answerPulls();
  const [copyOp] = rig.lastOps();
  assert.equal(copyOp?.kind, "conflict-copy");
  rig.respondTransfer = serverWithCopy(rev("R3"), C9);
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      {
        operationId: copyOp?.operationId as never,
        outcome: "conflict-copy",
        copy: { file: G1, path: COPY_MD, revision: rev("RC") },
        contentHash: hashOf(C2),
        position: pos(101),
        file: F1,
      },
    ]),
  });
  rig.answerPulls(pos(101));
  const snapshot = rig.snapshot();
  assert.equal(rig.bindingOf(G1)?.path, COPY_MD, "the copy is bound where the server holds it");
  assert.equal(rig.read(COPY_MD), C2, "the user's bytes are fetched as the copy");
  assert.equal(rig.bindingOf(F1)?.path, A_MD);
  assert.equal(rig.read(A_MD), C9, "the original's current content is fetched at its own path");
  assert.deepEqual(snapshot.missing, []);
  const paths = snapshot.bindings.map((b) => b.path);
  assert.equal(new Set(paths).size, paths.length, "no two bindings share a path (INV-1)");
  assert.deepEqual(snapshot.queue, []);
});

// Seed 280 (device B): an edit of F is sent and the user then moves F's file; the move is queued
// behind the edit. While the device is down the user deletes the moved file, so the startup scan
// records F missing at the user's path. The edit ends as a conflict copy and the queued move follows
// the copy (owner decision C): the copy is bound at the user's path and F goes back to the path the
// user moved from. The user's vanished file was the copy's local file, so the missing item goes to
// the copy, at that path: the copy is never left bound there with no item while its bytes are absent.
test("FR-030, FR-119, decision C: a copy that a queued move follows takes the missing item of the user's vanished file", () => {
  const rig = Rig.synced().ready();
  const B_MD = path("notes/b.md");
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  const [edit] = rig.queue();
  assert.ok(edit?.kind === "edit" && edit.status === "sent");
  rig.vault.userRename(A_MD, B_MD);
  rig.deliverEvents();
  rig.crash();
  rig.vault.userDelete(B_MD);
  rig.vault.settle();
  rig.vault.takeEvents();
  rig.boot();
  rig.answerPulls();
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: B_MD, holdId: null }]);
  const retried = rig.lastOps().find((op) => op.operationId === edit.operationId);
  assert.ok(retried !== undefined, "the edit is retried");
  rig.respondTransfer = serverWithCopy(rev("R3"), C9);
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      {
        operationId: edit.operationId,
        outcome: "conflict-copy",
        copy: { file: G1, path: COPY_MD, revision: rev("RC") },
        contentHash: hashOf(C2),
        position: pos(101),
        file: F1,
      },
    ]),
  });
  const snapshot = rig.snapshot();
  assert.equal(rig.bindingOf(G1)?.path, B_MD, "the copy is bound at the user's path");
  assert.equal(
    rig.bindingOf(F1)?.path,
    A_MD,
    "the original goes back to where the user moved from",
  );
  assert.deepEqual(snapshot.missing, [{ fileId: G1, path: B_MD, holdId: null }]);
});

// User-choices seed 630 (device C): as above, and the server moved F before the copy was made, so F's
// missing item followed it there (`followedMissing`). Nothing of the user's ever stood at that path, so
// the copy is bound where the server holds it, and missing there.
test("user-choices seed 630: a copy that a queued move follows is bound at its own path when the original's missing item had followed the server", () => {
  const rig = Rig.synced().ready();
  const B_MD = path("notes/b.md");
  const MOVED = path("notes/moved.md");
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  const [edit] = rig.queue();
  assert.ok(edit?.kind === "edit" && edit.status === "sent");
  rig.vault.userRename(A_MD, B_MD);
  rig.deliverEvents();
  rig.crash();
  rig.vault.userDelete(B_MD);
  rig.vault.settle();
  rig.vault.takeEvents();
  rig.boot();
  rig.answerPulls();
  rig.store.commit({
    putMissing: [{ fileId: F1, path: MOVED, holdId: null }],
    putBindings: [
      {
        ...(rig.bindingOf(F1) as Binding),
        path: MOVED,
        canonicalKey: MOVED.toLowerCase() as never,
      },
    ],
    state: { ...rig.snapshot().state, followedMissing: [F1] },
  });
  rig.crash();
  rig.boot();
  rig.answerPulls();
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: MOVED, holdId: null }]);
  rig.respondTransfer = serverWithCopy(rev("R3"), C9);
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      {
        operationId: edit.operationId,
        outcome: "conflict-copy",
        copy: { file: G1, path: COPY_MD, revision: rev("RC") },
        contentHash: hashOf(C2),
        position: pos(101),
        file: F1,
      },
    ]),
  });
  assert.equal(rig.bindingOf(G1)?.path, COPY_MD, "the copy is bound where the server holds it");
  assert.deepEqual(rig.snapshot().missing, [{ fileId: G1, path: COPY_MD, holdId: null }]);
  const move = rig.queue().find((item) => item.kind === "move");
  assert.ok(move?.target.kind === "members", "the user's move is still to be sent");
});

// Seed 578 at 12 actions (device B): two edits of F are queued, the first is sent and comes out
// stale; the device crashes and, while it is down, the user deletes F's file, so the startup scan
// records F missing. The first edit ends as a conflict copy, bound where the server holds it to be
// fetched, and the second edit follows the copy (FR-030). Its acknowledgement names bytes read from
// the vanished file, which the device does not hold at the copy's path, so the copy is still
// fetched: it is never left bound as held with no local file (INV-1 `local-absent`).
test("FR-030, FR-119: an edit that follows a copy of a vanished file leaves the copy to be fetched", () => {
  const rig = Rig.synced().ready();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  const [edit] = rig.queue();
  assert.ok(edit?.kind === "edit" && edit.status === "sent");
  rig.vault.userSave(A_MD, text(C3));
  rig.deliverEvents();
  const later = rig.queue().find((item) => item.operationId !== edit.operationId);
  assert.ok(later?.kind === "edit", "the second edit is queued behind the first");
  rig.crash();
  rig.vault.userDelete(A_MD);
  rig.vault.settle();
  rig.vault.takeEvents();
  rig.boot();
  rig.answerPulls();
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: A_MD, holdId: null }]);
  rig.respondTransfer = serverWithCopy(rev("R3"), C9);
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      {
        operationId: edit.operationId,
        outcome: "conflict-copy",
        copy: { file: G1, path: COPY_MD, revision: rev("RC") },
        contentHash: hashOf(C2),
        position: pos(101),
        file: F1,
      },
    ]),
  });
  const retargeted = rig.queue().find((item) => item.operationId === later.operationId);
  assert.ok(
    retargeted?.target.kind === "file" && retargeted.target.file === G1,
    "the second edit follows the copy",
  );
  const sent = rig.lastOps().find((op) => op.operationId === later.operationId);
  assert.ok(sent !== undefined, "the second edit is sent to the copy");
  const original = server(rev("R3"), C9);
  const copyNow = serveContents(new Map(), { revision: rev("R4"), path: COPY_MD, content: C3 });
  rig.respondTransfer = (request: TransferRequest) =>
    request.kind === "download" && "file" in request.source && request.source.file === G1
      ? copyNow(request)
      : original(request);
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      {
        operationId: later.operationId,
        outcome: "committed",
        revision: rev("R4"),
        contentHash: hashOf(C3),
        position: pos(102),
        file: G1,
        currentPath: COPY_MD,
      },
    ]),
  });
  rig.answerPulls(pos(102));
  assert.equal(rig.read(COPY_MD), C3, "the copy's current content is fetched at its path");
  assert.equal(rig.bindingOf(G1)?.path, COPY_MD);
  assert.equal(rig.bindingOf(G1)?.needsCurrent, false);
  assert.equal(rig.read(A_MD), C9, "the original's current content is fetched at its own path");
  assert.deepEqual(rig.snapshot().queue, []);
});
