import assert from "node:assert/strict";
import { test } from "node:test";
import { decideEdit, type EditFacts } from "#src/decide/edit.js";
import { hash, Line, PATHS } from "./support/lines.js";

function facts(line: Line, overrides: Partial<EditFacts> = {}): EditFacts {
  return {
    file: line.file,
    base: line.first,
    latest: line.latest,
    latestContent: line.latestContent,
    content: hash(9),
    liveFiles: [],
    paths: PATHS,
    ...overrides,
  };
}

test("Table E row 1: an unknown file is base-unknown, before any other row", () => {
  const line = new Line("a.md").delete();
  assert.deepEqual(decideEdit(facts(line, { file: null })), { row: 1, outcome: "base-unknown" });
  assert.deepEqual(decideEdit(facts(line, { latest: null })), { row: 1, outcome: "base-unknown" });
});

test("Table E row 1: a base outside F's lineage is base-unknown, even when F is deleted", () => {
  const line = new Line("a.md").delete();
  const other = new Line("b.md");
  assert.equal(decideEdit(facts(line, { base: other.first })).row, 1);
  assert.equal(decideEdit(facts(line, { base: null })).row, 1, "a base the vault does not hold");
});

test("Table E row 2: a deleted file is revived at its last path, before row 3 can match", () => {
  const line = new Line("a.md", hash(9)).delete();
  // The delete keeps the deleted content's hash, which equals H, so row 3 would also match.
  assert.deepEqual(decideEdit(facts(line, { content: hash(9) })), {
    row: 2,
    outcome: "revived",
    atLastPath: true,
  });
});

test("Table E row 2: another live file at the last path, or nested with it, needs a copy path", () => {
  const line = new Line("a.md").delete();
  const sameKey = new Line("A.md");
  const parent = new Line("a.md/child.md");
  assert.deepEqual(decideEdit(facts(line, { liveFiles: [sameKey.file] })), {
    row: 2,
    outcome: "revived",
    atLastPath: false,
  });
  assert.equal(
    (decideEdit(facts(line, { liveFiles: [parent.file] })) as { atLastPath: boolean }).atLastPath,
    false,
  );
  const unrelated = new Line("b.md");
  assert.equal(
    (decideEdit(facts(line, { liveFiles: [unrelated.file, line.file] })) as { atLastPath: boolean })
      .atLastPath,
    true,
    "the file itself and unrelated files do not block it",
  );
});

test("Table E row 3: the same content is already-present, even when the edit is stale", () => {
  const line = new Line("a.md").edit(hash(5));
  const decision = decideEdit(facts(line, { content: hash(5) }));
  assert.deepEqual(decision, { row: 3, outcome: "already-present", current: line.latest });
});

test("Table E row 4: no content change after B commits, and a path change does not make it stale", () => {
  const line = new Line("a.md").move("b.md").move("c.md");
  assert.deepEqual(decideEdit(facts(line)), { row: 4, outcome: "committed" });
  const edited = new Line("x.md").edit(hash(3));
  assert.deepEqual(decideEdit(facts(edited, { base: edited.latest })), {
    row: 4,
    outcome: "committed",
  });
});

test("Table E row 5: a content change after B is stale, naming F's current revision", () => {
  const line = new Line("a.md").edit(hash(3)).move("b.md");
  assert.deepEqual(decideEdit(facts(line)), { row: 5, outcome: "stale", current: line.latest });
});
