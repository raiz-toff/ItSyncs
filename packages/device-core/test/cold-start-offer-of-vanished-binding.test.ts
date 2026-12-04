/**
 * FR-068 under owner decisions P and AB (2026-11-23; seeds 203, 488, 569, 580, 640): the device
 * queued content for a file, and the file was then deleted on the server by another device. The
 * pull that delivered the delete ended the file's tombstone binding at the end of its page, and a
 * reconcile then froze the queue: the item named a file with no binding, so no path was known for
 * it, it was left out of the frozen offers, and the end of the reconcile discarded it. Its content
 * was then in no file, no queue and no server file. The reconcile offers it, as queued content, at
 * the path the device held the file at.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { OperationResult } from "@obsidockd/protocol";
import { ReconcileServer } from "./cold-start-harness.js";
import {
  A_MD,
  B_MD,
  C1,
  C2,
  C3,
  entry,
  F1,
  hashOf,
  page,
  pos,
  pushResult,
  Rig,
  rejection,
  rev,
  serveContents,
  text,
} from "./harness.js";

/** Answers the outstanding push: `stale` for the edit, or no result at all for it. */
function answerEdit(rig: Rig, stale: boolean): void {
  const ops = rig.lastOps();
  const results: OperationResult[] = stale
    ? ops.map((op) => ({
        operationId: op.operationId,
        outcome: "stale" as const,
        revision: rev("R100"),
        file: F1,
      }))
    : [];
  rig.input({ kind: "response", response: pushResult(rig.counter(), results, pos(101)) });
}

/** The pull that follows is answered with the delete of F1, which ends its tombstone. */
function serverDeletes(rig: Rig, seqNo: number): void {
  for (let guard = 0; guard < 4 && rig.state.awaiting?.kind === "pull"; guard++) {
    rig.input({
      kind: "response",
      response: page(rig.counter(), [entry({ seq: seqNo, state: "deleted" })], {
        start: rig.snapshot().state.cursor ?? pos(100),
      }),
    });
  }
}

/**
 * The device is rejected into a reconcile. An idle device first sends something (a save of another
 * file), so that the rejection answers an outstanding request.
 */
function rejectIntoReconcile(rig: Rig): void {
  if (rig.state.awaiting === null) {
    rig.vault.userSave(B_MD, text(C1));
    rig.deliverEvents();
  }
  assert.notEqual(rig.state.awaiting, null, "a request is outstanding");
  rig.input({ kind: "response", response: rejection(rig.counter(), "epoch-mismatch") });
  assert.equal(rig.state.phase.kind, "cold-start");
}

/**
 * Seed 203's shape: an edit of F1 (content C2) is queued, the device goes down, the user deletes the
 * file while it is down, the device restarts and sends the edit (answered `stale`, or not answered),
 * another device's delete of F1 is pulled and ends F1's tombstone, and the device is rejected into a
 * reconcile whose manifest holds no file at the path.
 */
function deletedBothWays(stale: boolean): { rig: Rig; server: ReconcileServer } {
  const rig = Rig.synced().ready();
  const server = new ReconcileServer();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  rig.crash();
  rig.vault.userDelete(A_MD);
  rig.vault.takeEvents();
  rig.boot();
  answerEdit(rig, stale);
  serverDeletes(rig, 101);
  assert.notEqual(rig.bindingOf(F1)?.tombstone, false, "F1 is deleted: no live binding");
  rejectIntoReconcile(rig);
  return { rig, server };
}

/** What the server was offered at A_MD, once each: an offer whose content the server lacks is repeated after the upload. */
function offeredHashes(server: ReconcileServer): string[] {
  const seen = server.offers
    .filter((o) => o.path === A_MD)
    .map((o) => `${o.path}:${o.content.hash}:${o.fromQueuedOperation}`);
  return [...new Set(seen)];
}

