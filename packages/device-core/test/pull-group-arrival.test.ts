/**
 * A member that can return neither to its target nor to its source (FR-054, FR-049,
 * machine-interface section 5.5, "Applying a folder move").
 *
 * "If that source is also occupied, the temporary copy is discarded, because the server holds that
 * content, and the member is marked `needsCurrent`." The member's binding never names a path another
 * file holds, so no file's content is ever recorded as an edit of another, and a crash at any point
 * of this branch resumes to the same result.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { FileId, PresentedEntry, VaultPath } from "@obsidockd/protocol";
import type { DeviceEffect } from "#src/effects.js";
import { SimulatedVaultCrash } from "#src/testing/index.js";
import { binding, C1, C2, C3, fileId, hashOf, page, path, Rig, rev, seq, text } from "./harness.js";

const X = fileId("X");
const Y = fileId("Y");
const A1 = path("a/1.md");
const A2 = path("a/2.md");

type Member = readonly [FileId, VaultPath, VaultPath, string];

const SWAP: readonly Member[] = [
  [X, A1, A2, C1],
  [Y, A2, A1, C2],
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

const isApply = (effect: DeviceEffect) => effect.kind === "vault-apply";

/** Stops before the `n`th `vault-apply` it sees, counting from 1. */
function beforeApply(n: number): (effect: DeviceEffect) => boolean {
  let seen = 0;
  return (effect) => isApply(effect) && ++seen === n;
}

