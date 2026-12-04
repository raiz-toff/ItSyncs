/**
 * The owner restores the newest version of a file whose plain file went missing from the server's
 * disk (FR-038, FR-119 on the server's side, FR-140, FR-141): the plain file comes back, with no
 * revision, no entry and no delete, and the missing finding ends with the step that writes it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type FileId,
  type HoldId,
  type OperationResult,
  type RevisionId,
  utf8Encode,
  type VaultPath,
} from "@obsidockd/protocol";
import { genesis } from "#src/journal/index.js";
import type { DiskFindingRecord } from "#src/ports/index.js";
import { type Device, Harness } from "./support/harness.js";
import {
  commitsSince,
  diskWatcher,
  done,
  effectsSince,
  fileOf,
  findings,
  hashOf,
  holdOf,
  journal,
  owner,
  revision,
  webChange,
} from "./support/lane.js";
import { createOp, E1, editOp, opId, VAULT } from "./support/requests.js";

const text = (value: string) => utf8Encode(value);
const A = "a.md" as VaultPath;
const B = "b.md" as VaultPath;
const HOLD = "SEhISEhISEhISEhISEhISA" as HoldId;

function only(results: readonly OperationResult[]): OperationResult {
  assert.equal(results.length, 1);
  return results[0] as OperationResult;
}

interface Missing {
  readonly h: Harness;
  readonly a: Device;
  readonly file: FileId;
  readonly first: RevisionId;
  readonly second: RevisionId;
}

/** `a.md` as R1 "one" and R2 "two", its plain file there. */
function timeline(): Missing {
  const h = new Harness().start();
  const a = h.device();
  const created = only(a.push([createOp(opId(1), A, h.hold(text("one")), 3)]).results);
  const file = created.file as FileId;
  const first = created.revision?.revision as RevisionId;
  const edited = only(a.push([editOp(opId(2), file, first, h.hold(text("two")), 3)]).results);
  return { h, a, file, first, second: edited.revision?.revision as RevisionId };
}

/** The same, its plain file removed by accident and flagged missing. */
function missing(): Missing {
  const made = timeline();
  made.h.store.userRemove(VAULT, A);
  diskWatcher(made.h, A);
  assert.deepEqual(states(made.h), [["missing", "flagged"]]);
  return made;
}

const states = (h: Harness) => findings(h).map((r) => [r.category, r.state]);
const pending = (h: Harness) => h.store.readPending(VAULT);

test("FR-141: restoring the newest version of a missing file writes it back with no revision and ends the finding", () => {
  const { h, file, second } = missing();
  const entries = journal(h);
  const head = h.store.loadBoot().vaults.find((v) => v.vaultId === VAULT)?.head;
  const mark = h.effects.length;
  const sent = h.sent.length;
  const answer = done(owner(h, "restore-file", second, second));
  assert.equal(answer.outcome, "already-present");
  assert.equal(answer.result.revision, second);
  assert.equal(answer.result.currentPath, A);
  assert.deepEqual(h.store.userRead(VAULT, A), text("two"));
  assert.deepEqual(states(h), [["missing", "resolved"]]);
  assert.equal(fileOf(h, file)?.latestRevision, second, "the same revision");
  assert.equal(fileOf(h, file)?.lastAppliedRevision, second);
  assert.deepEqual(journal(h), entries, "no entry, so nothing reaches a device");
  const [commit, ...more] = commitsSince(h, mark);
  assert.deepEqual(more, [], "one commit");
  assert.deepEqual(Object.keys(commit ?? {}).sort(), ["expect", "pendingPlain", "vault"]);
  assert.deepEqual(commit?.expect, { head, files: [{ file, latestRevision: second }] });
  assert.deepEqual(commit?.pendingPlain, [
    {
      vaultId: VAULT,
      seq: head,
      fileId: file,
      ordinal: 1,
      action: "write",
      fromPath: null,
      toPath: A,
      contentHash: hashOf(text("two")),
      state: "pending",
      preservedDiskHashes: [],
    },
  ]);
  assert.deepEqual(
    h.sent.slice(sent).map((m) => m.to),
    ["initiator"],
    "no hint and no response",
  );
  assert.equal(effectsSince(h, mark, "record-evidence").length, 0, "the head did not move");
  assert.deepEqual(h.alerts(), []);
  // The disk check agrees, and nothing is left to do.
  diskWatcher(h, A);
  assert.deepEqual(states(h), [["missing", "resolved"]]);
  assert.deepEqual(pending(h), []);
});

