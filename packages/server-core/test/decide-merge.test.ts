import assert from "node:assert/strict";
import { test } from "node:test";
import { decideMerge, type MergeFacts, OPAQUE_FILE_TYPE } from "#src/decide/merge.js";
import { hash, Line } from "./support/lines.js";

function facts(line: Line, overrides: Partial<MergeFacts> = {}): MergeFacts {
  return {
    file: line.file,
    base: line.first,
    latest: line.latest,
    latestContent: line.latestContent,
    mergeability: "mergeable",
    validation: { kind: "accepted" },
    ...overrides,
  };
}

const REJECTED = { kind: "rejected", reason: "broken-front-matter" } as const;

test("Table M row 1: an unknown file is base-unknown, before any other row", () => {
  const line = new Line("a.md").edit(hash(3));
  const everyLaterRowMatches = { mergeability: "opaque", validation: REJECTED } as const;
  assert.deepEqual(decideMerge(facts(line, { file: null, ...everyLaterRowMatches })), {
    row: 1,
    outcome: "base-unknown",
  });
  assert.equal(decideMerge(facts(line, { latest: null })).row, 1);
});

test("Table M row 1: a base outside F's lineage, or one the vault lacks, is base-unknown", () => {
  const line = new Line("a.md");
  const other = new Line("b.md");
  assert.equal(decideMerge(facts(line, { base: other.first })).row, 1);
  assert.equal(decideMerge(facts(line, { base: null })).row, 1);
});

test("Table M row 2: a content change after B is stale naming F's current revision, before row 3", () => {
  const line = new Line("a.md").edit(hash(3)).move("b.md");
  assert.deepEqual(decideMerge(facts(line, { mergeability: "opaque", validation: REJECTED })), {
    row: 2,
    outcome: "stale",
    current: line.latest,
  });
});

test("Table M row 2: a delete after B is a content change, so the stale names the delete", () => {
  const line = new Line("a.md").delete();
  assert.deepEqual(decideMerge(facts(line)), { row: 2, outcome: "stale", current: line.latest });
});

test("Table M row 2: a base that is F's delete revision is stale naming the delete, before row 3", () => {
  const line = new Line("a.md").edit(hash(3)).delete();
  const everyLaterRowMatches = { mergeability: "opaque", validation: REJECTED } as const;
  assert.deepEqual(decideMerge(facts(line, { base: line.latest, ...everyLaterRowMatches })), {
    row: 2,
    outcome: "stale",
    current: line.latest,
  });
  assert.deepEqual(decideMerge(facts(line, { base: line.latest })), {
    row: 2,
    outcome: "stale",
    current: line.latest,
  });
});

test("Table M row 2: a base that is F's latest live revision is not stale", () => {
  const line = new Line("a.md").edit(hash(3));
  assert.equal(decideMerge(facts(line, { base: line.latest })).row, 5);
});

test("Table M row 2 does not match a path change after B", () => {
  const line = new Line("a.md").move("b.md");
  assert.equal(decideMerge(facts(line)).row, 5);
});

test("Table M row 3: the policy is asked first, and an opaque type is merge-rejected before row 4", () => {
  const line = new Line("a.md");
  assert.deepEqual(decideMerge(facts(line, { mergeability: null, validation: null })), {
    row: 3,
    outcome: "consult-mergeability",
  });
  assert.deepEqual(decideMerge(facts(line, { mergeability: "opaque", validation: null })), {
    row: 3,
    outcome: "merge-rejected",
    reason: OPAQUE_FILE_TYPE,
  });
});

test("Table M row 4: validation is asked for only once the type is mergeable, and a rejection is merge-rejected", () => {
  const line = new Line("a.md");
  assert.deepEqual(decideMerge(facts(line, { validation: null })), {
    row: 4,
    outcome: "validate",
  });
  assert.deepEqual(decideMerge(facts(line, { validation: REJECTED })), {
    row: 4,
    outcome: "merge-rejected",
    reason: "broken-front-matter",
  });
});

test("Table M row 5: otherwise merged, onto F's current revision", () => {
  const line = new Line("a.md").edit(hash(4));
  assert.deepEqual(decideMerge(facts(line, { base: line.latest })), {
    row: 5,
    outcome: "merged",
    current: line.latest,
  });
});
