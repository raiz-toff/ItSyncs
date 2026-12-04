/** Queue ordering and base resolution (T092: FR-026, FR-143). */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type OperationId,
  type QueueFileRef,
  type QueueItem,
  type QueueTarget,
  toSafeCount,
} from "@obsidockd/protocol";
import {
  blockedCreateAt,
  isResolved,
  localPathOfCreate,
  queuedCreateAt,
  resolveSuccessors,
  sendableItems,
  withoutQueuedMember,
} from "#src/queue/base-resolution.js";
import {
  A_MD,
  B_MD,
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

let next = 0;
function item(fields: Partial<QueueItem> & Pick<QueueItem, "kind" | "target">): QueueItem {
  next++;
  return {
    operationId: `op${next}` as OperationId,
    position: toSafeCount(next),
    status: "recorded",
    base: null,
    contentHash: null,
    contentSize: null,
    deviceVersionHash: null,
    deviceVersionSize: null,
    derivedFromHash: null,
    derivedFromPath: null,
    staleRounds: toSafeCount(0),
    movedOutOfSyncedSet: false,
    fromQueuedOperation: false,
    ...fields,
  };
}

const onFile = (file = F1): QueueTarget => ({ kind: "file", file });
const move = (
  to: string,
  from: string,
  target: QueueFileRef = { kind: "file", file: F1 },
): QueueTarget => ({
  kind: "members",
  members: [{ target, base: rev("R1"), toPath: path(to), derivedFromPath: path(from) }],
});

test("FR-026: operations go in record order, at most one in flight per file", () => {
  const first = item({ kind: "edit", target: onFile(), base: rev("R1") });
  const second = item({ kind: "edit", target: onFile(), base: rev("R1") });
  const other = item({ kind: "edit", target: onFile(fileId("F2")), base: rev("R7") });
  const batch = sendableItems([first, second, other], { deferredDue: false });
  assert.deepEqual(
    batch.map((i) => i.operationId),
    [first.operationId, other.operationId],
  );
});

test("FR-026: a folder move counts as an operation on every member", () => {
  const folder = item({
    kind: "folder-move",
    target: {
      kind: "members",
      members: [
        {
          target: onFile(F1) as never,
          base: rev("R1"),
          toPath: path("x/a.md"),
          derivedFromPath: A_MD,
        },
        {
          target: onFile(fileId("F2")) as never,
          base: rev("R2"),
          toPath: path("x/c.md"),
          derivedFromPath: path("notes/c.md"),
        },
      ],
    },
  });
  const edit = item({ kind: "edit", target: onFile(fileId("F2")), base: rev("R2") });
  const batch = sendableItems([folder, edit], { deferredDue: false });
  assert.deepEqual(
    batch.map((i) => i.kind),
    ["folder-move"],
  );
});

test("SP-037: an operation on a queued create waits for the create's outcome", () => {
  const create = item({ kind: "create", target: { kind: "path", path: path("g.md") } });
  const edit = item({ kind: "edit", target: { kind: "queued", operationId: create.operationId } });
  assert.deepEqual(
    sendableItems([create, edit], { deferredDue: false }).map((i) => i.kind),
    ["create"],
  );
  assert.deepEqual(
    sendableItems([{ ...create, status: "sent" }, edit], { deferredDue: false }).length,
    1,
  );
});

test("a deferred item waits for its retry, and a refused item holds nothing back", () => {
  const deferred = item({ kind: "edit", target: onFile(), base: rev("R1"), status: "deferred" });
  const later = item({ kind: "edit", target: onFile(), base: rev("R1") });
  assert.deepEqual(sendableItems([deferred, later], { deferredDue: false }), []);
  assert.deepEqual(
    sendableItems([deferred, later], { deferredDue: true }).map((i) => i.operationId),
    [deferred.operationId],
  );
  const blocked = item({ kind: "move", target: move("x.md", "a.md"), status: "blocked" });
  const edit = item({ kind: "edit", target: onFile(), base: rev("R1") });
  assert.deepEqual(
    sendableItems([blocked, edit], { deferredDue: false }).map((i) => i.operationId),
    [edit.operationId],
  );
});

test("FR-026: an edit takes the previous revision as base only when it holds the content it was derived from", () => {
  const first = item({ kind: "edit", target: onFile(), base: rev("R1"), contentHash: hashOf(C2) });
  const derived = item({
    kind: "edit",
    target: onFile(),
    base: rev("R1"),
    derivedFromHash: hashOf(C2),
  });
  const other = item({
    kind: "edit",
    target: onFile(),
    base: rev("R1"),
    derivedFromHash: hashOf(C3),
  });
  const ack = { file: F1, revision: rev("R2"), hash: hashOf(C2), path: A_MD };
  const changed = resolveSuccessors([first, derived, other], first, ack);
  assert.deepEqual(
    changed.map((i) => [i.operationId, i.base]),
    [
      [derived.operationId, rev("R2")],
      [other.operationId, rev("R1")],
    ],
  );
});

test("FR-026: a move takes the previous revision only when its path is the path the user moved from", () => {
  const first = item({ kind: "move", target: move("notes/b.md", "notes/a.md") });
  const fromB = item({ kind: "move", target: move("notes/c.md", "notes/b.md") });
  const fromX = item({ kind: "move", target: move("notes/d.md", "notes/x.md") });
  const ack = { file: F1, revision: rev("R2"), hash: null, path: B_MD };
  const changed = resolveSuccessors([first, fromB, fromX], first, ack);
  const bases = changed.map((i) =>
    i.target.kind === "members" ? i.target.members[0]?.base : null,
  );
  assert.deepEqual(bases, [rev("R2"), rev("R1")]);
  assert.deepEqual(changed[0]?.base, rev("R2"), "a single move's base follows its member");
});

test("FR-020: an item already sent never changes", () => {
  const first = item({ kind: "edit", target: onFile(), contentHash: hashOf(C2) });
  const sent = item({
    kind: "edit",
    target: onFile(),
    base: rev("R1"),
    derivedFromHash: hashOf(C2),
    status: "sent",
  });
  const ack = { file: F1, revision: rev("R2"), hash: hashOf(C2), path: A_MD };
  assert.deepEqual(resolveSuccessors([first, sent], first, ack), []);
});

test("FR-143: a delete queued behind a create takes the created file and revision", () => {
  const create = item({
    kind: "create",
    target: { kind: "path", path: path("n.md") },
    contentHash: hashOf(C2),
  });
  const del = item({
    kind: "delete",
    target: { kind: "queued", operationId: create.operationId },
    derivedFromHash: hashOf(C2),
  });
  const [resolved] = resolveSuccessors([create, del], create, {
    file: fileId("G1"),
    revision: rev("RG"),
    hash: hashOf(C2),
    path: path("n.md"),
  });
  assert.deepEqual(resolved?.target, { kind: "file", file: "G1" });
  assert.deepEqual(resolved?.base, rev("RG"));
});

test("a queued create's file is where its queued moves put it", () => {
  const create = item({ kind: "create", target: { kind: "path", path: path("Untitled.md") } });
  const rename = item({
    kind: "move",
    target: move("plan.md", "Untitled.md", { kind: "queued", operationId: create.operationId }),
  });
  assert.equal(localPathOfCreate([create, rename], create), "plan.md");
  assert.equal(queuedCreateAt([create, rename], path("plan.md"))?.operationId, create.operationId);
  assert.equal(queuedCreateAt([create, rename], path("Untitled.md")), null);
});

test("FR-044: a refused create's file is where its blocked item says, even after leaving a folder move", () => {
  const create = item({
    kind: "create",
    status: "blocked",
    target: { kind: "path", path: path("notes/n.md") },
  });
  const blocked = [
    {
      path: path("docs/n.md"),
      reason: "path-rejected" as const,
      fileId: null,
      operationId: create.operationId,
      contentHash: null,
      targetPath: null,
    },
  ];
  assert.equal(
    blockedCreateAt([create], blocked, path("docs/n.md"))?.operationId,
    create.operationId,
  );
  assert.equal(blockedCreateAt([create], blocked, path("notes/n.md")), null);
  assert.equal(blockedCreateAt([create], [], path("notes/n.md"))?.operationId, create.operationId);
});

test("FR-026, FR-143: dropping a refused create's member leaves the rest of a folder move", () => {
  const create = item({ kind: "create", target: { kind: "path", path: path("notes/n.md") } });
  const queued: QueueFileRef = { kind: "queued", operationId: create.operationId };
  const g = fileId("G1");
  const members = (refs: QueueFileRef[]): QueueTarget => ({
    kind: "members",
    members: refs.map((target, index) => ({
      target,
      base: rev(`R${index + 1}`),
      toPath: path(`docs/${index}.md`),
      derivedFromPath: path(`notes/${index}.md`),
    })),
  });
  const three = item({
    kind: "folder-move",
    target: members([{ kind: "file", file: F1 }, queued, { kind: "file", file: g }]),
    derivedFromPath: path("notes"),
  });
  const left = withoutQueuedMember(three, create.operationId);
  assert.equal(left?.kind, "folder-move");
  assert.ok(left?.target.kind === "members");
  assert.deepEqual(
    left.target.members.map((m) => m.target),
    [
      { kind: "file", file: F1 },
      { kind: "file", file: g },
    ],
  );
  assert.equal(left.operationId, three.operationId, "the same queued operation, not a new one");

  const two = item({
    kind: "folder-move",
    target: members([{ kind: "file", file: F1 }, queued]),
    derivedFromPath: path("notes"),
  });
  const single = withoutQueuedMember(two, create.operationId);
  assert.equal(single?.kind, "move", "a folder move left with one member becomes a move");
  assert.deepEqual(single?.base, rev("R1"));
  assert.equal(single?.derivedFromPath, "notes/0.md");
  assert.equal(isResolved(single as QueueItem), true);
  assert.deepEqual(sendableItems([single as QueueItem], { deferredDue: false }), [single]);

  const own = item({ kind: "move", target: move("x.md", "notes/n.md", queued) });
  assert.equal(withoutQueuedMember(own, create.operationId), null, "a move of only that file");
  const other = item({ kind: "move", target: move("b.md", "a.md") });
  assert.equal(withoutQueuedMember(other, create.operationId), other);
});

test("SP-009: a later save is a new operation sent after the outcome, based on the outcome's revision", () => {
  const rig = Rig.synced().ready();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  const push = rig.lastSent();
  const o1 = rig.lastOps()[0];
  assert.ok(o1 !== undefined && o1.kind === "edit");
  // No response yet; the user saves C3.
  rig.vault.userSave(A_MD, text(C3));
  rig.deliverEvents();
  assert.equal(rig.sent.at(-1), push, "nothing else is sent while O1 is outstanding");
  // The retry still carries C2.
  rig.input({ kind: "connection-lost" });
  rig.input({ kind: "timer", purpose: "retry" });
  const retry = rig.lastOps();
  assert.deepEqual(
    retry.map((op) => op.operationId),
    [o1.operationId],
  );
  assert.ok(retry[0]?.kind === "edit" && retry[0].content.hash === hashOf(C2));
  rig.input({
    kind: "response",
    response: pushResult(rig.counter(), [
      {
        operationId: o1.operationId,
        outcome: "committed",
        revision: rev("R2"),
        contentHash: hashOf(C2),
        position: pos(101),
        file: F1,
        currentPath: A_MD,
      },
    ]),
  });
  // A pull follows a finished push (FR-057); answer it, then O2 goes with base R2.
  const pull = rig.lastSent();
  assert.equal(pull.kind, "pull");
  rig.input({ kind: "response", response: { ...pushPage(rig.counter()) } });
  const o2 = rig.lastOps()[0];
  assert.ok(o2 !== undefined && o2.kind === "edit");
  assert.notEqual(o2.operationId, o1.operationId);
  assert.equal(o2.content.hash, hashOf(C3));
  assert.deepEqual(o2.base, rev("R2"));
});

function pushPage(counter: ReturnType<Rig["counter"]>) {
  return {
    kind: "pull-page" as const,
    version: 1,
    epoch: "11111111-1111-4111-8111-111111111111" as never,
    signedEpoch: null,
    requestCounter: counter,
    start: pos(100),
    end: pos(101),
    entries: [],
    more: false,
    remainingBeforePage: 0,
    head: pos(101),
    floor: 0n as never,
    continuation: null,
  };
}
