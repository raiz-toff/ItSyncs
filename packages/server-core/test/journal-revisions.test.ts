import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type CanonicalKey,
  type ContentHash,
  type EpochId,
  isFileId,
  isHoldId,
  isOperationId,
  isRevisionId,
  type OperationId,
  toByteSize,
  toSeq,
  type VaultPath,
} from "@obsidockd/protocol";
import {
  buildEntry,
  buildRevision,
  byFileOrdinal,
  changesContent,
  changesPath,
  follows,
  inLineage,
  newFileId,
  newHoldId,
  newOperationId,
  newRevisionId,
  presentable,
  type RevisionInput,
} from "#src/journal/revisions.js";
import type { Revision } from "#src/ports/index.js";

const EPOCH = "11111111-1111-4111-8111-111111111111" as EpochId;
const H1 = `sha256:${"11".repeat(32)}` as ContentHash;
const H2 = `sha256:${"22".repeat(32)}` as ContentHash;

/** A counter source, so every identifier is distinct and the test is deterministic. */
function counter(): (bytes: number) => Uint8Array {
  let next = 1;
  return (bytes) => {
    const out = new Uint8Array(bytes);
    out[bytes - 1] = next & 255;
    out[bytes - 2] = next >> 8;
    next++;
    return out;
  };
}

const random = counter();
const OP = newOperationId(random);

function input(overrides: Partial<RevisionInput>): RevisionInput {
  return {
    vault: "vault-1",
    before: null,
    latest: null,
    revisionId: newRevisionId(random),
    fileId: overrides.fileId ?? newFileId(random),
    path: "a.md" as VaultPath,
    canonicalKey: "a.md" as CanonicalKey,
    contentHash: H1,
    size: toByteSize(1),
    state: "live",
    changes: ["content", "path"],
    origin: "device",
    operationId: OP,
    seq: toSeq(1n),
    base: null,
    ...overrides,
  };
}

test("FR-001, FR-004: file, revision, hold and operation IDs are 16 random bytes each", () => {
  const ids = [newFileId(random), newRevisionId(random), newHoldId(random), newOperationId(random)];
  assert.ok(isFileId(ids[0]) && isRevisionId(ids[1]) && isHoldId(ids[2]) && isOperationId(ids[3]));
  assert.equal(new Set(ids).size, 4);
  const zero = () => new Uint8Array(16);
  assert.equal(
    newRevisionId(zero),
    newRevisionId(zero),
    "the ID is the random bytes, nothing else",
  );
});

test("FR-003: a first revision has no parents and starts the file's line at ordinal 1", () => {
  const built = buildRevision(input({}));
  assert.deepEqual(built.revision.parents, []);
  assert.equal(built.revision.fileOrdinal, 1);
  assert.equal(built.revision.role, "current");
  assert.equal(built.revision.envelope, null);
  assert.equal(built.file.latestRevision, built.revision.revisionId);
  assert.equal(built.file.latestContentRevision, built.revision.revisionId);
  assert.equal(built.file.latestPathRevision, built.revision.revisionId);
  assert.equal(built.file.lastAppliedRevision, null);
  assert.equal(built.file.conflictCopyOf, null);
});

test("FR-003: parents hold the latest revision at commit and the named base, once each", () => {
  const first = buildRevision(input({}));
  const second = buildRevision(
    input({
      fileId: first.file.fileId,
      before: first.file,
      latest: first.revision,
      changes: ["path"],
      path: "b.md" as VaultPath,
      seq: toSeq(2n),
      base: first.revision.revisionId,
    }),
  );
  assert.deepEqual(second.revision.parents, [first.revision.revisionId]);
  const third = buildRevision(
    input({
      fileId: first.file.fileId,
      before: second.file,
      latest: second.revision,
      contentHash: H2,
      changes: ["content"],
      seq: toSeq(3n),
      base: first.revision.revisionId,
    }),
  );
  assert.deepEqual(third.revision.parents, [second.revision.revisionId, first.revision.revisionId]);
  assert.equal(third.revision.fileOrdinal, 3);
});

