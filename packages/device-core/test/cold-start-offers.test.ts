import assert from "node:assert/strict";
import test from "node:test";
import type { ReconcileOffer } from "@obsidockd/protocol";
import { ReconcileServer, served } from "./cold-start-harness.js";
import {
  A_MD,
  C1,
  C2,
  C3,
  fileId,
  hashOf,
  path,
  pos,
  Rig,
  rejection,
  rev,
  text,
} from "./harness.js";

const F1 = fileId("F1");

/** The offers the server decided, once each: a repeat after an upload keeps its ID (FR-025). */
function distinct(server: ReconcileServer): ReconcileOffer[] {
  return [...new Map(server.offers.map((o) => [o.operationId, o])).values()];
}

function lostWith(local: string): { rig: Rig; server: ReconcileServer } {
  const rig = new Rig();
  rig.vault.seedFile(A_MD, text(local));
  const server = new ReconcileServer();
  return { rig, server };
}

test("SP-129, FR-071: a differing local file is offered, and after conflict-copy the path takes the server's content", () => {
  const { rig, server } = lostWith(C2);
  server.files = [served("F1", "notes/a.md", C1)];
  server.decide = (offer) => server.conflictCopy(offer, F1);
  rig.boot();
  server.drive(rig, () => rig.state.phase.kind === "running");
  const [offer] = distinct(server);
  assert.equal(offer?.path, A_MD);
  assert.equal(offer?.content.hash, hashOf(C2));
  assert.equal(offer?.fromQueuedOperation, false);
  assert.ok(
    server.files.some((f) => f.content === C2),
    "C2 is a new file at the copy path",
  );
  assert.equal(rig.read(A_MD), C1);
  assert.equal(rig.bindingOf(F1)?.needsCurrent, false);
});

test("SP-131: matched-history replaces the local file with the server's current content", () => {
  const { rig, server } = lostWith(C2);
  server.files = [served("F1", "notes/a.md", C3, "R3")];
  server.held.set(hashOf(C2), C2);
  server.decide = (offer) => ({
    operationId: offer.operationId,
    outcome: "matched-history",
    revision: rev("R3"),
    contentHash: hashOf(C3),
    file: F1,
    currentPath: A_MD,
  });
  rig.boot();
  server.drive(rig, () => rig.state.phase.kind === "running");
  assert.equal(distinct(server).length, 1);
  assert.equal(server.files.length, 1, "no copy is created");
  assert.equal(rig.read(A_MD), C3);
});

test("SP-130, SP-134: committed binds the local file as a new file with no further transfer", () => {
  const { rig, server } = lostWith(C2);
  rig.boot();
  server.drive(rig, () => rig.state.phase.kind === "running");
  const created = server.files[0];
  assert.ok(created !== undefined);
  const bound = rig.bindingOf(created.file);
  assert.equal(bound?.path, A_MD);
  assert.equal(bound?.baseHash, hashOf(C2));
  assert.equal(bound?.needsCurrent, false);
  assert.notEqual(bound?.lastAck, null, "its own entry is skipped when it is pulled");
  assert.equal(rig.read(A_MD), C2);
});

test("SP-137, FR-068: queued content equal to the local file is offered once, from a queued operation", () => {
  const rig = Rig.synced().ready();
  const server = new ReconcileServer();
  server.files = [served("F1", "notes/a.md", C1, "R1")];
  server.decide = (offer) => server.conflictCopy(offer, F1);
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  rig.input({ kind: "response", response: rejection(rig.counter(), "epoch-mismatch") });
  const before = rig.sent.length;
  server.drive(rig, () => rig.state.phase.kind === "running");
  assert.ok(
    rig.sent.slice(before).every((r) => r.kind !== "push"),
    "O1 is never retried",
  );
  const offers = distinct(server);
  assert.deepEqual(
    offers.map((o) => [o.content.hash, o.fromQueuedOperation]),
    [[hashOf(C2), true]],
  );
  assert.ok(
    server.files.some((f) => f.content === C2),
    "C2 is preserved under keep both",
  );
  assert.deepEqual(rig.queue(), [], "O1 leaves the queue when the reconcile finishes");
});

test("SP-138: frozen content and newer local content are both offered and both reach the server", () => {
  const rig = Rig.synced().ready();
  const server = new ReconcileServer();
  server.files = [served("F1", "notes/a.md", C1, "R1")];
  server.decide = (offer) => server.conflictCopy(offer, F1);
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  // The local file changes after O1 froze C2; that change is not recorded before the rejection.
  rig.vault.userSave(A_MD, text(C3));
  rig.input({ kind: "response", response: rejection(rig.counter(), "epoch-mismatch") });
  server.drive(rig, () => rig.state.phase.kind === "running");
  const offered = distinct(server).map((o) => [o.content.hash, o.fromQueuedOperation]);
  assert.deepEqual(
    offered.sort(),
    [
      [hashOf(C2), true],
      [hashOf(C3), false],
    ].sort(),
  );
  assert.ok(server.files.some((f) => f.content === C2));
  assert.ok(server.files.some((f) => f.content === C3));
});

test("FR-073, SP-144, C4: a reconcile resumed after a crash does not offer a decided offer again", () => {
  const rig = new Rig();
  const server = new ReconcileServer();
  for (const name of ["a", "b", "c", "d"]) rig.vault.seedFile(path(`notes/${name}.md`), text(name));
  rig.boot();
  // Two offers are decided, then the device crashes between offers.
  server.drive(rig, () => (rig.snapshot().state.coldStart?.decidedOffers.length ?? 0) >= 2);
  const decided = rig.snapshot().state.coldStart?.decidedOffers ?? [];
  rig.crash();
  rig.boot();
  server.drive(rig, () => rig.state.phase.kind === "running");
  const paths = distinct(server).map((o) => o.path);
  assert.equal(new Set(paths).size, paths.length, "no path is offered twice for one content");
  assert.equal(server.files.length, 4, "exactly one copy of each offered content");
  assert.ok(decided.length >= 1);
  const sync = rig.snapshot().state;
  assert.equal(sync.coldStart, null);
  assert.deepEqual(
    sync.cursor,
    pos(120),
    "epoch, lineage and cursor are saved together at the end",
  );
});

