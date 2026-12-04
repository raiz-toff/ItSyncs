/**
 * A file the device was told about and never held, bound at a path another file's local copy
 * occupies (rule 2a; owner decision B: a never-held file gets no item). Its binding names where
 * the file will go, and the bytes at that path belong to the other file. Nothing the device
 * decides for the never-held file may read those bytes as its own, or the device loops for ever.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Binding, BlockedItem, PresentedEntry, QueueItem } from "@obsidockd/protocol";
import type { DeviceEffect } from "#src/effects.js";
import { subjectAt } from "#src/queue/record.js";
import {
  binding,
  C1,
  C2,
  entry,
  fileId,
  hashOf,
  page,
  path,
  Rig,
  rev,
  seq,
  serveContents,
  text,
} from "./harness.js";

const F2 = fileId("F2");
const X1 = fileId("X1");
const NOTES_B = path("notes/b.md");
const ARCHIVE_B = path("archive/b.md");

/** Stops a run that has not become quiet after `limit` effects, leaving the next one open. */
function within(limit: number): (effect: DeviceEffect) => boolean {
  let count = 0;
  return () => ++count > limit;
}

function folderMove(at: number): PresentedEntry {
  return {
    kind: "folder-move",
    seq: seq(at),
    file: null,
    revisions: [
      {
        file: X1,
        revision: rev("MX1"),
        hash: hashOf(C2),
        size: text(C2).length,
        path: ARCHIVE_B,
        state: "live",
        changes: ["path"],
        role: "current",
      },
    ],
    members: [{ file: X1, revision: rev("MX1"), fromPath: NOTES_B, toPath: ARCHIVE_B }],
    holdId: null,
    autoMerged: false,
    envelope: null,
  };
}

/** F2 holds C1 at notes/b.md; X1, never held, is bound at the same path. */
function occupiedRig(): Rig {
  const rig = new Rig();
  rig.seed([
    binding({ fileId: F2, path: NOTES_B }),
    binding({
      fileId: X1,
      path: NOTES_B,
      base: rev("RX1"),
      baseHash: hashOf(C2),
      heldContentSeq: seq(0),
      lastAck: null,
      needsCurrent: true,
    }),
  ]);
  rig.vault.seedFile(NOTES_B, text(C1));
  rig.respondTransfer = serveContents(new Map([["MX1", C2]]), {
    revision: rev("MX1"),
    path: ARCHIVE_B,
    content: C2,
  });
  rig.boot();
  return rig;
}

test("FR-054, rule 2a: a folder move of a never-held member moves its binding and never hashes the occupier", () => {
  const rig = occupiedRig();
  const left = rig.input(
    { kind: "response", response: page(rig.counter(), [folderMove(101)]) },
    within(2000),
  );
  assert.equal(left, null, "the device becomes quiet");
  rig.answerPulls();
  assert.equal(rig.read(NOTES_B), C1, "the occupier keeps its bytes");
  assert.equal(rig.bindingOf(F2)?.path, NOTES_B);
  assert.equal(rig.bindingOf(X1)?.path, ARCHIVE_B, "the never-held member goes to its new path");
  assert.equal(rig.read(ARCHIVE_B), C2, "and is fetched there");
  assert.equal(rig.snapshot().state.cursor?.seq, 101n);
  assert.deepEqual(rig.queue(), []);
});

const INBOX = path("inbox.md");

/** X1, never held, waiting for inbox.md. */
const unheldX = binding({
  fileId: X1,
  path: INBOX,
  base: rev("RX1"),
  baseHash: hashOf(C2),
  heldContentSeq: seq(0),
  lastAck: null,
  needsCurrent: true,
});

/** F2's blocked item for a move the server refused: F2 stays at `at`, out of step with the server. */
function refusedAt(at: typeof INBOX): BlockedItem {
  return {
    path: at,
    reason: "path-collision",
    fileId: F2,
    operationId: null,
    contentHash: null,
    targetPath: null,
  };
}

