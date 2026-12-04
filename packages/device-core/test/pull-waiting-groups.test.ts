/**
 * Waiting groups (T145: FR-033, FR-054, FR-144).
 *
 * Members of a folder move that cannot move now wait together in a `waiting` group intent and are
 * applied together once their obstacles clear. A member with unacknowledged content never moves to
 * a temporary path. A retry takes each member's expected source from its binding. A member whose
 * file is absent leaves the group: a kept delete event becomes a real delete, and with no event the
 * file becomes a missing item.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  Binding,
  FileId,
  PresentedEntry,
  QueueItem,
  VaultIntent,
  VaultPath,
} from "@obsidockd/protocol";
import type { DeviceEffect } from "#src/effects.js";
import {
  binding,
  C1,
  C2,
  C3,
  entry,
  fileId,
  hashOf,
  page,
  path,
  pos,
  pushResult,
  Rig,
  rev,
  seq,
  text,
} from "./harness.js";

const C5 = "content five";
const X = fileId("X");
const Y = fileId("Y");
const Z = fileId("Z");
const A1 = path("a/1.md");
const A2 = path("a/2.md");

type Member = readonly [FileId, VaultPath, VaultPath, string];

const SWAP: readonly Member[] = [
  [X, A1, A2, C1],
  [Y, A2, A1, C2],
];

const SPREAD: readonly Member[] = [
  [X, path("notes/a.md"), path("archive/a.md"), C1],
  [Y, path("notes/b.md"), path("archive/b.md"), C2],
  [Z, path("notes/c.md"), path("archive/c.md"), C3],
];

function folderEntry(members: readonly Member[], at = 101): PresentedEntry {
  return {
    kind: "folder-move",
    seq: seq(at),
    file: null,
    revisions: members.map(([file, , to, content]) => ({
      file,
      revision: rev(`M${file}`),
      hash: hashOf(content),
      size: text(content).length,
      path: to,
      state: "live" as const,
      changes: ["path" as const],
      role: "current" as const,
    })),
    members: members.map(([file, from, to]) => ({
      file,
      revision: rev(`M${file}`),
      fromPath: from,
      toPath: to,
    })),
    holdId: null,
    autoMerged: false,
    envelope: null,
  };
}

function seeded(members: readonly Member[]): Rig {
  const rig = new Rig();
  rig.seed(
    members.map(([file, from, , content]) =>
      binding({ fileId: file, path: from, baseHash: hashOf(content) }),
    ),
  );
  for (const [, from, , content] of members) rig.vault.seedFile(from, text(content));
  return rig;
}

const isApply = (effect: DeviceEffect) => effect.kind === "vault-apply";

function beforeApply(n: number): (effect: DeviceEffect) => boolean {
  let seen = 0;
  return (effect) => isApply(effect) && ++seen === n;
}

/** Runs until quiet, delivering vault events as soon as each local change is made. */
function runPromptly(rig: Rig): void {
  for (let guard = 0; guard < 1000; guard++) {
    const open = rig.run(isApply);
    if (open === null) {
      rig.deliverEvents();
      if (rig.open === null) return;
      continue;
    }
    const result = rig.perform(open);
    rig.open = null;
    rig.vault.settle();
    for (const event of rig.vault.takeEvents()) rig.step({ kind: "vault-event", event });
    rig.step({ kind: "effect-result", id: open.id, result });
  }
  throw new Error("the device never became quiet");
}

/** Answers every outstanding pull with an empty page. */
function answerPulls(rig: Rig): void {
  for (let guard = 0; guard < 20 && rig.state.awaiting?.kind === "pull"; guard++) {
    const sync = rig.snapshot().state;
    const cursor = sync.cursor ?? pos(100);
    const head = sync.seen ?? cursor;
    rig.step({
      kind: "response",
      response: page(rig.counter(), [], { start: cursor, end: head, head }),
    });
    runPromptly(rig);
  }
}

