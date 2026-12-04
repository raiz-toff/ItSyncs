import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type FileId,
  type Operation,
  type OperationId,
  type OperationResult,
  type RevisionId,
  toSeq,
  utf8Encode,
  type VaultPath,
} from "@obsidockd/protocol";
import { ScriptedPathPolicy } from "@obsidockd/protocol/testing";
import type { OpFacts } from "#src/ports/index.js";
import { type Device, Harness, type HarnessOptions } from "./support/harness.js";
import { landEdit } from "./support/journal.js";
import { createOp, E1, editOp, opId, VAULT } from "./support/requests.js";

const text = (value: string) => utf8Encode(value);

interface Member {
  readonly file: FileId;
  readonly base: RevisionId;
  readonly to: string;
}

function folderOp(id: OperationId, members: readonly Member[]): Operation {
  return {
    operationId: id,
    envelope: null,
    kind: "folder-move",
    members: members.map((m) => ({
      file: m.file,
      base: { revision: m.base, epoch: E1 },
      toPath: m.to as VaultPath,
    })),
  };
}

function moveOp(id: OperationId, file: FileId, base: RevisionId, toPath: string): Operation {
  return {
    operationId: id,
    envelope: null,
    kind: "move",
    file,
    base: { revision: base, epoch: E1 },
    toPath: toPath as VaultPath,
  };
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

function only(results: readonly OperationResult[]): OperationResult {
  assert.equal(results.length, 1);
  return results[0] as OperationResult;
}

function journal(h: Harness) {
  return h.store.readPage({ vault: VAULT, after: toSeq(0n), memberOffset: null, pageSize: null })
    .entries;
}

function facts(h: Harness, file: FileId): OpFacts {
  return h.store.readOpFacts({
    vault: VAULT,
    operationId: opId(250),
    file,
    revisions: [],
    paths: [],
    canonicalKeys: [],
    hashes: [],
  });
}

function guardCalls(h: Harness) {
  return h.effects.filter((e) => e.kind === "consult-guard");
}

interface Made {
  readonly file: FileId;
  readonly revision: RevisionId;
}

let nextCreate = 1;
function make(h: Harness, device: Device, at: string, content = at): Made {
  const id = Buffer.alloc(16);
  id.writeUInt32BE(nextCreate++, 12);
  const op = createOp(id.toString("base64url") as OperationId, at, h.hold(text(content)), 1);
  const result = only(device.push([op]).results);
  assert.equal(result.outcome, "committed");
  return { file: result.file as FileId, revision: result.revision?.revision as RevisionId };
}

/** `old/x.md`, `old/y.md` and `old/z.md`, each holding its own path, and the folder move to `new/`. */
function setup(options: HarnessOptions = {}) {
  const h = new Harness(options).start();
  const a = h.device();
  const b = h.device("device-b");
  const x = make(h, a, "old/x.md");
  const y = make(h, a, "old/y.md");
  const z = make(h, a, "old/z.md");
  const members: Member[] = [
    { file: x.file, base: x.revision, to: "new/x.md" },
    { file: y.file, base: y.revision, to: "new/y.md" },
    { file: z.file, base: z.revision, to: "new/z.md" },
  ];
  return { h, a, b, x, y, z, members };
}

/** No revision, file record or entry was added, and no plain file changed. */
function nothingMoved(h: Harness, before: ReturnType<Harness["store"]["mutationCounters"]>): void {
  const after = h.store.mutationCounters();
  assert.equal(after.revisions, before.revisions, "no revision");
  assert.equal(after.files, before.files, "no member moves");
  assert.equal(after.journal, before.journal, "no journal entry");
}

test("Table B row 6 (FR-033, SP-102): a folder move is one entry at one sequence, moving every member", () => {
  const { h, a, x, y, z, members } = setup();
  const result = only(a.push([folderOp(opId(1), members)]).results);
  assert.equal(result.outcome, "committed");
  assert.deepEqual(result.skippedMembers, [], "the result lists no skipped member");
  assert.equal(result.file, x.file, "single-file fields name the first moving member");
  assert.equal(result.currentPath, "new/x.md");

  const entries = journal(h);
  const entry = entries.at(-1);
  assert.equal(entry?.kind, "folder-move");
  assert.equal(entry?.seq, result.position?.seq);
  assert.equal(entries.filter((e) => e.kind === "folder-move").length, 1, "exactly one entry");
  assert.equal(entry?.revisions[0]?.revisionId, result.revision?.revision);
  assert.deepEqual(
    entry?.members.map((m) => [m.file, m.fromPath, m.toPath]),
    [
      [x.file, "old/x.md", "new/x.md"],
      [y.file, "old/y.md", "new/y.md"],
      [z.file, "old/z.md", "new/z.md"],
    ],
  );
  for (const revision of entry?.revisions ?? []) {
    assert.deepEqual(revision.changes, ["path"], "each member revision is path-only");
    assert.equal(revision.state, "live");
  }
  for (const [made, path] of [
    [x, "new/x.md"],
    [y, "new/y.md"],
    [z, "new/z.md"],
  ] as const) {
    assert.equal(facts(h, made.file).file?.path, path, "each file keeps its ID");
    assert.equal(facts(h, made.file).file?.latestContentRevision, made.revision);
  }
  assert.deepEqual(h.store.plainPaths(VAULT), ["new/x.md", "new/y.md", "new/z.md"]);
  assert.deepEqual(h.store.userRead(VAULT, "new/y.md" as VaultPath), text("old/y.md"));
  assert.equal(guardCalls(h).length, 0);
});

test("FR-033 (SP-103): a folder move of 2,000 files commits without ever asking the delete guard", () => {
  const h = new Harness().start();
  const a = h.device();
  const members: Member[] = [];
  for (let batch = 0; batch < 20; batch++) {
    const ops = Array.from({ length: 100 }, (_, k) => {
      const i = batch * 100 + k;
      const id = Buffer.alloc(16, 0xee);
      id.writeUInt32BE(i, 12);
      return createOp(id.toString("base64url") as OperationId, `big/${i}.md`, h.hold(text(`${i}`)));
    });
    for (const [k, made] of a.push(ops).results.entries()) {
      assert.equal(made.outcome, "committed");
      const to = `huge/${batch * 100 + k}.md`;
      members.push({ file: made.file as FileId, base: made.revision?.revision as RevisionId, to });
    }
  }
  const before = h.store.mutationCounters();
  const result = only(a.push([folderOp(opId(2), members)]).results);
  assert.equal(result.outcome, "committed");
  assert.equal(guardCalls(h).length, 0, "the guard is never consulted");
  const after = h.store.mutationCounters();
  assert.equal(after.journal, before.journal + 1, "one entry");
  assert.equal(after.revisions, before.revisions + 2000, "one revision per member");
  const entry = h.store.readPage({
    vault: VAULT,
    after: toSeq((result.position?.seq as bigint) - 1n),
    memberOffset: null,
    pageSize: null,
  }).entries[0];
  assert.equal(entry?.kind, "folder-move");
  assert.equal(entry?.seq, result.position?.seq);
  assert.ok(
    entry?.revisions.every((r) => r.state === "live"),
    "no delete revision exists",
  );
  for (const member of members) assert.equal(facts(h, member.file).file?.state, "live");
  assert.equal(h.store.plainPaths(VAULT).length, 2000);
  assert.ok(h.store.plainPaths(VAULT).every((path) => path.startsWith("huge/")));
});

test("Table B row 6 (SP-104): members that swap paths commit, and each keeps its own content", () => {
  const h = new Harness().start();
  const a = h.device();
  const x = make(h, a, "a/1.md", "ex");
  const y = make(h, a, "a/2.md", "why");
  const result = only(
    a.push([
      folderOp(opId(3), [
        { file: x.file, base: x.revision, to: "a/2.md" },
        { file: y.file, base: y.revision, to: "a/1.md" },
      ]),
    ]).results,
  );
  assert.equal(result.outcome, "committed");
  assert.equal(facts(h, x.file).file?.path, "a/2.md");
  assert.equal(facts(h, y.file).file?.path, "a/1.md");
  assert.deepEqual(h.store.userRead(VAULT, "a/2.md" as VaultPath), text("ex"));
  assert.deepEqual(h.store.userRead(VAULT, "a/1.md" as VaultPath), text("why"));
});

test("Table B row 4 (FR-006, SP-105): an edit after a member's base does not skip it, and the member keeps the edit", () => {
  const { h, a, b, x, members } = setup();
  only(b.push([editOp(opId(4), x.file, x.revision, h.hold(text("bee")), 3)]).results);
  const result = only(a.push([folderOp(opId(5), members)]).results);
  assert.equal(result.outcome, "committed");
  assert.deepEqual(result.skippedMembers, []);
  assert.equal(journal(h).at(-1)?.revisions[0]?.contentHash, h.hold(text("bee")));
  assert.deepEqual(h.store.userRead(VAULT, "new/x.md" as VaultPath), text("bee"));
});

test("Table B row 6 (SP-107): a member moved since its base is skipped, listed, and stays where B put it", () => {
  const { h, a, b, x, y, z, members } = setup();
  only(b.push([moveOp(opId(6), x.file, x.revision, "other/x.md")]).results);
  const result = only(a.push([folderOp(opId(7), members)]).results);
  assert.equal(result.outcome, "committed");
  assert.deepEqual(result.skippedMembers, [x.file]);
  assert.equal(result.file, y.file, "single-file fields name the first member that moved");
  assert.equal(result.currentPath, "new/y.md");
  assert.deepEqual(
    journal(h)
      .at(-1)
      ?.members.map((m) => m.file),
    [y.file, z.file],
    "the skipped member is not in the entry",
  );
  assert.equal(facts(h, x.file).file?.path, "other/x.md");
  assert.deepEqual(h.store.plainPaths(VAULT), ["new/y.md", "new/z.md", "other/x.md"]);
});

test("Table B row 6 (SP-108): a deleted member is skipped, listed, stays deleted, and the guard is not asked", () => {
  const { h, a, b, x, members } = setup();
  only(b.push([deleteOp(opId(8), x.file, x.revision)]).results);
  const guarded = guardCalls(h).length;
  const result = only(a.push([folderOp(opId(9), members)]).results);
  assert.equal(result.outcome, "committed");
  assert.deepEqual(result.skippedMembers, [x.file]);
  assert.equal(guardCalls(h).length, guarded, "the folder move never asks the guard");
  assert.equal(facts(h, x.file).file?.state, "deleted");
  assert.equal(facts(h, x.file).file?.path, "old/x.md");
  assert.deepEqual(h.store.plainPaths(VAULT), ["new/y.md", "new/z.md"]);
});

test("Table B row 6: a member already at its target is left where it is and listed as skipped", () => {
  const { h, a, x, y, members } = setup();
  const result = only(
    a.push([
      folderOp(opId(10), [{ file: x.file, base: x.revision, to: "old/x.md" }, ...members.slice(1)]),
    ]).results,
  );
  assert.equal(result.outcome, "committed");
  assert.deepEqual(result.skippedMembers, [x.file]);
  assert.equal(result.file, y.file);
  assert.deepEqual(h.store.plainPaths(VAULT), ["new/y.md", "new/z.md", "old/x.md"]);
});

test("Table B row 5 (FR-044, SP-109): a non-member at a target is path-collision naming it, and no member moves", () => {
  const { h, a, members } = setup();
  make(h, a, "new/y.md", "blocker");
  const before = h.store.mutationCounters();
  const op = folderOp(opId(11), members);
  const result = only(a.push([op]).results);
  assert.deepEqual(result, {
    operationId: opId(11),
    outcome: "path-collision",
    collidingPaths: ["new/y.md"],
  });
  nothingMoved(h, before);
  assert.deepEqual(h.store.plainPaths(VAULT), ["new/y.md", "old/x.md", "old/y.md", "old/z.md"]);
  assert.deepEqual(only(a.push([op]).results), result, "a retry returns the recorded outcome");
  assert.equal(guardCalls(h).length, 0);
});

test("Table B row 5: two members that would share a canonical key collide, naming both paths", () => {
  const { h, a, x, y } = setup();
  const before = h.store.mutationCounters();
  const result = only(
    a.push([
      folderOp(opId(12), [
        { file: x.file, base: x.revision, to: "new/same.md" },
        { file: y.file, base: y.revision, to: "New/Same.md" },
      ]),
    ]).results,
  );
  assert.equal(result.outcome, "path-collision");
  assert.deepEqual(result.collidingPaths, ["new/same.md", "New/Same.md"]);
  nothingMoved(h, before);
});

test("Table B row 5: a member whose target nests with another live file's path collides, naming both", () => {
  const { h, a, x, members } = setup();
  make(h, a, "new", "a file named new");
  const result = only(a.push([folderOp(opId(13), members)]).results);
  assert.equal(result.outcome, "path-collision");
  assert.ok(result.collidingPaths?.includes("new" as VaultPath));
  assert.ok(result.collidingPaths?.includes("new/x.md" as VaultPath));
  assert.equal(facts(h, x.file).file?.path, "old/x.md");
});

test("Table B row 5: a skipped member left in place still blocks another member's target", () => {
  const { h, a, b, x, y } = setup();
  only(b.push([moveOp(opId(14), x.file, x.revision, "other/x.md")]).results);
  const before = h.store.mutationCounters();
  const result = only(
    a.push([
      folderOp(opId(15), [
        { file: x.file, base: x.revision, to: "new/x.md" },
        { file: y.file, base: y.revision, to: "other/x.md" },
      ]),
    ]).results,
  );
  assert.equal(result.outcome, "path-collision");
  assert.deepEqual(result.collidingPaths, ["other/x.md"]);
  nothingMoved(h, before);
});

test("Table B row 3 (SP-110): the same folder move again is already-present with no journal entry", () => {
  const { h, a, b, members } = setup();
  assert.equal(only(b.push([folderOp(opId(16), members)]).results).outcome, "committed");
  const before = h.store.mutationCounters();
  const result = only(a.push([folderOp(opId(17), members)]).results);
  assert.equal(result.outcome, "already-present");
  assert.equal(result.currentPath, "new/x.md");
  nothingMoved(h, before);
});

test("Table B row 4 (SP-111): when B moved every member elsewhere the folder move is move-stale with no entry", () => {
  const { h, a, b, x, y, z, members } = setup();
  only(b.push([moveOp(opId(18), x.file, x.revision, "b/x.md")]).results);
  only(b.push([moveOp(opId(19), y.file, y.revision, "b/y.md")]).results);
  only(b.push([deleteOp(opId(20), z.file, z.revision)]).results);
  const guarded = guardCalls(h).length;
  const before = h.store.mutationCounters();
  const result = only(a.push([folderOp(opId(21), members)]).results);
  assert.deepEqual(result, {
    operationId: opId(21),
    outcome: "move-stale",
    file: x.file,
    currentPath: "b/x.md",
  });
  nothingMoved(h, before);
  assert.equal(guardCalls(h).length, guarded);
});

test("Table B row 1: an unknown member is base-unknown and no member moves", () => {
  const { h, a, members } = setup();
  const before = h.store.mutationCounters();
  const unknown = "AAAAAAAAAAAAAAAAAAAAAA" as FileId;
  const result = only(
    a.push([
      folderOp(opId(22), [
        ...members,
        { file: unknown, base: (members[0] as Member).base, to: "new/u.md" },
      ]),
    ]).results,
  );
  assert.deepEqual(result, { operationId: opId(22), outcome: "base-unknown" });
  nothingMoved(h, before);
});

test("Table B row 2 (FR-033, SP-248): any target outside the synced set is path-rejected, with no member moved and no guard", () => {
  const { h, a, members } = setup({
    paths: new ScriptedPathPolicy({ outsideSyncedSet: [".trash"] }),
  });
  const before = h.store.mutationCounters();
  const result = only(
    a.push([
      folderOp(opId(23), [
        ...members.slice(0, 2),
        { ...(members[2] as Member), to: ".trash/z.md" },
      ]),
    ]).results,
  );
  assert.equal(result.outcome, "path-rejected");
  assert.ok(result.reason !== undefined && result.reason.length > 0);
  nothingMoved(h, before);
  assert.equal(guardCalls(h).length, 0, "the device resends explicit deletes instead");
});

test("FR-033: an edit landing during a folder move's commit is decided again, and the member keeps it", () => {
  const { h, a, x, members } = setup();
  h.beforeCommit = () => landEdit(h, x.file, text("late"));
  const result = only(a.push([folderOp(opId(24), members)]).results);
  assert.equal(result.outcome, "committed");
  assert.deepEqual(result.skippedMembers, []);
  assert.deepEqual(h.store.userRead(VAULT, "new/x.md" as VaultPath), text("late"));
  assert.equal(guardCalls(h).length, 0);
});

test("FR-033 (SP-112): a create at a source path a folder move vacated commits, and is not moved", () => {
  const { h, a, b, x, members } = setup();
  only(a.push([folderOp(opId(25), members)]).results);
  const fresh = make(h, b, "old/x.md", "fresh");
  assert.notEqual(fresh.file, x.file, "a new file ID");
  assert.equal(facts(h, fresh.file).file?.path, "old/x.md");
  assert.equal(facts(h, x.file).file?.path, "new/x.md");
});
