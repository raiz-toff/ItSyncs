import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type FileId,
  type HoldId,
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
const HOLD = "SEhISEhISEhISEhISEhISA" as HoldId;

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

function facts(h: Harness, file: FileId, operationId: OperationId = opId(250)): OpFacts {
  return h.store.readOpFacts({
    vault: VAULT,
    operationId,
    file,
    revisions: [],
    paths: [],
    canonicalKeys: [],
    hashes: [],
  });
}

function guardCalls(h: Harness, from: number) {
  return h.effects.slice(from).flatMap((e) => (e.kind === "consult-guard" ? [e.request] : []));
}

interface Setup {
  readonly h: Harness;
  readonly a: Device;
  readonly b: Device;
  readonly file: FileId;
  readonly first: RevisionId;
}

let nextCreate = 200;
function created(h: Harness, device: Device, at: string, content: string) {
  const op = createOp(opId(nextCreate++), at, h.hold(text(content)), content.length);
  const result = only(device.push([op]).results);
  assert.equal(result.outcome, "committed");
  return { file: result.file as FileId, revision: result.revision?.revision as RevisionId };
}

/** F holds "one" at `notes/a.md` as R1. */
function setup(options: HarnessOptions = {}): Setup {
  const h = new Harness(options).start();
  const a = h.device();
  const b = h.device("device-b");
  const f = created(h, a, "notes/a.md", "one");
  return { h, a, b, file: f.file, first: f.revision };
}

/** Nothing in the store changed: no revision, no file record, no entry, no plain-file change. */
function unchanged(h: Harness, before: ReturnType<Harness["store"]["mutationCounters"]>): void {
  const after = h.store.mutationCounters();
  assert.equal(after.revisions, before.revisions, "no revision");
  assert.equal(after.files, before.files, "no file record changes");
  assert.equal(after.journal, before.journal, "no journal entry");
}

test("Table V row 1: an unknown file or a base outside its lineage is base-unknown, recording nothing else", () => {
  const { h, a, file, first } = setup();
  const before = h.store.mutationCounters();
  const unknown = "AAAAAAAAAAAAAAAAAAAAAA" as FileId;
  assert.deepEqual(only(a.push([moveOp(opId(1), unknown, first, "x.md")]).results), {
    operationId: opId(1),
    outcome: "base-unknown",
  });
  const other = created(h, a, "other.md", "two");
  const counted = h.store.mutationCounters();
  assert.equal(
    only(a.push([moveOp(opId(2), file, other.revision, "x.md")]).results).outcome,
    "base-unknown",
  );
  unchanged(h, counted);
  assert.ok(before.revisions < counted.revisions);
});

test("Table V row 2: a target the path interface rejects is path-rejected and nothing moves", () => {
  const { h, a, file, first } = setup({ paths: new ScriptedPathPolicy({ rejected: ["bad.md"] }) });
  const before = h.store.mutationCounters();
  const result = only(a.push([moveOp(opId(3), file, first, "bad.md")]).results);
  assert.deepEqual(result, {
    operationId: opId(3),
    outcome: "path-rejected",
    reason: "scripted-rejection",
  });
  unchanged(h, before);
  assert.deepEqual(h.store.plainPaths(VAULT), ["notes/a.md"]);
});

