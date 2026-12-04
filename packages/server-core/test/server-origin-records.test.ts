/**
 * Web and API changes commit an operation record, as a device operation does (FR-022, FR-038,
 * data-model 2.8 and 4; owner decision 2026-11-22). Disk findings commit none.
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
import type { ActionResult } from "#src/effects.js";
import type { CommitTransaction, OperationRecord, OpFactsQuery } from "#src/ports/index.js";
import { Harness } from "./support/harness.js";
import {
  commitsSince,
  diskWatcher,
  done,
  facts,
  fileOf,
  hashOf,
  holdOf,
  journal,
  webChange,
} from "./support/lane.js";
import { createOp, editOp, opId, VAULT } from "./support/requests.js";

const text = (value: string) => utf8Encode(value);
const A = "a.md" as VaultPath;
const B = "b.md" as VaultPath;
const M = "m.md" as VaultPath;
const HOLD = "SEhISEhISEhISEhISEhISA" as HoldId;
const UNKNOWN = "VVVVVVVVVVVVVVVVVVVVVQ" as RevisionId;

function only(results: readonly OperationResult[]): OperationResult {
  assert.equal(results.length, 1);
  return results[0] as OperationResult;
}

/** One file, `a.md`, holding "one", created by device A. */
function setup() {
  const h = new Harness().start();
  const a = h.device();
  const created = only(a.push([createOp(opId(1), "a.md", h.hold(text("one")), 3)]).results);
  return {
    h,
    a,
    file: created.file as FileId,
    first: created.revision?.revision as RevisionId,
  };
}

function head(h: Harness) {
  return facts(h).head;
}

/** The one commit since `mark`, which must carry an operation record. */
function recorded(h: Harness, mark: number): { commit: CommitTransaction; op: OperationRecord } {
  const commits = commitsSince(h, mark);
  assert.equal(commits.length, 1, "one commit");
  const commit = commits[0] as CommitTransaction;
  assert.ok(commit.operation !== undefined, "the commit carries the operation record");
  const stored = facts(h, { operationId: commit.operation.operationId }).operation;
  assert.deepEqual(stored, commit.operation, "and the store holds it");
  return { commit, op: commit.operation };
}

/** A record-only outcome: one commit with the record and no entry, decided at the head. */
function recordOnly(
  h: Harness,
  mark: number,
  answer: ActionResult,
  outcome: string,
): OperationRecord {
  const before = head(h);
  const result = done(answer);
  assert.equal(result.outcome, outcome);
  const { commit, op } = recorded(h, mark);
  assert.equal(commit.entry, undefined, "no entry");
  assert.equal(op.outcome, outcome);
  assert.deepEqual(op.result, result.result, "the record holds the answer's result");
  assert.equal(op.decidedAtHead, before);
  assert.equal(head(h), before, "the head does not move");
  return op;
}

test("FR-022, FR-038: a web create commits its record with the entry: kind, path target, no base, content hash", () => {
  const { h } = setup();
  const mark = h.effects.length;
  const answer = done(webChange(h, { action: "create", path: B, base: null, content: text("b") }));
  assert.equal(answer.outcome, "committed");
  const { commit, op } = recorded(h, mark);
  assert.equal(commit.entry?.kind, "create");
  assert.equal(commit.entry?.operationId, op.operationId, "the entry and record share the ID");
  assert.equal(op.vaultId, VAULT);
  assert.equal(op.kind, "create");
  assert.deepEqual(op.target, { kind: "path", path: B });
  assert.equal(op.base, null);
  assert.equal(op.contentHash, hashOf(text("b")));
  assert.equal(op.outcome, "committed");
  assert.deepEqual(op.result, answer.result);
  assert.equal(op.decidedAtHead, commit.entry?.seq, "decided at the entry's sequence");
});

test("FR-022, FR-038: a web edit records its file, the base it named and its content hash", () => {
  const { h, file, first } = setup();
  const mark = h.effects.length;
  const answer = done(webChange(h, { action: "edit", path: A, base: first, content: text("web") }));
  assert.equal(answer.outcome, "committed");
  const { commit, op } = recorded(h, mark);
  assert.equal(commit.entry?.kind, "edit");
  assert.equal(op.kind, "edit");
  assert.deepEqual(op.target, { kind: "file", file });
  assert.equal(op.base, first);
  assert.equal(op.contentHash, hashOf(text("web")));
  assert.equal(op.outcome, "committed");
  assert.deepEqual(op.result, answer.result);
  assert.equal(op.decidedAtHead, commit.entry?.seq);
  assert.equal(commit.revisions?.[0]?.operationId, op.operationId);
});