test("FR-130, rule 2a: the held file at a path is its subject, whatever the store order of a never-held file there", () => {
  const rig = new Rig();
  rig.seed();
  const store = rig.snapshot();
  const held = binding({ fileId: F2, path: INBOX });
  for (const bindings of [
    [unheldX, held],
    [held, unheldX],
  ]) {
    const subject = subjectAt({ ...store, bindings }, INBOX);
    assert.equal(subject.kind, "file");
    assert.equal(subject.kind === "file" ? subject.binding.fileId : null, F2);
  }
  assert.equal(subjectAt({ ...store, bindings: [unheldX] }, INBOX).kind, "none");
});

test("FR-049, rule 2a: a never-held file whose path a held file occupies waits, and is never fetched or recorded there", () => {
  const rig = new Rig();
  rig.seed([unheldX, binding({ fileId: F2, path: INBOX })]);
  // The occupier is out of step with the server, as a file kept at a path the server gave away
  // always is: here the server refused its move, and its blocked item reports the path.
  rig.store.commit({ putBlocked: [refusedAt(INBOX)] });
  rig.vault.seedFile(INBOX, text(C1));
  rig.respondTransfer = serveContents(new Map(), {
    revision: rev("RX1"),
    path: INBOX,
    content: C2,
  });
  rig.ready();
  assert.ok(!rig.transfers.some((t) => t.kind === "download"), "nothing is fetched");
  assert.deepEqual(rig.queue(), [], "nothing is recorded");
  assert.equal(rig.read(INBOX), C1);
  assert.equal(rig.bindingOf(X1)?.needsCurrent, true);
});

test("FR-049: a pulled move of a never-held file out of the synced set leaves an exclusion and no binding", () => {
  const rig = new Rig({ capabilities: { rules: { excludedFolders: [path("notes")] } } });
  rig.seed([unheldX, binding({ fileId: F2, path: INBOX })]);
  rig.vault.seedFile(INBOX, text(C1));
  rig.boot();
  rig.input({
    kind: "response",
    response: page(rig.counter(), [
      entry({ seq: 101, kind: "move", file: X1, content: C2, path: NOTES_B, changes: ["path"] }),
    ]),
  });
  rig.answerPulls();
  assert.equal(rig.bindingOf(X1), undefined, "the never-held binding ends");
  assert.deepEqual(
    rig.snapshot().exclusions.filter((e) => e.fileId === X1),
    [
      {
        fileId: X1,
        path: NOTES_B,
        kind: "excluded",
        pulled: { base: rev("R101"), baseHash: hashOf(C2) },
      },
    ],
  );
  assert.equal(rig.bindingOf(F2)?.path, INBOX);
  assert.equal(rig.read(INBOX), C1);
});

test("FR-143, FR-130: a create the user deleted no longer holds its path; the create made there since does", () => {
  const rig = new Rig();
  rig.seed();
  const store = rig.snapshot();
  const item = (id: string, position: number, fields: Partial<QueueItem>): QueueItem => ({
    operationId: id as never,
    position: position as never,
    kind: "create",
    status: "deferred",
    target: { kind: "path", path: INBOX },
    base: null,
    contentHash: hashOf(C1),
    contentSize: text(C1).length as never,
    deviceVersionHash: null,
    deviceVersionSize: null,
    derivedFromHash: null,
    derivedFromPath: null,
    staleRounds: 0 as never,
    movedOutOfSyncedSet: false,
    fromQueuedOperation: false,
    ...fields,
  });
  const queue = [
    item("AAAAAAAAAAAAAAAAAAAAAA", 0, {}),
    item("DDDDDDDDDDDDDDDDDDDDDD", 1, {
      kind: "delete",
      target: { kind: "queued", operationId: "AAAAAAAAAAAAAAAAAAAAAA" as never },
      contentHash: null,
      contentSize: null,
    }),
    item("BBBBBBBBBBBBBBBBBBBBBB", 2, {}),
  ];
  const subject = subjectAt({ ...store, queue }, INBOX);
  assert.equal(subject.kind, "queued");
  assert.equal(
    subject.kind === "queued" ? subject.create.operationId : null,
    "BBBBBBBBBBBBBBBBBBBBBB",
  );
});