test("Table V row 7 (FR-002, FR-032): a move is one path-only revision that keeps F's file ID and history", () => {
  const { h, a, file, first } = setup();
  const mark = h.effects.length;
  const result = only(a.push([moveOp(opId(4), file, first, "notes/b.md")]).results);
  assert.equal(result.outcome, "committed");
  assert.equal(result.file, file, "the file ID is kept");
  assert.equal(result.currentPath, "notes/b.md");
  assert.ok(result.position !== undefined);
  assert.ok(result.revision !== undefined);

  const entry = journal(h).at(-1);
  assert.equal(entry?.kind, "move");
  assert.equal(entry?.seq, result.position?.seq);
  const revision = entry?.revisions[0];
  assert.equal(revision?.revisionId, result.revision?.revision);
  assert.equal(revision?.file, file);
  assert.equal(revision?.path, "notes/b.md");
  assert.deepEqual(revision?.changes, ["path"], "a move is path-changing only (FR-006)");
  assert.equal(revision?.contentHash, h.hold(text("one")), "the content is unchanged");

  const record = facts(h, file).file;
  assert.equal(record?.path, "notes/b.md");
  assert.equal(record?.latestPathRevision, result.revision?.revision);
  assert.equal(record?.latestContentRevision, first, "the content history is untouched");
  assert.equal(facts(h, file).file?.fileId, file);
  assert.deepEqual(h.store.plainPaths(VAULT), ["notes/b.md"]);
  assert.deepEqual(h.store.userRead(VAULT, "notes/b.md" as VaultPath), text("one"));
  assert.deepEqual(guardCalls(h, mark), [], "a move inside the synced set never asks the guard");
});

test("Table V row 5 (FR-006, SP-094): an edit after the base does not make a move stale, and F keeps that edit", () => {
  const { h, a, b, file, first } = setup();
  const edited = only(b.push([editOp(opId(5), file, first, h.hold(text("two")), 3)]).results);
  assert.equal(edited.outcome, "committed");
  const result = only(a.push([moveOp(opId(6), file, first, "notes/b.md")]).results);
  assert.equal(result.outcome, "committed");
  assert.equal(result.currentPath, "notes/b.md");
  const revision = journal(h).at(-1)?.revisions[0];
  assert.equal(revision?.contentHash, h.hold(text("two")), "the move carries B's content");
  assert.deepEqual(revision?.changes, ["path"]);
  assert.deepEqual(h.store.userRead(VAULT, "notes/b.md" as VaultPath), text("two"));
  assert.deepEqual(h.store.plainPaths(VAULT), ["notes/b.md"]);
});

test("Table V row 5 (FR-006): an edit landing during the move's commit is decided again, and the move keeps it", () => {
  const { h, a, file, first } = setup();
  h.beforeCommit = () => landEdit(h, file, text("three"));
  const result = only(a.push([moveOp(opId(7), file, first, "notes/b.md")]).results);
  assert.equal(result.outcome, "committed");
  const revision = journal(h).at(-1)?.revisions[0];
  assert.equal(revision?.contentHash, h.hold(text("three")));
  assert.equal(facts(h, file).file?.path, "notes/b.md");
});

test("Table V row 5 (FR-032, SP-096): a path change after the base is move-stale naming F's current path", () => {
  const { h, a, b, file, first } = setup();
  assert.equal(
    only(b.push([moveOp(opId(8), file, first, "notes/b.md")]).results).outcome,
    "committed",
  );
  const before = h.store.mutationCounters();
  const op = moveOp(opId(9), file, first, "notes/c.md");
  const stale = only(a.push([op]).results);
  assert.deepEqual(stale, {
    operationId: opId(9),
    outcome: "move-stale",
    file,
    currentPath: "notes/b.md",
  });
  unchanged(h, before);
  assert.equal(facts(h, file).file?.path, "notes/b.md", "F stays where B put it");
  assert.deepEqual(h.store.plainPaths(VAULT), ["notes/b.md"]);
  assert.deepEqual(only(a.push([op]).results), stale, "a retry returns the recorded outcome");
});

test("Table V row 3 (SP-099): a move of a deleted file is move-stale with no current path, and F stays deleted", () => {
  const { h, a, b, file, first } = setup();
  const gone = only(b.push([deleteOp(opId(10), file, first)]).results);
  assert.equal(gone.outcome, "committed");
  const before = h.store.mutationCounters();
  const stale = only(a.push([moveOp(opId(11), file, first, "notes/b.md")]).results);
  assert.deepEqual(stale, { operationId: opId(11), outcome: "move-stale", file });
  unchanged(h, before);
  assert.equal(facts(h, file).file?.state, "deleted");
  const deletion = journal(h).at(-1)?.revisions[0];
  assert.equal(deletion?.contentHash, h.hold(text("one")), "the content stays restorable");
  assert.deepEqual(h.store.plainPaths(VAULT), []);
});

