/**
 * Seed 95 (crash-heavy, device C), FR-026, Table C row 3, FR-119 decision F, section 5.5 rule 2a.
 *
 * F1 is bound at notes/a.md holding C1. While the device is down the user moves it to notes/b.md
 * and saves a new file with C3 at notes/a.md. The device never takes that move in (decision F), so
 * the startup scan records C3 as F1's edit and the bytes at notes/b.md as a new file's create.
 * Meanwhile the server moved F1 to notes/b.md itself (an API move). The pulled move finds the
 * user's file at notes/b.md, so F1 stays at notes/a.md with a rule 2a item naming notes/b.md.
 *
 * Before the fix the create went out with the edit. The server asked for the edit's bytes
 * (`content-missing`) and answered the create `already-present` with F1, which still held C1 at
 * notes/b.md. The device bound notes/b.md to F1 while F1's edit, read from notes/a.md, was still
 * queued. That edit then committed: the binding said F1 holds C3 at notes/b.md, over a local file
 * holding C1, and nothing was queued for those bytes.
 *
 * The rule: a create waits while a rule 2a item says the server has another bound file at the
 * create's path, an earlier operation on that file is unacknowledged, and the create carries
 * content queued on that file. Near misses are sent as before: no server move, a create with other
 * content, a server move to another path, a refused operation on the file.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { type QueueItem, type SequencedRequest, toSafeCount } from "@obsidockd/protocol";
import { fileKey, type SendOptions, sendableItems } from "#src/queue/base-resolution.js";
import {
  A_MD,
  B_MD,
  C1,
  C2,
  C3,
  entry,
  F1,
  hashOf,
  page,
  path,
  pos,
  pushResult,
  Rig,
  rev,
  text,
} from "./harness.js";

type Op = Extract<SequencedRequest, { kind: "push" }>["operations"][number];

const C_MD = path("notes/c.md");

function pushedOps(rig: Rig, from = 0): Op[] {
  return rig.sent.slice(from).flatMap((r) => (r.kind === "push" ? r.operations : []));
}

function createsAt(ops: readonly Op[], at: string): Op[] {
  return ops.filter((o) => o.kind === "create" && o.path === at);
}

function editsOf(ops: readonly Op[]): Op[] {
  return ops.filter((o) => o.kind === "edit" && o.file === F1);
}

interface Shape {
  /** Where the server moved F1 while the device was down, or null for no server move. */
  readonly serverMovedTo: ReturnType<typeof path> | null;
  /** What the file the user moved to notes/b.md holds at the restart. */
  readonly movedHolds: string;
}

/** The seed's shape, up to the first push after the restart. */
function restartedAfterMoves(shape: Shape): { rig: Rig; booted: number } {
  const rig = Rig.synced().ready();
  rig.crash();
  rig.vault.userRename(A_MD, B_MD);
  if (shape.movedHolds !== C1) rig.vault.userSave(B_MD, text(shape.movedHolds));
  rig.vault.userSave(A_MD, text(C3));
  rig.vault.settle();
  rig.vault.takeEvents();
  const booted = rig.sent.length;
  rig.boot();
  if (shape.serverMovedTo !== null) {
    const pull = rig.lastSent();
    assert.equal(pull.kind, "pull");
    rig.input({
      kind: "response",
      response: page(pull.nonce.counter, [
        entry({
          kind: "move",
          seq: 101,
          revision: "R101",
          content: C1,
          path: shape.serverMovedTo,
          changes: ["path"],
        }),
      ]),
    });
  }
  rig.answerPulls(pos(shape.serverMovedTo === null ? 100 : 101));
  return { rig, booted };
}

function editItem(rig: Rig): QueueItem {
  const edit = rig.queue().find((q) => q.kind === "edit");
  assert.ok(edit !== undefined);
  return edit;
}