test("FR-049, rule 2a: a missing file whose server path a kept local file occupies is fetched once and then waits with an item", () => {
  const rig = new Rig();
  // X1 was held at inbox.md and went missing; the server has moved it to notes/b.md, where F2,
  // a file the device keeps, stands.
  rig.seed([
    binding({ fileId: X1, path: INBOX, needsCurrent: true }),
    binding({ fileId: F2, path: NOTES_B }),
  ]);
  rig.store.commit({ putMissing: [{ fileId: X1, path: INBOX, holdId: null }] });
  rig.vault.seedFile(NOTES_B, text(C1));
  rig.respondTransfer = serveContents(new Map(), {
    revision: rev("RX2"),
    path: NOTES_B,
    content: C2,
  });
  const left = rig.boot(within(2000));
  assert.equal(left, null, "the device becomes quiet");
  rig.answerPulls();
  const downloads = rig.transfers.filter((t) => t.kind === "download").length;
  rig.answerPulls();
  assert.equal(downloads, 1, "the file is downloaded once, not again while the path is taken");
  assert.equal(rig.read(NOTES_B), C1, "the kept file is untouched");
  assert.deepEqual(
    rig
      .snapshot()
      .blocked.filter((b) => b.fileId === X1)
      .map((b) => [b.reason, b.targetPath]),
    [["local-obstacle", NOTES_B]],
  );
});

const A1 = path("a/1.md");
const A2 = path("a/2.md");

test("SP-367, INV-1: a file marked needsCurrent whose path another held file took is fetched to its server path, and the other file's bytes are never recorded as its own", () => {
  const rig = new Rig();
  // X1 is bound at a/1 and needs the server's current revision (its delete came back stale);
  // F2, which a folder move put at a/1 since, holds the bytes there.
  rig.seed([
    binding({
      fileId: X1,
      path: A1,
      base: rev("RX1"),
      baseHash: hashOf(C2),
      lastAck: { revisionId: "RX1" as never, seq: seq(90) },
      needsCurrent: true,
    }),
    binding({ fileId: F2, path: A1, baseHash: hashOf(C1) }),
  ]);
  rig.vault.seedFile(A1, text(C1));
  rig.respondTransfer = serveContents(new Map(), { revision: rev("RX2"), path: A2, content: C2 });
  const left = rig.boot(within(2000));
  assert.equal(left, null, "the device becomes quiet");
  rig.answerPulls();
  assert.deepEqual(rig.queue(), [], "nothing is recorded as an edit of X1");
  assert.equal(rig.read(A1), C1, "F2's file is untouched");
  assert.equal(rig.bindingOf(F2)?.path, A1);
  assert.equal(rig.bindingOf(X1)?.path, A2, "X1 is bound where the server holds it");
  assert.equal(rig.read(A2), C2, "and fetched there");
  assert.equal(rig.bindingOf(X1)?.needsCurrent, false);
});

// Seed 459 at 19 actions (mixed-version, device A). The user deleted X1's local file with edits of
// it queued, and the server moved X1 to archive/b.md; the edits ended as a conflict copy that the
// queued delete followed, so X1 was bound again as never held at its old local path, notes/b.md
// here. The server then placed another file, F2, at that path, and the device wrote it there. The
// server holds no two live files at one path, so X1 is not at notes/b.md on the server: it is not
// waiting for that path, and it is fetched to where the server holds it.
function staleUnheldRig(holderSeq: number): Rig {
  const rig = new Rig();
  rig.seed([
    binding({
      fileId: X1,
      path: NOTES_B,
      base: rev("RX1"),
      baseHash: hashOf(C2),
      heldContentSeq: seq(0),
      lastAck: null,
      appliedSeq: seq(100),
      needsCurrent: true,
    }),
    binding({
      fileId: F2,
      path: NOTES_B,
      heldContentSeq: seq(holderSeq),
      appliedSeq: seq(holderSeq),
    }),
  ]);
  rig.vault.seedFile(NOTES_B, text(C1));
  rig.respondTransfer = serveContents(new Map([["MX1", C2]]), {
    revision: rev("MX1"),
    path: ARCHIVE_B,
    content: C2,
  });
  return rig;
}

