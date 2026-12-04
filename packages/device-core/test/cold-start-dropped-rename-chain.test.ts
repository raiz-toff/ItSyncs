/**
 * FR-119, FR-136, owner decisions J and AK (seeds 4842, 5200 and 4230). During a cold-start reconcile
 * the user moves the bound file N1 from `notes/x.md` to `notes/b.md` and on to `inbox.md`, where the
 * reconcile downloads the server's F1 over the bytes it offered. The last rename is dropped. N1 is
 * still bound at `notes/x.md`, and the rename to `notes/b.md`, recorded alone, put it there as if it
 * stood there. It is recorded as the user's move of a file that has left again, so N1 is reported
 * missing at `notes/b.md`, and what the user put there since is never N1's.
 *
 * Seed 4230: the reconcile had written another file where N1 stood before the rename was dropped. The
 * file the rename moved is N1, not the written one, and N1 is the one reported missing.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { ReconcileServer, served } from "./cold-start-harness.js";
import { C1, C2, C3, C9, fileId, hashOf, path, Rig, text } from "./harness.js";

const X_MD = path("notes/x.md");
const B_MD = path("notes/b.md");
const INBOX = path("inbox.md");
const DAILY_X = path("daily/x.md");
const N1 = fileId("N1");

/** N1 is offered and committed at notes/x.md; just before F1 is written at inbox.md the user acts. */
function duringDownload(...steps: ((v: Rig["vault"]) => void)[]): Rig {
  const rig = new Rig();
  const server = new ReconcileServer();
  server.files = [served("F1", "inbox.md", C1)];
  server.decide = (offer) =>
    offer.path === INBOX ? server.conflictCopy(offer, fileId("F1")) : server.commit(offer);
  rig.vault.seedFile(X_MD, text(C2));
  rig.boot();
  rig.respondTransfer = (request) => server.transfer(request, rig);
  let acted = false;
  for (let guard = 0; guard < 200 && rig.state.phase.kind !== "running"; guard++) {
    if (rig.state.awaiting === null) break;
    rig.step({ kind: "response", response: server.respond(rig.lastSent()) });
    const write = rig.run(
      (e) =>
        !acted &&
        rig.bindingOf(N1)?.path === X_MD &&
        e.kind === "vault-apply" &&
        e.intent.path === INBOX,
    );
    if (write !== null) {
      acted = true;
      for (const step of steps) step(rig.vault);
      rig.deliverEvents();
    }
  }
  rig.run();
  assert.ok(acted, "the offer was committed as N1 and bound at notes/x.md");
  assert.equal(rig.state.phase.kind, "running");
  return rig;
}

const onFile = (rig: Rig, file: string) =>
  rig
    .queue()
    .filter((q) => JSON.stringify(q.target).includes(`"${file}"`))
    .map((q) => q.kind);

const missing = (rig: Rig) => rig.snapshot().missing.map((m) => [m.fileId, m.path]);

test("seeds 4842, 5200: a file moved twice, whose second rename is dropped, is missing where the first put it", () => {
  const rig = duringDownload(
    (v) => v.userRename(X_MD, B_MD),
    (v) => v.userRename(B_MD, INBOX),
  );
  assert.equal(rig.read(INBOX), C1, "the server's file is downloaded over the offered bytes");
  assert.equal(rig.bindingOf(N1)?.path, B_MD, "the user's first move is recorded");
  assert.deepEqual(onFile(rig, N1), ["move"]);
  assert.deepEqual(missing(rig), [[N1, B_MD]], "and the file is not there any more");
});

test("seeds 4842, 5200: a file the user saves and deletes at the path between is never the moved file", () => {
  const rig = duringDownload(
    (v) => v.userRename(X_MD, B_MD),
    (v) => v.userRename(B_MD, INBOX),
    (v) => v.userSave(B_MD, text(C9)),
    (v) => v.userDelete(B_MD),
  );
  assert.equal(rig.read(B_MD), null);
  assert.deepEqual(onFile(rig, N1), ["move"], "no delete of N1");
  assert.deepEqual(missing(rig), [[N1, B_MD]]);
});

test("seeds 4842, 5200: a file the user saves at the path between is a new file", () => {
  const rig = duringDownload(
    (v) => v.userRename(X_MD, B_MD),
    (v) => v.userRename(B_MD, INBOX),
    (v) => v.userSave(B_MD, text(C9)),
  );
  assert.equal(rig.read(B_MD), C9);
  assert.deepEqual(onFile(rig, N1), ["move"]);
  const created = rig.queue().filter((q) => q.contentHash === hashOf(C9));
  assert.deepEqual(
    created.map((q) => q.kind),
    ["create"],
  );
});

test("seeds 4842, 5200 near miss: a second rename to another path is still the user's move of the file", () => {
  const Z_MD = path("notes/z.md");
  const rig = duringDownload(
    (v) => v.userRename(X_MD, B_MD),
    (v) => v.userRename(B_MD, Z_MD),
  );
  assert.equal(rig.bindingOf(N1)?.path, Z_MD);
  assert.deepEqual(onFile(rig, N1), ["move", "move"]);
  assert.deepEqual(missing(rig), []);
});

test("seed 410 near miss: one rename onto the download's path is dropped as before", () => {
  const rig = duringDownload((v) => v.userRename(X_MD, INBOX));
  assert.equal(rig.bindingOf(N1)?.path, X_MD);
  assert.deepEqual(onFile(rig, N1), []);
  assert.deepEqual(missing(rig), [[N1, X_MD]]);
});

/**
 * Seed 4230: the folder `notes` is renamed to `daily` while the reconcile runs. The manifest lists F2
 * at notes/x.md, which the reconcile writes there once the folder has left, and then F1 at daily/x.md,
 * which it downloads over the bytes the folder brought.
 */
function folderMovedBeforeBoth(): Rig {
  const rig = new Rig();
  const server = new ReconcileServer();
  server.files = [served("F2", "notes/x.md", C3), served("F1", "daily/x.md", C1)];
  server.decide = (offer) =>
    offer.path === DAILY_X ? server.conflictCopy(offer, fileId("F1")) : server.commit(offer);
  rig.vault.seedFile(X_MD, text(C2));
  rig.boot();
  rig.respondTransfer = (request) => server.transfer(request, rig);
  let renamed = false;
  for (let guard = 0; guard < 200 && rig.state.phase.kind !== "running"; guard++) {
    if (rig.state.awaiting === null) break;
    rig.step({ kind: "response", response: server.respond(rig.lastSent()) });
    const bound = rig.run(() => !renamed && rig.bindingOf(N1)?.path === X_MD);
    if (bound !== null) {
      renamed = true;
      rig.vault.userRenameFolder(path("notes"), path("daily"));
      rig.deliverEvents();
      rig.run();
    }
  }
  rig.run();
  assert.ok(renamed, "the offer was committed as N1 and bound at notes/x.md");
  assert.equal(rig.state.phase.kind, "running");
  return rig;
}

test("seed 4230: the file a folder's rename took is missing, though another was written where it stood first", () => {
  const rig = folderMovedBeforeBoth();
  assert.equal(rig.read(DAILY_X), C1, "the server's file is downloaded there");
  assert.equal(rig.read(X_MD), C3, "the other server file is written where the folder was");
  assert.deepEqual(missing(rig), [[N1, X_MD]]);
  assert.deepEqual(onFile(rig, N1), [], "nothing is queued against it");
  assert.deepEqual(onFile(rig, "F2"), [], "and the written file did not move");
});