test("FR-006: content and path revisions keep latestContentRevision and latestPathRevision", () => {
  const first = buildRevision(input({}));
  const moved = buildRevision(
    input({
      fileId: first.file.fileId,
      before: first.file,
      latest: first.revision,
      changes: ["path"],
      path: "b.md" as VaultPath,
      seq: toSeq(2n),
      base: null,
    }),
  );
  assert.equal(moved.file.latestRevision, moved.revision.revisionId);
  assert.equal(moved.file.latestPathRevision, moved.revision.revisionId);
  assert.equal(
    moved.file.latestContentRevision,
    first.revision.revisionId,
    "a move is not content",
  );
  const edited = buildRevision(
    input({
      fileId: first.file.fileId,
      before: moved.file,
      latest: moved.revision,
      changes: ["content"],
      path: "b.md" as VaultPath,
      contentHash: H2,
      seq: toSeq(3n),
      base: null,
    }),
  );
  assert.equal(edited.file.latestContentRevision, edited.revision.revisionId);
  assert.equal(edited.file.latestPathRevision, moved.revision.revisionId, "an edit is not a move");
  assert.ok(changesContent(edited.revision) && !changesPath(edited.revision));
  assert.ok(changesPath(moved.revision) && !changesContent(moved.revision));
  const deleted = buildRevision(
    input({
      fileId: first.file.fileId,
      before: edited.file,
      latest: edited.revision,
      changes: ["content"],
      state: "deleted",
      path: "b.md" as VaultPath,
      contentHash: H2,
      seq: toSeq(4n),
      base: edited.revision.revisionId,
    }),
  );
  assert.equal(deleted.file.state, "deleted");
  assert.equal(deleted.revision.contentHash, H2, "a delete keeps the deleted content's hash");
  assert.equal(deleted.file.latestContentRevision, deleted.revision.revisionId);
});

test("data-model 2.5: ancestry follows fileOrdinal, never sequence", () => {
  const first = buildRevision(input({ seq: toSeq(900n) }));
  const later = buildRevision(
    input({
      fileId: first.file.fileId,
      before: first.file,
      latest: first.revision,
      changes: ["content"],
      seq: toSeq(5n),
    }),
  );
  assert.equal(follows(later.revision, first.revision), true, "the lower sequence still follows");
  assert.equal(follows(first.revision, later.revision), false);
  const otherFile = buildRevision(input({ seq: toSeq(1n) }));
  assert.equal(follows(later.revision, otherFile.revision), false, "another file never follows");
  const sorted = [later.revision, first.revision].sort(byFileOrdinal);
  assert.deepEqual(
    sorted.map((r) => r.fileOrdinal),
    [1, 2],
  );
});

test("Tables E, V, D row 1: a base is in a file's lineage only when it is that file's revision", () => {
  const first = buildRevision(input({}));
  const other = buildRevision(input({}));
  assert.equal(inLineage(first.file, first.revision), true);
  assert.equal(inLineage(first.file, other.revision), false);
  assert.equal(inLineage(null, first.revision), false);
  assert.equal(inLineage(first.file, null), false);
});

test("FR-030: a conflict copy records the file it was made from", () => {
  const original = buildRevision(input({}));
  const copy = buildRevision(
    input({
      conflictCopyOf: { fileId: original.file.fileId, canonicalKey: "a.md" as CanonicalKey },
    }),
  );
  assert.deepEqual(copy.file.conflictCopyOf, {
    fileId: original.file.fileId,
    canonicalKey: "a.md",
  });
});

test("a revision whose inputs disagree is refused", () => {
  const first = buildRevision(input({}));
  const other = buildRevision(input({}));
  assert.throws(
    () => buildRevision(input({ fileId: other.file.fileId, before: first.file })),
    RangeError,
  );
  assert.throws(
    () => buildRevision(input({ fileId: other.file.fileId, latest: first.revision })),
    RangeError,
  );
  assert.throws(() => buildRevision(input({ changes: [] })), RangeError);
});

test("rule 23: an entry names every revision it carries, and presents them in full", () => {
  const first = buildRevision(input({}));
  const entry = buildEntry({
    vault: "vault-1",
    seq: toSeq(1n),
    kind: "create",
    operationId: OP as OperationId,
    revisions: [first.revision],
  });
  assert.deepEqual(entry.revisions, [first.revision.revisionId]);
  assert.equal(entry.envelope, null);
  assert.equal(entry.holdId, null);
  assert.equal(entry.fileId, null);
  const shown = presentable(entry, [first.revision], EPOCH);
  assert.equal(shown.epoch, EPOCH);
  assert.equal(shown.revisions[0]?.contentHash, H1);
  assert.equal(shown.revisions[0]?.origin, "device");
  assert.throws(() => presentable(entry, [] as Revision[], EPOCH), RangeError);
});