test("SP-143, FR-071: content changed before the replace step is not replaced and is offered", () => {
  const { rig, server } = lostWith(C2);
  server.files = [served("F1", "notes/a.md", C1)];
  server.decide = (offer) => server.conflictCopy(offer, F1);
  rig.boot();
  rig.respondTransfer = (request) => server.transfer(request, rig);
  // Answer until the offer of C2 is decided and the device is about to replace the file.
  for (let guard = 0; guard < 50 && rig.state.awaiting !== null; guard++) {
    rig.step({ kind: "response", response: server.respond(rig.lastSent()) });
    if (rig.run((e) => e.kind === "vault-apply") !== null) break;
  }
  assert.equal(rig.open?.kind, "vault-apply");
  assert.equal(rig.read(A_MD), C2, "SP-142: the local file still holds the offered content");
  rig.vault.userSave(A_MD, text(C3));
  rig.run();
  server.drive(rig, () => rig.state.phase.kind === "running");
  const offered = distinct(server).map((o) => o.content.hash);
  assert.deepEqual(offered, [hashOf(C2), hashOf(C3)]);
  assert.ok(
    server.files.some((f) => f.content === C3),
    "C3 is preserved",
  );
});

// Seed 476 at 20 actions (device B): the first pass of a reconcile commits the local file as a new
// file N and binds it as held; the device crashes before the reconcile finishes, and while it is
// down the user saves other content there. The resumed reconcile offers that content, which ends as
// a conflict copy of N. The content is preserved in the copy, so the path takes N's current content
// (Table K row 5, FR-071), and the device never sends the copied bytes again as an edit of N.
test("FR-071, FR-073: after a resumed reconcile's conflict copy, a path bound in the first pass takes the server's content", () => {
  const rig = new Rig();
  rig.vault.seedFile(A_MD, text(C2));
  rig.vault.seedFile(path("notes/b.md"), text(C1));
  const server = new ReconcileServer();
  rig.boot();
  server.drive(rig, () =>
    (rig.snapshot().state.coldStart?.decidedOffers ?? []).some((d) => d.path === A_MD),
  );
  const created = server.files.find((f) => f.path === A_MD);
  assert.ok(created !== undefined, "the first pass commits notes/a.md as a new file");
  assert.equal(rig.bindingOf(created.file)?.needsCurrent, false);
  rig.crash();
  rig.vault.userSave(A_MD, text(C3));
  rig.vault.settle();
  rig.vault.takeEvents();
  server.decide = (offer) =>
    offer.path === A_MD ? server.conflictCopy(offer, created.file) : server.commit(offer);
  rig.boot();
  server.drive(rig, () => rig.state.phase.kind === "running");
  assert.ok(
    server.files.some((f) => f.file !== created.file && f.content === C3),
    "C3 is preserved in the conflict copy",
  );
  assert.equal(rig.read(A_MD), C2, "the path takes the server's current content");
  assert.deepEqual(rig.queue(), [], "the copied bytes are not queued again as an edit");
});

// Seeds 625 and 185: the manifest was read before the server deleted F1, so the server answers the
// offer of the local file at F1's path with a new file there (Table K row 7). The local file is
// that new file. F1, which the device never held, must not be written over it (rule 2a, FR-049,
// owner decision B): the device then removed the file when F1's delete arrived and took the echo
// of its own removal for the user's delete of the new file.
test("FR-071, FR-049: a local file committed as a new file at a manifest file's path is never overwritten by that file", () => {
  const { rig, server } = lostWith(C2);
  server.files = [served("F1", "notes/a.md", C1)];
  rig.boot();
  server.drive(rig, () => rig.state.phase.kind === "running");
  const created = server.files.find((f) => f.file !== F1);
  assert.ok(created !== undefined, "the offer is committed as a new file");
  assert.equal(created.path, A_MD);
  assert.equal(rig.read(A_MD), C2, "the user's file keeps its content");
  const writes = rig.emitted.filter(
    (e) => e.kind === "vault-apply" && e.intent.action === "write" && e.intent.path === A_MD,
  );
  assert.deepEqual(writes, [], "nothing is written at the path");
  const bound = rig.bindingOf(created.file);
  assert.equal(bound?.path, A_MD);
  assert.equal(bound?.baseHash, hashOf(C2));
  assert.equal(bound?.needsCurrent, false);
  const waiting = rig.bindingOf(F1);
  assert.equal(waiting?.needsCurrent, true, "F1 is still to be fetched, where the server holds it");
  assert.equal(waiting?.lastAck, null);
  assert.deepEqual(rig.snapshot().blocked, [], "a never-held file gets no item (decision B)");
});

// Near miss: with the offered content preserved only as a conflict copy elsewhere, the file at the
// path is still the manifest's, and the download replaces the local file (SP-129).
test("FR-071: a manifest file whose path holds content preserved as a copy elsewhere is still written there", () => {
  const { rig, server } = lostWith(C2);
  server.files = [served("F1", "notes/a.md", C1)];
  server.decide = (offer) => server.conflictCopy(offer, F1);
  rig.boot();
  server.drive(rig, () => rig.state.phase.kind === "running");
  assert.equal(rig.read(A_MD), C1);
  assert.equal(rig.bindingOf(F1)?.needsCurrent, false);
});