test("Table V row 4 (SP-097): a move to F's current path is already-present naming the current revision", () => {
  const { h, a, b, file, first } = setup();
  const moved = only(b.push([moveOp(opId(12), file, first, "notes/b.md")]).results);
  const before = h.store.mutationCounters();
  const result = only(a.push([moveOp(opId(13), file, first, "notes/b.md")]).results);
  assert.deepEqual(result, {
    operationId: opId(13),
    outcome: "already-present",
    revision: moved.revision,
    file,
    contentHash: h.hold(text("one")),
    currentPath: "notes/b.md",
  });
  unchanged(h, before);
});

test("Table V row 6 (FR-032, SP-100): a live file at T is path-collision naming it, and neither file changes", () => {
  const { h, a, file, first } = setup();
  const g = created(h, a, "notes/b.md", "gee");
  const before = h.store.mutationCounters();
  const result = only(a.push([moveOp(opId(14), file, first, "notes/b.md")]).results);
  assert.deepEqual(result, {
    operationId: opId(14),
    outcome: "path-collision",
    collidingPaths: ["notes/b.md"],
  });
  unchanged(h, before);
  assert.equal(facts(h, file).file?.path, "notes/a.md");
  assert.equal(facts(h, g.file).file?.path, "notes/b.md");
  assert.deepEqual(h.store.userRead(VAULT, "notes/b.md" as VaultPath), text("gee"));
});

test("Table V row 6 (FR-032): another live file under a different spelling of T's key collides, naming its path", () => {
  const { h, a, file, first } = setup();
  created(h, a, "Notes/B.md", "gee");
  const result = only(a.push([moveOp(opId(15), file, first, "notes/b.md")]).results);
  assert.equal(result.outcome, "path-collision");
  assert.deepEqual(result.collidingPaths, ["Notes/B.md"]);
});

test("Table V row 6 (SP-244): T that is an ancestor or a descendant of a live file's path collides", () => {
  const { h, a, file, first } = setup();
  created(h, a, "projects/x.md", "pee");
  const ancestor = only(a.push([moveOp(opId(16), file, first, "projects")]).results);
  assert.equal(ancestor.outcome, "path-collision");
  assert.deepEqual(ancestor.collidingPaths, ["projects/x.md"]);
  created(h, a, "single", "ess");
  const descendant = only(a.push([moveOp(opId(17), file, first, "single/a.md")]).results);
  assert.equal(descendant.outcome, "path-collision");
  assert.deepEqual(descendant.collidingPaths, ["single"]);
  assert.equal(facts(h, file).file?.path, "notes/a.md", "F stays at its path");
});

test("Table V rows 4 and 7 (SP-101): a spelling-only move commits, and F's path keeps the new spelling", () => {
  const { h, a, file, first } = setup();
  const result = only(a.push([moveOp(opId(18), file, first, "Notes/A.md")]).results);
  assert.equal(
    result.outcome,
    "committed",
    "row 4 needs the exact path, and F never blocks itself",
  );
  assert.equal(result.currentPath, "Notes/A.md");
  const revision = journal(h).at(-1)?.revisions[0];
  assert.equal(revision?.path, "Notes/A.md");
  assert.deepEqual(revision?.changes, ["path"]);
  assert.equal(facts(h, file).file?.path, "Notes/A.md");
  assert.deepEqual(h.store.plainPaths(VAULT), ["Notes/A.md"]);
  assert.deepEqual(h.store.userRead(VAULT, "Notes/A.md" as VaultPath), text("one"));
  const again = only(a.push([moveOp(opId(19), file, first, "Notes/A.md")]).results);
  assert.equal(again.outcome, "already-present", "the exact spelling is now F's path");
});

const outside = () => ({ paths: new ScriptedPathPolicy({ outsideSyncedSet: [".trash"] }) });