test("rule 2a, owner decision B: a never-held file whose path the server gave a held file since is fetched to its server path", () => {
  const rig = staleUnheldRig(102);
  rig.ready();
  assert.equal(rig.read(NOTES_B), C1, "the held file keeps its bytes");
  assert.equal(rig.bindingOf(F2)?.path, NOTES_B);
  assert.equal(
    rig.bindingOf(X1)?.path,
    ARCHIVE_B,
    "the never-held file goes where the server holds it",
  );
  assert.equal(rig.read(ARCHIVE_B), C2);
  assert.equal(rig.bindingOf(X1)?.needsCurrent, false);
  assert.deepEqual(rig.queue(), []);
  assert.deepEqual(rig.snapshot().blocked, []);
});

test("near miss: a held file placed there before the never-held file's last entry, and out of step with the server, keeps it waiting", () => {
  const rig = staleUnheldRig(100);
  rig.store.commit({ putBlocked: [refusedAt(NOTES_B)] });
  rig.ready();
  assert.ok(!rig.transfers.some((t) => t.kind === "download"), "nothing is fetched");
  assert.equal(rig.bindingOf(X1)?.path, NOTES_B);
  assert.equal(rig.read(ARCHIVE_B), null);
});

// Seed 320 at full length (mixed, device C). The user's folder move of X1 followed X1's conflict
// copy (owner decision C), so X1 was bound again as never held at the path the user moved it from,
// notes/b.md here, while the server holds it elsewhere. The user had since created F2 at that path
// and the server acknowledged the create after X1's last applied entry. The device applied no entry
// of F2, so the acknowledgement is what shows the server holds F2 there.
function staleUnheldUnderOwnCreate(ackSeq: number): Rig {
  const rig = new Rig();
  rig.seed([
    binding({
      fileId: X1,
      path: NOTES_B,
      base: rev("RX1"),
      baseHash: hashOf(C2),
      heldContentSeq: seq(0),
      lastAck: null,
      appliedSeq: seq(100),
      needsCurrent: true,
    }),
    binding({
      fileId: F2,
      path: NOTES_B,
      heldContentSeq: seq(ackSeq),
      lastAck: { revisionId: rev("R1").revision, seq: seq(ackSeq) },
      appliedSeq: seq(0),
    }),
  ]);
  rig.vault.seedFile(NOTES_B, text(C1));
  rig.respondTransfer = serveContents(new Map([["MX1", C2]]), {
    revision: rev("MX1"),
    path: ARCHIVE_B,
    content: C2,
  });
  return rig;
}

test("rule 2a, owner decision B: a never-held file at a path where the server acknowledged the held file since is fetched to its server path", () => {
  const rig = staleUnheldUnderOwnCreate(102);
  rig.ready();
  assert.equal(rig.read(NOTES_B), C1, "the held file keeps its bytes");
  assert.equal(rig.bindingOf(F2)?.path, NOTES_B);
  assert.equal(rig.bindingOf(X1)?.path, ARCHIVE_B, "the never-held file goes to its server path");
  assert.equal(rig.read(ARCHIVE_B), C2);
  assert.equal(rig.bindingOf(X1)?.needsCurrent, false);
  assert.deepEqual(rig.queue(), []);
  assert.deepEqual(rig.snapshot().blocked, []);
});

