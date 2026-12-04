/**
 * Seed 654 (crash-heavy, device A), FR-031, FR-050 rule 2, FR-119 decision F2.
 *
 * A new file C at daily/c.md is queued as a create, and the user's move of the folder daily to
 * archive is queued with C as its member; neither is acknowledged. While the device is down the user
 * moves the folder back and saves new content at archive/c.md. The startup scan records, as FR-119
 * decision F2 says, the content at archive/c.md as C's edit (the file at the path of a file that
 * left while the device was down is that file) and the bytes back at daily/c.md as a new file D.
 *
 * Before the fix D's create was sent at once, while the folder move still waited for C's
 * acknowledgement. The server still had C's file at daily/c.md with the same bytes, so D was
 * answered `already-present` naming C's file: one server file had two local files behind it. The
 * folder move's pulled entry then found D's bytes at the bound path, differing from C's queued edit,
 * and queued them as a further edit derived from the newer content: the server ended with the
 * older bytes, and the newer ones stayed only on the device.
 *
 * The rule: a create waits while an earlier queued move that takes another file away from the
 * create's path is not sent before it, when the create carries content queued on that file. Near
 * misses: a create at another path, a create with other content, or a create behind a move sent in
 * the same batch before it, is sent as before.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { type QueueItem, type SequencedRequest, toSafeCount } from "@obsidockd/protocol";
import { sendableItems } from "#src/queue/base-resolution.js";
import {
  A_MD,
  B_MD,
  C1,
  C2,
  C3,
  F1,
  fileId,
  hashOf,
  path,
  pos,
  pushResult,
  Rig,
  rev,
  text,
} from "./harness.js";

type Op = Extract<SequencedRequest, { kind: "push" }>["operations"][number];

const DAILY = path("daily");
const ARCHIVE = path("archive");
const DAILY_C = path("daily/c.md");
const ARCHIVE_C = path("archive/c.md");
const FC = fileId("FC");

function pushedOps(rig: Rig, from = 0): Op[] {
  return rig.sent.slice(from).flatMap((r) => (r.kind === "push" ? r.operations : []));
}

function createsAt(ops: readonly Op[], at: string): Op[] {
  return ops.filter((o) => o.kind === "create" && o.path === at);
}

/** The 654 shape, up to the restart scan. Returns the rig and C's create. */
function movedBackWhileDown(): { rig: Rig; create: QueueItem; booted: number } {
  const rig = Rig.synced().ready();
  rig.vault.userSave(DAILY_C, text(C2));
  rig.deliverEvents();
  const create = rig.queue().find((q) => q.kind === "create");
  assert.ok(create !== undefined);
  rig.vault.userRenameFolder(DAILY, ARCHIVE);
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.status]),
    [
      ["create", "sent"],
      ["folder-move", "recorded"],
    ],
    "the folder move of a queued create waits for the create's acknowledgement",
  );
  rig.crash();
  rig.vault.userRenameFolder(ARCHIVE, DAILY);
  rig.vault.userSave(ARCHIVE_C, text(C3));
  rig.vault.settle();
  rig.vault.takeEvents();
  const booted = rig.sent.length;
  rig.boot();
  rig.answerPulls();
  return { rig, create, booted };
}

test("seed 654: the new file at the path the folder move left is not sent before that move", () => {
  const { rig, create, booted } = movedBackWhileDown();
  // Decision F2: archive/c.md is C's file; daily/c.md is a new file.
  assert.deepEqual(
    rig
      .queue()
      .filter((q) => q.kind !== "folder-move")
      .map((q) => [q.kind, q.contentHash]),
    [
      ["create", hashOf(C2)],
      ["edit", hashOf(C3)],
      ["create", hashOf(C2)],
    ],
  );
  assert.deepEqual(
    createsAt(pushedOps(rig, booted), DAILY_C).map((o) => o.operationId),
    [create.operationId],
    "the restart resends C's own create only",
  );
  // As in the seed, the server asks for C's bytes: C waits for its upload, so the folder move
  // still cannot go. The new file's create must not go ahead of it.
  const answered = rig.sent.length;
  rig.input({
    kind: "response",
    response: pushResult(
      rig.counter(),
      [
        {
          operationId: create.operationId,
          outcome: "content-missing",
          missingContent: [hashOf(C2)],
        },
      ],
      pos(100),
    ),
  });
  rig.answerPulls();
  assert.deepEqual(
    createsAt(pushedOps(rig, answered), DAILY_C),
    [],
    "the new file at daily/c.md waits behind the move away from daily/c.md",
  );
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.status]),
    [
      ["create", "deferred"],
      ["folder-move", "recorded"],
      ["edit", "recorded"],
      ["create", "recorded"],
    ],
  );
});