test("FR-141: an older revision that holds the newest content puts it back as well", () => {
  const { h, a, file, second } = timeline();
  const back = only(a.push([editOp(opId(3), file, second, h.hold(text("one")), 3)]).results);
  const third = back.revision?.revision as RevisionId;
  h.store.userRemove(VAULT, A);
  diskWatcher(h, A);
  const first = journal(h)[0]?.revisions[0]?.revisionId as RevisionId;
  assert.equal(done(owner(h, "restore-file", first, second)).outcome, "already-present");
  assert.deepEqual(h.store.userRead(VAULT, A), text("one"));
  assert.equal(fileOf(h, file)?.latestRevision, third);
  assert.deepEqual(states(h), [["missing", "resolved"]]);
});

test("near miss: with no open missing finding the newest version is already-present, and nothing is planned", () => {
  const { h, second } = timeline();
  let mark = h.effects.length;
  assert.equal(done(owner(h, "restore-file", second, second)).outcome, "already-present");
  assert.deepEqual(commitsSince(h, mark), []);
  assert.deepEqual(effectsSince(h, mark, "apply-plain-file"), []);
  // Gone from the disk, and no disk check has found it so: the disk check decides it first.
  h.store.userRemove(VAULT, A);
  mark = h.effects.length;
  assert.equal(done(owner(h, "restore-file", second, second)).outcome, "already-present");
  assert.deepEqual(commitsSince(h, mark), []);
  assert.equal(h.store.userRead(VAULT, A), null);
});

test("a restore of the newest version reads no more than before unless its file is flagged missing", () => {
  const reads = (h: Harness, from: number) => effectsSince(h, from, "read-op-facts").length;
  const plain = timeline();
  let mark = plain.h.effects.length;
  done(owner(plain.h, "restore-file", plain.second, plain.second));
  assert.equal(reads(plain.h, mark), 3, "the revision, its file, the file's revisions");
  const flagged = missing();
  mark = flagged.h.effects.length;
  done(owner(flagged.h, "restore-file", flagged.second, flagged.second));
  assert.equal(reads(flagged.h, mark), 4, "and the plain-file changes at the missing path");
});

test("near miss: a missing finding already ended plans nothing", () => {
  const { h, second } = missing();
  h.store.userWrite(VAULT, A, text("two"));
  diskWatcher(h, A);
  assert.deepEqual(states(h), [["missing", "resolved"]]);
  h.store.userRemove(VAULT, A);
  const mark = h.effects.length;
  assert.equal(done(owner(h, "restore-file", second, second)).outcome, "already-present");
  assert.deepEqual(commitsSince(h, mark), []);
  assert.equal(h.store.userRead(VAULT, A), null);
});

test("near miss: another file's missing finding, or another finding at the path, plans nothing", () => {
  const { h, a, second } = timeline();
  only(a.push([createOp(opId(3), B, h.hold(text("bee")), 3)]).results);
  h.store.userRemove(VAULT, B);
  diskWatcher(h, B);
  h.store.userWrite(VAULT, A, text(""));
  diskWatcher(h, A);
  assert.deepEqual(states(h).sort(), [
    ["emptied", "flagged"],
    ["missing", "flagged"],
  ]);
  const mark = h.effects.length;
  assert.equal(done(owner(h, "restore-file", second, second)).outcome, "already-present");
  assert.deepEqual(commitsSince(h, mark), []);
  assert.deepEqual(h.store.userRead(VAULT, A), text(""), "the owner's empty file stays");
  assert.equal(h.store.userRead(VAULT, B), null);
});

test("FR-137: a file that stands at the path by then is never replaced, and the finding stays open", () => {
  const { h, second } = missing();
  h.store.userWrite(VAULT, A, text("somebody else's"));
  assert.equal(done(owner(h, "restore-file", second, second)).outcome, "already-present");
  assert.deepEqual(h.store.userRead(VAULT, A), text("somebody else's"));
  assert.deepEqual(h.alerts(), [
    { kind: "plain-file-failure", vault: VAULT, path: A, cause: "disk-changed" },
  ]);
  assert.deepEqual(states(h), [["missing", "flagged"]]);
  assert.equal(pending(h).length, 1, "the step waits");
  // The disk check finds that file, keeps its content as a revision, and both steps finish.
  diskWatcher(h, A);
  h.step({ kind: "timer", purpose: "plain-file-retry" });
  h.pump();
  assert.deepEqual(h.store.userRead(VAULT, A), text("somebody else's"));
  assert.equal(journal(h).at(-1)?.revisions[0]?.contentHash, hashOf(text("somebody else's")));
  assert.deepEqual(pending(h), []);
  assert.deepEqual(states(h), [["missing", "resolved"]]);
});