test("seed 95: a create at the path the server moved a bound file to waits for that file's queued edit", () => {
  const { rig, booted } = restartedAfterMoves({ serverMovedTo: B_MD, movedHolds: C1 });
  // Decision F: notes/a.md is still F1's file, and the moved bytes are a new file.
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.contentHash, q.derivedFromHash]),
    [
      ["edit", hashOf(C3), hashOf(C1)],
      ["create", hashOf(C1), null],
    ],
  );
  assert.deepEqual(
    rig.snapshot().blocked.map((b) => [b.fileId, b.path, b.reason, b.targetPath]),
    [[F1, A_MD, "local-obstacle", B_MD]],
    "rule 2a: the server has F1 at notes/b.md, which the user's file occupies",
  );
  assert.equal(editsOf(pushedOps(rig, booted)).length, 1, "F1's edit is sent");
  assert.deepEqual(
    createsAt(pushedOps(rig, booted), B_MD),
    [],
    "the create at notes/b.md is not sent while F1's edit is unacknowledged",
  );
  // As in the seed, the server asks for the edit's bytes. The create still waits.
  const answered = rig.sent.length;
  rig.input({
    kind: "response",
    response: pushResult(
      rig.counter(),
      [
        {
          operationId: editItem(rig).operationId,
          outcome: "content-missing",
          missingContent: [hashOf(C3)],
        },
      ],
      pos(101),
    ),
  });
  rig.answerPulls(pos(101));
  assert.deepEqual(createsAt(pushedOps(rig, answered), B_MD), []);
  assert.equal(rig.bindingOf(F1)?.path, A_MD, "F1 is not bound to the user's file at notes/b.md");
});

test("seed 95: once the edit is acknowledged the create is sent on its own", () => {
  const { rig } = restartedAfterMoves({ serverMovedTo: B_MD, movedHolds: C1 });
  const answered = rig.sent.length;
  rig.input({
    kind: "response",
    response: pushResult(
      rig.counter(),
      [
        {
          operationId: editItem(rig).operationId,
          outcome: "committed",
          revision: rev("R102"),
          contentHash: hashOf(C3),
          position: pos(102),
          file: F1,
          currentPath: B_MD,
        },
      ],
      pos(102),
    ),
  });
  rig.answerPulls(pos(102));
  assert.deepEqual(
    createsAt(pushedOps(rig, answered), B_MD).map((o) => (o.kind === "create" ? o.content : null)),
    [{ hash: hashOf(C1), size: text(C1).length }],
    "the new file at notes/b.md goes once nothing is queued on F1",
  );
  // The server now holds C3 in F1 at notes/b.md, so this create cannot be answered with F1.
  assert.equal(rig.read(B_MD), C1, "the user's bytes at notes/b.md are untouched");
});

test("near miss: with no server move the create goes with the edit", () => {
  const { rig, booted } = restartedAfterMoves({ serverMovedTo: null, movedHolds: C1 });
  const ops = pushedOps(rig, booted);
  assert.equal(editsOf(ops).length, 1);
  assert.equal(createsAt(ops, B_MD).length, 1);
});

test("near miss: a create with other content at the path the server moved the file to is sent", () => {
  const { rig, booted } = restartedAfterMoves({ serverMovedTo: B_MD, movedHolds: C2 });
  const ops = pushedOps(rig, booted);
  assert.equal(editsOf(ops).length, 1);
  assert.deepEqual(
    createsAt(ops, B_MD).map((o) => (o.kind === "create" ? o.content?.hash : null)),
    [hashOf(C2)],
  );
});

test("near miss: a server move to another path holds no create back", () => {
  const { rig, booted } = restartedAfterMoves({ serverMovedTo: C_MD, movedHolds: C1 });
  const ops = pushedOps(rig, booted);
  assert.equal(editsOf(ops).length, 1);
  assert.equal(createsAt(ops, B_MD).length, 1);
});

// The send order alone.

