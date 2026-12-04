/**
 * Seed 410 (mixed, 191 actions, device A): during a cold-start reconcile the user moves the bound
 * file N1 from `notes/x.md` to `notes/y.md`, where the manifest lists the server's F1, then saves a
 * new file elsewhere and moves it onto `notes/x.md`. All of it waits behind the reconcile. The
 * reconcile finds N1's bytes at `notes/y.md`, offers them, and downloads F1 over them, so the
 * waiting rename of N1 is dropped (FR-136, FR-071, seed 630). N1 stays bound at `notes/x.md` with
 * no local file there, and with nothing recording that, the new file's bytes at `notes/x.md` were
 * queued as an edit of N1 (INV-7 G3). The device records N1 missing at `notes/x.md` (FR-119), so
 * the new file is a create (decision AA).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { ReconcileServer, served } from "./cold-start-harness.js";
import { A_MD, C1, C2, C3, C9, fileId, hashOf, path, Rig, text } from "./harness.js";

const X_MD = path("notes/x.md");
const Y_MD = path("notes/y.md");
const N1 = fileId("N1");

/** N1 offered at `notes/x.md`, then moved to `to`; with `newFile`, a new file is moved onto x. */
function movedOntoADownloadPath(to: typeof Y_MD, newFile: boolean, alsoAtX = false): Rig {
  const rig = new Rig();
  const server = new ReconcileServer();
  server.files = [served("F1", "notes/y.md", C1)];
  // Seed 368: the manifest also lists a server file at the path the offered file is moved from,
  // and the user moves the offered file before any download, so that file is written there first.
  if (alsoAtX) server.files.unshift(served("F2", "notes/x.md", C3));
  server.decide = (offer) =>
    offer.path === Y_MD ? server.conflictCopy(offer, fileId("F1")) : server.commit(offer);
  rig.vault.seedFile(X_MD, text(C2));
  rig.boot();
  rig.respondTransfer = (request) => server.transfer(request, rig);
  let renamed = false;
  const n1Bound = () => rig.bindingOf(N1)?.path === X_MD;
  for (let guard = 0; guard < 200 && rig.state.phase.kind !== "running"; guard++) {
    if (rig.state.awaiting === null) break;
    rig.step({ kind: "response", response: server.respond(rig.lastSent()) });
    // Just before the download is written, the user moves the offered file onto its path.
    const write = rig.run(
      (e) =>
        !renamed && n1Bound() && (alsoAtX || (e.kind === "vault-apply" && e.intent.path === Y_MD)),
    );
    if (write !== null) {
      renamed = true;
      rig.vault.userRename(X_MD, to);
      rig.deliverEvents();
      if (newFile) {
        rig.vault.userSave(A_MD, text(C9));
        rig.deliverEvents();
        rig.vault.userRename(A_MD, X_MD);
        rig.deliverEvents();
      }
    }
  }
  rig.run();
  assert.ok(renamed, "the offer was committed as N1 and bound at notes/x.md");
  assert.equal(rig.state.phase.kind, "running");
  return rig;
}

test("seed 410: a file moved onto the path of a file whose waiting rename the download dropped is a new file", () => {
  const rig = movedOntoADownloadPath(Y_MD, true);
  assert.equal(rig.read(Y_MD), C1, "the server's file is downloaded over the offered bytes");
  assert.equal(rig.bindingOf(N1)?.path, X_MD, "N1 stays bound where it was");
  assert.ok(
    rig.snapshot().missing.some((m) => m.fileId === N1 && m.path === X_MD),
    "its local file is gone, which the device records (FR-119)",
  );
  const onN1 = rig.queue().filter((q) => JSON.stringify(q.target).includes("N1"));
  assert.deepEqual(
    onN1.map((q) => q.kind),
    [],
    "nothing is queued against N1",
  );
  const recorded = rig.queue().filter((q) => q.contentHash === hashOf(C9));
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]?.kind, "create", "the moved file is a new file");
  assert.equal(rig.read(X_MD), C9);
});