test("FR-137: a directory at the path, or a file above it, keeps the step waiting and loses nothing", () => {
  const { h, second } = missing();
  const under = "a.md/deep.md" as VaultPath;
  h.store.userWrite(VAULT, under, text("deep"));
  assert.equal(done(owner(h, "restore-file", second, second)).outcome, "already-present");
  assert.deepEqual(h.store.userRead(VAULT, under), text("deep"));
  assert.equal(pending(h).length, 1);
  assert.deepEqual(states(h), [["missing", "flagged"]]);
  // Gone again: the retry writes the file back.
  h.store.userRemove(VAULT, under);
  h.step({ kind: "timer", purpose: "plain-file-retry" });
  h.pump();
  assert.deepEqual(h.store.userRead(VAULT, A), text("two"));
  assert.deepEqual(states(h), [["missing", "resolved"]]);
});

test("FR-140: a path with an unapplied change gets no second one, and the waiting one is tried", () => {
  const { h, a, file, second } = missing();
  h.store.userWrite(VAULT, A, text("in the way"));
  const edited = only(a.push([editOp(opId(3), file, second, h.hold(text("three")), 5)]).results);
  const third = edited.revision?.revision as RevisionId;
  assert.equal(pending(h).length, 1, "the edit's own step waits");
  h.store.userRemove(VAULT, A);
  const mark = h.effects.length;
  assert.equal(done(owner(h, "restore-file", third, third)).outcome, "already-present");
  assert.deepEqual(commitsSince(h, mark), [], "nothing added");
  assert.deepEqual(h.store.userRead(VAULT, A), text("three"));
  assert.deepEqual(states(h), [["missing", "resolved"]]);
  assert.deepEqual(pending(h), []);
});

test("FR-141: a repeat while the step waits adds nothing, and a missing again file is put back again", () => {
  const { h, second } = missing();
  h.store.userWrite(VAULT, A, text("in the way"));
  done(owner(h, "restore-file", second, second));
  const mark = h.effects.length;
  done(owner(h, "restore-file", second, second));
  assert.deepEqual(commitsSince(h, mark), []);
  assert.equal(pending(h).length, 1);
  h.store.userRemove(VAULT, A);
  done(owner(h, "restore-file", second, second));
  assert.deepEqual(h.store.userRead(VAULT, A), text("two"));
  h.store.userRemove(VAULT, A);
  diskWatcher(h, A);
  done(owner(h, "restore-file", second, second));
  assert.deepEqual(h.store.userRead(VAULT, A), text("two"));
  assert.deepEqual(states(h), [
    ["missing", "resolved"],
    ["missing", "resolved"],
  ]);
  const ordinals = h.store.plainChanges(VAULT).map((c) => [c.seq, c.ordinal]);
  assert.equal(new Set(ordinals.map(String)).size, ordinals.length, "each change has its own key");
});

test("FR-140: the change takes an ordinal no change of the file at another path has", () => {
  const { h, file, second } = timeline();
  done(webChange(h, { action: "move", path: A, base: second, toPath: B }));
  const moved = fileOf(h, file)?.latestRevision as RevisionId;
  // An old copy of the file at its left path is taken away again by a change of its own.
  h.store.userWrite(VAULT, A, text("two"));
  diskWatcher(h, A);
  assert.equal(h.store.userRead(VAULT, A), null);
  h.store.userRemove(VAULT, B);
  diskWatcher(h, B);
  const before = h.store.plainChanges(VAULT).length;
  done(owner(h, "restore-file", moved, moved));
  assert.equal(h.store.plainChanges(VAULT).length, before + 1, "no change is replaced");
  assert.deepEqual(h.store.userRead(VAULT, B), text("two"));
  assert.equal(h.store.userRead(VAULT, A), null);
});

test("FR-141: a crash after the commit, before the step, writes the file at the next start", () => {
  const { h, second } = missing();
  h.before("apply-plain-file", () => {
    throw new Error("crash");
  });
  assert.throws(() => owner(h, "restore-file", second, second), /crash/);
  assert.equal(h.store.userRead(VAULT, A), null);
  assert.deepEqual(states(h), [["missing", "flagged"]], "the finding lets the step write");
  h.restart();
  assert.deepEqual(h.store.userRead(VAULT, A), text("two"));
  assert.deepEqual(states(h), [["missing", "resolved"]]);
  assert.deepEqual(pending(h), []);
});

