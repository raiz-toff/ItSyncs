/**
 * Rule 2a, FR-049: a file's own blocked item naming the path an earlier entry gave it ends with every
 * later entry that says the server holds the file elsewhere, or nowhere: a delete while the device
 * keeps unacknowledged content of the file (seeds 3639, 5060, 5810), an entry of a missing file (seed
 * 4372) and an entry that binds a never-held file again (seeds 5531, 5759). Left in place it holds the
 * file's fetch back for as long as a kept file stands at that old path.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type BlockedItem,
  type OperationId,
  operationIdFromBytes,
  type PresentedEntry,
  type QueueItem,
  type VaultPath,
} from "@obsidockd/protocol";
import {
  A_MD,
  B_MD,
  binding,
  C1,
  C2,
  C3,
  entry,
  F1,
  fileId,
  hashOf,
  page,
  path,
  pos,
  pushResult,
  Rig,
  rev,
  seq,
  serveContents,
  text,
} from "./harness.js";

const G1 = fileId("G1");
const KEPT = "the user's other file";
const FREE = path("archive/b.md");
const INBOX = path("inbox.md");

const itemsOf = (rig: Rig): (readonly [string, string | null])[] =>
  rig
    .snapshot()
    .blocked.filter((b) => b.fileId === F1)
    .map((b) => [b.path, b.targetPath] as const);

/** F1 at notes/a.md with an item naming notes/b.md, where G1 is held; G1's own refusal stands. */
function rigWith(
  fields: Partial<Parameters<typeof binding>[0]>,
  owner: OperationId | null = null,
): Rig {
  const rig = new Rig();
  rig.vault.seedFile(B_MD, text(KEPT));
  rig.seed([
    binding({ fileId: F1, path: A_MD, ...fields }),
    binding({ fileId: G1, path: B_MD, baseHash: hashOf(KEPT) }),
  ]);
  const refused: BlockedItem = {
    path: B_MD,
    reason: "path-collision",
    fileId: G1,
    operationId: null,
    contentHash: null,
    targetPath: null,
  };
  const waiting: BlockedItem = {
    path: A_MD,
    reason: "local-obstacle",
    fileId: F1,
    operationId: owner,
    contentHash: null,
    targetPath: B_MD,
  };
  rig.store.commit({ putBlocked: [refused, waiting] });
  return rig;
}

function queued(
  fields: Pick<QueueItem, "kind" | "target" | "base" | "derivedFromHash">,
): QueueItem {
  return {
    operationId: operationIdFromBytes(new Uint8Array(16).fill(9)),
    position: 0 as never,
    status: "recorded",
    contentHash: hashOf(C3),
    contentSize: text(C3).length as never,
    deviceVersionHash: null,
    deviceVersionSize: null,
    derivedFromPath: null,
    staleRounds: 0 as never,
    movedOutOfSyncedSet: false,
    fromQueuedOperation: false,
    ...fields,
  };
}

/** Queues `item` before the first pull, which goes before every push. */
function withQueued(rig: Rig, item: QueueItem): void {
  rig.store.stage(hashOf(C3), text(C3));
  const { state } = rig.snapshot();
  rig.store.commit({ putQueue: [item], state: { ...state, firstPullPending: true } });
}

function pull(rig: Rig, entries: PresentedEntry[]): void {
  if (rig.state.awaiting?.kind !== "pull") rig.input({ kind: "timer", purpose: "periodic-pull" });
  assert.equal(rig.state.awaiting?.kind, "pull");
  rig.input({ kind: "response", response: page(rig.counter(), entries) });
  rig.answerPulls(pos(101));
}