/** Stops before the `n`th effect it sees, counting from 1. */
function beforeEffect(n: number): (effect: DeviceEffect) => boolean {
  let seen = 0;
  return () => ++seen === n;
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

/**
 * The reviewed swap: X leaves for `.sync-tmp/101-0`, Y moves onto X's old path, and before X arrives
 * the user saves a new note at X's target. Returns the rig stopped before X's arrival is applied.
 */
function swapWithNewNoteAtTarget(): Rig {
  const rig = rigWith(SWAP);
  const open = rig.input(
    { kind: "response", response: page(rig.counter(), [folderEntry(SWAP)]) },
    beforeApply(3),
  );
  assert.ok(open !== null && isApply(open), "stopped before X arrives");
  assert.equal(rig.read(A1), C2, "Y already holds X's source");
  rig.vault.userSave(A2, text(C3));
  return rig;
}

/** Restarts after a crash, answering the start pull with the swap again. */
function restart(rig: Rig): void {
  rig.crash();
  rig.step({ kind: "start" });
  runPromptly(rig);
  if (rig.state.awaiting?.kind === "pull") {
    rig.step({ kind: "response", response: page(rig.counter(), [folderEntry(SWAP)]) });
    runPromptly(rig);
  }
  rig.answerPulls();
  runPromptly(rig);
}

/** Section 5.5: the copy is gone, X fetches again, and no content is recorded for the wrong file. */
function assertDiscarded(rig: Rig, label: string): void {
  const snapshot = rig.snapshot();
  assert.deepEqual(rig.vault.temporaryContents(), [], `${label}: the temporary copy is discarded`);
  assert.equal(rig.read(A1), C2, `${label}: Y keeps its content at its target`);
  assert.equal(rig.read(A2), C3, `${label}: the user's new note is untouched`);
  const y = rig.bindingOf(Y);
  assert.equal(y?.path, A1, `${label}: Y is bound at its target`);
  assert.equal(y?.pending, null);
  const x = rig.bindingOf(X);
  assert.ok(x !== undefined);
  assert.notEqual(x.path, A1, `${label}: X is never bound at the path Y holds`);
  assert.equal(x.path, A2, `${label}: X is bound at the server's path`);
  assert.equal(x.pending, null);
  assert.equal(x.needsCurrent, true, `${label}: X is marked needsCurrent`);
  assert.equal(x.lastAck, null, `${label}: X holds no local content of its own`);
  assert.equal(x.heldContentSeq, 0n);
  assert.deepEqual(snapshot.intents, [], `${label}: X does not wait in a group`);
  assert.deepEqual(snapshot.missing, [], `${label}: the device knows why X's file is gone`);
  for (const item of snapshot.queue) {
    assert.ok(
      !(item.target.kind === "file" && item.target.file === X),
      `${label}: nothing is recorded for X, least of all Y's or the user's content`,
    );
    assert.ok(
      !(item.target.kind === "file" && item.target.file === Y),
      `${label}: nothing is recorded for Y, whose content is unchanged`,
    );
  }
  const creates = snapshot.queue.filter((item) => item.kind === "create");
  assert.deepEqual(
    creates.map((item) => [item.target, item.contentHash]),
    [[{ kind: "path", path: A2 }, hashOf(C3)]],
    `${label}: the user's note is recorded as a new file at a/2.md`,
  );
}

test("section 5.5, FR-054: a member whose target and source are both taken discards its temporary copy and is marked needsCurrent", () => {
  const rig = swapWithNewNoteAtTarget();
  runPromptly(rig);
  assertDiscarded(rig, "no crash");
  const discards = rig.emitted.filter(
    (e) =>
      isApply(e) && e.kind === "vault-apply" && e.intent.steps?.some((s) => s.state === "discard"),
  );
  assert.equal(discards.length, 1, "one discard step is applied");
  assert.ok(
    !rig.sent.some(
      (request) =>
        request.kind === "push" && request.operations.some((op) => "file" in op && op.file === X),
    ),
    "no operation for X is ever sent",
  );
});

test("section 5.5, FR-054: a crash before any effect of the discard branch resumes to the same result", () => {
  // Count the effects of the branch once, then crash before each of them in turn.
  const clean = swapWithNewNoteAtTarget();
  const before = clean.emitted.length;
  runPromptly(clean);
  const total = clean.emitted.length - before;
  assert.ok(total > 4, "the branch takes several effects");
  for (let stop = 1; stop <= total; stop++) {
    const rig = swapWithNewNoteAtTarget();
    const open = rig.run(beforeEffect(stop));
    if (open === null) continue;
    restart(rig);
    assertDiscarded(rig, `crash before effect ${stop}`);
  }
});

test("section 5.5, FR-054: a crash inside the discard step resumes with no copy left", () => {
  let crashes = 0;
  for (let writes = 0; writes < 6; writes++) {
    const rig = swapWithNewNoteAtTarget();
    // The arrival, the move back, then the discard: stop before the discard is applied.
    const open = rig.run(beforeApply(3));
    assert.ok(open !== null && open.kind === "vault-apply");
    assert.equal(open.intent.steps?.[open.intent.nextStep]?.state, "discard");
    rig.vault.crashInsideNextIntent(writes);
    try {
      runPromptly(rig);
      assertDiscarded(rig, `no crash with ${writes} writes`);
      continue;
    } catch (error) {
      assert.ok(error instanceof SimulatedVaultCrash, String(error));
    }
    crashes++;
    restart(rig);
    assertDiscarded(rig, `crash inside the discard at write ${writes}`);
  }
  assert.ok(crashes > 0, "the discard crashed at least once");
});

test("section 5.5, FR-049: a member whose move back is blocked by a file under its source discards its copy", () => {
  const BOX = path("box");
  const INNER = path("box/inner.md");
  const members: readonly Member[] = [[X, BOX, INNER, C1]];
  const rig = rigWith(members);
  rig.input(
    { kind: "response", response: page(rig.counter(), [folderEntry(members)]) },
    beforeApply(2),
  );
  assert.equal(rig.read(BOX), null, "X is at its temporary path");
  rig.vault.userSave(INNER, text(C3));
  runPromptly(rig);
  assert.deepEqual(rig.vault.temporaryContents(), [], "the temporary copy is discarded");
  assert.equal(rig.read(INNER), C3, "the user's note is untouched");
  const x = rig.bindingOf(X);
  assert.equal(x?.path, INNER, "X is bound at the server's path");
  assert.equal(x?.needsCurrent, true);
  assert.equal(x?.lastAck, null);
  assert.deepEqual(rig.snapshot().intents, []);
  assert.deepEqual(
    rig.queue().map((item) => [item.kind, item.target, item.contentHash]),
    [["create", { kind: "path", path: INNER }, hashOf(C3)]],
    "the note is recorded as a new file, never as X's edit",
  );
  assert.ok(rig.notices.includes("blocked-item"), "the user is told about the blocked path");
});

test("FR-049, section 5.5: a local obstacle at one member's target blocks only that member, and the next step still applies", () => {
  const NB = path("n/b.md");
  const members: readonly Member[] = [
    [X, path("n/a.md"), NB, C1],
    [Y, path("m/c.md"), path("m/d.md"), C2],
  ];
  const rig = rigWith(members);
  rig.vault.seedFile(path("n/b.md/inner.md"), text(C3));
  rig.step({ kind: "response", response: page(rig.counter(), [folderEntry(members)]) });
  runPromptly(rig);
  assert.equal(rig.read(path("n/a.md")), C1, "X keeps its source");
  assert.equal(rig.read(path("m/d.md")), C2, "Y still moves");
  assert.equal(rig.bindingOf(Y)?.path, path("m/d.md"));
  assert.equal(rig.bindingOf(X)?.needsCurrent, true);
  assert.ok(rig.notices.includes("blocked-item"));
  assert.deepEqual(
    rig.snapshot().blocked.map((b) => [b.path, b.fileId, b.reason]),
    [[NB, X, "local-obstacle"]],
  );
});
