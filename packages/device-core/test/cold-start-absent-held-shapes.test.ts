/**
 * The situations in which a held file is absent from the listing of a resumed reconcile, beside the
 * one of seed 1961 (`cold-start-lost-delete-then-arrival.test.ts`): what the listing may say of the
 * file, and how long that stands (FR-119, FR-136, FR-066, owner decisions F, F2, AA and Y).
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { QueueItem, VaultPath } from "@obsidockd/protocol";
import type { DeviceEffect } from "#src/effects.js";
import { ReconcileServer, served } from "./cold-start-harness.js";
import {
  A_MD,
  B_MD,
  binding,
  C1,
  C2,
  C3,
  C9,
  entry,
  F1,
  fileId,
  hashOf,
  page,
  path,
  Rig,
  serveContents,
  text,
} from "./harness.js";

const Z_MD = path("notes/z.md");
const C_MD = path("notes/c.md");
const NOTES = path("notes");
const ARCHIVE = path("archive");

const inReconcile = (rig: Rig): boolean => rig.state.phase.kind === "cold-start";

function respondUntil(
  rig: Rig,
  server: ReconcileServer,
  stop: (effect: DeviceEffect) => boolean = () => false,
): DeviceEffect | null {
  rig.respondTransfer = (request) => server.transfer(request, rig);
  for (let guard = 0; guard < 200; guard++) {
    const stopped = rig.run(stop);
    if (stopped !== null) return stopped;
    if (rig.state.awaiting === null || !inReconcile(rig)) return null;
    rig.step({ kind: "response", response: server.respond(rig.lastSent()) });
  }
  throw new Error("the reconcile never settled");
}

function handEvents(rig: Rig): void {
  rig.vault.settle();
  for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
}

function missing(rig: Rig): [string, VaultPath][] {
  return rig
    .snapshot()
    .missing.map((m): [string, VaultPath] => [m.fileId, m.path])
    .sort(([a], [b]) => (a < b ? -1 : 1));
}

const onF1 = (q: QueueItem): boolean =>
  JSON.stringify(q, (_key, value) => (typeof value === "bigint" ? `${value}` : value)).includes(
    `"${F1}"`,
  );

/** F1 at `notes/b.md` and F3 at `notes/a.md` are bound by hash; it stops at F2's download. */
function bound(): { rig: Rig; server: ReconcileServer } {
  const rig = new Rig();
  const server = new ReconcileServer();
  server.files = [served("F1", B_MD, C1), served("F3", A_MD, C3), served("F2", Z_MD, C2)];
  rig.vault.seedFile(B_MD, text(C1));
  rig.vault.seedFile(A_MD, text(C3));
  rig.boot();
  const stopped = respondUntil(rig, server, (e) => e.kind === "transfer");
  assert.ok(stopped !== null, "the reconcile reached its download of F2");
  assert.ok((rig.bindingOf(F1)?.heldContentSeq ?? 0n) > 0n, "F1 is bound by hash");
  return { rig, server };
}

/** Runs the resumed reconcile until it has listed the vault and recorded what that says. */
function toListing(rig: Rig, server: ReconcileServer): void {
  const stopped = respondUntil(
    rig,
    server,
    (e) =>
      e.kind !== "device-commit" &&
      rig.state.phase.kind === "cold-start" &&
      rig.state.phase.work.listed !== null,
  );
  assert.ok(stopped !== null, "the resumed reconcile listed the vault");
}

/** Crashes, starts again and stops once the resumed reconcile has listed the vault. */
function resumeToListing(rig: Rig, server: ReconcileServer): void {
  rig.crash();
  rig.boot();
  assert.ok(inReconcile(rig), "the reconcile resumes");
  toListing(rig, server);
}

function finish(rig: Rig, server: ReconcileServer): void {
  respondUntil(rig, server);
  assert.equal(rig.state.phase.kind, "running", "the reconcile finished");
  rig.run();
  rig.answerPulls();
  rig.run();
}

test("a case-only rename whose event a crash lost: the listing has the file under another case, so it is not recorded missing there", () => {
  const { rig, server } = bound();
  rig.vault.userRename(B_MD, path("notes/B.md"));
  handEvents(rig);
  resumeToListing(rig, server);
  assert.deepEqual(missing(rig), []);
});

