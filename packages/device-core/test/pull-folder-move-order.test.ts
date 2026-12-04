/**
 * Folder-move order, temporary paths, echoes and crash resume (T144: FR-033, FR-054, FR-130).
 *
 * Members are ordered so each target is vacated first. Cycles, and members moving into or out of
 * their own path, pass through a temporary path outside the vault named from the sequence and the
 * member index. A source the group vacates is never taken for a user's delete, and a crash at any
 * point resumes the group from the step its intent records.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { FileId, PresentedEntry, VaultIntent, VaultPath } from "@obsidockd/protocol";
import type { DeviceEffect } from "#src/effects.js";
import { SimulatedVaultCrash } from "#src/testing/index.js";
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
  Rig,
  rev,
  seq,
  serveContents,
  text,
} from "./harness.js";

const X = fileId("X");
const Y = fileId("Y");
const Z = fileId("Z");
const A1 = path("a/1.md");
const A2 = path("a/2.md");

type Member = readonly [FileId, VaultPath, VaultPath, string];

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

/** A booted device holding each member at its source, with its pull open. */
function rigWith(members: readonly Member[]): Rig {
  const rig = new Rig();
  rig.seed(
    members.map(([file, from, , content]) =>
      binding({ fileId: file, path: from, baseHash: hashOf(content) }),
    ),
  );
  for (const [, from, , content] of members) rig.vault.seedFile(from, text(content));
  rig.boot();
  return rig;
}

const SWAP: readonly Member[] = [
  [X, A1, A2, C1],
  [Y, A2, A1, C2],
];

const isApply = (effect: DeviceEffect) => effect.kind === "vault-apply";

/** Stops before the `n`th `vault-apply` (counting from 1), leaving it unperformed. */
function beforeApply(n: number): (effect: DeviceEffect) => boolean {
  let seen = 0;
  return (effect) => isApply(effect) && ++seen === n;
}

/**
 * Runs the device until it is quiet, delivering the vault's events as soon as each local change is
 * made, as a platform with no echo delay does.
 */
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

function groupOf(rig: Rig): VaultIntent {
  const intent = rig.snapshot().intents.find((i) => i.action === "group-move");
  assert.ok(intent !== undefined, "a group intent is recorded");
  return intent;
}

function assertLanded(rig: Rig, members: readonly Member[]): void {
  for (const [file, , to, content] of members) {
    assert.equal(rig.read(to), content, `${file} holds its own content at ${to}`);
    assert.equal(rig.bindingOf(file)?.path, to);
    assert.equal(rig.bindingOf(file)?.pending, null);
  }
  assert.deepEqual(rig.snapshot().intents, [], "the group is finished");
  assert.deepEqual(rig.vault.temporaryContents(), [], "no temporary copy is left");
}

/** Restarts the device after a crash and lets it resume, answering a pull with the swap again. */
function restart(rig: Rig, members: readonly Member[]): void {
  rig.crash();
  rig.step({ kind: "start" });
  runPromptly(rig);
  if (rig.state.awaiting?.kind === "pull") {
    rig.step({ kind: "response", response: page(rig.counter(), [folderEntry(members)]) });
    runPromptly(rig);
  }
}

test("FR-054, SP-309: a swap sends one member through a temporary path named from the sequence and member index", () => {
  const rig = rigWith(SWAP);
  rig.input({ kind: "response", response: page(rig.counter(), [folderEntry(SWAP)]) }, isApply);
  const steps = groupOf(rig).steps ?? [];
  assert.deepEqual(
    steps.map((s) => [s.fileId, s.state, s.temporaryPath, s.toPath]),
    [
      [X, "pending", ".sync-tmp/101-0", A2],
      [Y, "pending", null, A1],
      [X, "at-temporary", ".sync-tmp/101-0", A2],
    ],
    "X leaves first, Y moves onto X's old path, then X arrives",
  );
  runPromptly(rig);
  assertLanded(rig, SWAP);
  assert.deepEqual(rig.queue(), [], "FR-130: the swap's own events record nothing");
  assert.equal(rig.snapshot().state.cursor?.seq, 101n);
});

test("FR-054: a member whose source is an ancestor or descendant of its target goes through a temporary path", () => {
  const members: readonly Member[] = [
    [X, path("box"), path("box/inner.md"), C1],
    [Y, path("deep/file.md"), path("deep"), C2],
  ];
  const rig = rigWith(members);
  rig.input({ kind: "response", response: page(rig.counter(), [folderEntry(members)]) }, isApply);
  const steps = groupOf(rig).steps ?? [];
  assert.deepEqual(
    steps.map((s) => [s.fileId, s.state, s.temporaryPath]),
    [
      [X, "pending", ".sync-tmp/101-0"],
      [Y, "pending", ".sync-tmp/101-1"],
      [X, "at-temporary", ".sync-tmp/101-0"],
      [Y, "at-temporary", ".sync-tmp/101-1"],
    ],
  );
  runPromptly(rig);
  assertLanded(rig, members);
  assert.deepEqual(rig.queue(), [], "FR-130: no delete or create is recorded for the group");
});