test("FR-141: a finding ended in the commit itself would stop the step, so it ends with the step", () => {
  const { h, file, second } = missing();
  const vault = h.store.loadBoot().vaults.find((v) => v.vaultId === VAULT);
  assert.ok(vault !== undefined);
  const open = findings(h)[0] as DiskFindingRecord;
  h.store.commit({
    vault: VAULT,
    expect: { head: vault.head, files: [{ file, latestRevision: second }] },
    pendingPlain: [
      {
        vaultId: VAULT,
        seq: vault.head,
        fileId: file,
        ordinal: 9 as never,
        action: "write",
        fromPath: null,
        toPath: A,
        contentHash: hashOf(text("two")),
        state: "pending",
        preservedDiskHashes: [],
      },
    ],
    findings: [{ ...open, state: "resolved" }],
  });
  const [step] = pending(h);
  assert.ok(step !== undefined);
  assert.deepEqual(h.store.applyPlainFile(step), { kind: "failed", cause: "disk-changed" });
  assert.equal(h.store.userRead(VAULT, A), null);
});

test("FR-124: facts that changed before the commit are read and decided again", () => {
  const { h, file, second } = missing();
  h.before("commit", () => {
    const step = h.store.loadBoot().vaults.find((v) => v.vaultId === VAULT);
    assert.ok(step !== undefined);
    // A commit from outside the lane moves the head under the decision.
    h.store.commit({
      vault: VAULT,
      expect: { head: step.head, files: [] },
      vaultUpdate: { ...step, head: (step.head + 1n) as never, nextSeq: (step.head + 2n) as never },
    });
  });
  const mark = h.effects.length;
  assert.equal(done(owner(h, "restore-file", second, second)).outcome, "already-present");
  const commits = commitsSince(h, mark);
  assert.equal(commits.length, 2, "refused once, then decided on the new head");
  assert.notEqual(commits[0]?.expect.head, commits[1]?.expect.head);
  assert.deepEqual(h.store.userRead(VAULT, A), text("two"));
  assert.equal(fileOf(h, file)?.latestRevision, second);
});

test("FR-027: a step that fails on the disk alerts, is retried, and does not withhold the answer", () => {
  const { h, second } = missing();
  h.store.failPlainFile("io", { vault: VAULT, path: A });
  assert.equal(done(owner(h, "restore-file", second, second)).outcome, "already-present");
  assert.deepEqual(h.alerts(), [
    { kind: "plain-file-failure", vault: VAULT, path: A, cause: "io" },
  ]);
  assert.ok(h.timers.some((timer) => timer.purpose === "plain-file-retry"));
  h.step({ kind: "timer", purpose: "plain-file-retry" });
  h.pump();
  assert.deepEqual(h.store.userRead(VAULT, A), text("two"));
  assert.deepEqual(states(h), [["missing", "resolved"]]);
});

test("FR-141: an older version of a missing file is still one new revision, as before", () => {
  const { h, file, first, second } = missing();
  assert.equal(done(owner(h, "restore-file", first, second)).outcome, "committed");
  assert.equal(journal(h).at(-1)?.kind, "restore");
  assert.notEqual(fileOf(h, file)?.latestRevision, second);
  assert.deepEqual(h.store.userRead(VAULT, A), text("one"));
  assert.deepEqual(states(h), [["missing", "resolved"]]);
});

test("near miss: a base outside the file's lineage, and content the vault lost, put nothing back", () => {
  const { h, second } = missing();
  const mark = h.effects.length;
  const unknown = "AAAAAAAAAAAAAAAAAAAAAA" as RevisionId;
  assert.equal(done(owner(h, "restore-file", second, unknown)).outcome, "base-unknown");
  const perform = h.perform.bind(h);
  h.perform = (effect) => {
    const value = perform(effect);
    if (effect.kind !== "read-op-facts") return value;
    const read = value as { facts: { heldHashes: readonly string[] } };
    return { ...read, facts: { ...read.facts, heldHashes: [], heldSizes: [] } };
  };
  assert.deepEqual(owner(h, "restore-file", second, second), {
    kind: "refused",
    reason: "content-unavailable",
  });
  assert.deepEqual(commitsSince(h, mark), []);
  assert.equal(h.store.userRead(VAULT, A), null);
  assert.deepEqual(states(h), [["missing", "flagged"]]);
});

