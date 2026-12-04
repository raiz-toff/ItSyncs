/** Outcome handling (T094: FR-040, FR-041, FR-042, FR-044, FR-143). */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { OperationResult, QueueItem } from "@obsidockd/protocol";
import type { DeviceEffect } from "#src/effects.js";
import {
  A_MD,
  B_MD,
  binding,
  C1,
  C2,
  C3,
  E1,
  E2,
  entry,
  F1,
  fileId,
  hashOf,
  page,
  path,
  pos,
  pushResult,
  Rig,
  rejection,
  rev,
  seq,
  text,
} from "./harness.js";

const isKind = (kind: DeviceEffect["kind"]) => (effect: DeviceEffect) => effect.kind === kind;
const G1 = fileId("G1");
const N_MD = path("notes/n.md");

/** A ready device whose edit of F to C2 is outstanding. */
function editRig(): { rig: Rig; op: QueueItem } {
  const rig = Rig.synced().ready();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  const [op] = rig.queue();
  assert.ok(op !== undefined && op.status === "sent");
  return { rig, op };
}

function answer(rig: Rig, results: OperationResult[], seen = pos(101), epoch = E1): void {
  rig.input({ kind: "response", response: pushResult(rig.counter(), results, seen, epoch) });
}

const committed = (op: QueueItem, fields: Partial<OperationResult> = {}): OperationResult => ({
  operationId: op.operationId,
  outcome: "committed",
  revision: rev("R2"),
  contentHash: hashOf(C2),
  position: pos(101),
  file: F1,
  currentPath: A_MD,
  ...fields,
});

test("FR-040, FR-041: an acknowledgement clears the edit, records the revision and raises seen in one commit", () => {
  const { rig, op } = editRig();
  const commits = rig.emitted.length;
  answer(rig, [committed(op)], pos(105));
  const commit = rig.emitted.slice(commits).find(isKind("device-commit"));
  assert.ok(commit?.kind === "device-commit");
  assert.deepEqual(commit.transaction.removeQueue, [op.operationId]);
  assert.equal(commit.transaction.state?.seen?.seq, 105n);
  assert.equal(commit.transaction.state?.outstanding, null);
  assert.equal(commit.transaction.putBindings?.[0]?.baseHash, hashOf(C2));
  const b = rig.bindingOf(F1);
  assert.deepEqual(b?.base, rev("R2"));
  assert.deepEqual(b?.lastAck, { revisionId: "R2", seq: 101n });
  assert.equal(b?.appliedSeq, 100n, "an acknowledgement does not raise appliedSeq (FR-052)");
  assert.equal(
    rig.store.readStaged(hashOf(C2)),
    null,
    "staged content goes with its last queue item",
  );
});

test("SP-030: a result naming another content hash is not an acknowledgement", () => {
  const { rig, op } = editRig();
  answer(rig, [committed(op, { contentHash: hashOf("something else") })]);
  assert.equal(rig.queue().length, 1, "the edit stays queued");
  assert.equal(rig.read(A_MD), C2, "the local file is kept");
  assert.ok(rig.notices.includes("protocol-error"));
  assert.equal(rig.state.lastError, "protocol-error");
});

test("SP-031: a result under another epoch is not applied and clears nothing", () => {
  const { rig, op } = editRig();
  answer(rig, [committed(op)], pos(101, "c101", E2), E2);
  assert.equal(rig.queue().length, 1);
  assert.deepEqual(rig.bindingOf(F1)?.base, rev("R1"));
  assert.equal(rig.snapshot().state.outstanding?.kind, "push", "the push stays to be retried");
});

test("FR-048: a seen position below the durable one means another history: nothing is applied", () => {
  const { rig, op } = editRig();
  answer(rig, [committed(op)], pos(90));
  assert.equal(rig.queue().length, 1);
  assert.equal(rig.state.phase.kind, "cold-start");
});

