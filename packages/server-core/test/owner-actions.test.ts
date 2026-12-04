import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type FileId,
  type HoldId,
  INT63_MAX,
  type Operation,
  type OperationId,
  type OperationResult,
  type RevisionId,
  type Seq,
  utf8Encode,
  type VaultPath,
} from "@obsidockd/protocol";
import { Harness } from "./support/harness.js";
import {
  commitsSince,
  done,
  fileOf,
  hashOf,
  holdOf,
  journal,
  owner,
  revision,
  webChange,
} from "./support/lane.js";
import { createOp, E1, editOp, opId, VAULT } from "./support/requests.js";

const text = (value: string) => utf8Encode(value);
const HOLD = "SEhISEhISEhISEhISEhISA" as HoldId;

function only(results: readonly OperationResult[]): OperationResult {
  assert.equal(results.length, 1);
  return results[0] as OperationResult;
}

function deleteOp(id: OperationId, file: FileId, base: RevisionId): Operation {
  return {
    operationId: id,
    envelope: null,
    kind: "delete",
    file,
    base: { revision: base, epoch: E1 },
    movedOutOfSyncedSet: false,
  };
}

/** `a.md` holding "one", and device A's delete of it held by the guard as HOLD. */
function held() {
  const h = new Harness().start();
  const a = h.device();
  const b = h.device("device-b");
  const created = only(a.push([createOp(opId(1), "a.md", h.hold(text("one")), 3)]).results);
  const file = created.file as FileId;
  const first = created.revision?.revision as RevisionId;
  h.guard.scriptOperation(opId(2), { kind: "hold", holdId: HOLD });
  const result = only(a.push([deleteOp(opId(2), file, first)]).results);
  assert.equal(result.outcome, "delete-held");
  assert.equal(holdOf(h, HOLD)?.state, "pending");
  return { h, a, b, file, first };
}

test("FR-037: Accept with rows 1 to 3 of Table D still clear commits the delete, and the hold is accepted", () => {
  const { h, file } = held();
  const mark = h.effects.length;
  const answer = done(owner(h, "accept-hold", HOLD));
  assert.equal(answer.outcome, "committed");
  assert.equal(holdOf(h, HOLD)?.state, "accepted");
  assert.equal(fileOf(h, file)?.state, "deleted");
  const entry = journal(h).at(-1);
  assert.equal(entry?.kind, "delete");
  assert.equal(entry?.operationId, opId(2), "the held delete's own operation");
  const commits = commitsSince(h, mark);
  assert.equal(commits.length, 1, "hold state, delete revision and entry in one step");
  assert.deepEqual(
    commits[0]?.holds?.map((x) => x.state),
    ["accepted"],
  );
  assert.equal(h.store.userRead(VAULT, "a.md" as VaultPath), null, "the plain file is removed");
});

test("FR-037: Accept of a delete gone stale writes a conflict note naming the hold, and keeps the file", () => {
  const { h, b, file, first } = held();
  only(b.push([editOp(opId(3), file, first, h.hold(text("bee")), 3)]).results);
  const answer = done(owner(h, "accept-hold", HOLD));
  assert.equal(answer.outcome, "delete-stale");
  assert.equal(holdOf(h, HOLD)?.state, "accepted-stale");
  assert.equal(fileOf(h, file)?.state, "live");
  const entry = journal(h).at(-1);
  assert.equal(entry?.kind, "conflict-note");
  assert.equal(entry?.holdId, HOLD);
  assert.equal(entry?.file, file);
  assert.deepEqual(entry?.revisions, []);
});

test("FR-037: Accept when Table D row 2 applies (already deleted) is accepted-stale with no delete revision", () => {
  const { h, b, file, first } = held();
  only(b.push([deleteOp(opId(4), file, first)]).results);
  const deletes = journal(h).filter((e) => e.kind === "delete").length;
  const answer = done(owner(h, "accept-hold", HOLD));
  assert.equal(answer.outcome, "delete-stale");
  assert.equal(holdOf(h, HOLD)?.state, "accepted-stale");
  assert.equal(journal(h).filter((e) => e.kind === "delete").length, deletes);
  assert.equal(journal(h).at(-1)?.holdId, HOLD);
});