for (const staleFirst of [true, false]) {
  test(`FR-068, decisions P and AB: queued content of a file the server deleted and the user deleted is offered (${staleFirst ? "answered stale" : "unanswered"})`, () => {
    const { rig, server } = deletedBothWays(staleFirst);
    server.drive(rig, () => rig.state.phase.kind === "running");
    assert.deepEqual(offeredHashes(server), [`${A_MD}:${hashOf(C2)}:true`]);
    assert.equal(server.files.find((f) => f.path === A_MD)?.content, C2);
    assert.equal(rig.read(A_MD), C2, "the queued content is back in the file");
  });
}

// Seed 1083: the stale edit is resolved after the binding ended, and the operation that takes its
// place is still queued when the reconcile starts.
test("FR-068 (seed 1083): the operation a resolved stale edit became keeps the path, so its content is offered", () => {
  const rig = Rig.synced().ready();
  const server = new ReconcileServer();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  rig.crash();
  rig.vault.userDelete(A_MD);
  rig.vault.takeEvents();
  rig.boot();
  rig.respondTransfer = serveContents(new Map([["R1", C1]]), {
    path: A_MD,
    revision: rev("R101"),
    content: C1,
    state: "deleted",
  });
  const before = rig.queue()[0]?.operationId;
  answerEdit(rig, true);
  serverDeletes(rig, 101);
  assert.equal(rig.bindingOf(F1) ?? null, null, "the tombstone has ended");
  const [item] = rig.queue();
  assert.notEqual(item?.operationId, before, "the stale edit was replaced");
  assert.equal(item?.contentHash, hashOf(C2));
  rejectIntoReconcile(rig);
  server.drive(rig, () => rig.state.phase.kind === "running");
  assert.deepEqual(offeredHashes(server), [`${A_MD}:${hashOf(C2)}:true`]);
  assert.equal(rig.read(A_MD), C2, "the queued content is back in the file");
});

// Near miss: the edit was acknowledged, so the server holds its content and nothing is offered.
test("FR-068: an acknowledged edit of a file the server then deleted is not offered again", () => {
  const rig = Rig.synced().ready();
  const server = new ReconcileServer();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  rig.crash();
  rig.vault.userDelete(A_MD);
  rig.vault.takeEvents();
  rig.boot();
  const ops = rig.lastOps();
  rig.input({
    kind: "response",
    response: pushResult(
      rig.counter(),
      ops.map((op) => ({
        operationId: op.operationId,
        outcome: "committed" as const,
        revision: rev("R101"),
        position: pos(101),
        file: F1,
        currentPath: A_MD,
        contentHash: hashOf(C2),
      })),
      pos(101),
    ),
  });
  serverDeletes(rig, 102);
  assert.notEqual(rig.bindingOf(F1)?.tombstone, false, "F1 is deleted: no live binding");
  rejectIntoReconcile(rig);
  server.drive(rig, () => rig.state.phase.kind === "running");
  assert.deepEqual(offeredHashes(server), [], "nothing is offered at the path");
});

// Near miss: a newer save of the same file replaced the queued edit, so only the newest content is
// offered, as before.
test("FR-068: when a newer queued edit of the file replaced an older one, only the newest content is offered", () => {
  const rig = Rig.synced().ready();
  const server = new ReconcileServer();
  rig.vault.userSave(A_MD, text(C2));
  rig.vault.userSave(A_MD, text(C3));
  rig.deliverEvents();
  rig.crash();
  rig.vault.userDelete(A_MD);
  rig.vault.takeEvents();
  rig.boot();
  answerEdit(rig, false);
  serverDeletes(rig, 101);
  assert.notEqual(rig.bindingOf(F1)?.tombstone, false, "F1 is deleted: no live binding");
  rig.input({ kind: "response", response: rejection(rig.counter(), "epoch-mismatch") });
  server.drive(rig, () => rig.state.phase.kind === "running");
  assert.deepEqual(offeredHashes(server), [`${A_MD}:${hashOf(C3)}:true`]);
});