test("FR-042: a timeout, a closed connection, a rejection, a hint or a pull entry never clears an edit", () => {
  {
    const { rig } = editRig();
    rig.input({ kind: "connection-lost" });
    assert.equal(rig.queue().length, 1);
  }
  {
    // SP-029: a request-level rejection keeps the edit with its operation ID.
    const { rig, op } = editRig();
    rig.input({ kind: "response", response: rejection(rig.counter(), "sync-unavailable", "held") });
    assert.deepEqual(
      rig.queue().map((q) => q.operationId),
      [op.operationId],
    );
  }
  {
    const { rig } = editRig();
    rig.input({
      kind: "hint",
      hint: { kind: "hint", vault: "vault-1", epoch: E1, head: 300n as never },
    });
    assert.equal(rig.queue().length, 1);
  }
  // A deferred or not-acknowledged outcome keeps it too.
  for (const outcome of ["retry-later", "stale", "path-collision", "base-unknown"] as const) {
    const { rig, op } = editRig();
    answer(rig, [
      {
        operationId: op.operationId,
        outcome,
        reason: "r",
        revision: rev("R9"),
        file: F1,
        collidingPaths: [],
      },
    ]);
    assert.equal(rig.queue().length, 1, outcome);
  }
  {
    // A pull entry for the file keeps the edit and the local content (SP-048).
    const { rig, op } = editRig();
    answer(rig, [{ operationId: op.operationId, outcome: "retry-later", reason: "quota" }]);
    rig.input({
      kind: "response",
      response: page(rig.counter(), [entry({ seq: 101, content: "content three" })]),
    });
    assert.equal(rig.queue().length, 1);
    assert.equal(rig.read(A_MD), C2);
    assert.equal(rig.bindingOf(F1)?.needsCurrent, true);
  }
});

test("Table O: a final outcome clears the operation as its row states", () => {
  const deleteRig = () => {
    const rig = Rig.synced().ready();
    rig.vault.userDelete(A_MD);
    rig.deliverEvents();
    const [op] = rig.queue();
    assert.ok(op?.kind === "delete");
    return { rig, op };
  };
  {
    const { rig, op } = deleteRig();
    answer(rig, [
      { operationId: op.operationId, outcome: "delete-held", holdId: "H1" as never, file: F1 },
    ]);
    assert.deepEqual(rig.queue(), []);
    assert.deepEqual(rig.snapshot().missing, [{ fileId: F1, path: A_MD, holdId: "H1" }]);
  }
  {
    const { rig, op } = deleteRig();
    answer(rig, [
      {
        operationId: op.operationId,
        outcome: "delete-stale",
        revision: rev("R3"),
        position: pos(101),
        file: F1,
        currentPath: A_MD,
      },
    ]);
    assert.deepEqual(rig.queue(), []);
    assert.equal(rig.bindingOf(F1)?.needsCurrent, true, "the file is downloaded again");
  }
  {
    const { rig, op } = deleteRig();
    answer(rig, [committed(op, { revision: rev("R3"), contentHash: undefined })]);
    assert.equal(
      rig.bindingOf(F1)?.tombstone,
      true,
      "a tombstone until the cursor passes the delete",
    );
    rig.input({ kind: "response", response: page(rig.counter(), [], { end: pos(101) }) });
    assert.equal(rig.bindingOf(F1), undefined);
  }
});

test("Table O: move-stale clears the move, marks the file for the server's state and tells the user", () => {
  const rig = Rig.synced().ready();
  rig.vault.userRename(A_MD, path("notes/b.md"));
  rig.deliverEvents();
  const [op] = rig.queue();
  assert.ok(op?.kind === "move");
  answer(rig, [
    {
      operationId: op.operationId,
      outcome: "move-stale",
      file: F1,
      currentPath: path("notes/z.md"),
    },
  ]);
  assert.deepEqual(rig.queue(), []);
  assert.equal(rig.bindingOf(F1)?.needsCurrent, true);
  assert.ok(rig.notices.includes("move-stale"));
});

test("Table O: stale keeps the edit for resolution; merge-rejected keeps it as a conflict copy", () => {
  {
    const { rig, op } = editRig();
    answer(rig, [{ operationId: op.operationId, outcome: "stale", revision: rev("R3"), file: F1 }]);
    const [item] = rig.queue();
    assert.equal(item?.status, "resolving");
    assert.equal(item?.staleRounds, 1);
    assert.equal(rig.read(A_MD), C2);
  }
  {
    const { rig, op } = editRig();
    answer(rig, [{ operationId: op.operationId, outcome: "merge-rejected", reason: "x" }]);
    const [item] = rig.queue();
    assert.equal(item?.kind, "conflict-copy");
    assert.equal(item?.contentHash, hashOf(C2));
    assert.equal(rig.read(A_MD), C2);
  }
});

