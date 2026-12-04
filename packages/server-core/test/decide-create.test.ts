import assert from "node:assert/strict";
import { test } from "node:test";
import { type CreateFacts, decideCreate, type LiveContent } from "#src/decide/create.js";
import { hash, Line, PATHS, path } from "./support/lines.js";

function live(line: Line): LiveContent {
  return { file: line.file, contentHash: line.latest.contentHash };
}

function facts(at: string, liveFiles: readonly LiveContent[] = []): CreateFacts {
  return { path: path(at), content: hash(7), liveFiles, paths: PATHS };
}

test("Table C row 1: a rejected path is path-rejected, before any live file is considered", () => {
  const same = new Line("bad.md", hash(7));
  const decision = decideCreate(facts("bad.md", [live(same)]));
  assert.deepEqual(decision, { row: 1, outcome: "path-rejected", reason: "scripted-rejection" });
  assert.equal(decideCreate(facts("../escape.md")).row, 1);
});

test("Table C row 1a: a path outside the synced set is path-rejected", () => {
  const same = new Line("excluded/a.md", hash(7));
  assert.deepEqual(decideCreate(facts("excluded/a.md", [live(same)])), {
    row: "1a",
    outcome: "path-rejected",
    reason: "outside-synced-set",
  });
});

test("Table C row 2: another spelling of the key collides, before rows 3 and 4", () => {
  const other = new Line("Notes/A.md", hash(7));
  assert.deepEqual(decideCreate(facts("notes/a.md", [live(other)])), {
    row: 2,
    outcome: "path-collision",
    collidingPaths: ["Notes/A.md"],
  });
});

test("Table C row 2: a path nested with a live file's path collides", () => {
  const parent = new Line("notes");
  const child = new Line("a.md/inner.md");
  assert.equal(decideCreate(facts("notes/a.md", [live(parent)])).row, 2);
  const decision = decideCreate(facts("a.md", [live(child)]));
  assert.deepEqual(decision, {
    row: 2,
    outcome: "path-collision",
    collidingPaths: ["a.md/inner.md"],
  });
  const exact = new Line("a.md", hash(7));
  assert.equal(
    decideCreate(facts("a.md", [live(exact), live(child)])).row,
    2,
    "row 2 before row 3",
  );
});

test("Table C row 3: a live file at P holding H is already-present, naming it", () => {
  const exact = new Line("a.md", hash(7));
  assert.deepEqual(decideCreate(facts("a.md", [live(exact)])), {
    row: 3,
    outcome: "already-present",
    existing: exact.file,
  });
});

test("Table C row 4: a live file at P holding other content gives a conflict copy", () => {
  const exact = new Line("a.md", hash(8));
  assert.deepEqual(decideCreate(facts("a.md", [live(exact)])), {
    row: 4,
    outcome: "conflict-copy",
    original: exact.file,
  });
});

test("Table C row 5: otherwise the create is committed, and a deleted file does not count", () => {
  assert.deepEqual(decideCreate(facts("a.md")), { row: 5, outcome: "committed" });
  const gone = new Line("a.md", hash(8)).delete();
  assert.deepEqual(decideCreate(facts("a.md", [live(gone)])), { row: 5, outcome: "committed" });
  const unrelated = new Line("b.md");
  assert.equal(decideCreate(facts("a.md", [live(unrelated)])).row, 5);
});