test("seed 654: once C is committed the folder move goes first, then the new file", () => {
  const { rig, create } = movedBackWhileDown();
  const answered = rig.sent.length;
  rig.input({
    kind: "response",
    response: pushResult(
      rig.counter(),
      [
        {
          operationId: create.operationId,
          outcome: "committed",
          revision: rev("RC"),
          contentHash: hashOf(C2),
          position: pos(101),
          file: FC,
          currentPath: DAILY_C,
        },
      ],
      pos(101),
    ),
  });
  rig.answerPulls(pos(101));
  const after = pushedOps(rig, answered);
  const move = after.findIndex((o) => o.kind === "folder-move" || o.kind === "move");
  const second = after.findIndex((o) => o.kind === "create" && o.path === DAILY_C);
  assert.ok(move >= 0, "the folder move is sent");
  assert.ok(second < 0 || second > move, "the new file's create never goes before the move");
  const fm = after[move];
  assert.ok(fm !== undefined);
  // Once the move is acknowledged, the new file at daily/c.md goes as its own create, and C's
  // edit carries the newer bytes found at archive/c.md.
  const moved = rig.sent.length;
  rig.input({
    kind: "response",
    response: pushResult(
      rig.counter(),
      [
        {
          operationId: fm.operationId,
          outcome: "committed",
          revision: rev("RM"),
          position: pos(102),
          file: FC,
          currentPath: ARCHIVE_C,
          skippedMembers: [],
        },
      ],
      pos(102),
    ),
  });
  rig.answerPulls(pos(102));
  const later = pushedOps(rig, moved);
  assert.deepEqual(
    later.filter((o) => o.kind === "create" && o.path === DAILY_C).map((o) => o.kind),
    ["create"],
    "the new file at daily/c.md is sent once the move away from that path is acknowledged",
  );
  assert.deepEqual(
    later.filter((o) => o.kind === "edit").map((o) => (o.kind === "edit" ? o.file : null)),
    [FC],
    "C's edit is sent for C's file only",
  );
});

/** Queue items for the unit tests of the send order. */
function item(overrides: Partial<QueueItem> & Pick<QueueItem, "operationId" | "kind">): QueueItem {
  return {
    status: "recorded",
    target: { kind: "path", path: DAILY_C },
    base: null,
    contentHash: null,
    contentSize: null,
    deviceVersionHash: null,
    derivedFromHash: null,
    derivedFromPath: null,
    position: toSafeCount(0),
    ...overrides,
  } as QueueItem;
}

const unresolvedMove = item({
  operationId: "OM" as QueueItem["operationId"],
  kind: "folder-move",
  position: toSafeCount(2),
  target: {
    kind: "members",
    members: [
      {
        target: { kind: "queued", operationId: "OC" as QueueItem["operationId"] },
        toPath: ARCHIVE_C,
        base: null,
        derivedFromPath: DAILY_C,
      },
    ],
  },
} as Partial<QueueItem> & Pick<QueueItem, "operationId" | "kind">);

const firstCreate = item({
  operationId: "OC" as QueueItem["operationId"],
  kind: "create",
  position: toSafeCount(1),
  status: "sent",
  contentHash: hashOf(C2),
});