/** Acknowledges the outstanding push of one edit as `revision` at `at`, at the server's path. */
function acknowledgeEdit(
  rig: Rig,
  item: QueueItem,
  file: FileId,
  revision: string,
  at: number,
  currentPath: VaultPath,
) {
  assert.equal(rig.lastSent().kind, "push", "the edit is sent");
  rig.step({
    kind: "response",
    response: pushResult(
      rig.counter(),
      [
        {
          operationId: item.operationId,
          outcome: "committed",
          revision: rev(revision),
          contentHash: item.contentHash ?? undefined,
          position: pos(at),
          file,
          currentPath,
        },
      ],
      pos(at),
    ),
  });
  runPromptly(rig);
  answerPulls(rig);
}

function waiting(rig: Rig): VaultIntent[] {
  return rig.snapshot().intents.filter((i) => i.waiting);
}

function assertLanded(rig: Rig, members: readonly Member[]): void {
  for (const [file, , to, content] of members) {
    assert.equal(rig.read(to), content, `${file} holds its own content at ${to}`);
    assert.equal(rig.bindingOf(file)?.path, to);
    assert.equal(rig.bindingOf(file)?.pending, null);
  }
  assert.deepEqual(rig.snapshot().intents, [], "no group is left");
  assert.deepEqual(rig.vault.temporaryContents(), [], "no temporary copy is left");
}

test("SP-332, FR-033: a member with unacknowledged content never moves to a temporary path; its whole cycle waits", () => {
  const rig = seeded(SWAP);
  rig.boot();
  rig.vault.userSave(A1, text(C5));
  rig.deliverEvents();
  assert.deepEqual(
    rig.queue().map((i) => i.kind),
    ["edit"],
    "X's unsent content C5 is queued",
  );
  rig.step({ kind: "response", response: page(rig.counter(), [folderEntry(SWAP)]) });
  runPromptly(rig);
  assert.equal(rig.read(A1), C5, "C5 stays in X's local file");
  assert.equal(rig.read(A2), C2);
  assert.ok(
    !rig.emitted.some(
      (e) => e.kind === "vault-apply" && e.intent.steps?.some((s) => s.temporaryPath !== null),
    ),
    "no step ever names a temporary path",
  );
  assert.deepEqual(rig.vault.temporaryContents(), []);
  const [group] = waiting(rig);
  assert.deepEqual(
    group?.steps?.map((s) => [s.fileId, s.fromPath, s.toPath, s.temporaryPath, s.state]),
    [
      [X, A1, A2, null, "pending"],
      [Y, A2, A1, null, "pending"],
    ],
    "both members wait in one group with VaultIntent.waiting set",
  );
  assert.equal(rig.bindingOf(X)?.pending?.path, A2, "the waiting member keeps its pending path");
  assert.equal(rig.snapshot().state.cursor?.seq, 101n, "the cursor passes the entry");
});

test("SP-340, FR-033: the waiting swap completes once the edit is acknowledged", () => {
  const rig = seeded(SWAP);
  rig.boot();
  rig.vault.userSave(A1, text(C5));
  rig.deliverEvents();
  rig.step({ kind: "response", response: page(rig.counter(), [folderEntry(SWAP)]) });
  runPromptly(rig);
  const [edit] = rig.queue();
  assert.ok(edit !== undefined && edit.status === "sent", "B sends X's edit meanwhile");
  acknowledgeEdit(rig, edit, X, "R5", 102, A2);
  assertLanded(rig, [
    [X, A1, A2, C5],
    [Y, A2, A1, C2],
  ]);
  assert.deepEqual(rig.bindingOf(X)?.base, rev("R5"), "X keeps the later revision it holds");
  assert.deepEqual(rig.queue(), []);
});

