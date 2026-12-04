/**
 * FR-136, FR-119 (seeds 692 and 913): a user's rename of a bound file waits behind a cold-start
 * reconcile. Before the reconcile's download of the server's F1 is written at the rename's target,
 * the renamed file has left that path again (the user deleted it, or moved its folder on), so the
 * download finds the path empty and writes F1 there. The write came after the rename event. When
 * the rename is recorded, the renamed file is therefore not at its target: the bytes there are
 * the device's own write of F1. They are never recorded as the renamed file's content, F1 holds
 * the path, and the renamed file follows the events that took it on from there.
 *
 * Near misses: the same events arriving after the write are the user's (owner decision Q).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { neverHeld } from "#src/core.js";
import type { DeviceEffect } from "#src/effects.js";
import { ReconcileServer, served } from "./cold-start-harness.js";
import {
  A_MD,
  B_MD,
  binding,
  C1,
  C2,
  C9,
  F1,
  fileId,
  hashOf,
  path,
  Rig,
  rev,
  text,
} from "./harness.js";

const D_B_MD = path("daily/b.md");
const INBOX = path("inbox.md");
const NOTES = path("notes");
const DAILY = path("daily");
const N1 = fileId("N1");

const isDownload = (e: DeviceEffect): boolean =>
  e.kind === "transfer" && e.request.kind === "download";

/**
 * The server holds F1 (C1) at notes/b.md and the user a file of their own (C2) at `start`, which
 * the reconcile offers and binds as N1. While the download of F1 is under way, after notes/b.md
 * was checked empty, `act` makes the user's changes; their events wait behind the reconcile.
 */
function eventsWaitBehindADownload(
  start: typeof INBOX,
  act: (rig: Rig) => void,
  copyOffersAt: typeof INBOX | null = null,
): Rig {
  const rig = new Rig();
  const server = new ReconcileServer();
  server.files = [served("F1", "notes/b.md", C1)];
  server.decide = (offer) =>
    offer.path === copyOffersAt ? server.conflictCopy(offer, F1) : server.commit(offer);
  rig.vault.seedFile(start, text(C2));
  rig.boot();
  rig.respondTransfer = (request) => server.transfer(request, rig);
  let acted = false;
  for (let guard = 0; guard < 200 && rig.state.phase.kind !== "running"; guard++) {
    if (rig.state.awaiting === null) break;
    rig.step({ kind: "response", response: server.respond(rig.lastSent()) });
    const write = rig.run((e) => !acted && rig.bindingOf(N1)?.path === start && isDownload(e));
    if (write !== null) {
      acted = true;
      act(rig);
      rig.run();
    }
  }
  rig.run();
  assert.ok(acted, "N1 was bound before F1 was downloaded");
  assert.equal(rig.state.phase.kind, "running");
  // The echo of the device's own write of F1, and anything else the vault still has to report.
  rig.deliverEvents();
  return rig;
}

function editsOf(rig: Rig, content: string): unknown[] {
  return rig
    .queue()
    .filter((q) => q.contentHash === hashOf(content))
    .map((q) => [q.kind, q.target]);
}

function assertHolds(rig: Rig, file: typeof F1, at: typeof B_MD, content: string): void {
  const b = rig.bindingOf(file);
  assert.ok(b !== undefined && b.tombstone !== true, `${file} is bound`);
  assert.equal(b.path, at, `${file} is bound at ${at}`);
  assert.ok(!neverHeld(b), `${file} holds its local file`);
  assert.equal(b.needsCurrent, false, `${file} is current`);
  assert.equal(rig.read(at), content);
  assert.ok(
    !rig.snapshot().missing.some((m) => m.fileId === file),
    `${file} is not reported missing`,
  );
}

test("seed 692: a save deferred past a rename onto a path the reconcile then wrote is no edit of the renamed file", () => {
  const rig = eventsWaitBehindADownload(D_B_MD, (r) => {
    r.vault.userSave(D_B_MD, text(C9));
    r.deliverEvents(isDownload);
    r.vault.userRename(D_B_MD, B_MD);
    r.deliverEvents(isDownload);
    r.vault.userDelete(B_MD);
    r.deliverEvents(isDownload);
  });
  assert.deepEqual(editsOf(rig, C1), [], "F1's downloaded bytes are no edit of any file");
  assertHolds(rig, F1, B_MD, C1);
  const kinds = rig
    .queue()
    .filter((q) => JSON.stringify(q.target).includes('"N1"'))
    .map((q) => q.kind);
  assert.deepEqual(kinds, ["move", "delete"], "the user's move and delete of N1 are recorded");
  assert.ok(
    !rig.snapshot().missing.some((m) => m.fileId === N1),
    "the deleted file is not reported missing",
  );
});

