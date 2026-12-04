/**
 * Seed 347 (INV-1 `bound-not-live`): one reconcile offers the local file at a path and the server
 * commits it as file L; a rollback then removes L, which the pass does not learn of, and another
 * file X comes to hold the path; the same pass offers a queued create's frozen content there and
 * the server answers `conflict-copy` naming X. The copy is made because X holds the path (Table K
 * row 5), so L does not. A binding the answer names, a binding of the manifest, and a binding made
 * after an old answer the server repeats, stand.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { FileId, OperationResult } from "@obsidockd/protocol";
import { isLive } from "../src/core.js";
import { ReconcileServer, served } from "./cold-start-harness.js";
import { A_MD, B_MD, C1, C2, C3, C9, F1, hashOf, pos, Rig, rejection, text } from "./harness.js";

const FX = "FX" as FileId;

/**
 * The local file at notes/b.md (C3) and a queued create there (C2) are offered, in that order. The
 * first is committed; `second` answers the queued one, given the file the first was committed as.
 */
function copyAfterCommit(
  second: (
    server: ReconcileServer,
    offer: Parameters<ReconcileServer["decide"]>[0],
    first: FileId,
  ) => OperationResult,
) {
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
    return second(server, offer, first);
  };
  rig.input({ kind: "response", response: rejection(rig.counter(), "epoch-mismatch") });
  server.drive(rig, () => rig.state.phase.kind === "running");
  assert.ok(first !== null, "the local file was committed");
  return { rig, server, first: first as FileId };
}

function liveAt(rig: Rig, at: string): string[] {
  return rig
    .snapshot()
    .bindings.filter((b) => isLive(b) && b.path === at)
    .map((b) => b.fileId);
}

test("FR-071, seed 347: a conflict copy naming another file at a path ends the binding this pass made there by an earlier offer", () => {
  const { rig, server } = copyAfterCommit((s, offer, first) => {
    // The rollback removed the committed file, and another device's file holds the path.
    s.files = s.files.filter((f) => f.file !== first);
    s.files.push(served(FX, "notes/b.md", C9, "RX", 119));
    return s.conflictCopy(offer, FX);
  });
  assert.equal(server.offers.length, 2, "both offers were sent");
  assert.deepEqual(liveAt(rig, B_MD), [], "no file the server lacks is bound at the path");
  assert.equal(rig.read(B_MD), C3, "the local file is kept");
});

test("FR-071 near miss: a conflict copy naming the file this pass bound at the path leaves it bound", () => {
  const { rig, first } = copyAfterCommit((s, offer, bound) => s.conflictCopy(offer, bound));
  assert.deepEqual(liveAt(rig, B_MD), [first]);
});

test("FR-071, seeds 227, 557 near miss: an old conflict-copy answer ends no binding made after it", () => {
  const { rig, first } = copyAfterCommit((s, offer) => ({
    ...s.conflictCopy(offer, FX),
    position: pos(110),
  }));
  assert.deepEqual(liveAt(rig, B_MD), [first], "the binding is of a later sequence");
});

test("FR-071 near miss: a manifest binding at the path is not ended by a conflict copy naming another file", () => {
  const rig = Rig.synced().ready();
  const server = new ReconcileServer();
  server.files = [served("F1", "notes/a.md", C1, "R1", 100)];
  server.held.set(hashOf(C2), C2);
  // A queued edit of C2; the file then holds the manifest's content again.
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  rig.vault.userSave(A_MD, text(C1));
  server.decide = (offer): OperationResult => server.conflictCopy(offer, FX);
  rig.input({ kind: "response", response: rejection(rig.counter(), "epoch-mismatch") });
  server.drive(rig, () => rig.state.phase.kind === "running");
  assert.equal(server.offers.length, 1, "the queued content was offered");
  assert.deepEqual(liveAt(rig, A_MD), [F1], "the manifest's file stays bound");
});