test("SP-332: a failed step sends the member at its temporary path back to its source, and both wait until the edit is acknowledged", () => {
  const rig = seeded(SWAP);
  rig.boot();
  rig.input(
    { kind: "response", response: page(rig.counter(), [folderEntry(SWAP)]) },
    beforeApply(2),
  );
  assert.equal(rig.read(A1), null, "X is at its temporary path");
  rig.vault.userSave(A2, text(C3));
  runPromptly(rig);
  assert.equal(rig.read(A1), C1, "X returned to its source");
  assert.equal(rig.read(A2), C3, "Y keeps the user's edit");
  assert.deepEqual(rig.vault.temporaryContents(), []);
  assert.equal(rig.bindingOf(X)?.path, A1);
  assert.equal(rig.bindingOf(Y)?.path, A2);
  const [group] = waiting(rig);
  assert.deepEqual(group?.steps?.map((s) => [s.fileId, s.toPath]).sort(), [
    [X, A2],
    [Y, A1],
  ]);
  const [edit] = rig.queue();
  assert.equal(edit?.kind, "edit", "Y's edit is recorded");
  assert.deepEqual(rig.snapshot().missing, []);
  assert.ok(edit !== undefined);
  acknowledgeEdit(rig, edit, Y, "R7", 102, A1);
  assertLanded(rig, [
    [X, A1, A2, C1],
    [Y, A2, A1, C3],
  ]);
  assert.deepEqual(rig.queue(), []);
});

/** A device holding X at `from` waiting to move to `to`, with a stale expected source. */
function waitingRig(from: VaultPath, to: VaultPath, held: Partial<Binding> = {}): Rig {
  const rig = new Rig();
  rig.seed([
    binding({
      fileId: X,
      path: from,
      appliedSeq: seq(101),
      pending: {
        base: rev("MX"),
        baseHash: hashOf(C1),
        heldContentSeq: seq(101),
        appliedSeq: seq(101),
        path: to,
        canonicalKey: to as never,
      },
      ...held,
    }),
  ]);
  rig.store.commit({
    putIntents: [
      {
        intentId: 1 as never,
        action: "group-move",
        started: false,
        awaitingCopy: false,
        waiting: true,
        steps: [
          {
            fileId: X,
            fromPath: from,
            toPath: to,
            temporaryPath: null,
            expectedSource: hashOf(C9_STALE),
            expectedTarget: "absent",
            memberIndex: 0 as never,
            state: "pending",
          },
        ],
        nextStep: 0 as never,
        path: from,
        toPath: to,
        contentHash: null,
        expectedSource: hashOf(C9_STALE),
        expectedTarget: "absent",
      },
    ],
  });
  return rig;
}

const C9_STALE = "content the step once expected";
const N_X = path("n/x.md");

test("FR-033: a retry on start takes each member's expected source from its binding's current baseHash", () => {
  const rig = waitingRig(A1, N_X, {
    base: rev("R7"),
    baseHash: hashOf(C2),
    heldContentSeq: seq(102),
  });
  rig.vault.seedFile(A1, text(C2));
  rig.boot();
  runPromptly(rig);
  answerPulls(rig);
  assert.equal(rig.read(N_X), C2);
  assert.equal(rig.read(A1), null);
  const moved = rig.bindingOf(X);
  assert.equal(moved?.path, N_X);
  assert.deepEqual(
    moved?.base,
    rev("R7"),
    "a binding holding a later revision takes only the path",
  );
  assert.equal(moved?.baseHash, hashOf(C2));
  assert.deepEqual(rig.snapshot().intents, []);
  assert.deepEqual(rig.queue(), []);
});

test("FR-033: a retry that still finds an obstacle leaves the group waiting and records nothing new", () => {
  const rig = waitingRig(A1, N_X);
  rig.vault.seedFile(A1, text(C1));
  rig.vault.seedFile(N_X, text(C3));
  rig.ready();
  runPromptly(rig);
  const queued = rig.queue();
  const intents = rig.snapshot().intents;
  assert.equal(waiting(rig).length, 1, "the obstacle keeps the group waiting");
  rig.step({ kind: "timer", purpose: "retry" });
  runPromptly(rig);
  assert.deepEqual(rig.queue(), queued, "nothing new is recorded");
  assert.deepEqual(rig.snapshot().intents, intents, "the group is unchanged");
  assert.equal(rig.read(A1), C1);
  assert.equal(rig.read(N_X), C3);
});

