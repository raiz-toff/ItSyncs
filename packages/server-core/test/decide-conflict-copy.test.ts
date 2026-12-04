import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContentHash } from "@obsidockd/protocol";
import { type ConflictCopyFacts, decideConflictCopy } from "#src/decide/conflict-copy.js";
import type { LiveContent } from "#src/decide/create.js";
import type { File } from "#src/ports/index.js";
import { hash, Line } from "./support/lines.js";

function facts(line: Line, overrides: Partial<ConflictCopyFacts> = {}): ConflictCopyFacts {
  return {
    file: line.file,
    base: line.first,
    latest: line.latest,
    content: hash(9),
    copies: [],
    ...overrides,
  };
}

/** A conflict copy made from `of`, holding `content`. */
function copyOf(of: Line, at: string, content: ContentHash): LiveContent {
  const copy = new Line(at, content);
  const file: File = {
    ...copy.file,
    conflictCopyOf: { fileId: of.file.fileId, canonicalKey: of.file.canonicalKey },
  };
  return { file, contentHash: content };
}

test("FR-030 row 1: an unknown file is base-unknown, before any other row", () => {
  const line = new Line("a.md", hash(9));
  assert.deepEqual(decideConflictCopy(facts(line, { file: null })), {
    row: 1,
    outcome: "base-unknown",
  });
  assert.equal(decideConflictCopy(facts(line, { latest: null })).row, 1);
});

test("FR-030 row 1: a base outside F's lineage, or one the vault lacks, is base-unknown", () => {
  const line = new Line("a.md", hash(9));
  const other = new Line("b.md");
  assert.equal(decideConflictCopy(facts(line, { base: other.first })).row, 1);
  assert.equal(decideConflictCopy(facts(line, { base: null })).row, 1);
});

test("FR-030 row 2: content already current is already-present naming F's current revision, before row 3", () => {
  const line = new Line("a.md").edit(hash(9));
  const copy = copyOf(line, "a-copy.md", hash(9));
  assert.deepEqual(decideConflictCopy(facts(line, { copies: [copy] })), {
    row: 2,
    outcome: "already-present",
    current: line.latest,
  });
});

test("FR-030 row 2 does not match a deleted file, whose delete keeps the content's hash", () => {
  const line = new Line("a.md", hash(9)).delete();
  assert.deepEqual(decideConflictCopy(facts(line)), {
    row: 4,
    outcome: "conflict-copy",
    original: line.latest,
  });
});

test("FR-030 row 3: a live copy of F holding H is already-present naming that copy", () => {
  const line = new Line("a.md").edit(hash(3));
  const other = copyOf(line, "a-1.md", hash(4));
  const same = copyOf(line, "a-2.md", hash(9));
  assert.deepEqual(decideConflictCopy(facts(line, { copies: [other, same] })), {
    row: 3,
    outcome: "already-present",
    copy: same.file,
  });
});

test("FR-030 row 3 ignores a deleted copy, a copy of another file, and F itself", () => {
  const line = new Line("a.md");
  const deleted = copyOf(line, "a-1.md", hash(9));
  const foreign = copyOf(new Line("b.md"), "b-1.md", hash(9));
  const self: LiveContent = {
    file: {
      ...line.file,
      conflictCopyOf: { fileId: line.file.fileId, canonicalKey: line.file.canonicalKey },
    },
    contentHash: hash(9),
  };
  const decision = decideConflictCopy(
    facts(line, {
      latest: { ...line.latest, contentHash: hash(1) },
      copies: [{ ...deleted, file: { ...deleted.file, state: "deleted" } }, foreign, self],
    }),
  );
  assert.equal(decision.row, 4);
});

test("FR-030 row 4: otherwise a conflict copy, made from F's current revision", () => {
  const line = new Line("a.md").edit(hash(3)).move("b.md");
  assert.deepEqual(decideConflictCopy(facts(line)), {
    row: 4,
    outcome: "conflict-copy",
    original: line.latest,
  });
});