test("a case-only rename of the folder is judged the same way", () => {
  const { rig, server } = bound();
  rig.vault.userRenameFolder(NOTES, path("Notes"));
  handEvents(rig);
  resumeToListing(rig, server);
  assert.deepEqual(missing(rig), []);
});

test("near miss, decision F: a file moved while the reconcile ran, its event lost, is missing at the old path and a new file at the new one", () => {
  const { rig, server } = bound();
  rig.vault.userRename(B_MD, C_MD);
  handEvents(rig);
  resumeToListing(rig, server);
  assert.deepEqual(missing(rig), [[F1, B_MD]]);
  finish(rig, server);
  assert.deepEqual(missing(rig), [[F1, B_MD]]);
  assert.deepEqual(rig.queue().filter(onF1), [], "no move, edit or delete of F1");
  assert.deepEqual(
    server.offers.map((o) => [o.path, o.content.hash]),
    [[C_MD, hashOf(C1)]],
    "the moved file is offered as a new file",
  );
});

test("near miss: a folder moved while the reconcile ran, its event lost, leaves each member missing and moves none", () => {
  const { rig, server } = bound();
  rig.vault.userRenameFolder(NOTES, ARCHIVE);
  handEvents(rig);
  resumeToListing(rig, server);
  assert.deepEqual(missing(rig), [
    [F1, B_MD],
    ["F3", A_MD],
  ]);
  finish(rig, server);
  assert.deepEqual(rig.queue().filter(onF1), []);
});

test("near miss: a rename that waits at the listing is the user's move of the file", () => {
  const { rig, server } = bound();
  rig.crash();
  rig.boot();
  rig.vault.userRename(B_MD, C_MD);
  handEvents(rig);
  toListing(rig, server);
  assert.deepEqual(missing(rig), [], "the waiting rename says where the file went");
});

test("near miss: a folder rename that waits at the listing is the user's move of its files", () => {
  const { rig, server } = bound();
  rig.crash();
  rig.boot();
  rig.vault.userRenameFolder(NOTES, ARCHIVE);
  handEvents(rig);
  toListing(rig, server);
  assert.deepEqual(missing(rig), []);
});

/**
 * After a crash the user saves other content at F1's path; the resumed pass offers it, the server
 * keeps it as a copy, and F1 is marked to be fetched again, before the download.
 */
function offeredOver(rig: Rig, server: ReconcileServer): void {
  rig.crash();
  rig.vault.userSave(B_MD, text(C9));
  rig.vault.settle();
  rig.vault.takeEvents();
  server.decide = (offer) =>
    offer.path === B_MD ? server.conflictCopy(offer, F1) : server.commit(offer);
  rig.boot();
}

test("a held file the pass is to fetch again is written by its download, so its absence is not recorded", () => {
  const { rig, server } = bound();
  offeredOver(rig, server);
  const stopped = respondUntil(rig, server, () => rig.bindingOf(F1)?.needsCurrent === true);
  assert.ok(stopped !== null, "F1 is to be fetched");
  assert.ok((rig.bindingOf(F1)?.heldContentSeq ?? 0n) > 0n, "F1 was held");
  rig.vault.userDelete(B_MD);
  handEvents(rig);
  resumeToListing(rig, server);
  assert.deepEqual(missing(rig), [], "FR-066: the download writes it");
  finish(rig, server);
  assert.equal(rig.read(B_MD), C1);
  assert.deepEqual(missing(rig), []);
});

test("a file recorded missing at the listing is not missing once the pass has written it", () => {
  const { rig, server } = bound();
  rig.vault.userDelete(B_MD);
  handEvents(rig);
  resumeToListing(rig, server);
  assert.deepEqual(missing(rig), [[F1, B_MD]]);
  offeredOver(rig, server);
  let written = false;
  respondUntil(rig, server, (e) => {
    if (inReconcile(rig) && rig.read(B_MD) === C1 && rig.snapshot().intents.length === 0) {
      written = true;
    }
    return written && e.kind !== "device-commit";
  });
  assert.ok(written && inReconcile(rig), "F1's content stands at the path in the reconcile");
  assert.deepEqual(missing(rig), []);
});

