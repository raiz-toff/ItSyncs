/**
 * Seeds 2590, 2152 (mixed, device C) and 2153 (mixed, device B): during a cold-start reconcile the
 * user moves the bound file N1 from `notes/x.md` to `inbox.md`, where the manifest lists the
 * server's F1. The reconcile downloads F1 over the bytes the rename brought there, so the waiting
 * rename is dropped and N1 is recorded missing at `notes/x.md` (seeds 630 and 410). The user had
 * meanwhile saved a new file at `notes/x.md`, and then deleted it (2590, 2152) or renamed a folder
 * holding it before deleting it (2153). Those events wait behind the dropped rename, so they are
 * about the new file: N1 had already left the path. Recorded from what stands at the path, the
 * delete named N1 and was sent as a delete of N1, which the user never asked for (FR-045, INV-3).
 * The events behind the dropped rename are marked as not being about N1 (`PendingEvent.spares`,
 * `PendingEvent.wrote`), as for a file the device put at the path itself (`forgetEventsAt`).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { ReconcileServer, served } from "./cold-start-harness.js";
import { C1, C2, C9, fileId, hashOf, path, Rig, text } from "./harness.js";

const X_MD = path("notes/x.md");
const Y_MD = path("inbox.md");
const B_MD = path("notes/b.md");
const N1 = fileId("N1");

/**
 * N1 offered and committed at `notes/x.md`; just before F1 is downloaded at `inbox.md`, the
 * user does `act` (all of it waits behind the reconcile).
 */
function duringDownload(act: (rig: Rig) => void): Rig {
  const rig = new Rig();
  const server = new ReconcileServer();
  server.files = [served("F1", "inbox.md", C1)];
  server.decide = (offer) =>
    offer.path === Y_MD ? server.conflictCopy(offer, fileId("F1")) : server.commit(offer);
  rig.vault.seedFile(X_MD, text(C2));
  rig.boot();
  rig.respondTransfer = (request) => server.transfer(request, rig);
  let acted = false;
  const n1Bound = () => rig.bindingOf(N1)?.path === X_MD;
  for (let guard = 0; guard < 200 && rig.state.phase.kind !== "running"; guard++) {
    if (rig.state.awaiting === null) break;
    rig.step({ kind: "response", response: server.respond(rig.lastSent()) });
    const write = rig.run(
      (e) => !acted && n1Bound() && e.kind === "vault-apply" && e.intent.path === Y_MD,
    );
    if (write !== null) {
      acted = true;
      act(rig);
    }
  }
  rig.run();
  assert.ok(acted, "the offer was committed as N1 and bound at notes/x.md");
  assert.equal(rig.state.phase.kind, "running");
  return rig;
}

function user(rig: Rig, ...steps: ((v: Rig["vault"]) => void)[]): void {
  for (const s of steps) {
    s(rig.vault);
    rig.deliverEvents();
  }
}

function onFile(rig: Rig, file: string) {
  return rig.queue().filter((q) => JSON.stringify(q.target).includes(`"${file}"`));
}

test("seed 2590: a delete at the source of a dropped rename, of a file saved there since, deletes nothing of the moved file", () => {
  const rig = duringDownload((r) =>
    user(
      r,
      (v) => v.userRename(X_MD, Y_MD),
      (v) => v.userSave(X_MD, text(C9)),
      (v) => v.userDelete(X_MD),
    ),
  );
  assert.equal(rig.read(Y_MD), C1, "the server's file is downloaded over the offered bytes");
  assert.equal(rig.read(X_MD), null);
  assert.equal(rig.bindingOf(N1)?.path, X_MD, "N1 stays bound where it was");
  assert.deepEqual(
    onFile(rig, N1).map((q) => q.kind),
    [],
    "no delete of N1: the user deleted only the new file",
  );
  assert.ok(rig.queue().every((q) => q.kind !== "delete"));
  assert.ok(
    rig.snapshot().missing.some((m) => m.fileId === N1 && m.path === X_MD),
    "N1 is still recorded missing there (FR-119)",
  );
});

test("seed 2153: a folder rename behind a dropped rename does not carry the file that rename moved, nor does a delete at its new path", () => {
  const ARCHIVE_X = path("archive/x.md");
  const rig = duringDownload((r) =>
    user(
      r,
      (v) => v.userRename(X_MD, Y_MD),
      (v) => v.userSave(X_MD, text(C9)),
      (v) => v.userRenameFolder(path("notes"), path("archive")),
      (v) => v.userDelete(ARCHIVE_X),
    ),
  );
  assert.equal(rig.read(ARCHIVE_X), null);
  assert.equal(rig.bindingOf(N1)?.path, X_MD, "N1 did not move with the folder: it was not in it");
  assert.deepEqual(
    onFile(rig, N1).map((q) => q.kind),
    [],
    "nothing is queued against N1",
  );
  assert.ok(rig.queue().every((q) => q.kind !== "delete"));
});

test("seed 2590, rename route: a rename from the source of a dropped rename moves the new file, never the moved one", () => {
  const Z_MD = path("notes/z.md");
  const rig = duringDownload((r) =>
    user(
      r,
      (v) => v.userRename(X_MD, Y_MD),
      (v) => v.userSave(X_MD, text(C9)),
      (v) => v.userRename(X_MD, Z_MD),
    ),
  );
  assert.equal(rig.read(Z_MD), C9);
  assert.equal(rig.bindingOf(N1)?.path, X_MD, "N1 stays bound where it was");
  assert.deepEqual(
    onFile(rig, N1).map((q) => q.kind),
    [],
    "nothing is queued against N1",
  );
  const recorded = rig.queue().filter((q) => q.contentHash === hashOf(C9));
  assert.deepEqual(
    recorded.map((q) => [q.kind, q.target.kind === "path" ? q.target.path : null]),
    [["create", Z_MD]],
    "the new file is a create where the user put it",
  );
});

// Near misses: these behave the same with and without the marks.

test("seed 2590 near miss: a rename that is not dropped is still the move of the file, and a delete of a file saved at its source since deletes nothing of it", () => {
  const rig = duringDownload((r) =>
    user(
      r,
      (v) => v.userRename(X_MD, B_MD),
      (v) => v.userSave(X_MD, text(C9)),
      (v) => v.userDelete(X_MD),
    ),
  );
  assert.equal(rig.bindingOf(N1)?.path, B_MD, "the user's move of N1 is recorded");
  assert.deepEqual(
    onFile(rig, N1).map((q) => q.kind),
    ["move"],
    "the delete is of the new file's queued create, never of N1",
  );
  assert.ok(!rig.snapshot().missing.some((m) => m.fileId === N1));
});

test("seed 2590 near miss: the user's own delete of the offered file, waiting behind the reconcile, is recorded as its delete", () => {
  const rig = duringDownload((r) => user(r, (v) => v.userDelete(X_MD)));
  assert.deepEqual(
    onFile(rig, N1).map((q) => q.kind),
    ["delete"],
    "the user deleted N1, and the device sends that",
  );
});

test("seed 2590 near miss: the user's delete of the moved file at its target, after a rename that is not dropped, is its delete", () => {
  const rig = duringDownload((r) =>
    user(
      r,
      (v) => v.userRename(X_MD, B_MD),
      (v) => v.userDelete(B_MD),
    ),
  );
  assert.deepEqual(
    onFile(rig, N1).map((q) => q.kind),
    ["move", "delete"],
    "the user moved and then deleted N1",
  );
});