test("FR-144: a user's delete of a waiting member's file becomes a real delete and the member leaves the group", () => {
  const rig = waitingRig(A1, N_X);
  rig.vault.seedFile(A1, text(C1));
  rig.vault.seedFile(N_X, text(C3));
  rig.ready();
  runPromptly(rig);
  rig.vault.userDelete(A1);
  runPromptly(rig);
  const deletes = rig.queue().filter((i) => i.kind === "delete");
  assert.deepEqual(
    deletes.map((i) => i.target),
    [{ kind: "file", file: X }],
  );
  assert.deepEqual(waiting(rig), [], "a group with no member left is removed");
  assert.equal(rig.bindingOf(X)?.pending, null);
  assert.deepEqual(rig.snapshot().missing, []);
});

test("FR-144, FR-119: a waiting member whose file is absent with no event leaves the group as a missing item", () => {
  const rig = waitingRig(A1, N_X);
  rig.boot();
  runPromptly(rig);
  answerPulls(rig);
  assert.deepEqual(waiting(rig), [], "the member never waits for an absent file");
  assert.deepEqual(
    rig.snapshot().missing.map((m) => m.fileId),
    [X],
  );
  assert.equal(rig.bindingOf(X)?.pending, null);
  assert.deepEqual(rig.queue(), [], "no delete is inferred");
});

test("FR-144: a member deleted while its group applies leaves it as a real delete once its step settles", () => {
  const rig = seeded(SPREAD);
  rig.boot();
  rig.input(
    { kind: "response", response: page(rig.counter(), [folderEntry(SPREAD)]) },
    beforeApply(2),
  );
  rig.vault.userDelete(path("notes/b.md"));
  runPromptly(rig);
  const deletes = rig.queue().filter((i) => i.kind === "delete");
  assert.deepEqual(
    deletes.map((i) => i.target),
    [{ kind: "file", file: Y }],
    "the kept delete event is a real user delete",
  );
  assert.deepEqual(rig.snapshot().missing, []);
  assert.equal(rig.bindingOf(Y)?.pending, null);
  assert.deepEqual(waiting(rig), [], "the absent member does not wait");
  assertLanded(
    rig,
    SPREAD.filter(([file]) => file !== Y),
  );
});

test("FR-144, FR-119: a member whose file vanishes with no event while its group applies becomes a missing item", () => {
  const rig = seeded(SPREAD);
  rig.boot();
  rig.input(
    { kind: "response", response: page(rig.counter(), [folderEntry(SPREAD)]) },
    beforeApply(2),
  );
  rig.vault.evict(path("notes/b.md"));
  runPromptly(rig);
  assert.deepEqual(
    rig.snapshot().missing.map((m) => m.fileId),
    [Y],
  );
  assert.deepEqual(rig.queue(), [], "no delete is inferred");
  assert.deepEqual(waiting(rig), []);
  assertLanded(
    rig,
    SPREAD.filter(([file]) => file !== Y),
  );
});

test("FR-033, FR-054: a later single-file entry for a waiting member takes it out of its group before the rules decide it", () => {
  const rig = waitingRig(A1, N_X);
  rig.vault.seedFile(A1, text(C1));
  rig.vault.seedFile(N_X, text(C3));
  rig.boot();
  runPromptly(rig);
  assert.equal(waiting(rig).length, 1, "the obstacle at n/x.md keeps X waiting");
  assert.equal(rig.state.awaiting?.kind, "pull");
  const moved = path("m/x.md");
  rig.step({
    kind: "response",
    response: page(rig.counter(), [
      entry({
        seq: 102,
        kind: "move",
        file: X,
        path: moved,
        content: C1,
        changes: ["path"],
        revision: "R8",
      }),
    ]),
  });
  runPromptly(rig);
  answerPulls(rig);
  assert.deepEqual(waiting(rig), [], "X left its waiting group, which had no other member");
  assert.deepEqual(rig.snapshot().intents, [], "no intent still names X");
  assert.equal(rig.read(moved), C1, "the rules moved X as the later entry says");
  assert.equal(rig.read(A1), null);
  assert.equal(rig.read(N_X), C3, "the file at the old obstacle is untouched");
  const bound = rig.bindingOf(X);
  assert.equal(bound?.path, moved);
  assert.equal(bound?.pending, null, "the group's pending values are gone");
  assert.deepEqual(bound?.base, rev("R8"));
});

