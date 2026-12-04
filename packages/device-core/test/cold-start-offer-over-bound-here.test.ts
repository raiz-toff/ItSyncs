/**
 * Seed 347 at 217 actions (INV-7 `conflicting-link`): one reconcile offers the local file at a path
 * and the server commits it as file L; a rollback then removes L, which the pass does not learn of;
 * the same pass offers a queued create's frozen content at the path and the server commits a new
 * file S there. The server commits a new file at a path only when no live file is there (Table K
 * row 7), so L no longer holds the path and S does. A binding of the manifest, or at another path,
 * stands.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { FileId, OperationResult } from "@obsidockd/protocol";
import { isLive } from "../src/core.js";
import { ReconcileServer, served } from "./cold-start-harness.js";
import {
  A_MD,
  B_MD,
  C1,
  C2,
  C3,
  fileId,
  hashOf,
  pos,
  Rig,
  rejection,
  rev,
  text,
} from "./harness.js";

/** The local file at notes/b.md (C3) and a queued create there (C2) are offered, in that order. */
function twoOffersAt(rollbackBetween: boolean) {
  const rig = Rig.synced().ready();
  const server = new ReconcileServer();
  server.files = [served("F1", "notes/a.md", C1, "R1", 100)];
  server.held.set(hashOf(C2), C2);
  server.held.set(hashOf(C3), C3);
  rig.vault.userSave(B_MD, text(C2));
  rig.deliverEvents();
  rig.vault.userSave(B_MD, text(C3));
  let n = 0;
  server.decide = (offer): OperationResult => {
    n += 1;
    if (n === 2 && rollbackBetween) {
      server.files = server.files.filter((f) => f.content !== C3);
    }
    return server.commit(offer);
  };
  rig.input({ kind: "response", response: rejection(rig.counter(), "epoch-mismatch") });
  server.drive(rig, () => rig.state.phase.kind === "running");
  return { rig, server };
}

test("FR-071, seed 347: a new file committed at a path ends the binding this pass made there by an earlier offer", () => {
  const { rig, server } = twoOffersAt(true);
  const bindings = rig
    .snapshot()
    .bindings.filter((b) => isLive(b) && b.path === B_MD)
    .map((b) => b.fileId);
  assert.equal(server.offers.length >= 2, true, "both offers were sent");
  assert.equal(bindings.length, 1, `one live binding holds the path, saw ${bindings.join()}`);
  const holder = server.files.find((f) => f.path === B_MD);
  assert.ok(holder !== undefined);
  assert.equal(bindings[0], holder.file, "the new file holds the path");
});

test("FR-071 near miss: a manifest binding at the path is not ended by a committed offer there", () => {
  const rig = Rig.synced().ready();
  const server = new ReconcileServer();
  server.files = [served("F1", "notes/a.md", C1, "R1", 100)];
  server.held.set(hashOf(C2), C2);
  rig.vault.userSave(B_MD, text(C2));
  rig.deliverEvents();
  rig.vault.userSave(A_MD, text(C3));
  rig.input({ kind: "response", response: rejection(rig.counter(), "epoch-mismatch") });
  server.drive(rig, () => rig.state.phase.kind === "running");
  assert.ok(rig.bindingOf("F1" as never) !== null, "the manifest's file stays bound");
});

/**
 * Seed 2745 (crash-heavy, device C): the second offer was answered long before, and its file has been
 * deleted since; the server repeats that answer from its record. It proves nothing of the file this
 * pass bound at the path from a later sequence, which is live there. An answer at a later sequence ends
 * that binding (the first test above).
 */
function oldSecondAnswer() {
  const rig = Rig.synced().ready();
  const server = new ReconcileServer();
  server.files = [served("F1", "notes/a.md", C1, "R1", 100)];
  server.held.set(hashOf(C2), C2);
  server.held.set(hashOf(C3), C3);
  rig.vault.userSave(B_MD, text(C2));
  rig.deliverEvents();
  rig.vault.userSave(B_MD, text(C3));
  let first: FileId | null = null;
  server.decide = (offer): OperationResult => {
    if (first === null) {
      const committed = server.commit(offer);
      first = committed.file ?? null;
      return committed;
    }
    return {
      operationId: offer.operationId,
      outcome: "committed",
      revision: rev("OR"),
      position: pos(110),
      file: fileId("OLD"),
      currentPath: offer.path,
      contentHash: offer.content.hash,
    };
  };
  rig.input({ kind: "response", response: rejection(rig.counter(), "epoch-mismatch") });
  server.drive(rig, () => rig.state.phase.kind === "running");
  assert.ok(first !== null, "the local file was committed");
  const bound = rig.bindingOf(first as FileId);
  return bound !== undefined && isLive(bound) && bound.path === B_MD;
}

test("FR-071, seed 2745: an old committed answer ends no binding this pass made at a later sequence", () => {
  assert.equal(oldSecondAnswer(), true);
});