function item(overrides: Partial<QueueItem> & Pick<QueueItem, "operationId" | "kind">): QueueItem {
  return {
    status: "recorded",
    target: { kind: "path", path: B_MD },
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

const queuedEdit = item({
  operationId: "OE" as QueueItem["operationId"],
  kind: "edit",
  position: toSafeCount(1),
  target: { kind: "file", file: F1 },
  base: rev("R1"),
  contentHash: hashOf(C3),
  derivedFromHash: hashOf(C1),
});

function newCreate(at = B_MD, content = C1): QueueItem {
  return item({
    operationId: "OD" as QueueItem["operationId"],
    kind: "create",
    position: toSafeCount(2),
    target: { kind: "path", path: at },
    contentHash: hashOf(content),
  });
}

/** The send options with a rule 2a item of `file` naming `at`. */
function arrivingAt(at = B_MD, file = F1): SendOptions {
  const options = { deferredDue: false, arriving: new Map([[at, new Set([fileKey(file)])]]) };
  return options as SendOptions;
}

function ids(batch: readonly QueueItem[]): string[] {
  return batch.map((i) => i.operationId);
}

test("seed 95 (send order): a create waits behind an unacknowledged operation of the file the server has at its path", () => {
  assert.deepEqual(ids(sendableItems([queuedEdit, newCreate()], arrivingAt())), ["OE"]);
  const sent: QueueItem = { ...queuedEdit, status: "sent" };
  assert.deepEqual(ids(sendableItems([sent, newCreate()], arrivingAt())), ["OE"]);
  const deferred: QueueItem = { ...queuedEdit, status: "deferred" };
  assert.deepEqual(
    ids(sendableItems([deferred, newCreate()], arrivingAt())),
    [],
    "the create waits while the edit waits for its upload, too",
  );
});

test("near miss (send order): a create at another path is sent", () => {
  assert.deepEqual(ids(sendableItems([queuedEdit, newCreate(C_MD)], arrivingAt())), ["OE", "OD"]);
});

test("near miss (send order): a create with other content is sent", () => {
  assert.deepEqual(ids(sendableItems([queuedEdit, newCreate(B_MD, C2)], arrivingAt())), [
    "OE",
    "OD",
  ]);
});

test("near miss (send order): with no rule 2a item at the create's path it is sent", () => {
  assert.deepEqual(ids(sendableItems([queuedEdit, newCreate()], { deferredDue: false })), [
    "OE",
    "OD",
  ]);
  assert.deepEqual(ids(sendableItems([queuedEdit, newCreate()], arrivingAt(C_MD))), ["OE", "OD"]);
});

test("near miss (send order): a rule 2a item of another file holds nothing back", () => {
  const other = "F9" as typeof F1;
  assert.deepEqual(ids(sendableItems([queuedEdit, newCreate()], arrivingAt(B_MD, other))), [
    "OE",
    "OD",
  ]);
});

test("near miss (send order): a refused (blocked) operation on the file holds nothing back", () => {
  const refused: QueueItem = { ...queuedEdit, status: "blocked" };
  assert.deepEqual(ids(sendableItems([refused, newCreate()], arrivingAt())), ["OD"]);
});

test("near miss (send order): with nothing queued on the file the create is sent", () => {
  assert.deepEqual(ids(sendableItems([newCreate()], arrivingAt())), ["OD"]);
});

test("near miss (send order): an operation queued on the file after the create holds nothing back", () => {
  const later: QueueItem = { ...queuedEdit, position: toSafeCount(3) };
  assert.deepEqual(ids(sendableItems([newCreate(), later], arrivingAt())), ["OD", "OE"]);
});

// Seed 5609 (mixed-version, device B): the operation on the file was recorded after the create.

/** The send options with a rule 2a item of F1 naming notes/b.md, F1 bound with `content`. */
function arrivingHolding(content: string): SendOptions {
  return { ...arrivingAt(), arrivingHolds: new Map([[fileKey(F1), hashOf(content)]]) };
}

const laterEdit: QueueItem = { ...queuedEdit, position: toSafeCount(3) };

test("seed 5609 (send order): a create with the content the file is bound with waits behind the file's later operation", () => {
  assert.deepEqual(ids(sendableItems([newCreate(), laterEdit], arrivingHolding(C1))), ["OE"]);
  for (const status of ["sent", "resolving", "deferred"] as const) {
    const batch = sendableItems([newCreate(), { ...laterEdit, status }], arrivingHolding(C1));
    assert.equal(ids(batch).includes("OD"), false, status);
  }
});

test("near miss (send order): a later operation holds back no create with other content, and no create at another path", () => {
  assert.deepEqual(ids(sendableItems([newCreate(), laterEdit], arrivingHolding(C2))), ["OD", "OE"]);
  assert.deepEqual(ids(sendableItems([newCreate(C_MD), laterEdit], arrivingHolding(C1))), [
    "OD",
    "OE",
  ]);
});

test("near miss (send order): with nothing queued on the file, or only a refused operation, the create is sent", () => {
  assert.deepEqual(ids(sendableItems([newCreate()], arrivingHolding(C1))), ["OD"]);
  const refused: QueueItem = { ...laterEdit, status: "blocked" };
  assert.deepEqual(ids(sendableItems([newCreate(), refused], arrivingHolding(C1))), ["OD"]);
});

test("near miss (send order): an operation on several files, which may wait for the create, holds nothing back", () => {
  const group = item({
    operationId: "OG" as QueueItem["operationId"],
    kind: "move",
    position: toSafeCount(3),
    target: {
      kind: "members",
      members: [
        {
          target: { kind: "file", file: F1 },
          base: rev("R1"),
          toPath: path("z/a.md"),
          derivedFromPath: A_MD,
        },
        {
          target: { kind: "queued", operationId: newCreate().operationId },
          base: null,
          toPath: path("z/b.md"),
          derivedFromPath: B_MD,
        },
      ],
    } as QueueItem["target"],
  });
  assert.deepEqual(ids(sendableItems([newCreate(), group], arrivingHolding(C1))), ["OD"]);
});

/** Answers the operation last sent on F1 as committed at `seq`. */
function commitEdit(rig: Rig, content: string, seq: number): void {
  rig.input({
    kind: "response",
    response: pushResult(
      rig.counter(),
      [
        {
          operationId: editItem(rig).operationId,
          outcome: "committed",
          revision: rev(`R${seq}`),
          contentHash: hashOf(content),
          position: pos(seq),
          file: F1,
          currentPath: B_MD,
        },
      ],
      pos(seq),
    ),
  });
  rig.answerPulls(pos(seq));
}

test("seed 5609: the create waits while a later edit of the bound file is queued, then is sent", () => {
  // notes/b.md and notes/a.md hold the same content, so F1's edit takes the server's file to it.
  const { rig } = restartedAfterMoves({ serverMovedTo: B_MD, movedHolds: C3 });
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.contentHash]),
    [
      ["edit", hashOf(C3)],
      ["create", hashOf(C3)],
      ["edit", hashOf(C2)],
    ],
  );
  let from = rig.sent.length;
  commitEdit(rig, C3, 102);
  assert.equal(rig.bindingOf(F1)?.baseHash, hashOf(C3));
  assert.deepEqual(createsAt(pushedOps(rig, from), B_MD), [], "the server's F1 holds C3 there");
  assert.equal(editsOf(pushedOps(rig, from)).length, 1, "F1's next edit goes first");
  from = rig.sent.length;
  commitEdit(rig, C2, 103);
  assert.equal(createsAt(pushedOps(rig, from), B_MD).length, 1);
  assert.equal(rig.bindingOf(F1)?.path, A_MD);
});