/**
 * The pull's route. F1 is held at `notes/b.md`. A page's first entry is downloading when the
 * selective-sync rules change, so later events wait until they are read again. The user moves F1,
 * or its folder; a scan then finds its old path empty while the rename still waits, and the page's
 * second entry writes X there.
 */
function movedThenScanned(move: (rig: Rig) => void, evicted = false): Rig {
  const Y = fileId("Y1");
  const X = fileId("X1");
  const rig = new Rig();
  rig.seed([binding({ fileId: F1, path: B_MD })]);
  rig.vault.seedFile(B_MD, text(C1));
  rig.respondTransfer = serveContents(
    new Map([
      ["R101", C3],
      ["R102", C2],
    ]),
  );
  if (evicted) rig.vault.evict(B_MD);
  rig.boot();
  const stopped = rig.input(
    {
      kind: "response",
      response: page(rig.counter(), [
        entry({ seq: 101, file: Y, path: path("y.md"), content: C3, kind: "create" }),
        entry({ seq: 102, file: X, path: B_MD, content: C2, kind: "create" }),
      ]),
    },
    (e) => e.kind === "transfer",
  );
  assert.equal(stopped?.kind, "transfer", "Y's download is in flight");
  rig.step({ kind: "selective-sync-changed" });
  move(rig);
  handEvents(rig);
  rig.step({ kind: "scan-result", files: [] });
  rig.run();
  rig.deliverEvents();
  assert.equal(rig.read(B_MD), C2, "X's write found the path empty and landed");
  assert.equal(rig.bindingOf(X)?.path, B_MD);
  return rig;
}

test("FR-136: a rename of a held file that waits when a scan records it missing stays its move when a pulled write lands on the old path", () => {
  const rig = movedThenScanned((r) => r.vault.userRename(B_MD, C_MD));
  assert.equal(rig.read(C_MD), C1);
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["move"],
    "the user's move of F1 is sent as a move",
  );
  assert.ok(rig.queue().every(onF1));
  assert.deepEqual(missing(rig), [], "F1 is where the user moved it");
  assert.equal(rig.bindingOf(F1)?.path, C_MD);
});

test("FR-044, decision Y: a folder rename that waits when a scan records its member missing still carries the member", () => {
  const rig = movedThenScanned((r) => r.vault.userRenameFolder(NOTES, ARCHIVE));
  assert.equal(rig.read(path("archive/b.md")), C1);
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["folder-move"],
  );
  assert.deepEqual(missing(rig), []);
  assert.equal(rig.bindingOf(F1)?.path, path("archive/b.md"));
});

test("near miss, decision AA: a rename that arrived after the file was recorded missing is never its move", () => {
  const rig = movedThenScanned((r) => {
    r.vault.userSave(path("daily/b.md"), text(C9));
    r.vault.userRenameFolder(path("daily"), NOTES);
    r.vault.userRename(B_MD, C_MD);
  }, true);
  assert.equal(rig.read(C_MD), C9);
  assert.deepEqual(rig.queue().filter(onF1), []);
  assert.deepEqual(missing(rig), [[F1, B_MD]]);
});

test("decision F2: a folder that went away and came back brings no other file to a missing file's path", () => {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.evict(A_MD);
  rig.crash();
  rig.boot();
  rig.answerPulls();
  assert.deepEqual(missing(rig), [[F1, A_MD]]);
  rig.crash();
  rig.vault.userSave(A_MD, text(C3));
  rig.vault.settle();
  rig.vault.takeEvents();
  rig.boot((effect) => effect.kind === "vault-hash");
  rig.vault.userRenameFolder(NOTES, ARCHIVE);
  rig.vault.userRenameFolder(ARCHIVE, NOTES);
  handEvents(rig);
  rig.run();
  rig.answerPulls();
  assert.deepEqual(
    missing(rig),
    [],
    "the file put there while the device was down is F1 returning",
  );
  assert.deepEqual(
    rig
      .queue()
      .map((q) => q.kind)
      .filter((kind) => kind === "create"),
    [],
    "it is no new file",
  );
});