test("FR-037: Restore journals a hold-resolved entry, and the hold is restored", () => {
  const { h, file } = held();
  done(owner(h, "restore-hold", HOLD));
  assert.equal(holdOf(h, HOLD)?.state, "restored");
  assert.equal(fileOf(h, file)?.state, "live");
  const entry = journal(h).at(-1);
  assert.equal(entry?.kind, "hold-resolved");
  assert.equal(entry?.holdId, HOLD);
  assert.equal(entry?.file, file);
});

test("Decide later never times out: the hold stays pending and nothing commits", () => {
  const { h } = held();
  const mark = h.effects.length;
  assert.deepEqual(owner(h, "decide-later", HOLD), { kind: "done", outcome: null, result: {} });
  h.advanceClock(365 * 24 * 60 * 60 * 1000);
  h.step({ kind: "timer", purpose: "retention" });
  h.pump();
  assert.deepEqual(commitsSince(h, mark), []);
  assert.equal(holdOf(h, HOLD)?.state, "pending");
});

test("section 4.5: an action on a hold no longer pending changes nothing, so a repeat is safe", () => {
  const { h } = held();
  done(owner(h, "restore-hold", HOLD));
  const mark = h.effects.length;
  for (const action of ["accept-hold", "restore-hold"] as const) {
    assert.deepEqual(owner(h, action, HOLD), {
      kind: "refused",
      reason: "not-pending",
      detail: "restored",
    });
  }
  assert.deepEqual(commitsSince(h, mark), []);
  assert.equal(holdOf(h, HOLD)?.state, "restored");
  assert.deepEqual(owner(h, "accept-hold", "SEhISEhISEhISEhISEhISQ"), {
    kind: "refused",
    reason: "unknown-target",
  });
});

test("FR-011, FR-078: a timeline restore adds a new revision under the same epoch and rewrites nothing", () => {
  const { h, a, file, first } = held();
  const two = only(a.push([editOp(opId(5), file, first, h.hold(text("two")), 3)]).results);
  const before = journal(h);
  const answer = done(owner(h, "restore-file", first, two.revision?.revision as RevisionId));
  assert.equal(answer.outcome, "committed");
  const after = journal(h);
  assert.deepEqual(after.slice(0, before.length), before, "committed entries are unchanged");
  const entry = after.at(-1);
  assert.equal(entry?.kind, "restore");
  assert.equal(entry?.epoch, E1, "the epoch does not change");
  const rev = entry?.revisions[0];
  assert.equal(rev?.origin, "restore");
  assert.equal(rev?.contentHash, hashOf(text("one")));
  assert.notEqual(rev?.revisionId, first, "a new revision, never the old one again");
  assert.deepEqual(h.store.userRead(VAULT, "a.md" as VaultPath), text("one"));
});

test("FR-011: a recycle-bin restore revives a deleted file with a new revision", () => {
  const { h, file, first } = held();
  done(owner(h, "accept-hold", HOLD));
  assert.equal(fileOf(h, file)?.state, "deleted");
  const seen = fileOf(h, file)?.latestRevision as RevisionId;
  const answer = done(owner(h, "restore-file", first, seen));
  assert.equal(answer.outcome, "revived");
  assert.equal(fileOf(h, file)?.state, "live");
  const latest = revision(h, fileOf(h, file)?.latestRevision as RevisionId);
  assert.equal(latest?.origin, "restore");
  assert.equal(latest?.state, "live");
  assert.deepEqual(h.store.userRead(VAULT, "a.md" as VaultPath), text("one"));
  assert.deepEqual(owner(h, "restore-file", "AAAAAAAAAAAAAAAAAAAAAA", seen), {
    kind: "refused",
    reason: "unknown-target",
  });
});

/** Every sequence is used: assigning the next one would pass 2^63 - 1 (rule N6). */
function exhaustSequences(h: Harness): void {
  const vault = h.store.loadBoot().vaults.find((v) => v.vaultId === VAULT);
  assert.ok(vault !== undefined);
  h.store.commit({
    vault: VAULT,
    expect: { head: vault.head, files: [] },
    vaultUpdate: { ...vault, nextSeq: INT63_MAX as Seq },
  });
}