function newCreate(at = DAILY_C): QueueItem {
  return item({
    operationId: "OD" as QueueItem["operationId"],
    kind: "create",
    position: toSafeCount(3),
    target: { kind: "path", path: at },
    contentHash: hashOf(C2),
  });
}

test("seed 654 (send order): a create waits behind an unsent move away from its path", () => {
  const batch = sendableItems([firstCreate, unresolvedMove, newCreate()], { deferredDue: false });
  assert.deepEqual(
    batch.map((i) => i.operationId),
    ["OC"],
  );
});

test("near miss: a create at another path is sent", () => {
  const batch = sendableItems([firstCreate, unresolvedMove, newCreate(path("daily/d.md"))], {
    deferredDue: false,
  });
  assert.deepEqual(
    batch.map((i) => i.operationId),
    ["OC", "OD"],
  );
});

test("near miss: a create with other content at the path the move leaves is sent", () => {
  const other: QueueItem = { ...newCreate(), contentHash: hashOf(C3) };
  const batch = sendableItems([firstCreate, unresolvedMove, other], { deferredDue: false });
  assert.deepEqual(
    batch.map((i) => i.operationId),
    ["OC", "OD"],
  );
});

test("near miss: a create behind a move sent before it in the same batch is sent", () => {
  const resolved: QueueItem = {
    ...unresolvedMove,
    target: {
      kind: "members",
      members: [
        {
          target: { kind: "file", file: FC },
          toPath: ARCHIVE_C,
          base: rev("RC"),
          derivedFromPath: DAILY_C,
        },
      ],
    },
  };
  const batch = sendableItems([resolved, newCreate()], { deferredDue: false });
  assert.deepEqual(
    batch.map((i) => i.operationId),
    ["OM", "OD"],
  );
});

test("near miss: a refused (blocked) move away holds nothing back", () => {
  const batch = sendableItems([{ ...unresolvedMove, status: "blocked" }, newCreate()], {
    deferredDue: false,
  });
  assert.deepEqual(
    batch.map((i) => i.operationId),
    ["OD"],
  );
});

// Near misses for the recording, unchanged by the rule above.

function edits(rig: Rig): QueueItem[] {
  return rig.queue().filter((q) => q.kind === "edit");
}

test("near miss: a folder move that really took the create's file keeps a later save there as the create's edit", () => {
  const rig = Rig.synced().ready();
  rig.vault.userSave(DAILY_C, text(C2));
  rig.deliverEvents();
  const create = rig.queue().find((q) => q.kind === "create");
  assert.ok(create !== undefined);
  rig.vault.userRenameFolder(DAILY, ARCHIVE);
  rig.deliverEvents();
  rig.crash();
  rig.vault.userSave(ARCHIVE_C, text(C3));
  rig.vault.settle();
  rig.vault.takeEvents();
  rig.boot();
  rig.answerPulls();
  assert.deepEqual(
    edits(rig).map((q) => [q.target, q.contentHash, q.derivedFromHash]),
    [[{ kind: "queued", operationId: create.operationId }, hashOf(C3), hashOf(C2)]],
  );
  assert.deepEqual(
    rig.queue().map((q) => q.kind),
    ["create", "folder-move", "edit"],
  );
});

test("near miss: a save of the base content after a seen move is still the file's edit", () => {
  const rig = Rig.synced().ready();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  rig.vault.userRename(A_MD, B_MD);
  rig.deliverEvents();
  rig.vault.userSave(B_MD, text(C1));
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.contentHash]),
    [
      ["edit", hashOf(C2)],
      ["move", null],
      ["edit", hashOf(C1)],
    ],
  );
  assert.deepEqual(edits(rig)[1]?.target, { kind: "file", file: F1 });
});

test("near miss (FR-130): a delete then a save at the same path before the delete is handled is the same file saved again", () => {
  const rig = Rig.synced().ready();
  rig.vault.userDelete(A_MD);
  rig.vault.userSave(A_MD, text(C3));
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.target, q.contentHash]),
    [["edit", { kind: "file", file: F1 }, hashOf(C3)]],
  );
});