test("Table V row 2a (FR-034): a move out of the synced set is a Table D delete that asks the guard, marked moved out", () => {
  const { h, a, file, first } = setup(outside());
  const mark = h.effects.length;
  const result = only(a.push([moveOp(opId(20), file, first, ".trash/a.md")]).results);
  assert.equal(result.outcome, "committed");
  assert.equal(result.file, file);
  assert.deepEqual(guardCalls(h, mark), [
    {
      vault: VAULT,
      device: "device-a",
      file,
      base: first,
      operationId: opId(20),
      movedOutOfSyncedSet: true,
    },
  ]);
  const entry = journal(h).at(-1);
  assert.equal(entry?.kind, "delete", "a delete, not a move (INV-3)");
  assert.equal(entry?.revisions[0]?.state, "deleted");
  assert.equal(entry?.revisions[0]?.path, "notes/a.md", "the delete is at F's own path");
  assert.equal(entry?.revisions[0]?.contentHash, h.hold(text("one")), "restorable");
  assert.equal(facts(h, file).file?.state, "deleted");
  assert.deepEqual(h.store.plainPaths(VAULT), []);
});

test("Table V row 2a, Table D row 4 (SP-247): a held move out of the synced set is delete-held, and F stays live", () => {
  const { h, a, file, first } = setup(outside());
  h.guard.scriptOperation(opId(21), { kind: "hold", holdId: HOLD });
  const before = h.store.mutationCounters();
  const op = moveOp(opId(21), file, first, ".trash/a.md");
  const held = only(a.push([op]).results);
  assert.deepEqual(held, { operationId: opId(21), outcome: "delete-held", holdId: HOLD, file });
  assert.equal(facts(h, file, opId(21)).holds.length, 1, "a pending hold is recorded");
  assert.equal(facts(h, file, opId(21)).holds[0]?.state, "pending");
  unchanged(h, before);
  assert.equal(facts(h, file).file?.path, "notes/a.md", "F stays live at its path");
  assert.equal(facts(h, file).file?.state, "live");
  const retry = h.effects.length;
  assert.deepEqual(only(a.push([op]).results), held, "a retry returns the original result");
  assert.deepEqual(guardCalls(h, retry), [], "without asking the guard again");
});

test("Table V row 2a, Table D row 3: a move out of the synced set after an edit is delete-stale, without the guard", () => {
  const { h, a, b, file, first } = setup(outside());
  const edited = only(b.push([editOp(opId(22), file, first, h.hold(text("two")), 3)]).results);
  const mark = h.effects.length;
  const result = only(a.push([moveOp(opId(23), file, first, ".trash/a.md")]).results);
  assert.equal(result.outcome, "delete-stale");
  assert.equal(result.revision?.revision, edited.revision?.revision);
  assert.equal(result.currentPath, "notes/a.md");
  assert.deepEqual(guardCalls(h, mark), []);
  assert.equal(journal(h).at(-1)?.kind, "conflict-note");
  assert.equal(facts(h, file).file?.state, "live");
});

test("Table V row 2a, Table D row 3 (FR-006): a move out after another move is delete-stale, and F stays where it is", () => {
  const { h, a, b, file, first } = setup(outside());
  only(b.push([moveOp(opId(24), file, first, "notes/b.md")]).results);
  const result = only(a.push([moveOp(opId(25), file, first, ".trash/a.md")]).results);
  assert.equal(result.outcome, "delete-stale");
  assert.equal(result.currentPath, "notes/b.md");
  assert.deepEqual(h.store.plainPaths(VAULT), ["notes/b.md"]);
});

test("Table V row 2a, Table D row 2: a move out of the synced set of a deleted file is already-present", () => {
  const { h, a, b, file, first } = setup(outside());
  const gone = only(b.push([deleteOp(opId(26), file, first)]).results);
  const before = h.store.mutationCounters();
  const mark = h.effects.length;
  const result = only(a.push([moveOp(opId(27), file, first, ".trash/a.md")]).results);
  assert.equal(result.outcome, "already-present");
  assert.equal(result.revision?.revision, gone.revision?.revision);
  assert.deepEqual(guardCalls(h, mark), []);
  unchanged(h, before);
});