test("seed 692: the renamed file that left its target with no event is reported missing there, and the written file holds the path", () => {
  const rig = eventsWaitBehindADownload(D_B_MD, (r) => {
    r.vault.userRename(D_B_MD, B_MD);
    r.deliverEvents(isDownload);
    r.vault.evict(B_MD);
  });
  assert.deepEqual(editsOf(rig, C1), [], "F1's downloaded bytes are no edit of any file");
  assertHolds(rig, F1, B_MD, C1);
  assert.equal(rig.bindingOf(N1)?.path, B_MD, "N1 is bound where the user moved it");
  assert.deepEqual(
    rig.snapshot().missing.filter((m) => m.fileId === N1),
    [{ fileId: N1, path: B_MD, holdId: null }],
    "N1 is reported missing there (FR-119)",
  );
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["move"],
    "only the user's move is queued; no delete is inferred (FR-045)",
  );
});

test("seed 913: a file renamed onto a path and moved on with its folder before the reconcile wrote there follows the folder, and the echo of the write is no edit of it", () => {
  const rig = eventsWaitBehindADownload(INBOX, (r) => {
    r.vault.userRename(INBOX, B_MD);
    r.deliverEvents(isDownload);
    r.vault.userRenameFolder(NOTES, DAILY);
    r.deliverEvents(isDownload);
  });
  assert.deepEqual(editsOf(rig, C1), [], "F1's downloaded bytes are no edit of any file");
  assertHolds(rig, F1, B_MD, C1);
  assertHolds(rig, N1, D_B_MD, C2);
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.contentHash]),
    [
      ["move", null],
      ["folder-move", null],
    ],
    "the user's two moves of N1 are queued, and no new file is made of its bytes",
  );
});

test("seed 913: a file renamed onto a path and moved on with its folder before the reconcile replaced a later file there follows the folder", () => {
  const rig = eventsWaitBehindADownload(
    INBOX,
    (r) => {
      r.vault.userRename(INBOX, B_MD);
      r.deliverEvents(isDownload);
      r.vault.userRenameFolder(NOTES, DAILY);
      r.deliverEvents(isDownload);
      // A new file of the user's where the folder was: the reconcile offers it, the server keeps
      // it as a conflict copy, and F1 is downloaded over it.
      r.vault.userSave(B_MD, text(C9));
      r.deliverEvents(isDownload);
    },
    B_MD,
  );
  assert.deepEqual(editsOf(rig, C1), [], "F1's downloaded bytes are no edit of any file");
  assertHolds(rig, F1, B_MD, C1);
  assertHolds(rig, N1, D_B_MD, C2);
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.contentHash]),
    [
      ["move", null],
      ["folder-move", null],
    ],
    "the user's two moves of N1 are queued",
  );
});

test("seed 913: a file renamed onto a path and renamed on before the reconcile wrote there follows its second rename", () => {
  const rig = eventsWaitBehindADownload(INBOX, (r) => {
    r.vault.userRename(INBOX, B_MD);
    r.deliverEvents(isDownload);
    r.vault.userSave(B_MD, text(C9));
    r.deliverEvents(isDownload);
    r.vault.userRename(B_MD, A_MD);
    r.deliverEvents(isDownload);
  });
  assert.deepEqual(editsOf(rig, C1), [], "F1's downloaded bytes are no edit of any file");
  assertHolds(rig, F1, B_MD, C1);
  assertHolds(rig, N1, A_MD, C9);
  assert.deepEqual(
    rig
      .queue()
      .map((q) => [q.kind, q.target.kind === "file" ? q.target.file : null, q.contentHash]),
    [
      ["move", null, null],
      ["move", null, null],
      ["edit", N1, hashOf(C9)],
    ],
    "the save made at the passed path is N1's edit, read where N1 is now",
  );
});

