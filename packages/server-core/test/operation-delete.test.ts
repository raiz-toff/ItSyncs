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
import type { OpFacts } from "#src/ports/index.js";
import { type Device, Harness } from "./support/harness.js";
import { landEdit } from "./support/journal.js";
import { createOp, E1, editOp, opId, VAULT } from "./support/requests.js";

const text = (value: string) => utf8Encode(value);
const HOLD = "SEhISEhISEhISEhISEhISA" as HoldId;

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

function setup(): Setup {
  const h = new Harness().start();
  const a = h.device();
  const b = h.device("device-b");
  const created = only(a.push([createOp(opId(1), "a.md", h.hold(text("one")), 3)]).results);
  return {
    h,
    a,
    b,
    file: created.file as FileId,
    first: created.revision?.revision as RevisionId,
  };
}

test("Table D row 1: an unknown file is base-unknown, and the guard is not consulted", () => {
  const { h, a, first } = setup();
  const mark = h.effects.length;
  const unknown = "AAAAAAAAAAAAAAAAAAAAAA" as FileId;
  assert.deepEqual(only(a.push([deleteOp(opId(10), unknown, first)]).results), {
    operationId: opId(10),
    outcome: "base-unknown",
  });
  assert.deepEqual(guardCalls(h, mark), []);
});

test("Table D row 2 (SP-081): a file already deleted is already-present, with no new revision", () => {
  const { h, a, b, file, first } = setup();
  const gone = only(b.push([deleteOp(opId(11), file, first)]).results);
  assert.equal(gone.outcome, "committed");
  const before = h.store.mutationCounters();
  const mark = h.effects.length;
  const again = only(a.push([deleteOp(opId(12), file, first)]).results);
  assert.equal(again.outcome, "already-present");
  assert.equal(again.revision?.revision, gone.revision?.revision);
  assert.equal(again.file, file);
  assert.equal(h.store.mutationCounters().revisions, before.revisions);
  assert.equal(h.store.mutationCounters().journal, before.journal);
  assert.deepEqual(guardCalls(h, mark), []);
});

test("Table D row 3 (SP-080, FR-036): a stale delete journals a conflict note that changes no file", () => {
  const { h, a, b, file, first } = setup();
  const edited = only(b.push([editOp(opId(13), file, first, h.hold(text("bee")), 3)]).results);
  const before = h.store.mutationCounters();
  const pendingBefore = h.store.readPending(VAULT).length;
  const mark = h.effects.length;
  const op = deleteOp(opId(14), file, first);
  const stale = only(a.push([op]).results);
  assert.equal(stale.outcome, "delete-stale");
  assert.equal(stale.revision?.revision, edited.revision?.revision, "naming F's current revision");
  assert.equal(stale.file, file);
  assert.equal(stale.currentPath, "a.md");
  assert.ok(stale.position !== undefined, "the conflict note has a position");
  assert.deepEqual(guardCalls(h, mark), [], "the guard is not consulted for a stale delete");

  const note = journal(h).at(-1);
  assert.equal(note?.kind, "conflict-note");
  assert.equal(note?.seq, stale.position?.seq);
  assert.equal(note?.file, file, "the note names the file");
  assert.deepEqual(note?.revisions, []);
  assert.deepEqual(note?.members, []);
  assert.equal(note?.holdId, null);
  const after = h.store.mutationCounters();
  assert.equal(after.revisions, before.revisions, "no revision");
  assert.equal(after.files, before.files, "no file record changes");
  assert.equal(after.journal, before.journal + 1, "one entry");
  assert.equal(h.store.readPending(VAULT).length, pendingBefore, "no plain-file change");
  assert.equal(facts(h, file).file?.latestRevision, edited.revision?.revision);
  assert.equal(facts(h, file).file?.state, "live");
  assert.deepEqual(h.store.userRead(VAULT, "a.md" as VaultPath), text("bee"), "F stays live");
  assert.deepEqual(only(a.push([op]).results), stale, "a retry returns the original result");
});

test("Table D row 3 (SP-098): a delete after a move is delete-stale, naming the moved path", () => {
  const { h, a, b, file, first } = setup();
  const moved = only(
    b.push([
      {
        operationId: opId(15),
        envelope: null,
        kind: "move",
        file,
        base: { revision: first, epoch: E1 },
        toPath: "notes/b.md" as VaultPath,
      },
    ]).results,
  );
  assert.equal(moved.outcome, "committed");
  const stale = only(a.push([deleteOp(opId(16), file, first)]).results);
  assert.equal(stale.outcome, "delete-stale");
  assert.equal(stale.currentPath, "notes/b.md");
  assert.deepEqual(h.store.plainPaths(VAULT), ["notes/b.md"]);
});

test("Table D row 4 (SP-082): a held delete records a pending DeleteHold and no revision", () => {
  const { h, a, file, first } = setup();
  h.guard.scriptOperation(opId(17), { kind: "hold", holdId: HOLD });
  const before = h.store.mutationCounters();
  const mark = h.effects.length;
  const op = deleteOp(opId(17), file, first);
  const held = only(a.push([op]).results);
  assert.deepEqual(held, { operationId: opId(17), outcome: "delete-held", holdId: HOLD, file });
  assert.deepEqual(guardCalls(h, mark), [
    {
      vault: VAULT,
      device: "device-a",
      file,
      base: first,
      operationId: opId(17),
      movedOutOfSyncedSet: false,
    },
  ]);
  assert.deepEqual(facts(h, file, opId(17)).holds, [
    {
      holdId: HOLD,
      vaultId: VAULT,
      fileId: file,
      base: first,
      operationId: opId(17),
      deviceId: "device-a",
      state: "pending",
    },
  ]);
  const after = h.store.mutationCounters();
  assert.equal(after.revisions, before.revisions, "no delete revision");
  assert.equal(after.journal, before.journal, "no journal entry");
  assert.equal(facts(h, file).file?.state, "live", "F stays live");
  assert.deepEqual(h.store.plainPaths(VAULT), ["a.md"]);

  const retry = h.effects.length;
  assert.deepEqual(only(a.push([op]).results), held, "a retry returns the original result");
  assert.deepEqual(guardCalls(h, retry), [], "and does not consult the guard again");
});

test("Table D row 4: a held delete raced by an edit is decided again as delete-stale, with no hold", () => {
  const { h, a, file, first } = setup();
  h.guard.scriptOperation(opId(18), { kind: "hold", holdId: HOLD });
  h.beforeCommit = (t) => {
    if (t.operation === undefined) h.beforeCommit = () => landEdit(h, file, text("cee"));
  };
  const result = only(a.push([deleteOp(opId(18), file, first)]).results);
  assert.equal(result.outcome, "delete-stale");
  assert.deepEqual(facts(h, file, opId(18)).holds, [], "the hold was not recorded");
  assert.equal(journal(h).at(-1)?.kind, "conflict-note");
});

test("Table D row 5: an applied delete is a restorable delete revision", () => {
  const { h, a, file, first } = setup();
  const mark = h.effects.length;
  const result = only(a.push([deleteOp(opId(19), file, first)]).results);
  assert.equal(result.outcome, "committed");
  assert.equal(guardCalls(h, mark).length, 1, "the guard answered apply");
  const entry = journal(h).at(-1);
  assert.equal(entry?.kind, "delete");
  assert.equal(entry?.revisions[0]?.state, "deleted");
  assert.equal(
    entry?.revisions[0]?.contentHash,
    h.hold(text("one")),
    "the content stays restorable",
  );
  assert.equal(facts(h, file).file?.state, "deleted");
  assert.deepEqual(h.store.plainPaths(VAULT), []);
});