// Seed 270 at full length (mixed, device A): as seed 320, but the server acknowledged the user's
// create of F2 before X1's last applied entry. F2 is in step with the server, so the server holds
// it at that path as of the cursor, and X1 somewhere else.
test("rule 2a, owner decision B: a never-held file at a path where a held file in step with the server stands is fetched to its server path", () => {
  const rig = staleUnheldUnderOwnCreate(90);
  rig.ready();
  assert.equal(rig.read(NOTES_B), C1, "the held file keeps its bytes");
  assert.equal(rig.bindingOf(F2)?.path, NOTES_B);
  assert.equal(rig.bindingOf(X1)?.path, ARCHIVE_B, "the never-held file goes to its server path");
  assert.equal(rig.read(ARCHIVE_B), C2);
  assert.equal(rig.bindingOf(X1)?.needsCurrent, false);
  assert.deepEqual(rig.queue(), []);
  assert.deepEqual(rig.snapshot().blocked, []);
});

test("near miss: a held file last acknowledged before the never-held file's last entry, and out of step with the server, keeps it waiting", () => {
  const rig = staleUnheldUnderOwnCreate(90);
  rig.store.commit({ putBlocked: [refusedAt(NOTES_B)] });
  rig.ready();
  assert.ok(!rig.transfers.some((t) => t.kind === "download"), "nothing is fetched");
  assert.equal(rig.bindingOf(X1)?.path, NOTES_B);
  assert.equal(rig.read(ARCHIVE_B), null);
});

// Seed 1738 (high-sequence, device C): as seed 459, but the user's own file F2 stands at the path,
// with a refused move, and the file the server placed there since, F3, waits for it as well.
const F3 = fileId("F3");

function staleUnheldBehindOther(fields: Partial<Binding>, state: "live" | "deleted" = "live"): Rig {
  const rig = staleUnheldRig(100);
  rig.store.commit({
    putBlocked: [refusedAt(NOTES_B)],
    putBindings: [
      binding({
        fileId: F3,
        path: NOTES_B,
        base: rev("RX3"),
        baseHash: hashOf(C2),
        heldContentSeq: seq(0),
        lastAck: null,
        appliedSeq: seq(102),
        needsCurrent: true,
        ...fields,
      }),
    ],
  });
  rig.respondTransfer = serveContents(new Map([["MX1", C2]]), {
    revision: rev("MX1"),
    path: ARCHIVE_B,
    content: C2,
    state,
  });
  return rig;
}

test("seed 1738: a never-held file whose path the server gave to another never-held file since is fetched to its server path", () => {
  const rig = staleUnheldBehindOther({});
  rig.ready();
  assert.equal(rig.read(NOTES_B), C1, "the user's file keeps its bytes");
  assert.equal(rig.bindingOf(X1)?.path, ARCHIVE_B);
  assert.equal(rig.read(ARCHIVE_B), C2);
  assert.equal(rig.bindingOf(F3)?.needsCurrent, true, "the file the server has there still waits");
});

test("seed 1738: a never-held file the server deleted ends when the server gave its path to another since", () => {
  const rig = staleUnheldBehindOther({}, "deleted");
  rig.ready();
  assert.equal(rig.read(NOTES_B), C1, "the user's file keeps its bytes");
  const left = rig.bindingOf(X1);
  assert.ok(left === undefined || left.tombstone === true, "the binding ends");
  assert.equal(rig.bindingOf(F3)?.needsCurrent, true);
});

test("near miss: a never-held file bound there by an earlier entry, or at a path that is only local, leaves the other waiting", () => {
  for (const fields of [{ appliedSeq: seq(99) }, { localPathOnly: true }]) {
    const rig = staleUnheldBehindOther(fields);
    rig.ready();
    assert.equal(rig.bindingOf(X1)?.path, NOTES_B);
    assert.equal(rig.bindingOf(X1)?.needsCurrent, true);
  }
});