test("FR-044: a refused path keeps the local file as a blocked item and says what to do", () => {
  for (const outcome of ["path-collision", "path-rejected", "not-representable"] as const) {
    const rig = Rig.synced().ready();
    rig.vault.userSave(N_MD, text(C2));
    rig.deliverEvents();
    const [op] = rig.queue();
    assert.ok(op !== undefined);
    answer(rig, [{ operationId: op.operationId, outcome, reason: "x", collidingPaths: [A_MD] }]);
    const snapshot = rig.snapshot();
    assert.equal(snapshot.queue[0]?.status, "blocked", outcome);
    assert.deepEqual(snapshot.blocked, [
      {
        path: N_MD,
        reason: outcome,
        fileId: null,
        operationId: op.operationId,
        contentHash: hashOf(C2),
        targetPath: null,
      },
    ]);
    assert.equal(rig.read(N_MD), C2);
    assert.ok(rig.notices.includes("blocked-item"));
    assert.equal(rig.lastSent().report.blockedCount, 1, "it counts as blocked, not queued");
    assert.equal(rig.lastSent().report.queueLength, 0);
  }
});

test("FR-044, SP-100: a refused move keeps the file where the user put it, blocked under its own file ID", () => {
  const rig = Rig.synced().ready();
  const to = path("notes/b.md");
  rig.vault.userRename(A_MD, to);
  rig.deliverEvents();
  const [op] = rig.queue();
  assert.ok(op?.kind === "move");
  answer(rig, [{ operationId: op.operationId, outcome: "path-collision", collidingPaths: [to] }]);
  const snapshot = rig.snapshot();
  assert.equal(snapshot.queue[0]?.status, "blocked");
  assert.deepEqual(snapshot.blocked, [
    {
      path: to,
      reason: "path-collision",
      fileId: F1,
      operationId: op.operationId,
      contentHash: null,
      targetPath: null,
    },
  ]);
  assert.equal(rig.read(to), C1, "the local file is untouched");
  assert.equal(rig.bindingOf(F1)?.path, to);
  assert.ok(rig.notices.includes("blocked-item"), "the user is told what to do");
});

/** A ready device whose move of F1 to notes/b.md the server refused (SP-100). */
function refusedMoveRig(): { rig: Rig; refused: QueueItem } {
  const rig = Rig.synced().ready();
  rig.vault.userRename(A_MD, B_MD);
  rig.deliverEvents();
  const [refused] = rig.queue();
  assert.ok(refused?.kind === "move");
  answer(rig, [
    { operationId: refused.operationId, outcome: "path-collision", collidingPaths: [B_MD] },
  ]);
  rig.answerPulls(pos(101));
  assert.equal(rig.snapshot().blocked.length, 1, "F1 is blocked at notes/b.md");
  return { rig, refused };
}

/** The queued operation of `kind` that is not blocked, which must have been sent. */
function sentOp(rig: Rig, kind: QueueItem["kind"]): QueueItem {
  const op = rig.queue().find((q) => q.kind === kind && q.status !== "blocked");
  assert.ok(op !== undefined && op.status === "sent", `the ${kind} is sent`);
  return op;
}

test("FR-044, data-model 3.5: once the user's delete of a file whose move was refused is acknowledged, its item clears and the path takes a new file", () => {
  const { rig, refused } = refusedMoveRig();
  rig.vault.userDelete(B_MD);
  rig.deliverEvents();
  const del = sentOp(rig, "delete");
  assert.equal(rig.snapshot().blocked.length, 1, "the item stays until the fix is acknowledged");
  answer(
    rig,
    [
      {
        operationId: del.operationId,
        outcome: "committed",
        revision: rev("R3"),
        position: pos(102),
        file: F1,
      },
    ],
    pos(102),
  );
  rig.answerPulls(pos(102));
  assert.deepEqual(rig.snapshot().blocked, [], "the refused move's item is cleared");
  assert.equal(
    rig.queue().some((q) => q.operationId === refused.operationId),
    false,
    "the refused move leaves the queue with its item",
  );
  rig.vault.userSave(B_MD, text(C3));
  rig.deliverEvents();
  const create = rig.queue().find((q) => q.kind === "create");
  assert.equal(create?.contentHash, hashOf(C3), "a new file at the freed path is recorded");
});

