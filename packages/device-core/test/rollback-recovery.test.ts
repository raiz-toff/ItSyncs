/**
 * Recovering acknowledged content after a server rollback (FR-085, T173).
 *
 * The device acknowledged content, and the server was then restored to a state that no longer holds
 * it, under a new epoch. The device notices through its next request and recovers through its
 * cold-start reconcile, which offers that content as a local file. The server, scripted by the
 * cold-start harness, lacks the bytes, so the offer is answered `content-missing`, the device
 * uploads them, and the repeated offer is decided. The content is then reachable on the server as a
 * current file or a conflict copy (SP-168), and the local file is replaced only after an
 * acknowledging outcome (FR-071).
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { FileId, ReconcileOffer, Response, SequencedRequest } from "@obsidockd/protocol";
import { ReconcileServer, served } from "./cold-start-harness.js";
import {
  A_MD,
  B_MD,
  binding,
  C1,
  C2,
  C3,
  E1,
  E2,
  F1,
  fileId,
  hashOf,
  pos,
  Rig,
  rejection,
  rev,
  seq,
  syncState,
  text,
} from "./harness.js";

const B1 = fileId("B1");

/** A synced device whose bindings name the acknowledged revisions, and the files it holds. */
function acknowledged(
  files: readonly { file: FileId; path: typeof A_MD; content: string; at: number }[],
): Rig {
  const rig = new Rig();
  const head = Math.max(...files.map((f) => f.at));
  rig.seed(
    files.map((f) =>
      binding({
        fileId: f.file,
        path: f.path,
        base: rev(`R-${f.at}`),
        baseHash: hashOf(f.content),
        heldContentSeq: seq(f.at),
        appliedSeq: seq(f.at),
        lastAck: { revisionId: rev(`R-${f.at}`).revision, seq: seq(f.at) },
      }),
    ),
    syncState({ cursor: pos(head), seen: pos(head) }),
  );
  for (const f of files) rig.vault.seedFile(f.path, text(f.content));
  return rig;
}

/** The server restored to head 100 under E2: F at notes/a.md holds C1, and nothing else is held. */
function restored(): ReconcileServer {
  const server = new ReconcileServer();
  server.epoch = E2;
  server.snapshot = pos(100, "c100", E2);
  server.head = pos(100, "c100", E2);
  server.files = [served("F1", "notes/a.md", C1, "R1", 100)];
  return server;
}

/** The offers the server decided, once each: a repeat after an upload keeps its ID (FR-025). */
function distinct(server: ReconcileServer): ReconcileOffer[] {
  return [...new Map(server.offers.map((o) => [o.operationId, o])).values()];
}

/** The device's next request meets the new epoch, so it reconciles and the run settles. */
function noticeAndReconcile(rig: Rig, server: ReconcileServer): void {
  rig.boot();
  assert.equal(rig.lastSent().kind, "pull");
  rig.input({ kind: "response", response: rejection(rig.counter(), "epoch-mismatch") });
  assert.equal(rig.state.phase.kind, "cold-start");
  server.drive(rig, () => rig.state.phase.kind === "running");
  assert.equal(rig.state.phase.kind, "running", "the reconcile finished");
}

test("SP-168, FR-085: an acknowledged edit the rollback removed comes back as a conflict copy", () => {
  const rig = acknowledged([{ file: F1, path: A_MD, content: C2, at: 110 }]);
  const server = restored();
  server.decide = (offer) => server.conflictCopy(offer, F1);
  noticeAndReconcile(rig, server);

  const [offer, ...others] = distinct(server);
  assert.equal(others.length, 0, "one offer");
  assert.equal(offer?.path, A_MD);
  assert.equal(offer?.content.hash, hashOf(C2));
  assert.equal(offer?.fromQueuedOperation, false);
  assert.deepEqual(server.uploads, [hashOf(C2)], "the server lacked C2, so A uploaded it");
  assert.equal(server.held.get(hashOf(C2)), C2, "the uploaded bytes are C2");
  const copy = server.files.find((f) => f.file !== F1);
  assert.equal(copy?.content, C2, "C2 is reachable on the server as a conflict copy");
  assert.equal(server.files.find((f) => f.file === F1)?.content, C1, "F keeps the server's C1");
  // FR-071: after the acknowledging outcome, the path takes the server's current content.
  assert.equal(rig.read(A_MD), C1);
  assert.equal(rig.bindingOf(F1)?.baseHash, hashOf(C1));
  assert.equal(rig.snapshot().state.epoch?.epoch, E2);
});