// Seed 98 at full length (high-sequence, device C). The user deleted F2's local file and the server
// held the delete (`delete-held`), so F2 stays bound at its path with a missing item naming the
// hold. The server had meanwhile given that path to X1. F2 has no bytes there and claims none, so
// X1 is fetched and written there, and the bytes are X1's.
function heldDeleteRig(holdId: string | null): Rig {
  const rig = new Rig();
  rig.seed([binding({ fileId: F2, path: INBOX }), unheldX]);
  rig.store.commit({ putMissing: [{ fileId: F2, path: INBOX, holdId: holdId as never }] });
  rig.respondTransfer = serveContents(new Map(), {
    revision: rev("RX2"),
    path: INBOX,
    content: C2,
  });
  return rig;
}

test("FR-049, FR-074: a never-held file at the path of a file whose delete is held is fetched and written there", () => {
  const rig = heldDeleteRig("H1");
  const left = rig.boot(within(2000));
  assert.equal(left, null, "the device becomes quiet");
  rig.answerPulls();
  assert.equal(rig.read(INBOX), C2, "the server's file is written at its path");
  assert.equal(rig.bindingOf(X1)?.needsCurrent, false);
  assert.equal(rig.bindingOf(X1)?.baseHash, hashOf(C2));
  assert.equal(rig.bindingOf(F2)?.path, INBOX, "the held delete's binding waits for the owner");
  assert.deepEqual(
    rig.snapshot().missing.map((m) => [m.fileId, m.holdId]),
    [[F2, "H1"]],
  );
  assert.deepEqual(rig.queue(), [], "the bytes are never recorded as an edit of the deleted file");
  assert.deepEqual(rig.snapshot().blocked, []);
  const subject = subjectAt(rig.snapshot(), INBOX);
  assert.equal(subject.kind === "file" ? subject.binding.fileId : null, X1);
});

test("near miss: a file that only went missing, with no held delete, still holds its path before a never-held file", () => {
  const rig = heldDeleteRig(null);
  const left = rig.boot(within(2000));
  assert.equal(left, null, "the device becomes quiet");
  rig.answerPulls();
  assert.equal(rig.read(INBOX), null, "nothing is written over the missing file's path");
  assert.equal(rig.bindingOf(X1)?.needsCurrent, true);
  assert.deepEqual(rig.queue(), []);
});

test("FR-130, FR-074: of two held files at one path, the one whose delete is held is never the subject", () => {
  const rig = new Rig();
  rig.seed();
  const store = rig.snapshot();
  const deleted = binding({ fileId: F2, path: INBOX });
  const written = binding({ fileId: X1, path: INBOX, baseHash: hashOf(C2) });
  const missing = [{ fileId: F2, path: INBOX, holdId: "H1" as never }];
  for (const bindings of [
    [deleted, written],
    [written, deleted],
  ]) {
    const subject = subjectAt({ ...store, bindings, missing }, INBOX);
    assert.equal(subject.kind === "file" ? subject.binding.fileId : null, X1);
  }
  // Near miss: with no held delete, the store's first binding at the path stays the subject.
  const plain = subjectAt({ ...store, bindings: [deleted, written] }, INBOX);
  assert.equal(plain.kind === "file" ? plain.binding.fileId : null, F2);
});

// Seed 618 at full length (high-sequence, device B). The server moved X1 to notes/b.md while a
// local file the device kept stood there, so X1 waits at its old path with a rule 2a item naming
// that path. The user then deleted the kept file, F2, and the server held the delete: F2 stays
// bound there with a missing item naming the hold and no local file. Nothing occupies the path any
// more, so X1 is fetched and moved there.
function waitingForHeldDelete(holdId: string | null): Rig {
  const rig = new Rig();
  rig.seed([
    binding({ fileId: X1, path: INBOX, needsCurrent: true }),
    binding({ fileId: F2, path: NOTES_B }),
  ]);
  rig.store.commit({
    putMissing: [{ fileId: F2, path: NOTES_B, holdId: holdId as never }],
    putBlocked: [
      {
        path: INBOX,
        reason: "local-obstacle",
        fileId: X1,
        operationId: null,
        contentHash: null,
        targetPath: NOTES_B,
      },
    ],
  });
  rig.vault.seedFile(INBOX, text(C1));
  rig.respondTransfer = serveContents(new Map(), {
    revision: rev("RX2"),
    path: NOTES_B,
    content: C2,
  });
  return rig;
}