test("FR-044, data-model 3.5: once the user's move of a refused file to a free path is acknowledged, its item clears and a save made meanwhile at the old path is recorded", () => {
  const { rig, refused } = refusedMoveRig();
  const free = path("notes/c.md");
  rig.vault.userRename(B_MD, free);
  rig.deliverEvents();
  const move = sentOp(rig, "move");
  // The user puts another file at notes/b.md before the server decides the move.
  rig.vault.userSave(B_MD, text(C3));
  rig.deliverEvents();
  assert.equal(
    rig.queue().some((q) => q.kind === "create"),
    false,
    "nothing is recorded at the item's path while it stands",
  );
  answer(
    rig,
    [
      {
        operationId: move.operationId,
        outcome: "committed",
        revision: rev("R3"),
        position: pos(102),
        file: F1,
        currentPath: free,
      },
    ],
    pos(102),
  );
  rig.answerPulls(pos(102));
  assert.deepEqual(rig.snapshot().blocked, [], "the item does not travel with the file");
  assert.equal(rig.bindingOf(F1)?.path, free);
  assert.equal(rig.read(free), C1);
  assert.equal(
    rig.queue().some((q) => q.operationId === refused.operationId),
    false,
    "the refused move leaves the queue with its item",
  );
  const create = rig.queue().find((q) => q.kind === "create");
  assert.equal(create?.contentHash, hashOf(C3), "the save at the freed path is read again");
});

test("FR-044, owner decision of 2026-11-22: an acknowledged edit of a file whose move was refused ends nothing, and the file stays where the user put it", () => {
  // The user edits the moved file before the refusal arrives, so the edit is recorded behind the move.
  const rig = Rig.synced().ready();
  rig.vault.userRename(A_MD, B_MD);
  rig.deliverEvents();
  rig.vault.userSave(B_MD, text(C2));
  rig.deliverEvents();
  const refused = rig.queue().find((q) => q.kind === "move");
  assert.ok(refused !== undefined);
  answer(rig, [
    { operationId: refused.operationId, outcome: "path-collision", collidingPaths: [B_MD] },
  ]);
  rig.answerPulls(pos(101));
  const edit = sentOp(rig, "edit");
  answer(rig, [committed(edit, { position: pos(102), currentPath: A_MD })], pos(102));
  rig.answerPulls(pos(102));
  assert.equal(rig.snapshot().blocked.length, 1, "only a fix of the path clears the item");
  assert.ok(
    rig.queue().some((q) => q.operationId === refused.operationId && q.status === "blocked"),
    "the refused move stays blocked",
  );
  assert.equal(rig.read(B_MD), C2, "the local file is not moved back");
  assert.equal(rig.read(A_MD), null);
  assert.equal(rig.bindingOf(F1)?.path, B_MD);
});

test("FR-044, FR-033, SP-109: a refused folder move keeps every member blocked where the user put it", () => {
  const X = fileId("X");
  const Y = fileId("Y");
  const rig = Rig.synced({}, [
    binding({ fileId: X, path: path("old/x.md") }),
    binding({ fileId: Y, path: path("old/y.md") }),
  ]).ready();
  rig.vault.userRenameFolder(path("old"), path("new"));
  rig.deliverEvents();
  const [op] = rig.queue();
  assert.ok(op?.kind === "folder-move");
  answer(rig, [
    { operationId: op.operationId, outcome: "path-collision", collidingPaths: [path("new/y.md")] },
  ]);
  const snapshot = rig.snapshot();
  assert.equal(snapshot.queue[0]?.status, "blocked");
  assert.deepEqual(
    snapshot.blocked.map((b) => [b.path, b.fileId, b.reason, b.operationId]).sort(),
    [
      [path("new/x.md"), X, "path-collision", op.operationId],
      [path("new/y.md"), Y, "path-collision", op.operationId],
    ],
  );
  assert.equal(rig.read(path("new/x.md")), C1, "no member's local file moves back");
  assert.equal(rig.read(path("new/y.md")), C1);
  assert.ok(rig.notices.includes("blocked-item"));
});