/** The user's edit of F1 is sent and not decided yet, and the server's delete of F1 arrives. */
function deletedWhileEdited(owner: OperationId | null = null): Rig {
  const rig = rigWith({}, owner);
  rig.vault.seedFile(A_MD, text(C1));
  rig.boot();
  rig.answerPulls();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  const edit = rig.queue().find((q) => q.kind === "edit");
  assert.ok(edit !== undefined && edit.status === "sent", "the edit is sent, unanswered");
  rig.input({
    kind: "response",
    response: pushResult(
      rig.counter(),
      [{ operationId: edit.operationId, outcome: "retry-later", reason: "busy" }],
      pos(100),
    ),
  });
  assert.equal(itemsOf(rig).length, 1);
  pull(rig, [entry({ seq: 101, path: B_MD, state: "deleted" })]);
  return rig;
}

test("seeds 3639, 5060, 5810: a pulled delete ends the item although unacknowledged content keeps the binding", () => {
  const rig = deletedWhileEdited();
  assert.deepEqual(itemsOf(rig), []);
  assert.equal(rig.read(A_MD), C2, "the user's content is kept");
  assert.ok(
    rig.queue().some((q) => q.kind === "edit"),
    "and is still to be sent",
  );
  assert.equal(rig.snapshot().blocked.filter((b) => b.fileId === G1).length, 1);
});

/** F1 is missing at notes/a.md, a create is queued at inbox.md; the server moves F1 to `to`. */
function missingMoved(to: VaultPath): Rig {
  const rig = rigWith({ needsCurrent: true });
  rig.store.commit({ putMissing: [{ fileId: F1, path: A_MD, holdId: null }] });
  rig.vault.seedFile(INBOX, text(C3));
  withQueued(
    rig,
    queued({
      kind: "create",
      target: { kind: "path", path: INBOX },
      base: null,
      derivedFromHash: null,
    }),
  );
  rig.boot();
  pull(rig, [entry({ seq: 101, path: to, kind: "move", changes: ["path"] })]);
  return rig;
}

test("seed 4372: an entry that moves a missing file to a taken path aims its item there", () => {
  const rig = missingMoved(INBOX);
  assert.deepEqual(itemsOf(rig), [[A_MD, INBOX]]);
  assert.equal(rig.read(INBOX), C3, "the user's new file is untouched");
});

test("seed 4372: an entry that moves a missing file to a free path ends its item", () => {
  const rig = missingMoved(FREE);
  assert.deepEqual(itemsOf(rig), []);
  assert.equal(rig.bindingOf(F1)?.path, FREE);
});

test("seed 4372 near miss: an entry that names the item's own target leaves the item alone", () => {
  assert.deepEqual(itemsOf(missingMoved(B_MD)), [[A_MD, B_MD]]);
});

const UNHELD = {
  base: rev("RX1"),
  baseHash: hashOf(C2),
  heldContentSeq: seq(0),
  lastAck: null,
  needsCurrent: true,
};

/** F1 was never held; `taken` puts a file of the user's where F1 is bound. */
function unheldEntry(to: VaultPath, owner: OperationId | null = null): Rig {
  const rig = rigWith(UNHELD, owner);
  rig.vault.seedFile(A_MD, text(C3));
  rig.respondTransfer = serveContents(new Map([["RX2", C2]]));
  rig.boot();
  pull(rig, [entry({ seq: 101, path: to, content: C2, revision: "RX2" })]);
  return rig;
}

test("seed 5759: an entry that binds a never-held file where it is bound ends its item naming another path", () => {
  const rig = unheldEntry(A_MD);
  assert.deepEqual(itemsOf(rig), []);
  assert.equal(rig.bindingOf(F1)?.path, A_MD);
  assert.equal(rig.read(A_MD), C3, "the user's own file there is untouched");
});

test("decision AG near miss: an item that belongs to a queued operation is left to that operation", () => {
  const rig = unheldEntry(A_MD, operationIdFromBytes(new Uint8Array(16).fill(7)));
  assert.deepEqual(itemsOf(rig), [[A_MD, B_MD]]);
});