test("N6: an owner action that finds every sequence used assigns nothing and enters the hold", () => {
  const { h } = held();
  const before = journal(h).length;
  exhaustSequences(h);
  assert.deepEqual(owner(h, "restore-hold", HOLD), {
    kind: "refused",
    reason: "sequence-exhausted",
  });
  assert.deepEqual(h.alerts(), [{ kind: "sequence-exhausted", vault: VAULT }]);
  assert.equal(
    h.store.loadBoot().meta.syncHold?.reason,
    "sequence-exhausted",
    "it survives a restart",
  );
  assert.equal(h.state.phase.kind, "held");
  assert.equal(journal(h).length, before, "no sequence was assigned");
  assert.equal(holdOf(h, HOLD)?.state, "pending", "the hold is not decided");
});

test("N6: an owner restore that finds every sequence used assigns nothing and enters the hold", () => {
  const { h, a, file, first } = held();
  const two = only(a.push([editOp(opId(5), file, first, h.hold(text("two")), 3)]).results);
  const before = journal(h).length;
  exhaustSequences(h);
  assert.deepEqual(owner(h, "restore-file", first, two.revision?.revision as RevisionId), {
    kind: "refused",
    reason: "sequence-exhausted",
  });
  assert.deepEqual(h.alerts(), [{ kind: "sequence-exhausted", vault: VAULT }]);
  assert.equal(h.store.loadBoot().meta.syncHold?.reason, "sequence-exhausted");
  assert.equal(h.state.phase.kind, "held");
  assert.equal(journal(h).length, before, "no sequence was assigned");
  assert.deepEqual(h.store.userRead(VAULT, "a.md" as VaultPath), text("two"));
});

// A restore of one file names the revision the owner saw as its base, and Table E decides it with
// that base (FR-038, 2026-11-23).

/** `a.md` created by A as R1 holding "one", then edited by A as R2 holding "two". */
function timeline() {
  const h = new Harness().start();
  const a = h.device();
  const b = h.device("device-b");
  const created = only(a.push([createOp(opId(1), "a.md", h.hold(text("one")), 3)]).results);
  const file = created.file as FileId;
  const first = created.revision?.revision as RevisionId;
  const edited = only(a.push([editOp(opId(2), file, first, h.hold(text("two")), 3)]).results);
  const second = edited.revision?.revision as RevisionId;
  return { h, a, b, file, first, second };
}

test("FR-038: a restore of one file that names no base is refused and changes nothing", () => {
  const { h, first } = timeline();
  const mark = h.effects.length;
  for (const base of [undefined, null]) {
    assert.deepEqual(owner(h, "restore-file", first, base), {
      kind: "refused",
      reason: "base-required",
    });
  }
  assert.deepEqual(commitsSince(h, mark), []);
  assert.deepEqual(h.store.userRead(VAULT, "a.md" as VaultPath), text("two"));
});

test("FR-038 Table E row 1: a restore whose base is not in the file's lineage is base-unknown and commits nothing", () => {
  const { h, a, first } = timeline();
  const other = only(a.push([createOp(opId(3), "b.md", h.hold(text("bee")), 3)]).results);
  const mark = h.effects.length;
  for (const base of [other.revision?.revision as RevisionId, "AAAAAAAAAAAAAAAAAAAAAA"]) {
    assert.deepEqual(owner(h, "restore-file", first, base as RevisionId), {
      kind: "done",
      outcome: "base-unknown",
      result: {},
    });
  }
  assert.deepEqual(commitsSince(h, mark), []);
  assert.deepEqual(h.store.userRead(VAULT, "a.md" as VaultPath), text("two"));
});

test("FR-038 Table E row 2: a file deleted after the owner chose is revived with the restored content", () => {
  const { h, b, file, first, second } = timeline();
  const removed = only(b.push([deleteOp(opId(3), file, second)]).results);
  assert.equal(removed.outcome, "committed");
  const answer = done(owner(h, "restore-file", first, second));
  assert.equal(answer.outcome, "revived");
  assert.equal(fileOf(h, file)?.state, "live");
  const latest = revision(h, fileOf(h, file)?.latestRevision as RevisionId);
  assert.equal(latest?.origin, "restore");
  assert.ok(latest?.parents.includes(second), "the base the owner named is a parent");
  assert.deepEqual(h.store.userRead(VAULT, "a.md" as VaultPath), text("one"));
});