test("Table O: base-unknown keeps the content and starts a cold-start reconcile", () => {
  const { rig, op } = editRig();
  answer(rig, [{ operationId: op.operationId, outcome: "base-unknown" }]);
  assert.equal(rig.queue()[0]?.status, "reconciling");
  assert.equal(rig.state.phase.kind, "cold-start");
});

test("FR-068, SP-170: after base-unknown or operation-id-reused, the edit's content is frozen as an offer from a queued operation", () => {
  for (const outcome of ["base-unknown", "operation-id-reused"] as const) {
    const { rig, op } = editRig();
    answer(rig, [{ operationId: op.operationId, outcome }]);
    const frozen = rig.snapshot().state.coldStart?.frozenOffers ?? [];
    assert.deepEqual(
      frozen.map((offer) => [offer.path, offer.hash, offer.fromQueuedOperation]),
      [[A_MD, hashOf(C2), true]],
      outcome,
    );
    assert.equal(rig.queue()[0]?.status, "reconciling", outcome);
  }
});

test("Table O: content-missing defers the edit and uploads; retry-later defers and shows the reason", () => {
  {
    const { rig, op } = editRig();
    rig.respondTransfer = () => null;
    answer(rig, [
      { operationId: op.operationId, outcome: "content-missing", missingContent: [hashOf(C2)] },
    ]);
    assert.equal(rig.queue()[0]?.status, "deferred");
    rig.answerPulls();
    assert.ok(
      rig.transfers.some((t) => t.kind === "upload-status"),
      "the upload follows the due pull",
    );
  }
  {
    const { rig, op } = editRig();
    answer(rig, [{ operationId: op.operationId, outcome: "retry-later", reason: "quota" }]);
    assert.equal(rig.queue()[0]?.status, "deferred");
    assert.ok(rig.notices.includes("retry-later"));
    assert.ok(rig.timers.includes("retry"));
  }
});

test("Table O: merged takes the device's version as the base and fetches the merged content", () => {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  rig.store.commit({
    putQueue: [
      {
        operationId: "AAAAAAAAAAAAAAAAAAAAAA" as never,
        position: 0 as never,
        kind: "merge",
        status: "recorded",
        target: { kind: "file", file: F1 },
        base: rev("R1"),
        contentHash: hashOf("merged"),
        contentSize: 6 as never,
        deviceVersionHash: hashOf(C1),
        deviceVersionSize: 11 as never,
        derivedFromHash: hashOf(C1),
        derivedFromPath: null,
        staleRounds: 0 as never,
        movedOutOfSyncedSet: false,
        fromQueuedOperation: false,
      },
    ],
  });
  rig.crash();
  rig.boot();
  const [op] = rig.lastOps();
  answer(rig, [
    {
      operationId: op?.operationId as never,
      outcome: "merged",
      revision: rev("RM"),
      deviceVersionRevision: rev("RD"),
      contentHash: hashOf("merged"),
      position: pos(101),
      file: F1,
      currentPath: A_MD,
    },
  ]);
  const b = rig.bindingOf(F1);
  assert.deepEqual(b?.base, rev("RD"));
  assert.equal(b?.baseHash, hashOf(C1));
  assert.equal(b?.needsCurrent, true);
});

test("Table O: a conflict copy binds the local file to the copy, moves it there and fetches the original", () => {
  const { rig, op } = editRig();
  const copyPath = path("notes/a (conflict).md");
  answer(rig, [
    {
      operationId: op.operationId,
      outcome: "conflict-copy",
      copy: { file: G1, path: copyPath, revision: rev("RC") },
      contentHash: hashOf(C2),
      position: pos(101),
      file: F1,
    },
  ]);
  assert.equal(rig.read(copyPath), C2, "the copied content moved to the copy's path");
  const copy = rig.bindingOf(G1);
  assert.equal(copy?.path, copyPath);
  assert.deepEqual(copy?.base, rev("RC"));
  assert.equal(rig.bindingOf(F1)?.needsCurrent, true, "the original is fetched at its own path");
});