test("seed 5531: an entry of a never-held file whose queued content is undecided ends its item too", () => {
  const rig = rigWith(UNHELD);
  withQueued(
    rig,
    queued({
      kind: "edit",
      target: { kind: "file", file: F1 },
      base: rev("RX1"),
      derivedFromHash: hashOf(C2),
    }),
  );
  rig.boot();
  pull(rig, [entry({ seq: 101, path: FREE, content: C2, revision: "RX2" })]);
  assert.deepEqual(itemsOf(rig), []);
  assert.equal(rig.bindingOf(F1)?.path, FREE);
  assert.ok(
    rig.queue().some((q) => q.kind === "edit"),
    "the queued edit is not cleared (FR-042)",
  );
});

function rules(rig: Rig, folders: readonly string[]): void {
  rig.capabilities.setRules({ excludedFolders: folders.map((f) => path(f)) });
  rig.input({ kind: "selective-sync-changed" });
  rig.run();
}

/** F1 is held, unchanged, in a folder the device then excludes; an entry gives it a path there. */
function excludedEntry(to: VaultPath, owner: OperationId | null = null): Rig {
  const rig = rigWith({}, owner);
  rig.vault.seedFile(A_MD, text(C1));
  rig.respondTransfer = serveContents(new Map(), {
    revision: rev("RX2"),
    path: to,
    content: C2,
  });
  rig.boot();
  rig.answerPulls();
  rules(rig, ["notes"]);
  rig.answerPulls();
  assert.equal(itemsOf(rig).length, 1);
  pull(rig, [entry({ seq: 101, path: to, content: C2, revision: "RX2" })]);
  return rig;
}

test("seed 5380: an entry that names the file's own path, which a rule excludes, ends its item", () => {
  const rig = excludedEntry(A_MD);
  assert.deepEqual(itemsOf(rig), []);
  assert.equal(rig.read(A_MD), C1, "nothing is fetched under the rule");
  rules(rig, []);
  rig.answerPulls(pos(101));
  assert.equal(rig.read(A_MD), C2, "once the rule ends the file is fetched");
});

test("seed 5380 near miss: an entry that names the item's own target leaves the item alone", () => {
  assert.deepEqual(itemsOf(excludedEntry(B_MD)), [[A_MD, B_MD]]);
});

test("seed 5380 near miss: an item that belongs to a queued operation is left alone", () => {
  const rig = excludedEntry(A_MD, operationIdFromBytes(new Uint8Array(16).fill(7)));
  assert.deepEqual(itemsOf(rig), [[A_MD, B_MD]]);
});

function folderMoveOf(to: VaultPath, at = 101): PresentedEntry {
  return {
    kind: "folder-move",
    seq: seq(at),
    file: null,
    revisions: [
      {
        file: F1,
        revision: rev("M1"),
        hash: hashOf(C1),
        size: text(C1).length,
        path: to,
        state: "live",
        changes: ["path"],
        role: "current",
      },
    ],
    members: [{ file: F1, revision: rev("M1"), fromPath: path("old/a.md"), toPath: to }],
    holdId: null,
    autoMerged: false,
    envelope: null,
  };
}

function deliveredFolderMove(to: VaultPath, fields: Parameters<typeof rigWith>[0] = {}): Rig {
  const rig = rigWith(fields);
  rig.vault.seedFile(A_MD, text(C1));
  rig.boot();
  rig.input({ kind: "response", response: page(rig.counter(), [folderMoveOf(to)]) });
  rig.run();
  return rig;
}

test("user-choices seed 675: a folder move's entry that puts the file where it is bound ends its item naming another path", () => {
  assert.deepEqual(itemsOf(deliveredFolderMove(A_MD)), []);
});

test("near miss: a folder move's entry that gives the file the path its item names leaves it waiting there", () => {
  assert.deepEqual(itemsOf(deliveredFolderMove(B_MD)), [[A_MD, B_MD]]);
});

test("near miss: an entry the device already applied ends no item", () => {
  assert.deepEqual(itemsOf(deliveredFolderMove(A_MD, { appliedSeq: seq(101) })), [[A_MD, B_MD]]);
});