test("seed 763: an earlier rename onto the path whose file left again, before a later rename that also vacated it, is no move of the file the reconcile wrote", () => {
  const rig = eventsWaitBehindADownload(INBOX, (r) => {
    r.vault.userRename(INBOX, B_MD);
    r.deliverEvents(isDownload);
    r.vault.userRename(B_MD, INBOX);
    r.deliverEvents(isDownload);
    r.vault.userRename(INBOX, B_MD);
    r.deliverEvents(isDownload);
    r.vault.userDelete(B_MD);
    r.deliverEvents(isDownload);
  });
  assert.deepEqual(editsOf(rig, C1), [], "F1's downloaded bytes are no edit of any file");
  assertHolds(rig, F1, B_MD, C1);
});

// Near misses: the user's events arrive after the device's write, so they describe the vault
// after it.

/** The reconcile has ended: N1 (C2) is bound at `start` and F1 (C1) is written at notes/b.md. */
function reconciled(start: typeof INBOX): Rig {
  const rig = new Rig();
  const server = new ReconcileServer();
  server.files = [served("F1", "notes/b.md", C1)];
  rig.vault.seedFile(start, text(C2));
  rig.boot();
  server.drive(rig, () => rig.state.phase.kind === "running");
  rig.run();
  rig.deliverEvents();
  assert.equal(rig.read(B_MD), C1);
  assert.equal(rig.bindingOf(N1)?.path, start);
  assert.deepEqual(rig.queue(), []);
  return rig;
}

test("near miss: a rename onto the written file's path that arrives after the write makes the renamed file hold the path (decision Q)", () => {
  const rig = reconciled(D_B_MD);
  rig.vault.evict(B_MD);
  rig.vault.userRename(D_B_MD, B_MD);
  rig.deliverEvents();
  const n1 = rig.bindingOf(N1);
  assert.equal(n1?.path, B_MD);
  assert.ok(n1 !== undefined && !neverHeld(n1));
  assert.ok(neverHeld(rig.bindingOf(F1) as never), "F1 holds nothing at the path");
  assert.deepEqual(rig.snapshot().missing, []);
});

test("near miss: a user save after the write, of exactly the written file's content, is an edit of the file the user moved there", () => {
  const rig = reconciled(D_B_MD);
  rig.vault.evict(B_MD);
  rig.vault.userRename(D_B_MD, B_MD);
  rig.deliverEvents();
  rig.vault.userSave(B_MD, text(C1));
  rig.deliverEvents();
  assert.deepEqual(editsOf(rig, C1), [["edit", { kind: "file", file: N1 }]]);
});

test("near miss: a save of the written file's content that arrives after the write, deferred past a later rename, is the renamed file's edit", () => {
  const rig = reconciled(D_B_MD);
  rig.vault.userDelete(B_MD);
  rig.vault.userSave(D_B_MD, text(C1));
  rig.vault.userRename(D_B_MD, B_MD);
  rig.deliverEvents();
  assert.deepEqual(editsOf(rig, C1), [["edit", { kind: "file", file: N1 }]]);
  assert.equal(rig.bindingOf(N1)?.path, B_MD);
});

// Decision Q, seed 364: the user moves a file onto the path of another synced file.

const X1 = fileId("X1");

test("near miss, decision Q (seed 364): a file moved onto another synced file's path holds it, and its later save there is its own edit", () => {
  const rig = new Rig();
  rig.seed([
    binding({ fileId: F1, path: A_MD }),
    binding({ fileId: X1, path: B_MD, base: rev("R2"), baseHash: hashOf(C2) }),
  ]);
  rig.vault.seedFile(A_MD, text(C1));
  rig.vault.seedFile(B_MD, text(C2));
  rig.ready();
  rig.vault.evict(B_MD);
  rig.vault.userRename(A_MD, B_MD);
  rig.deliverEvents();
  assert.ok(neverHeld(rig.bindingOf(X1) as never), "X1 holds nothing at the path");
  rig.vault.userSave(B_MD, text(C9));
  rig.deliverEvents();
  assert.deepEqual(editsOf(rig, C9), [["edit", { kind: "file", file: F1 }]]);
  rig.vault.userSave(B_MD, text(C2));
  rig.deliverEvents();
  assert.deepEqual(
    editsOf(rig, C2),
    [["edit", { kind: "file", file: F1 }]],
    "a save of exactly X1's content is still the moved file's edit",
  );
});