test("section 5.5, FR-033: a waiting member whose target already holds exactly its content completes the move", () => {
  const rig = waitingRig(A1, N_X);
  rig.vault.seedFile(A1, text(C1));
  rig.vault.seedFile(N_X, text(C1));
  rig.boot();
  runPromptly(rig);
  answerPulls(rig);
  assert.deepEqual(rig.snapshot().intents, [], "the group does not cycle back to waiting");
  assert.equal(rig.read(N_X), C1, "the identical content stays at the target");
  assert.equal(rig.read(A1), null, "the identical source is removed");
  const moved = rig.bindingOf(X);
  assert.equal(moved?.path, N_X);
  assert.equal(moved?.pending, null);
  assert.deepEqual(rig.queue(), [], "nothing is recorded: no content changed");
  assert.deepEqual(rig.snapshot().missing, []);
});

// Decision AX (2026-11-27): another file the device holds occupies the member's target and no member
// vacates it, so the member leaves the group under rule 2a (as `groupFailure` does) and waits alone,
// whatever the order in which that file was bound. Identical content at the target never makes the
// device take the other file's bytes for the member's, and no step is applied.
test("section 5.5, FR-033, decision AX: identical content at a waiting member's target that another file holds releases the member to wait alone, blocked, and no step is applied", () => {
  const W = fileId("W");
  const rig = waitingRig(A1, N_X);
  rig.seed([binding({ fileId: W, path: N_X, base: rev("RW") })]);
  rig.vault.seedFile(A1, text(C1));
  rig.vault.seedFile(N_X, text(C1));
  rig.ready();
  runPromptly(rig);
  rig.step({ kind: "timer", purpose: "retry" });
  runPromptly(rig);
  assert.equal(waiting(rig).length, 0, "the group no longer holds the member");
  assert.deepEqual(rig.snapshot().intents, [], "no intent stays open");
  const member = rig.bindingOf(X);
  assert.equal(member?.pending, null);
  assert.equal(member?.needsCurrent, true, "the member needs its current content");
  assert.ok(
    rig.snapshot().blocked.some((i) => i.fileId === X && i.targetPath === N_X),
    "the member is blocked from its target, which is recorded",
  );
  assert.ok(
    !rig.emitted.some((e) => e.kind === "vault-apply"),
    "no step is ever applied against the obstacle",
  );
  assert.equal(rig.read(A1), C1);
  assert.equal(rig.read(N_X), C1);
  assert.equal(rig.bindingOf(W)?.path, N_X);
  assert.deepEqual(rig.queue(), []);
});

test("section 5.5, FR-054: a retried waiting group names temporary paths from the sequence and the member index", () => {
  const Z_FROM = path("z/old.md");
  const Z_TO = path("z/new.md");
  // Z is member 0 and moves at once; X (member 1) and Y (member 2) wait for X's edit.
  const members: readonly Member[] = [[Z, Z_FROM, Z_TO, C3], ...SWAP];
  const rig = seeded(members);
  rig.boot();
  rig.vault.userSave(A1, text(C5));
  rig.deliverEvents();
  rig.step({ kind: "response", response: page(rig.counter(), [folderEntry(members)]) });
  runPromptly(rig);
  assert.equal(rig.read(Z_TO), C3, "Z moved");
  const [group] = waiting(rig);
  assert.deepEqual(
    group?.steps?.map((s) => [s.fileId, s.memberIndex]),
    [
      [X, 1],
      [Y, 2],
    ],
    "each waiting step keeps its member index",
  );
  const [edit] = rig.queue();
  assert.ok(edit !== undefined);
  acknowledgeEdit(rig, edit, X, "R5", 102, A2);
  const temporary = rig.emitted.flatMap((e) =>
    e.kind === "vault-apply" ? (e.intent.steps ?? []).map((s) => s.temporaryPath) : [],
  );
  assert.ok(temporary.includes(path(".sync-tmp/101-1")), "X, member 1, uses .sync-tmp/101-1");
  assert.ok(
    !temporary.includes(path(".sync-tmp/101-0")),
    "no member takes member 0's temporary path",
  );
  assertLanded(rig, [
    [Z, Z_FROM, Z_TO, C3],
    [X, A1, A2, C5],
    [Y, A2, A1, C2],
  ]);
});
