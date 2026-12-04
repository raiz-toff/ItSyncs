import assert from "node:assert/strict";
import { test } from "node:test";
import { decideMove, type MoveFacts } from "#src/decide/move.js";
import { hash, Line, PATHS, path } from "./support/lines.js";

function facts(line: Line, target: string, overrides: Partial<MoveFacts> = {}): MoveFacts {
  return {
    file: line.file,
    base: line.first,
    latest: line.latest,
    latestPath: line.latestPath,
    target: path(target),
    liveFiles: [],
    paths: PATHS,
    ...overrides,
  };
}

test("Table V row 1: an unknown file or a foreign base is base-unknown, before row 2", () => {
  const line = new Line("a.md");
  const other = new Line("b.md");
  assert.deepEqual(decideMove(facts(line, "bad.md", { file: null })), {
    row: 1,
    outcome: "base-unknown",
  });
  assert.equal(decideMove(facts(line, "bad.md", { base: other.first })).row, 1);
  assert.equal(decideMove(facts(line, "bad.md", { base: null })).row, 1);
});

test("Table V row 2: a rejected target is path-rejected, even for a deleted file", () => {
  const line = new Line("a.md").delete();
  assert.deepEqual(decideMove(facts(line, "bad.md")), {
    row: 2,
    outcome: "path-rejected",
    reason: "scripted-rejection",
  });
});

test("Table V row 2a: a target outside the synced set is decided as a delete, before row 3", () => {
  const line = new Line("a.md").delete();
  assert.deepEqual(decideMove(facts(line, "excluded/a.md")), {
    row: "2a",
    outcome: "decide-as-delete",
  });
});

test("Table V row 3: a deleted file is move-stale, even at its own path", () => {
  const line = new Line("a.md").delete();
  assert.deepEqual(decideMove(facts(line, "a.md")), {
    row: 3,
    outcome: "move-stale",
    deleted: true,
  });
});

test("Table V row 4: a file already at T is already-present, even when the move is stale", () => {
  const line = new Line("a.md").move("b.md");
  assert.deepEqual(decideMove(facts(line, "b.md")), {
    row: 4,
    outcome: "already-present",
    current: line.latest,
  });
});

test("Table V row 5: a path change after B is move-stale, naming the current path", () => {
  const line = new Line("a.md").move("b.md");
  const blocker = new Line("c.md");
  assert.deepEqual(decideMove(facts(line, "c.md", { liveFiles: [blocker.file] })), {
    row: 5,
    outcome: "move-stale",
    deleted: false,
    currentPath: "b.md",
  });
});

test("Table V row 5: a content change after B never makes a move stale (FR-006)", () => {
  const line = new Line("a.md").edit(hash(4));
  assert.deepEqual(decideMove(facts(line, "c.md")), { row: 7, outcome: "committed" });
});

test("Table V row 6: another live file at T's key, or nested with T, collides", () => {
  const line = new Line("a.md");
  const sameKey = new Line("C.md");
  const parent = new Line("dir");
  assert.deepEqual(decideMove(facts(line, "c.md", { liveFiles: [sameKey.file] })), {
    row: 6,
    outcome: "path-collision",
    collidingPaths: ["C.md"],
  });
  assert.equal(decideMove(facts(line, "dir/a.md", { liveFiles: [parent.file] })).row, 6);
});

test("Table V row 7: otherwise committed; the file itself never blocks its own move", () => {
  const line = new Line("dir/a.md");
  assert.deepEqual(decideMove(facts(line, "dir/b.md", { liveFiles: [line.file] })), {
    row: 7,
    outcome: "committed",
  });
  const gone = new Line("c.md").delete();
  assert.equal(decideMove(facts(line, "c.md", { liveFiles: [gone.file] })).row, 7);
});
