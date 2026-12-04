import assert from "node:assert/strict";
import { test } from "node:test";
import { decideFolderMove, type MemberFacts } from "#src/decide/folder-move.js";
import type { File } from "#src/ports/index.js";
import { Line, PATHS, path } from "./support/lines.js";

function member(line: Line, target: string, overrides: Partial<MemberFacts> = {}): MemberFacts {
  return {
    file: line.file,
    base: line.first,
    latest: line.latest,
    latestPath: line.latestPath,
    target: path(target),
    ...overrides,
  };
}

function decide(members: MemberFacts[], liveFiles: File[] = []) {
  return decideFolderMove({ members, liveFiles, paths: PATHS });
}

test("Table B row 1: any unknown member is base-unknown, and nothing moves", () => {
  const a = new Line("d/a.md");
  const b = new Line("d/b.md");
  assert.deepEqual(decide([member(a, "e/a.md"), member(b, "bad.md", { file: null })]), {
    row: 1,
    outcome: "base-unknown",
  });
  assert.equal(decide([member(a, "bad.md", { base: b.first })]).row, 1, "a foreign base");
});

test("Table B row 2: any rejected or excluded target is path-rejected, before row 3", () => {
  const a = new Line("d/a.md");
  const b = new Line("bad.md");
  assert.deepEqual(decide([member(a, "e/a.md"), member(b, "bad.md")]), {
    row: 2,
    outcome: "path-rejected",
    reason: "scripted-rejection",
  });
  const c = new Line("excluded/c.md");
  assert.deepEqual(decide([member(c, "excluded/c.md")]), {
    row: 2,
    outcome: "path-rejected",
    reason: "outside-synced-set",
  });
});

test("Table B row 3: every member already at its target is already-present, even if stale", () => {
  const a = new Line("d/a.md").move("e/a.md");
  const b = new Line("d/b.md").move("e/b.md");
  assert.deepEqual(decide([member(a, "e/a.md"), member(b, "e/b.md")]), {
    row: 3,
    outcome: "already-present",
  });
});

test("Table B row 4: when every member is deleted or moved since its base, it is move-stale", () => {
  const a = new Line("d/a.md").delete();
  const b = new Line("d/b.md").move("x/b.md");
  const blocker = new Line("e");
  assert.deepEqual(decide([member(a, "e/a.md"), member(b, "e/b.md")], [blocker.file]), {
    row: 4,
    outcome: "move-stale",
  });
});

test("Table B row 5: remaining members applied together collide, and nothing moves", () => {
  const a = new Line("d/a.md");
  const b = new Line("d/b.md");
  const sameTarget = decide([member(a, "e/x.md"), member(b, "e/X.md")]);
  assert.deepEqual(sameTarget, {
    row: 5,
    outcome: "path-collision",
    collidingPaths: ["e/x.md", "e/X.md"],
  });
  const resident = new Line("e/a.md");
  const withResident = decide([member(a, "e/a.md"), member(b, "e/b.md")], [resident.file]);
  assert.equal(withResident.row, 5);
  const nested = decide([member(a, "e"), member(b, "e/b.md")]);
  assert.equal(nested.row, 5, "one member's target is an ancestor of another's");
  const twice = decide([member(a, "e/a.md"), member(a, "f/a.md")]);
  assert.equal(twice.row, 5, "one file named twice cannot be applied together");
});

test("Table B row 5: a skipped member that stays put still counts in the layout", () => {
  const a = new Line("d/a.md");
  const stale = new Line("d/b.md").move("e/a.md");
  const decision = decide([member(a, "e/a.md"), member(stale, "e/b.md")], [stale.file]);
  assert.equal(decision.row, 5);
});

test("Table B row 6: a swap commits, since the old paths are vacated together", () => {
  const a = new Line("a.md");
  const b = new Line("b.md");
  const decision = decide([member(a, "b.md"), member(b, "a.md")], [a.file, b.file]);
  assert.deepEqual(decision, { row: 6, outcome: "committed", moving: [0, 1], skipped: [] });
});

test("Table B row 6: deleted and moved-since members are skipped and listed", () => {
  const a = new Line("d/a.md");
  const gone = new Line("d/b.md").delete();
  const moved = new Line("d/c.md").move("x/c.md");
  const decision = decide([member(a, "e/a.md"), member(gone, "e/b.md"), member(moved, "e/c.md")]);
  assert.deepEqual(decision, {
    row: 6,
    outcome: "committed",
    moving: [0],
    skipped: [gone.file.fileId, moved.file.fileId],
  });
});

test("Table B row 6: a member already at its target is left where it is and listed", () => {
  const a = new Line("d/a.md");
  const there = new Line("e/b.md");
  const decision = decide([member(a, "e/a.md"), member(there, "e/b.md")]);
  assert.deepEqual(decision, {
    row: 6,
    outcome: "committed",
    moving: [0],
    skipped: [there.file.fileId],
  });
});
