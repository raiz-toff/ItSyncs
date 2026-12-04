import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type FileId,
  type Operation,
  type OperationId,
  type OperationResult,
  type RevisionId,
  sha256ContentHash,
  toSeq,
  utf8Encode,
  type VaultPath,
} from "@obsidockd/protocol";
import type { RevisionSuffixCopyPath } from "@obsidockd/protocol/testing";
import type { File } from "#src/ports/index.js";
import { type Device, Harness, type HarnessOptions } from "./support/harness.js";
import { createOp, E1, editOp, opId, VAULT } from "./support/requests.js";

const text = (value: string) => utf8Encode(value);

function copyOp(id: OperationId, file: FileId, base: RevisionId, content: string): Operation {
  return {
    operationId: id,
    envelope: null,
    kind: "conflict-copy",
    file,
    base: { revision: base, epoch: E1 },
    content: { hash: sha256ContentHash(text(content)), size: content.length },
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

function fileRecord(h: Harness, file: FileId): File | null {
  return h.store.readOpFacts({
    vault: VAULT,
    operationId: opId(250),
    file,
    revisions: [],
    paths: [],
    canonicalKeys: [],
    hashes: [],
  }).file;
}

/** Candidates `copies/0.md` to `copies/15.md`, so a test can occupy any of them. */
const NUMBERED = {
  candidate: (_original: VaultPath, _revision: RevisionId, attempt: number) =>
    `copies/${attempt}.md` as VaultPath,
} as unknown as RevisionSuffixCopyPath;

interface Race {
  readonly h: Harness;
  readonly a: Device;
  readonly b: Device;
  readonly file: FileId;
  readonly first: RevisionId;
  /** B's edit, which made A's edit stale. */
  readonly current: RevisionId;
}

/** A creates `notes/a.md` with "one", and B's edit to "bee" is current. */
function race(options: HarnessOptions = {}): Race {
  const h = new Harness(options).start();
  const a = h.device();
  const b = h.device("device-b");
  const created = only(a.push([createOp(opId(1), "notes/a.md", h.hold(text("one")), 3)]).results);
  const file = created.file as FileId;
  const first = created.revision?.revision as RevisionId;
  const edited = only(b.push([editOp(opId(2), file, first, h.hold(text("bee")), 3)]).results);
  assert.equal(edited.outcome, "committed");
  return { h, a, b, file, first, current: edited.revision?.revision as RevisionId };
}

test("FR-030: a conflict copy is a new file at a copy path, and the original keeps its current revision", () => {
  const { h, a, file, first, current } = race();
  h.hold(text("ay"));
  const result = only(a.push([copyOp(opId(10), file, first, "ay")]).results);
  assert.equal(result.outcome, "conflict-copy");
  assert.equal(result.file, file, "file names the original");
  assert.equal(result.contentHash, sha256ContentHash(text("ay")));
  assert.ok(result.position !== undefined);
  const copy = result.copy;
  assert.ok(copy !== undefined);
  assert.notEqual(copy.file, file, "the copy has its own file ID");
  assert.match(copy.path, /^notes\/a-.+\.md$/);
  assert.equal(result.revision, undefined, "the copy's revision is named in copy");

  const record = fileRecord(h, copy.file);
  assert.deepEqual(record?.conflictCopyOf, { fileId: file, canonicalKey: "notes/a.md" });
  assert.equal(record?.latestRevision, copy.revision.revision);
  assert.equal(fileRecord(h, file)?.latestRevision, current, "the original is unchanged");

  const entry = journal(h).at(-1);
  assert.equal(entry?.kind, "conflict-copy");
  assert.deepEqual(
    entry?.revisions.map((r) => [r.file, r.path, r.contentHash]),
    [[copy.file, copy.path, sha256ContentHash(text("ay"))]],
  );
  assert.deepEqual(h.store.userRead(VAULT, "notes/a.md" as VaultPath), text("bee"));
  assert.deepEqual(h.store.userRead(VAULT, copy.path), text("ay"));
  assert.deepEqual(only(a.push([copyOp(opId(10), file, first, "ay")]).results), result, "FR-022");
});

test("FR-030 row 1: an unknown file is base-unknown, and no copy path is read", () => {
  const { h, a, first } = race();
  h.hold(text("ay"));
  const mark = h.effects.length;
  const unknown = "AAAAAAAAAAAAAAAAAAAAAA" as FileId;
  assert.deepEqual(only(a.push([copyOp(opId(11), unknown, first, "ay")]).results), {
    operationId: opId(11),
    outcome: "base-unknown",
  });
  const reads = h.effects.slice(mark).filter((e) => e.kind === "read-op-facts");
  assert.ok(reads.every((e) => e.kind === "read-op-facts" && e.query.paths.length < 16));
});

test("FR-030 row 2 (SP-072): content already current is already-present naming the current revision", () => {
  const { h, a, file, first, current } = race();
  const before = h.store.mutationCounters();
  const result = only(a.push([copyOp(opId(12), file, first, "bee")]).results);
  assert.deepEqual(result, {
    operationId: opId(12),
    outcome: "already-present",
    revision: { revision: current, epoch: E1 },
    file,
    contentHash: sha256ContentHash(text("bee")),
    currentPath: "notes/a.md",
  });
  assert.equal(h.store.mutationCounters().revisions, before.revisions, "no copy is created");
});

test("FR-030 row 3 (SP-071): a live copy already holding the content is already-present naming it", () => {
  const { h, a, b, file, first } = race();
  h.hold(text("ay"));
  const made = only(a.push([copyOp(opId(13), file, first, "ay")]).results);
  const copy = made.copy;
  assert.ok(copy !== undefined);
  const before = h.store.mutationCounters();
  const again = only(b.push([copyOp(opId(14), file, first, "ay")]).results);
  assert.deepEqual(again, {
    operationId: opId(14),
    outcome: "already-present",
    copy,
    contentHash: sha256ContentHash(text("ay")),
    currentPath: copy.path,
  });
  assert.equal(h.store.mutationCounters().revisions, before.revisions, "no further copy");

  // Once the copy holds other content it no longer matches, and a new copy is made.
  b.push([editOp(opId(15), copy.file, copy.revision.revision, h.hold(text("ay2")), 3)]);
  const third = only(a.push([copyOp(opId(16), file, first, "ay")]).results);
  assert.equal(third.outcome, "conflict-copy");
  assert.notEqual(third.copy?.file, copy.file);
});

test("FR-030: a copy of a deleted file keeps the content as a copy made from its last path", () => {
  const { h, a, b, file, first, current } = race();
  const gone = only(b.push([deleteOp(opId(17), file, current)]).results);
  assert.equal(gone.outcome, "committed");
  // The delete keeps the deleted content's hash, which equals the pushed content.
  const result = only(a.push([copyOp(opId(18), file, first, "bee")]).results);
  assert.equal(result.outcome, "conflict-copy");
  assert.match(result.copy?.path ?? "", /^notes\/a-.+\.md$/);
  assert.equal(fileRecord(h, file)?.state, "deleted", "the original stays deleted");
  assert.equal(fileRecord(h, file)?.latestRevision, gone.revision?.revision);
});

test("FR-133: one read covers all 16 candidates, and the first free one is used", () => {
  const { h, a, b, file, first } = race({ copyPaths: NUMBERED });
  for (const n of [0, 1, 2]) {
    const taken = only(
      b.push([createOp(opId(20 + n), `copies/${n}.md`, h.hold(text(`taken ${n}`)), 7)]).results,
    );
    assert.equal(taken.outcome, "committed");
  }
  // A live file at the ancestor of a candidate also takes it.
  b.push([createOp(opId(23), "copies/3.md/inside.md", h.hold(text("nested")), 6)]);
  h.hold(text("ay"));
  const mark = h.effects.length;
  const result = only(a.push([copyOp(opId(24), file, first, "ay")]).results);
  assert.equal(result.outcome, "conflict-copy");
  assert.equal(result.copy?.path, "copies/4.md");
  const reads = h.effects.slice(mark).filter((e) => e.kind === "read-op-facts");
  const copyReads = reads.filter((e) => e.kind === "read-op-facts" && e.query.paths.length === 16);
  assert.equal(copyReads.length, 1, "a single read names the 16 candidates");
});

test("FR-133: no free candidate is retry-later, alerts the owner, and commits and records nothing", () => {
  const blocked = {
    candidate: (original: VaultPath, _r: RevisionId, n: number) =>
      `${original}/copy-${n}` as VaultPath,
  } as unknown as RevisionSuffixCopyPath;
  const { h, a, file, first } = race({ copyPaths: blocked });
  h.hold(text("ay"));
  const before = h.store.mutationCounters();
  const op = copyOp(opId(25), file, first, "ay");
  assert.deepEqual(only(a.push([op]).results), {
    operationId: opId(25),
    outcome: "retry-later",
    reason: "copy-path-exhausted",
  });
  assert.deepEqual(h.alerts(), [
    { kind: "conflict-copy-paths-exhausted", vault: VAULT, file, path: "notes/a.md" },
  ]);
  const after = h.store.mutationCounters();
  assert.equal(after.operations, before.operations, "no operation record");
  assert.equal(after.revisions, before.revisions);
  assert.equal(only(a.push([op]).results).outcome, "retry-later", "the retry is decided again");
});

test("FR-025: a copy of content the server lacks is content-missing and records nothing", () => {
  const { h, a, file, first } = race();
  const before = h.store.mutationCounters();
  assert.deepEqual(only(a.push([copyOp(opId(26), file, first, "ay")]).results), {
    operationId: opId(26),
    outcome: "content-missing",
    missingContent: [sha256ContentHash(text("ay"))],
  });
  assert.equal(h.store.mutationCounters().operations, before.operations);
});

test("FR-124: a copy that landed before the commit is found when the operation is decided again", () => {
  const { h, a, b, file, first, current } = race();
  h.hold(text("ay"));
  let landed = false;
  h.beforeCommit = (t) => {
    if (t.operation !== undefined) return;
    h.beforeCommit = (u) => {
      // The copy's commit requires the original's current revision unchanged.
      assert.deepEqual(
        u.expect.files.find((f) => f.file === file),
        { file, latestRevision: current },
      );
      // An identical copy, from another operation, lands first, so this commit's preconditions fail.
      const { operation: _ours, ...copyOnly } = u;
      assert.equal(typeof h.store.commit(copyOnly), "object");
      landed = true;
    };
  };
  const result = only(a.push([copyOp(opId(27), file, first, "ay")]).results);
  assert.ok(landed);
  assert.equal(result.outcome, "already-present", "the second decision finds the copy");
  assert.ok(result.copy !== undefined);
  assert.equal(
    only(b.push([copyOp(opId(28), file, first, "ay")]).results).outcome,
    "already-present",
  );
});

test("Table E row 2: an edit of a deleted file revives it at a copy path when its last path is taken", () => {
  const h = new Harness().start();
  const a = h.device();
  const b = h.device("device-b");
  const created = only(a.push([createOp(opId(30), "a.md", h.hold(text("one")), 3)]).results);
  const file = created.file as FileId;
  const first = created.revision?.revision as RevisionId;
  assert.equal(only(b.push([deleteOp(opId(31), file, first)]).results).outcome, "committed");
  const other = only(b.push([createOp(opId(32), "A.md", h.hold(text("other")), 5)]).results);
  assert.equal(other.outcome, "committed");
  const revived = only(a.push([editOp(opId(33), file, first, h.hold(text("back")), 4)]).results);
  assert.equal(revived.outcome, "revived");
  assert.equal(revived.file, file, "the file keeps its identity");
  assert.match(revived.currentPath ?? "", /^a-.+\.md$/);
  const entry = journal(h).at(-1);
  assert.equal(entry?.kind, "revival");
  assert.deepEqual(entry?.revisions[0]?.changes, ["content", "path"]);
  assert.equal(fileRecord(h, file)?.state, "live");
  assert.deepEqual(h.store.userRead(VAULT, revived.currentPath as VaultPath), text("back"));
  assert.deepEqual(h.store.userRead(VAULT, "A.md" as VaultPath), text("other"), "untouched");
});