test("seed 5609 at 96 actions: a deferred create that waits behind another operation is sent once that is acknowledged", () => {
  const { rig } = restartedAfterMoves({ serverMovedTo: null, movedHolds: C3 });
  const ops = rig.lastOps();
  assert.deepEqual(
    ops.map((o) => o.kind),
    ["edit", "create"],
  );
  rig.input({
    kind: "response",
    response: pushResult(
      rig.counter(),
      ops.map((o) => ({ operationId: o.operationId, outcome: "retry-later", reason: "busy" })),
      pos(101),
    ),
  });
  // The server moved F1 onto the create's path meanwhile.
  rig.input({
    kind: "response",
    response: page(rig.counter(), [
      entry({
        kind: "move",
        seq: 101,
        revision: "R101",
        content: C1,
        path: B_MD,
        changes: ["path"],
      }),
    ]),
  });
  rig.answerPulls(pos(101));
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.status]),
    [
      ["edit", "deferred"],
      ["create", "deferred"],
    ],
  );
  rig.input({ kind: "timer", purpose: "retry" });
  rig.answerPulls(pos(101));
  assert.deepEqual(
    rig.lastOps().map((o) => o.kind),
    ["edit"],
    "the create waits behind F1's edit",
  );
  const from = rig.sent.length;
  commitEdit(rig, C3, 102);
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.status]),
    [["create", "sent"]],
  );
  assert.equal(createsAt(pushedOps(rig, from), B_MD).length, 1);
});