test("FR-038 Table E row 3: a restore of content the file already holds is already-present and commits nothing", () => {
  const { h, b, file, first, second } = timeline();
  const again = only(b.push([editOp(opId(3), file, second, h.hold(text("one")), 3)]).results);
  const third = again.revision?.revision as RevisionId;
  for (const base of [third, second]) {
    const mark = h.effects.length;
    const answer = done(owner(h, "restore-file", first, base));
    assert.equal(answer.outcome, "already-present", `base ${base}`);
    assert.deepEqual(commitsSince(h, mark), []);
  }
  assert.equal(fileOf(h, file)?.latestRevision, third);
});

test("FR-038 Table E row 4: a restore whose base is still current commits on that base", () => {
  const { h, file, first, second } = timeline();
  const mark = h.effects.length;
  const answer = done(owner(h, "restore-file", first, second));
  assert.equal(answer.outcome, "committed");
  const latest = revision(h, fileOf(h, file)?.latestRevision as RevisionId);
  assert.ok(latest?.parents.includes(second));
  assert.equal(latest?.contentHash, hashOf(text("one")));
  const commits = commitsSince(h, mark);
  assert.equal(commits.length, 1);
  assert.equal(commits[0]?.operation, undefined, "an owner action commits no operation record");
  assert.deepEqual(h.store.userRead(VAULT, "a.md" as VaultPath), text("one"));
});

test("FR-038 Table E row 5: a restore made stale by a later edit commits the restored content as a conflict copy", () => {
  const { h, b, file, first, second } = timeline();
  // The owner saw R2. B's edit lands before the restore runs.
  const edited = only(b.push([editOp(opId(3), file, second, h.hold(text("bee")), 3)]).results);
  const third = edited.revision?.revision as RevisionId;
  const mark = h.effects.length;
  const answer = done(owner(h, "restore-file", first, second));
  assert.equal(answer.outcome, "conflict-copy");
  assert.equal(fileOf(h, file)?.latestRevision, third, "B's edit stays current");
  assert.deepEqual(h.store.userRead(VAULT, "a.md" as VaultPath), text("bee"));
  const commits = commitsSince(h, mark);
  assert.equal(commits.length, 1, "the copy is committed in the same step");
  assert.equal(commits[0]?.operation, undefined, "an owner action commits no operation record");
  const entry = journal(h).at(-1);
  assert.equal(entry?.kind, "conflict-copy");
  const copy = entry?.revisions[0];
  assert.equal(copy?.origin, "restore");
  assert.equal(copy?.contentHash, hashOf(text("one")));
  assert.notEqual(copy?.file, file);
  assert.deepEqual(h.store.userRead(VAULT, copy?.path as VaultPath), text("one"));

  // The same stale restore again finds the copy (conflict-copy decision row 3).
  const repeat = h.effects.length;
  const again = done(owner(h, "restore-file", first, second));
  assert.equal(again.outcome, "already-present");
  assert.deepEqual(commitsSince(h, repeat), []);
});

test("FR-038, section 4.7: a restore keeps the file's current path when it was moved after the base", () => {
  const { h, file, first, second } = timeline();
  const moved = done(
    webChange(h, {
      action: "move",
      path: "a.md" as VaultPath,
      base: second,
      toPath: "b.md" as VaultPath,
    }),
  );
  assert.equal(moved.outcome, "committed");
  const third = fileOf(h, file)?.latestRevision as RevisionId;
  // Seen before the move: the content comes back, the move stays.
  const answer = done(owner(h, "restore-file", first, second));
  assert.equal(answer.outcome, "committed");
  assert.equal(fileOf(h, file)?.path, "b.md");
  assert.deepEqual(h.store.userRead(VAULT, "b.md" as VaultPath), text("one"));
  // Seen after the move: the owner chose the old path too.
  const fourth = fileOf(h, file)?.latestRevision as RevisionId;
  assert.notEqual(fourth, third);
  const back = done(owner(h, "restore-file", second, fourth));
  assert.equal(back.outcome, "committed");
  assert.equal(fileOf(h, file)?.path, "a.md");
  assert.deepEqual(h.store.userRead(VAULT, "a.md" as VaultPath), text("two"));
});