test("FR-022, FR-038: a web move records the file, its base and target path as one member, with no content", () => {
  const { h, file, first } = setup();
  const mark = h.effects.length;
  const answer = done(webChange(h, { action: "move", path: A, base: first, toPath: M }));
  assert.equal(answer.outcome, "committed");
  const { commit, op } = recorded(h, mark);
  assert.equal(commit.entry?.kind, "move");
  assert.equal(op.kind, "move");
  assert.deepEqual(op.target, { kind: "members", members: [{ file, base: first, toPath: M }] });
  assert.equal(op.base, first);
  assert.equal(op.contentHash, null);
  assert.equal(op.outcome, "committed");
  assert.equal(op.decidedAtHead, commit.entry?.seq);
});

test("FR-022, FR-038: an API delete records the file and the base it named, in the delete's commit", () => {
  const { h, file, first } = setup();
  const mark = h.effects.length;
  const answer = done(webChange(h, { action: "delete", path: A, base: first, origin: "api" }));
  assert.equal(answer.outcome, "committed");
  const { commit, op } = recorded(h, mark);
  assert.equal(commit.entry?.kind, "delete");
  assert.equal(commit.revisions?.[0]?.state, "deleted");
  assert.equal(commit.revisions?.[0]?.origin, "api");
  assert.equal(op.kind, "delete");
  assert.deepEqual(op.target, { kind: "file", file });
  assert.equal(op.base, first, "the named base, never filled in from current facts");
  assert.equal(op.contentHash, null);
  assert.equal(op.outcome, "committed");
  assert.equal(op.decidedAtHead, commit.entry?.seq);
});

test("FR-022: a web create of content already at the path records already-present alone", () => {
  const { h } = setup();
  const mark = h.effects.length;
  const answer = webChange(h, { action: "create", path: A, base: null, content: text("one") });
  const op = recordOnly(h, mark, answer, "already-present");
  assert.equal(op.kind, "create");
  assert.deepEqual(op.target, { kind: "path", path: A });
});

test("FR-022: a web create at a path the path interface rejects records path-rejected alone", () => {
  const { h } = setup();
  const mark = h.effects.length;
  const answer = webChange(h, {
    action: "create",
    path: "../out.md" as VaultPath,
    base: null,
    content: text("x"),
  });
  recordOnly(h, mark, answer, "path-rejected");
});

test("FR-022: a web move onto a live file records path-collision alone, and neither file changes", () => {
  const { h, file, first } = setup();
  done(webChange(h, { action: "create", path: B, base: null, content: text("bee") }));
  const mark = h.effects.length;
  const answer = webChange(h, { action: "move", path: A, base: first, toPath: B });
  const op = recordOnly(h, mark, answer, "path-collision");
  assert.deepEqual(op.target, { kind: "members", members: [{ file, base: first, toPath: B }] });
  assert.equal(fileOf(h, file)?.path, A);
});

test("FR-022: a web move on a base whose path has since changed records move-stale alone", () => {
  const { h, first } = setup();
  done(webChange(h, { action: "move", path: A, base: first, toPath: M }));
  const mark = h.effects.length;
  const answer = webChange(h, { action: "move", path: A, base: first, toPath: B });
  recordOnly(h, mark, answer, "move-stale");
});

test("FR-022: a web edit naming a base the vault does not know records base-unknown, targeting the named path", () => {
  const { h } = setup();
  const mark = h.effects.length;
  const answer = webChange(h, { action: "edit", path: A, base: UNKNOWN, content: text("x") });
  const op = recordOnly(h, mark, answer, "base-unknown");
  assert.equal(op.kind, "edit");
  assert.deepEqual(op.target, { kind: "path", path: A }, "no file is known from the base");
  assert.equal(op.base, UNKNOWN);
});

test("FR-022, FR-036: a stale web delete records delete-stale in the same commit as its conflict note", () => {
  const { h, a, file, first } = setup();
  only(a.push([editOp(opId(2), file, first, h.hold(text("device")), 6)]).results);
  const mark = h.effects.length;
  const answer = done(webChange(h, { action: "delete", path: A, base: first }));
  assert.equal(answer.outcome, "delete-stale");
  const { commit, op } = recorded(h, mark);
  assert.equal(commit.entry?.kind, "conflict-note");
  assert.equal(op.kind, "delete");
  assert.equal(op.base, first, "the stale base it named");
  assert.equal(op.outcome, "delete-stale");
  assert.deepEqual(op.result, answer.result);
  assert.equal(op.decidedAtHead, commit.entry?.seq);
  assert.equal(fileOf(h, file)?.state, "live");
});