test("FR-085: an acknowledged create the rollback removed comes back as a current file", () => {
  const rig = acknowledged([
    { file: F1, path: A_MD, content: C1, at: 100 },
    { file: B1, path: B_MD, content: C2, at: 110 },
  ]);
  const server = restored();
  noticeAndReconcile(rig, server);

  const offers = distinct(server);
  assert.deepEqual(
    offers.map((o) => [o.path, o.content.hash]),
    [[B_MD, hashOf(C2)]],
    "only the file the server lacks is offered; F is bound by hash",
  );
  const created = server.files.find((f) => f.path === B_MD);
  assert.equal(created?.content, C2, "C2 is a current file at notes/b.md again");
  const bound = rig.bindingOf(created.file);
  assert.equal(bound?.baseHash, hashOf(C2));
  assert.equal(bound?.needsCurrent, false);
  assert.equal(rig.read(B_MD), C2, "the local file is unchanged");
  assert.equal(rig.read(A_MD), C1);
  assert.equal(
    rig.transfers.filter((t) => t.kind === "download").length,
    0,
    "nothing is downloaded: F is bound by hash and B is the local file",
  );
});

test("FR-085, FR-075: content committed by a reconcile and then rolled back is offered again", () => {
  // A device that lost its store holds two files the server has never seen.
  const rig = new Rig();
  rig.vault.seedFile(A_MD, text(C2));
  rig.vault.seedFile(B_MD, text(C3));
  const server = new ReconcileServer();
  server.files = [];
  rig.boot();
  // The first offer is uploaded and committed under E1.
  server.drive(rig, () => server.files.length === 1);
  const first = server.files[0];
  assert.ok(first !== undefined);
  assert.equal(server.epoch, E1);

  // The server is restored to before that commit, under E2, and no longer holds the content.
  server.epoch = E2;
  server.files = [];
  server.held.clear();
  server.snapshot = pos(100, "c100", E2);
  server.head = pos(100, "c100", E2);
  const offeredBefore = server.offers.length;
  server.drive(rig, () => rig.state.phase.kind === "running");

  assert.equal(server.begins.length, 2, "the reconcile started again under E2");
  const again = server.offers.slice(offeredBefore);
  assert.ok(
    again.some((o) => o.path === first.path && o.content.hash === hashOf(first.content)),
    "the content committed under E1 is offered again",
  );
  for (const [at, content] of [
    [A_MD, C2],
    [B_MD, C3],
  ] as const) {
    assert.equal(
      server.files.find((f) => f.path === at)?.content,
      content,
      `${at} is reachable on the server under E2`,
    );
    assert.equal(rig.read(at), content, `${at} is unchanged on the device`);
  }
  assert.equal(rig.snapshot().state.epoch?.epoch, E2);
});

test("SP-306, FR-085: after cursor-outside-history and the restore hold, the acknowledged edit is restored", () => {
  const rig = acknowledged([{ file: F1, path: A_MD, content: C2, at: 110 }]);
  const server = restored();
  // Until the owner confirms the restore, the server is held and answers sync-unavailable.
  server.epoch = E1;
  let held = true;
  server.override = (request: SequencedRequest): Response | null =>
    held ? rejection(request.nonce.counter, "sync-unavailable", "restore-suspected") : null;
  server.decide = (offer) => server.conflictCopy(offer, F1);

  rig.boot();
  rig.input({ kind: "response", response: rejection(rig.counter(), "cursor-outside-history") });
  assert.equal(rig.state.phase.kind, "cold-start");
  server.drive(rig);
  assert.equal(rig.lastSent().kind, "cold-start-begin");
  assert.equal(server.offers.length, 0, "nothing is offered while the server is held");
  assert.equal(rig.read(A_MD), C2, "A's file still holds C2");

  // The owner confirms the restore: a new epoch, and the hold ends.
  held = false;
  server.epoch = E2;
  rig.input({ kind: "timer", purpose: "retry" });
  server.drive(rig, () => rig.state.phase.kind === "running");
  assert.equal(rig.state.phase.kind, "running");
  assert.ok(
    server.files.some((f) => f.file !== F1 && f.content === C2),
    "C2 is reachable on the server",
  );
  assert.equal(rig.read(A_MD), C1, "the path takes the server's content after the copy");
});
