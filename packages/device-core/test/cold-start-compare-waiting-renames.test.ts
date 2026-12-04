/**
 * FR-136 (seed 1177, restore, 244 actions, device A): a cold-start reconcile reads a local file,
 * finds the manifest file's content and binds it. Vault events received before that read are still
 * waiting then, and describe earlier files at the path: a rename from it moved one of those, never
 * the file the read found there. Recorded for the bound file, it is a move the user never made. An
 * offer's read already had this rule (seed 77).
 *
 * Near miss: a rename received after the file was bound is the bound file's own move.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { QueueItem } from "@obsidockd/protocol";
import { ReconcileServer, served } from "./cold-start-harness.js";
import { A_MD, B_MD, C1, C9, F1, path, Rig, text } from "./harness.js";

const X_MD = path("notes/x.md");
const Y_MD = path("inbox.md");

/** Runs the reconcile, with `before` done while the device waits for the first manifest page. */
function reconcile(before: (rig: Rig) => void, afterBind: (rig: Rig) => void = () => {}): Rig {
  const rig = new Rig();
  const server = new ReconcileServer();
  server.files = [served("F1", A_MD, C1)];
  server.decide = (offer) => server.commit(offer);
  rig.vault.seedFile(A_MD, text(C9));
  rig.vault.seedFile(B_MD, text(C1));
  rig.boot();
  rig.respondTransfer = (request) => server.transfer(request, rig);
  before(rig);
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
  let acted = false;
  for (let guard = 0; guard < 200 && rig.state.phase.kind !== "running"; guard++) {
    if (rig.state.awaiting === null) break;
    rig.step({ kind: "response", response: server.respond(rig.lastSent()) });
    rig.run();
    const bound = rig.bindingOf(F1);
    if (!acted && bound !== undefined && !bound.needsCurrent) {
      acted = true;
      afterBind(rig);
      rig.vault.settle();
      for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
    }
  }
  rig.run();
  assert.equal(rig.state.phase.kind, "running");
  return rig;
}

const ofF1 = (q: QueueItem): boolean =>
  (q.target.kind === "file" && q.target.file === F1) ||
  (q.target.kind === "members" &&
    q.target.members.some((m) => m.target.kind === "file" && m.target.file === F1));

/** The user moves the old file away from A_MD and on, and the file with F1's content onto A_MD. */
function swapIn(rig: Rig): void {
  rig.vault.userRename(A_MD, X_MD);
  rig.vault.userRename(X_MD, Y_MD);
  rig.vault.userRename(B_MD, A_MD);
}

test("seed 1177: a rename received before the read that bound the file moved an earlier file", () => {
  const rig = reconcile(swapIn);
  assert.deepEqual(rig.queue().filter(ofF1), [], "the user never moved F1");
  assert.equal(rig.bindingOf(F1)?.path, A_MD);
  assert.equal(rig.read(A_MD), C1);
  assert.equal(rig.read(Y_MD), C9, "the old file is where the user put it");
});

test("seed 1177: a folder rename received before that read carries other files, not the bound one", () => {
  const rig = reconcile((r) => {
    r.vault.userRenameFolder(path("notes"), path("moved"));
    r.vault.seedFile(A_MD, text(C1));
  });
  assert.deepEqual(rig.queue().filter(ofF1), [], "the user never moved F1");
  assert.equal(rig.bindingOf(F1)?.path, A_MD);
});

test("near miss: a rename received after the file was bound is its own move", () => {
  const rig = reconcile(
    (r) => r.vault.userSave(A_MD, text(C1)),
    (r) => r.vault.userRename(A_MD, path("notes/later.md")),
  );
  assert.deepEqual(
    rig
      .queue()
      .filter(ofF1)
      .map((q) => q.kind),
    ["move"],
  );
  assert.equal(rig.bindingOf(F1)?.path, path("notes/later.md"));
});