test("FR-054: a chain is ordered so each target is vacated before a member moves onto it", () => {
  const members: readonly Member[] = [
    [X, path("n/a.md"), path("n/b.md"), C1],
    [Y, path("n/b.md"), path("n/c.md"), C2],
    [Z, path("n/c.md"), path("n/d.md"), C3],
  ];
  const rig = rigWith(members);
  rig.input({ kind: "response", response: page(rig.counter(), [folderEntry(members)]) }, isApply);
  const steps = groupOf(rig).steps ?? [];
  assert.deepEqual(
    steps.map((s) => s.fileId),
    [Z, Y, X],
  );
  assert.ok(
    steps.every((s) => s.temporaryPath === null),
    "a chain needs no temporary path",
  );
  runPromptly(rig);
  assertLanded(rig, members);
  assert.deepEqual(rig.queue(), []);
});

test("FR-130: the delete echo of a source the group vacated queues no delete, even mid-group", () => {
  const rig = rigWith(SWAP);
  rig.input(
    { kind: "response", response: page(rig.counter(), [folderEntry(SWAP)]) },
    beforeApply(2),
  );
  assert.equal(rig.read(A1), null, "X has left for its temporary path");
  // The delete echo at X's source reaches the core while the group is still applying.
  rig.vault.settle();
  const events = rig.vault.takeEvents();
  assert.deepEqual(
    events.map((e) => [e.kind, e.path]),
    [["delete", A1]],
  );
  for (const event of events) rig.step({ kind: "vault-event", event });
  runPromptly(rig);
  assertLanded(rig, SWAP);
  assert.deepEqual(rig.queue(), [], "no delete is queued for the vacated source");
  assert.deepEqual(rig.snapshot().missing, []);
});

test("FR-054, SP-309: a crash between steps of a swap resumes from the recorded step", () => {
  for (let stop = 1; stop <= 3; stop++) {
    const rig = rigWith(SWAP);
    rig.input(
      { kind: "response", response: page(rig.counter(), [folderEntry(SWAP)]) },
      beforeApply(stop),
    );
    restart(rig, SWAP);
    assertLanded(rig, SWAP);
    assert.deepEqual(
      rig.queue(),
      [],
      `SP-309: no edit is queued after a crash before step ${stop}`,
    );
    assert.deepEqual(rig.snapshot().missing, []);
  }
});

test("FR-054, SP-309: a crash inside any write of a swap resumes with each file holding its own content", () => {
  let crashes = 0;
  for (let stop = 1; stop <= 3; stop++) {
    for (let writes = 0; writes < 8; writes++) {
      const rig = rigWith(SWAP);
      rig.input(
        { kind: "response", response: page(rig.counter(), [folderEntry(SWAP)]) },
        beforeApply(stop),
      );
      rig.vault.crashInsideNextIntent(writes);
      try {
        runPromptly(rig);
        continue;
      } catch (error) {
        assert.ok(error instanceof SimulatedVaultCrash, String(error));
      }
      crashes++;
      restart(rig, SWAP);
      assertLanded(rig, SWAP);
      assert.deepEqual(rig.queue(), [], `no edit after a crash in step ${stop} at write ${writes}`);
      assert.deepEqual(rig.snapshot().missing, []);
    }
  }
  assert.ok(crashes > 0, "the swap crashed at least once");
});

/** Applies the entry with every echo held, then delivers them all once the group has finished. */
function applyWithLateEchoes(rig: Rig, members: readonly Member[]): void {
  rig.vault.holdEchoes();
  rig.input({ kind: "response", response: page(rig.counter(), [folderEntry(members)]) });
  assert.deepEqual(rig.snapshot().intents, [], "the group finished before any echo arrived");
  rig.vault.releaseEchoes();
  rig.deliverEvents();
  runPromptly(rig);
}

test("FR-130, SP-309: a swap's rename echo that arrives after the other member filled its source records no move", () => {
  const rig = rigWith(SWAP);
  applyWithLateEchoes(rig, SWAP);
  assertLanded(rig, SWAP);
  assert.deepEqual(rig.queue(), [], "the late echo of Y's step is the device's own, not a move");
});

test("FR-130: a chain's rename echo that arrives after the next member filled its source records no move", () => {
  const members: readonly Member[] = [
    [X, path("n/a.md"), path("n/b.md"), C1],
    [Y, path("n/b.md"), path("n/c.md"), C2],
  ];
  const rig = rigWith(members);
  applyWithLateEchoes(rig, members);
  assertLanded(rig, members);
  assert.deepEqual(rig.queue(), [], "the late echo of Y's step is the device's own, not a move");
});

test("FR-130: a single move's rename echo that arrives after a pulled file filled its source records no move", () => {
  const rig = rigWith([[X, path("n/a.md"), path("n/b.md"), C1]]);
  rig.vault.holdEchoes();
  // One page moves X from n/a.md to n/b.md and then creates G at n/a.md.
  const g = fileId("G");
  rig.respondTransfer = serveContents(new Map([["RG", C2]]));
  rig.input({
    kind: "response",
    response: page(rig.counter(), [
      entry({
        seq: 101,
        kind: "move",
        file: X,
        path: path("n/b.md"),
        content: C1,
        changes: ["path"],
        revision: "MX",
      }),
      entry({
        seq: 102,
        kind: "create",
        file: g,
        path: path("n/a.md"),
        content: C2,
        revision: "RG",
      }),
    ]),
  });
  runPromptly(rig);
  assert.equal(rig.read(path("n/a.md")), C2, "G was written at X's old path");
  rig.vault.releaseEchoes();
  rig.deliverEvents();
  runPromptly(rig);
  assert.equal(rig.bindingOf(X)?.path, path("n/b.md"));
  assert.equal(rig.bindingOf(g)?.path, path("n/a.md"));
  assert.deepEqual(
    rig.queue(),
    [],
    "the late echo of X's move is the device's own, not a move of G",
  );
});