test("FR-030, INV-3: an already-present naming a copy the device already pulled moves and removes nothing", () => {
  const copyPath = path("notes/a (conflict).md");
  // A pull brought copy G, holding C2, to its own path before this result arrived.
  const pulled = binding({ fileId: G1, path: copyPath, base: rev("RC"), baseHash: hashOf(C2) });
  const rig = Rig.synced({}, [pulled]);
  rig.vault.seedFile(copyPath, text(C2));
  rig.ready();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  const [op] = rig.queue();
  assert.ok(op !== undefined && op.status === "sent");
  answer(rig, [
    {
      operationId: op.operationId,
      outcome: "already-present",
      copy: { file: G1, path: copyPath, revision: rev("RC") },
      contentHash: hashOf(C2),
      position: pos(101),
      file: F1,
      currentPath: copyPath,
    },
  ]);
  assert.equal(rig.queue().length, 0, "the operation is cleared, and no delete is queued");
  assert.ok(!rig.emitted.some((e) => e.kind === "vault-apply"), "no intent touched the vault");
  assert.equal(rig.read(A_MD), C2, "the user's file at F's path is not removed");
  assert.equal(rig.read(copyPath), C2);
  assert.equal(rig.snapshot().intents.length, 0, "nothing moves onto the copy's path");
  const copy = rig.bindingOf(G1);
  assert.equal(copy?.path, copyPath, "the pulled copy keeps its own binding");
  const f = rig.bindingOf(F1);
  assert.equal(f?.path, A_MD);
  assert.equal(f?.needsCurrent, true, "F takes the server's current content at its path");
  assert.equal(f?.baseHash, hashOf(C2), "the acknowledged copied content may be replaced");
});

test("FR-030, Table O: a save made at F's path while a copy the device already pulled is in flight stays an edit of F", () => {
  const copyPath = path("notes/a (conflict).md");
  // A pull brought copy G, holding C2, to its own path before this result arrived.
  const pulled = binding({ fileId: G1, path: copyPath, base: rev("RC"), baseHash: hashOf(C2) });
  const rig = Rig.synced({}, [pulled]);
  rig.vault.seedFile(copyPath, text(C2));
  rig.ready();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  const [op] = rig.queue();
  assert.ok(op !== undefined && op.status === "sent");
  // The user saves again at F's path while the operation is in flight.
  rig.vault.userSave(A_MD, text(C3));
  rig.deliverEvents();
  answer(rig, [
    {
      operationId: op.operationId,
      outcome: "conflict-copy",
      copy: { file: G1, path: copyPath, revision: rev("RC") },
      contentHash: hashOf(C2),
      position: pos(101),
      file: F1,
    },
  ]);
  const later = rig.queue().filter((q) => q.contentHash === hashOf(C3));
  assert.equal(later.length, 1, "the later save stays queued");
  assert.deepEqual(
    later[0]?.target,
    { kind: "file", file: F1 },
    "it is not sent as an edit of the copy, whose local file does not hold it",
  );
  assert.equal(rig.read(A_MD), C3, "the user's save at F's path is kept");
  assert.equal(rig.read(copyPath), C2, "the copy's local file keeps the acknowledged content");
  assert.equal(rig.bindingOf(F1)?.path, A_MD, "the file at F's path stays F's");
  assert.equal(rig.bindingOf(G1)?.path, copyPath);
});