test("FR-022, FR-037: a held web delete records delete-held in the same commit as the hold", () => {
  const { h, file, first } = setup();
  const consult = h.guard.consult.bind(h.guard);
  h.guard.consult = (request) => {
    h.guard.scriptOperation(request.operationId, { kind: "hold", holdId: HOLD });
    return consult(request);
  };
  const before = journal(h).length;
  const mark = h.effects.length;
  const answer = webChange(h, { action: "delete", path: A, base: first });
  const op = recordOnly(h, mark, answer, "delete-held");
  const { commit } = recorded(h, mark);
  assert.deepEqual(
    commit.holds?.map((hold) => [hold.holdId, hold.operationId]),
    [[HOLD, op.operationId]],
  );
  assert.equal(op.base, first);
  assert.deepEqual(op.target, { kind: "file", file });
  assert.equal(holdOf(h, HOLD)?.state, "pending");
  assert.equal(journal(h).length, before);
});

test("FR-022, FR-038: a stale web edit records its conflict-copy outcome in the copy's commit", () => {
  const { h, a, file, first } = setup();
  only(a.push([editOp(opId(2), file, first, h.hold(text("device")), 6)]).results);
  const mark = h.effects.length;
  const answer = done(webChange(h, { action: "edit", path: A, base: first, content: text("web") }));
  assert.equal(answer.outcome, "conflict-copy");
  const { commit, op } = recorded(h, mark);
  assert.equal(commit.entry?.kind, "conflict-copy");
  assert.equal(op.kind, "edit");
  assert.deepEqual(op.target, { kind: "file", file });
  assert.equal(op.base, first);
  assert.equal(op.contentHash, hashOf(text("web")));
  assert.equal(op.outcome, "conflict-copy");
  assert.deepEqual(op.result, answer.result);
  assert.equal(op.decidedAtHead, commit.entry?.seq);
});

/** Plants a record under the operation ID the change's first read names, as a reused ID would. */
function plantRecord(
  h: Harness,
  record: (query: OpFactsQuery) => Omit<OperationRecord, "vaultId">,
) {
  const read = h.store.readOpFacts.bind(h.store);
  let planted = false;
  h.store.readOpFacts = (query) => {
    if (!planted) {
      planted = true;
      h.store.commit({
        vault: VAULT,
        expect: { head: read(query).head, files: [] },
        operation: { vaultId: VAULT, ...record(query) },
      });
    }
    return read(query);
  };
}

test("FR-022: a server-generated operation ID that already has its record returns the original outcome and commits nothing", () => {
  const { h, file, first } = setup();
  const original = { file, currentPath: A, contentHash: hashOf(text("web")) };
  plantRecord(h, (query) => ({
    operationId: query.operationId,
    kind: "edit",
    target: { kind: "file", file },
    base: first,
    contentHash: hashOf(text("web")),
    outcome: "committed",
    result: original,
    decidedAtHead: head(h),
  }));
  const before = journal(h).length;
  const mark = h.effects.length;
  const answer = done(webChange(h, { action: "edit", path: A, base: first, content: text("web") }));
  assert.equal(answer.outcome, "committed");
  assert.deepEqual(answer.result, original);
  assert.deepEqual(commitsSince(h, mark), [], "no second commit");
  assert.equal(journal(h).length, before, "no revision");
});

test("FR-023: a server-generated operation ID whose record has other frozen fields is refused operation-id-reused", () => {
  const { h, file, first } = setup();
  let reused: OperationRecord | null = null;
  plantRecord(h, (query) => {
    reused = {
      vaultId: VAULT,
      operationId: query.operationId,
      kind: "edit",
      target: { kind: "file", file },
      base: first,
      contentHash: hashOf(text("other")),
      outcome: "committed",
      result: { file },
      decidedAtHead: head(h),
    };
    return reused;
  });
  const before = journal(h).length;
  const mark = h.effects.length;
  const answer = webChange(h, { action: "edit", path: A, base: first, content: text("web") });
  assert.deepEqual(answer, { kind: "refused", reason: "operation-id-reused" });
  assert.deepEqual(commitsSince(h, mark), [], "nothing commits");
  assert.equal(journal(h).length, before);
  const kept = reused as OperationRecord | null;
  assert.ok(kept !== null);
  assert.deepEqual(facts(h, { operationId: kept.operationId }).operation, kept, "record unchanged");
});

test("owner decision 2026-11-22: a disk-watcher change commits no operation record", () => {
  const { h } = setup();
  h.store.userWrite(VAULT, A, text("disk"));
  const mark = h.effects.length;
  diskWatcher(h, "a.md");
  const commits = commitsSince(h, mark);
  assert.ok(commits.some((commit) => commit.entry?.kind === "server-disk"));
  assert.ok(commits.every((commit) => commit.operation === undefined));
});

test("FR-038: a web change refused before the tables, naming no base, records nothing", () => {
  const { h } = setup();
  const mark = h.effects.length;
  const answer = webChange(h, { action: "delete", path: A, base: null });
  assert.deepEqual(answer, { kind: "refused", reason: "base-required" });
  assert.deepEqual(commitsSince(h, mark), []);
});
