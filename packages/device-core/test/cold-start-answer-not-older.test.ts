/**
 * Seeds 227 and 557 (restore profile): a queued create or edit stays frozen across cold-start
 * restarts, and a later reconcile gets the server's original `committed` answer for it (an old
 * revision and sequence). The manifest already bound the file at its newer revision, so the answer
 * must not move the binding back: the file holds the server's current content, never older bytes.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { OperationResult } from "@obsidockd/protocol";
import { ReconcileServer, served } from "./cold-start-harness.js";
import {
  A_MD,
  B_MD,
  C1,
  C2,
  C3,
  E2,
  F1,
  hashOf,
  pos,
  Rig,
  rejection,
  rev,
  text,
} from "./harness.js";

/** The frozen offer of C2 is answered as the old committed operation of F1 at `answerSeq`. */
function staleAnswer(answerSeq: number, manifestSeq: number, restored = false) {
  const rig = Rig.synced().ready();
  const server = new ReconcileServer();
  if (restored) {
    server.epoch = E2;
    server.snapshot = pos(manifestSeq, `c${manifestSeq}`, E2);
  }
  server.files = [served("F1", "notes/a.md", C3, "R3", manifestSeq)];
  server.held.set(hashOf(C2), C2);
  server.decide = (offer): OperationResult => ({
    operationId: offer.operationId,
    outcome: "committed",
    revision: rev("R2", server.epoch),
    position: pos(answerSeq, `c${answerSeq}`, server.epoch),
    file: F1,
    currentPath: A_MD,
    contentHash: offer.content.hash,
  });
  const inner = server.transfer.bind(server);
  server.transfer = (request, r) => {
    if (request.kind === "download" && "revision" in request.source) {
      if (request.source.revision.revision === "R2") {
        const bytes = text(C2);
        return {
          version: 1,
          epoch: server.epoch,
          signedEpoch: null,
          requestCounter: null,
          kind: "download",
          hash: hashOf(C2),
          offset: request.offset,
          totalSize: bytes.length,
          bytes: Buffer.from(bytes.slice(request.offset, request.offset + request.length)).toString(
            "base64",
          ),
        };
      }
    }
    return inner(request, r);
  };
  // The queued edit of C2 is frozen; the user then removes the file (no event is read yet).
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  rig.vault.userDelete(A_MD);
  rig.input({ kind: "response", response: rejection(rig.counter(), "epoch-mismatch") });
  server.drive(rig, () => rig.state.phase.kind === "running");
  return { rig, server };
}

test("FR-068, seeds 227, 557: an old committed answer for a frozen offer does not roll the file back", () => {
  const { rig } = staleAnswer(110, 130);
  assert.equal(rig.read(A_MD), C3, "the file holds the server's current content");
  assert.equal(rig.bindingOf(F1)?.base.revision, "R3");
  assert.equal(rig.bindingOf(F1)?.appliedSeq, 130n);
  assert.deepEqual(rig.queue(), [], "the queued item ended");
});

// Near miss: an answer newer than the manifest's binding still advances it.
test("FR-068: a committed answer newer than the binding advances it", () => {
  const { rig } = staleAnswer(150, 130);
  assert.equal(rig.bindingOf(F1)?.base.revision, "R2");
  assert.equal(rig.bindingOf(F1)?.appliedSeq, 150n);
  assert.equal(rig.read(A_MD), C2);
});

// Near miss: a first-time answer for a file the manifest does not list binds it.
test("FR-068: a committed answer for a file with no binding binds it", () => {
  const rig = Rig.synced().ready();
  const server = new ReconcileServer();
  server.files = [served("F9", "notes/other.md", C1, "R9")];
  server.held.set(hashOf(C2), C2);
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  rig.vault.userDelete(A_MD);
  rig.input({ kind: "response", response: rejection(rig.counter(), "epoch-mismatch") });
  server.drive(rig, () => rig.state.phase.kind === "running");
  const created = server.files.find((f) => f.content === C2);
  assert.ok(created !== undefined);
  assert.equal(rig.bindingOf(created.file)?.base.revision, created.revision);
  assert.equal(rig.read(A_MD), C2, "the frozen content is written");
});

// Near miss: after an owner restore the epoch is new and every sequence is small again. The old
// binding (at sequence 100 under the first epoch) is gone, so nothing in it looks later: the device
// ends with the restored server's content, whichever way the answer's sequence compares.
test("FR-068, FR-085: after a restore the device takes the restored server's content, not the old binding", () => {
  const { rig } = staleAnswer(40, 50, true);
  assert.equal(rig.read(A_MD), C3);
  assert.equal(rig.bindingOf(F1)?.base.revision, "R3");
});

test("FR-085: after a restore an answer newer than the restored file still advances its binding", () => {
  const { rig } = staleAnswer(60, 50, true);
  assert.equal(rig.bindingOf(F1)?.base.revision, "R2");
  assert.equal(rig.read(A_MD), C2);
});

// Near miss: a restore that puts the file back to an older revision at a smaller sequence, with
// nothing queued: the device ends with the server's content.
test("FR-085: after an owner restore to an older revision the device binds the restored revision at its smaller sequence", () => {
  const rig = Rig.synced().ready();
  const server = new ReconcileServer();
  server.epoch = E2;
  server.snapshot = pos(50, "c50", E2);
  server.files = [served("F1", "notes/a.md", C1, "R0", 50)];
  rig.vault.userSave(B_MD, text(C2));
  rig.deliverEvents();
  rig.input({ kind: "response", response: rejection(rig.counter(), "epoch-mismatch") });
  server.drive(rig, () => rig.state.phase.kind === "running");
  assert.equal(rig.read(A_MD), C1);
  assert.equal(rig.bindingOf(F1)?.base.revision, "R0");
  assert.equal(rig.bindingOf(F1)?.appliedSeq, 50n);
});