test("SP-372, FR-143: a delete behind a create waits through content-missing and then names the revision", () => {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userSave(N_MD, text(C2));
  rig.deliverEvents();
  rig.vault.userDelete(N_MD);
  rig.deliverEvents();
  rig.input({ kind: "app-state", state: "network-regained" });
  rig.answerPulls();
  const [create] = rig.lastOps();
  assert.equal(create?.kind, "create");
  assert.equal(rig.lastOps().length, 1, "the delete waits for the create's file ID");
  rig.respondTransfer = () => null;
  answer(rig, [
    {
      operationId: create?.operationId as never,
      outcome: "content-missing",
      missingContent: [hashOf(C2)],
    },
  ]);
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.status]),
    [
      ["create", "deferred"],
      ["delete", "recorded"],
    ],
    "a deferred outcome decides nothing",
  );
  rig.answerPulls();
  // The upload succeeds once the retry timer fires, and the create is retried with the same ID.
  rig.respondTransfer = (request) =>
    request.kind === "upload-status"
      ? {
          kind: "upload-status",
          version: 1,
          epoch: E1,
          signedEpoch: null,
          requestCounter: null,
          state: "complete",
          receivedChunks: [],
        }
      : null;
  rig.input({ kind: "timer", purpose: "retry" });
  rig.answerPulls();
  assert.equal(rig.lastOps()[0]?.operationId, create?.operationId);
  answer(rig, [
    {
      operationId: create?.operationId as never,
      outcome: "committed",
      revision: rev("RN"),
      contentHash: hashOf(C2),
      position: pos(101),
      file: G1,
      currentPath: N_MD,
    },
  ]);
  rig.answerPulls(pos(101));
  const [del] = rig.lastOps();
  assert.ok(del?.kind === "delete");
  assert.equal(del.file, G1);
  assert.deepEqual(del.base, rev("RN"));
});

test("SP-381, FR-143: a refused create the user deleted is cleared with its delete, blocked item and staged content", () => {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  const bad = path("bad:name.md");
  rig.vault.userSave(bad, text(C2));
  rig.deliverEvents();
  rig.vault.userDelete(bad);
  rig.deliverEvents();
  rig.input({ kind: "app-state", state: "network-regained" });
  rig.answerPulls();
  const [create] = rig.lastOps();
  answer(rig, [
    { operationId: create?.operationId as never, outcome: "path-rejected", reason: "bad" },
  ]);
  const snapshot = rig.snapshot();
  assert.deepEqual(snapshot.queue, []);
  assert.deepEqual(snapshot.blocked, []);
  assert.equal(rig.store.readStaged(hashOf(C2)), null);
});

test("FR-143: a delete of an already-refused create clears it at once", () => {
  const rig = Rig.synced().ready();
  const bad = path("bad:name.md");
  rig.vault.userSave(bad, text(C2));
  rig.deliverEvents();
  const [create] = rig.lastOps();
  answer(rig, [
    { operationId: create?.operationId as never, outcome: "path-rejected", reason: "bad" },
  ]);
  assert.equal(rig.snapshot().blocked.length, 1);
  rig.vault.userDelete(bad);
  rig.deliverEvents();
  assert.deepEqual(rig.snapshot().queue, []);
  assert.deepEqual(rig.snapshot().blocked, []);
});

test("SP-382, FR-143: after conflict-copy the delete targets the copy; after already-present it is cleared", () => {
  const setup = () => {
    const rig = Rig.synced().ready();
    rig.input({ kind: "connection-lost" });
    rig.vault.userSave(N_MD, text(C2));
    rig.deliverEvents();
    rig.vault.userDelete(N_MD);
    rig.deliverEvents();
    rig.input({ kind: "app-state", state: "network-regained" });
    rig.answerPulls();
    const [create] = rig.lastOps();
    assert.ok(create !== undefined);
    return { rig, create };
  };
  {
    const { rig, create } = setup();
    answer(rig, [
      {
        operationId: create.operationId,
        outcome: "conflict-copy",
        copy: { file: fileId("COPY"), path: path("notes/n (copy).md"), revision: rev("RCOPY") },
        contentHash: hashOf(C2),
        position: pos(101),
        file: G1,
      },
    ]);
    rig.answerPulls(pos(101));
    const [del] = rig.lastOps();
    assert.ok(del?.kind === "delete");
    assert.equal(del.file, "COPY", "the copy holding C2 is deleted");
    assert.deepEqual(del.base, rev("RCOPY"));
    assert.equal(rig.bindingOf(G1), undefined, "the original file is never touched");
  }
  {
    const { rig, create } = setup();
    answer(rig, [
      {
        operationId: create.operationId,
        outcome: "already-present",
        revision: rev("RG"),
        file: G1,
        contentHash: hashOf(C2),
        currentPath: N_MD,
      },
    ]);
    assert.deepEqual(rig.queue(), [], "the delete is cleared");
    assert.equal(rig.bindingOf(G1), undefined, "G is taken on the next pull");
  }
});