test("FR-049, FR-074: a file waiting for a path held only by a file whose delete is held is fetched there", () => {
  const rig = waitingForHeldDelete("H1");
  const left = rig.boot(within(2000));
  assert.equal(left, null, "the device becomes quiet");
  rig.answerPulls();
  assert.equal(rig.bindingOf(X1)?.path, NOTES_B);
  assert.equal(rig.read(NOTES_B), C2);
  assert.equal(rig.read(INBOX), null);
  assert.equal(rig.bindingOf(X1)?.needsCurrent, false);
  assert.deepEqual(rig.snapshot().blocked, [], "the rule 2a item is cleared");
  assert.deepEqual(
    rig.snapshot().missing.map((m) => [m.fileId, m.holdId]),
    [[F2, "H1"]],
  );
  assert.deepEqual(rig.queue(), []);
});

// Decision AQ (2026-11-25, seed 45) reverses the earlier near miss here: a binding whose local file
// is missing (a missing item, no local file, no held delete) does not occupy its path, so the
// waiting file is fetched there. The missing file keeps its binding and its missing item.
test("decision AQ (2026-11-25): a file waiting for a path held only by a binding whose file went missing is fetched there", () => {
  const rig = waitingForHeldDelete(null);
  const left = rig.boot(within(2000));
  assert.equal(left, null, "the device becomes quiet");
  rig.answerPulls();
  assert.equal(rig.bindingOf(X1)?.path, NOTES_B);
  assert.equal(rig.read(NOTES_B), C2);
  assert.equal(rig.read(INBOX), null);
  assert.equal(rig.bindingOf(X1)?.needsCurrent, false);
  assert.deepEqual(rig.snapshot().blocked, [], "the rule 2a item is cleared");
  assert.deepEqual(
    rig.snapshot().missing.map((m) => [m.fileId, m.holdId]),
    [[F2, null]],
    "the missing file keeps its missing item",
  );
});

test("decision AQ (2026-11-25): after the fetch a rescan neither clears the missing item nor attaches the fetched bytes to the missing file", () => {
  const rig = waitingForHeldDelete(null);
  rig.boot(within(2000));
  rig.answerPulls();
  assert.equal(rig.read(NOTES_B), C2);
  rig.crash();
  rig.boot(within(2000));
  rig.answerPulls();
  assert.equal(rig.read(NOTES_B), C2, "the fetched file keeps the path");
  assert.deepEqual(
    rig.snapshot().missing.map((m) => [m.fileId, m.holdId]),
    [[F2, null]],
    "the missing item stands",
  );
  assert.equal(rig.bindingOf(F2)?.baseHash, hashOf(C1), "F2 is not given the fetched bytes");
  assert.equal(rig.bindingOf(X1)?.path, NOTES_B);
  assert.deepEqual(rig.queue(), [], "nothing is recorded");
});

test("decision AQ near miss: a binding at the target whose local file is present still occupies it", () => {
  const rig = waitingForHeldDelete(null);
  rig.store.commit({ removeMissing: [F2] });
  rig.vault.seedFile(NOTES_B, text(C1));
  rig.boot(within(2000));
  rig.answerPulls();
  assert.ok(!rig.transfers.some((t) => t.kind === "download"), "nothing is fetched");
  assert.equal(rig.bindingOf(X1)?.path, INBOX);
  assert.equal(rig.read(NOTES_B), C1);
  assert.equal(rig.snapshot().blocked.length, 1);
});
