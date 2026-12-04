/**
 * FR-068, owner decision J (seed 336): while a reconcile runs, the user deletes the local file at
 * `notes/y.md` and renames the file at `notes/x.md`, the server's F1, onto its path. The reconcile
 * reads F1's bytes at `notes/y.md`, offers them there and the server commits them as a new file
 * N1. The moved file ends as two files with the same content, and the local file at `notes/y.md` is
 * N1. The rename still waits. Recorded once the reconcile is done, it moved F1 onto the path N1
 * holds: the server refused the move, N1 was marked as holding nothing there, and the user's later
 * saves of N1's file were sent as edits of F1.
 *
 * The rename moved the bytes that are now N1's, so it is dropped, as when a download replaces them
 * (decision AK). F1 stays bound at `notes/x.md` with no local file, recorded missing (FR-119).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { VaultPath } from "@obsidockd/protocol";
import { ReconcileServer, served } from "./cold-start-harness.js";
import { C1, C2, C3, C9, F1, fileId, hashOf, path, Rig, rev, text } from "./harness.js";

const X_MD = path("notes/x.md");
const Y_MD = path("notes/y.md");
const N1 = fileId("N1");

/** `act` runs when F1 is bound at `notes/x.md`, before `notes/y.md` is read and offered. */
function reconcile(act: (rig: Rig) => void, offeredAs: (at: VaultPath) => boolean = () => false) {
  const rig = new Rig();
  const server = new ReconcileServer();
  server.files = [served("F1", "notes/x.md", C2)];
  server.decide = (offer) =>
    offeredAs(offer.path)
      ? {
          operationId: offer.operationId,
          outcome: "already-present",
          file: F1,
          currentPath: offer.path,
          revision: rev("F1R"),
          contentHash: offer.content.hash,
        }
      : server.commit(offer);
  rig.vault.seedFile(X_MD, text(C2));
  rig.vault.seedFile(Y_MD, text(C9));
  rig.boot();
  rig.respondTransfer = (request) => server.transfer(request, rig);
  let acted = false;
  for (let guard = 0; guard < 200 && rig.state.phase.kind !== "running"; guard++) {
    if (rig.state.awaiting === null) break;
    rig.step({ kind: "response", response: server.respond(rig.lastSent()) });
    const read = rig.run(
      (e) =>
        !acted &&
        e.kind === "device-commit" &&
        e.transaction.state === undefined &&
        e.transaction.putBindings?.[0]?.fileId === F1,
    );
    if (read !== null) {
      acted = true;
      act(rig);
      rig.deliverEvents();
    }
  }
  rig.run();
  assert.ok(acted, "F1 was bound");
  assert.equal(rig.state.phase.kind, "running");
  return { rig, server };
}

const moved = (rig: Rig): void => {
  rig.vault.userDelete(Y_MD);
  rig.vault.userRename(X_MD, Y_MD);
};

test("decision J (seed 336): a rename that brought the bytes an offer committed as a new file is dropped", () => {
  const { rig, server } = reconcile(moved);
  assert.ok(server.offers.some((o) => o.path === Y_MD && o.content.hash === hashOf(C2)));
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    [],
    "no move of F1 and no delete",
  );
  assert.equal(rig.bindingOf(F1)?.path, X_MD, "F1 stays bound where it was");
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: X_MD, holdId: null }]);
  const n1 = rig.bindingOf(N1);
  assert.equal(n1?.path, Y_MD);
  assert.equal(n1?.needsCurrent, false, "the local file there is N1");
  assert.equal(rig.read(Y_MD), C2);
});

test("decision J (seed 336): a later save of the file is the new file's, never an edit of the renamed one", () => {
  const { rig } = reconcile(moved);
  rig.vault.userSave(Y_MD, text(C3));
  rig.deliverEvents();
  const edit = rig.queue().find((q) => q.contentHash === hashOf(C3));
  assert.equal(edit?.kind, "edit");
  assert.deepEqual(edit?.target, { kind: "file", file: N1 });
});

test("decision J (seed 336): a file the user then moves onto the renamed file's old path is a new file", () => {
  const { rig } = reconcile((r) => {
    moved(r);
    r.vault.userSave(path("notes/w.md"), text(C3));
    r.vault.userRename(path("notes/w.md"), X_MD);
  });
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: X_MD, holdId: null }]);
  assert.equal(rig.read(X_MD), C3);
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.contentHash]),
    [["create", hashOf(C3)]],
    "nothing is queued against F1",
  );
});

test("decision J (seed 336): a delete of a file the user saved at the old path since deletes nothing of F1", () => {
  const { rig } = reconcile((r) => {
    moved(r);
    r.vault.userSave(X_MD, text(C3));
    r.vault.userDelete(X_MD);
  });
  assert.deepEqual(rig.queue(), []);
  assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: X_MD, holdId: null }]);
});

test("near miss: a rename made after the offer read the path is recorded, as the move of the new file", () => {
  const { rig } = reconcile(() => {});
  rig.vault.userRename(Y_MD, path("notes/z.md"));
  rig.deliverEvents();
  assert.equal(rig.bindingOf(N1)?.path, path("notes/z.md"));
  assert.equal(rig.queue().filter((q) => q.kind === "move").length, 1);
  assert.equal(rig.bindingOf(F1)?.path, X_MD);
});

test("near miss: a rename to another path, waiting while the offer is decided, is still F1's move", () => {
  const { rig } = reconcile((r) => r.vault.userRename(X_MD, path("notes/z.md")));
  assert.equal(rig.bindingOf(F1)?.path, path("notes/z.md"));
  assert.equal(rig.queue().filter((q) => q.kind === "move").length, 1);
  assert.deepEqual(rig.snapshot().missing, []);
});

test("near miss (seed 763): an offer bound to the moved file itself keeps its rename", () => {
  const { rig } = reconcile(moved, (at) => at === Y_MD);
  assert.equal(rig.bindingOf(F1)?.path, Y_MD);
  assert.deepEqual(rig.snapshot().missing, []);
  assert.equal(rig.read(Y_MD), C2);
});

test("near miss: a file the user moved on from the offered path again is still where the user put it", () => {
  const { rig } = reconcile((r) => {
    moved(r);
    r.vault.userRename(Y_MD, path("notes/z.md"));
    r.vault.userSave(Y_MD, text(C1));
  });
  assert.equal(rig.read(path("notes/z.md")), C2);
  assert.equal(rig.read(Y_MD), C1);
  assert.equal(rig.bindingOf(F1)?.path, path("notes/z.md"), "both renames are F1's");
  assert.equal(rig.bindingOf(N1)?.path, Y_MD);
});