test("seed 368: the file a dropped rename moved is recorded missing also when the reconcile wrote another file at its old path", () => {
  const rig = movedOntoADownloadPath(Y_MD, false, true);
  assert.equal(rig.read(Y_MD), C1, "the server's file is downloaded over the offered bytes");
  assert.equal(rig.read(X_MD), C3, "the other server file is written where the path was empty");
  assert.ok(
    (rig.bindingOf(fileId("F2"))?.localOrder ?? 0) > (rig.bindingOf(N1)?.localOrder ?? 0),
    "the written file holds the path the moved file left",
  );
  assert.equal(rig.bindingOf(fileId("F2"))?.path, X_MD);
  assert.equal(rig.bindingOf(N1)?.path, X_MD, "N1 stays bound where it was");
  assert.deepEqual(
    rig.snapshot().missing.map((m) => [m.fileId, m.path]),
    [[N1, X_MD]],
    "N1's local file is gone, which the device records (FR-119); F2 is not missing",
  );
  assert.ok(rig.queue().every((q) => q.kind !== "delete" && q.kind !== "move"));
});

test("seed 410 near miss: a rename to another path, waiting while the reconcile downloads, is still a move of the renamed file", () => {
  const rig = movedOntoADownloadPath(path("notes/b.md"), false);
  assert.equal(rig.bindingOf(N1)?.path, path("notes/b.md"), "the offered file follows its rename");
  assert.ok(!rig.snapshot().missing.some((m) => m.fileId === N1));
});

/**
 * Seed 913 (mixed, 150 actions, device C): the same with a folder. The user renames the folder
 * `notes`, holding the bound files at `notes/x.md` and `notes/a.md`, to `daily`, where the
 * manifest lists the server's F1 at `daily/x.md`. The reconcile downloads F1 over the bytes the
 * folder brought there and the waiting folder rename leaves that file out (`forgetBroughtTo`),
 * while the other file moves with the folder. The file left out stays bound at `notes/x.md` with
 * no local file there, which the device records as a missing item (FR-119). The manifest also
 * lists the server's F2 at `notes/x.md`; the reconcile writes it there once the path is empty, so
 * no scan finds the path empty, and F2 holds it.
 */
function folderMovedOntoADownloadPath(): Rig {
  const DAILY_X = path("daily/x.md");
  const rig = new Rig();
  const server = new ReconcileServer();
  server.files = [served("F1", "daily/x.md", C1), served("F2", "notes/x.md", C3)];
  server.decide = (offer) =>
    offer.path === DAILY_X ? server.conflictCopy(offer, fileId("F1")) : server.commit(offer);
  rig.vault.seedFile(X_MD, text(C2));
  rig.vault.seedFile(A_MD, text(C9));
  rig.boot();
  rig.respondTransfer = (request) => server.transfer(request, rig);
  let renamed = false;
  const bound = () =>
    [X_MD, A_MD].every((at) =>
      rig.snapshot().bindings.some((b) => b.path === at && b.fileId.startsWith("N")),
    );
  for (let guard = 0; guard < 200 && rig.state.phase.kind !== "running"; guard++) {
    if (rig.state.awaiting === null) break;
    rig.step({ kind: "response", response: server.respond(rig.lastSent()) });
    const write = rig.run(
      (e) => !renamed && bound() && e.kind === "vault-apply" && e.intent.path === DAILY_X,
    );
    if (write !== null) {
      renamed = true;
      rig.vault.userRenameFolder(path("notes"), path("daily"));
      rig.deliverEvents();
    }
  }
  rig.run();
  assert.ok(renamed, "both offers were committed and bound under notes");
  assert.equal(rig.state.phase.kind, "running");
  return rig;
}

test("seed 913: a file whose folder's waiting rename the download left it out of is recorded missing at its source", () => {
  const rig = folderMovedOntoADownloadPath();
  assert.equal(rig.read(path("daily/x.md")), C1, "the server's file is downloaded there");
  assert.equal(rig.read(X_MD), C3, "the server's other file is written where the folder was");
  const left = rig
    .snapshot()
    .bindings.filter((b) => b.path === X_MD && b.tombstone !== true && b.fileId !== fileId("F2"));
  assert.equal(left.length, 1, "the file left out stays bound where it was");
  const file = left[0]?.fileId;
  assert.deepEqual(
    rig.snapshot().missing.filter((m) => m.path === X_MD),
    [{ fileId: file, path: X_MD, holdId: null }],
    "its local file is gone, which the device records (FR-119)",
  );
  const onIt = rig.queue().filter((q) => JSON.stringify(q.target).includes(`"${file}"`));
  assert.deepEqual(
    onIt.map((q) => q.kind),
    [],
    "nothing is queued against it",
  );
  assert.ok(
    rig.snapshot().bindings.some((b) => b.path === path("daily/a.md")),
    "the other file moved with the folder",
  );
});