test("FR-041: a created file is bound to the server's file, and its own entry is then skipped", () => {
  const rig = Rig.synced().ready();
  rig.vault.userSave(N_MD, text(C2));
  rig.deliverEvents();
  const [create] = rig.lastOps();
  answer(rig, [
    {
      operationId: create?.operationId as never,
      outcome: "committed",
      revision: rev("RN"),
      contentHash: hashOf(C2),
      position: pos(101),
      file: G1,
      currentPath: N_MD,
    },
  ]);
  const bound = rig.bindingOf(G1);
  assert.equal(bound?.path, N_MD);
  assert.equal(bound?.baseHash, hashOf(C2));
  const before = rig.emitted.length;
  rig.input({
    kind: "response",
    response: page(rig.counter(), [
      entry({ seq: 101, file: G1, revision: "RN", content: C2, path: N_MD, kind: "create" }),
    ]),
  });
  assert.ok(
    !rig.emitted.slice(before).some((e) => e.kind === "vault-apply" || e.kind === "transfer"),
  );
  assert.deepEqual(rig.queue(), []);
});

test("FR-130, data-model 3.2: a create acknowledged as a file rule 2a left waiting makes it held", () => {
  // Review P3-M2: the binding stayed "never held", so the user's delete was dropped.
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userSave(N_MD, text(C2));
  rig.deliverEvents();
  // A hint makes a pull due, so the pull goes before the queued create.
  rig.step({ kind: "hint", hint: { kind: "hint", vault: "v", epoch: "x", head: 101n } as never });
  rig.input({ kind: "app-state", state: "network-regained" });
  assert.equal(rig.lastSent().kind, "pull");
  rig.input({
    kind: "response",
    response: page(
      rig.counter(),
      [entry({ seq: 101, file: G1, path: N_MD, content: C3, kind: "create" })],
      { end: pos(101) },
    ),
  });
  assert.equal(rig.bindingOf(G1)?.needsCurrent, true, "rule 2a: G waits for the path");
  const create = rig.queue().find((item) => item.kind === "create");
  assert.ok(create !== undefined && create.status === "sent");
  answer(
    rig,
    [
      {
        operationId: create.operationId,
        outcome: "already-present",
        revision: rev("R102"),
        file: G1,
        contentHash: hashOf(C2),
        currentPath: N_MD,
      },
    ],
    pos(102),
  );
  const bound = rig.bindingOf(G1);
  assert.equal(bound?.baseHash, hashOf(C2));
  assert.equal(bound?.needsCurrent, false, "the device holds G's current content");
  assert.ok((bound?.heldContentSeq ?? 0n) >= 101n, "held from the entry already applied on");
  assert.deepEqual(rig.queue(), []);
  rig.input({ kind: "connection-lost" });
  rig.vault.userDelete(N_MD);
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((item) => [item.kind, item.target]),
    [["delete", { kind: "file", file: G1 }]],
    "the user's delete of G is queued",
  );
  rig.vault.userSave(N_MD, text(C1));
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((item) => item.kind),
    ["delete", "create"],
    "a later save at the path is a new file, not a conflict with G",
  );
});

test("FR-052: an acknowledgement older than an entry already applied keeps needsCurrent", () => {
  const { rig, op } = editRig();
  rig.store.commit({
    putBindings: [binding({ fileId: F1, path: A_MD, appliedSeq: seq(105), needsCurrent: true })],
  });
  rig.crash();
  rig.boot();
  const retried = rig.lastOps().find((o) => o.operationId === op.operationId);
  assert.ok(retried !== undefined, "the edit is sent again");
  answer(rig, [committed(op)], pos(105));
  const bound = rig.bindingOf(F1);
  assert.equal(bound?.baseHash, hashOf(C2));
  assert.equal(bound?.needsCurrent, true, "the entry at 105 is still to be fetched");
  assert.equal(bound?.heldContentSeq, 101n);
});