test("FR-037: a pending delete hold is untouched by it, and its accept still removes the file", () => {
  const { h, a, file, second } = missing();
  h.guard.scriptOperation(opId(3), { kind: "hold", holdId: HOLD });
  const held = only(
    a.push([
      {
        operationId: opId(3),
        envelope: null,
        kind: "delete",
        file,
        base: { revision: second, epoch: E1 },
        movedOutOfSyncedSet: false,
      },
    ]).results,
  );
  assert.equal(held.outcome, "delete-held");
  assert.equal(done(owner(h, "restore-file", second, second)).outcome, "already-present");
  assert.equal(holdOf(h, HOLD)?.state, "pending");
  assert.deepEqual(h.store.userRead(VAULT, A), text("two"));
  assert.equal(done(owner(h, "accept-hold", HOLD)).outcome, "committed");
  assert.equal(h.store.userRead(VAULT, A), null);
});

test("SP-387: a held finding at the path stays held, and its content stays, while the file is put back", () => {
  const { h, second } = timeline();
  h.store.userWrite(VAULT, A, text("held"));
  h.before("consult-disk-guard", (effect) => {
    assert.ok(effect.kind === "consult-disk-guard");
    h.guard.scriptBatch(effect.batch.batchId, { kind: "hold" });
  });
  diskWatcher(h, A);
  h.store.userRemove(VAULT, A);
  diskWatcher(h, A);
  assert.deepEqual(states(h).sort(), [
    ["genuine-edit", "held"],
    ["missing", "flagged"],
  ]);
  done(owner(h, "restore-file", second, second));
  assert.deepEqual(h.store.userRead(VAULT, A), text("two"));
  assert.deepEqual(states(h).sort(), [
    ["genuine-edit", "held"],
    ["missing", "resolved"],
  ]);
  assert.ok(h.store.contentHeld(VAULT, hashOf(text("held"))));
});

test("near miss: a file moved away from the missing path, and a deleted one, are decided as before", () => {
  const { h, file, second } = missing();
  // The move writes the file at its new path and ends the finding (FR-141).
  done(webChange(h, { action: "move", path: A, base: second, toPath: B }));
  assert.deepEqual(states(h), [["missing", "resolved"]]);
  assert.deepEqual(h.store.userRead(VAULT, B), text("two"));
  const moved = fileOf(h, file)?.latestRevision as RevisionId;
  let mark = h.effects.length;
  assert.equal(done(owner(h, "restore-file", moved, moved)).outcome, "already-present");
  assert.deepEqual(commitsSince(h, mark), []);
  done(webChange(h, { action: "delete", path: B, base: moved }));
  const deleted = fileOf(h, file)?.latestRevision as RevisionId;
  mark = h.effects.length;
  assert.equal(done(owner(h, "restore-file", moved, deleted)).outcome, "revived");
  assert.equal(commitsSince(h, mark).length, 1);
  assert.equal(revision(h, fileOf(h, file)?.latestRevision as RevisionId)?.origin, "restore");
});

test("FR-077, FR-083: under a sync hold the action is refused, and under the new epoch it puts the file back", () => {
  const { h, file, second } = missing();
  // A device's position the journal does not have: the server suspects a restore (FR-077).
  const b = h.device("device-b");
  b.cursor = b.sign.position(50n, genesis(VAULT), E1);
  b.seen = b.cursor;
  b.send(b.pullBody());
  assert.equal(h.state.phase.kind, "held");
  assert.deepEqual(owner(h, "restore-file", second, second), {
    kind: "refused",
    reason: "server-held",
  });
  assert.equal(h.store.userRead(VAULT, A), null, "no plain step runs while held");
  done(owner(h, "confirm-restore", null));
  const epoch = h.store.loadBoot().meta.currentEpoch;
  assert.notEqual(epoch, E1);
  assert.deepEqual(states(h), [["missing", "flagged"]], "found again, recorded once");
  assert.equal(done(owner(h, "restore-file", second, second)).outcome, "already-present");
  assert.deepEqual(h.store.userRead(VAULT, A), text("two"));
  assert.deepEqual(states(h), [["missing", "resolved"]]);
  assert.equal(h.store.loadBoot().meta.currentEpoch, epoch, "no epoch of its own (FR-078)");
  assert.equal(fileOf(h, file)?.latestRevision, second);
});
