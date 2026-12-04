import assert from "node:assert/strict";
import { test } from "node:test";
import type { HoldId } from "@obsidockd/protocol";
import { type DeleteFacts, decideDelete } from "#src/decide/delete.js";
import { hash, Line } from "./support/lines.js";

const HOLD = "BwcHBwcHBwcHBwcHBwcHBw" as HoldId;

function facts(line: Line, overrides: Partial<DeleteFacts> = {}): DeleteFacts {
  return { file: line.file, base: line.latest, latest: line.latest, guard: null, ...overrides };
}

test("Table D row 1: an unknown file or a foreign base is base-unknown, before row 2", () => {
  const line = new Line("a.md").delete();
  const other = new Line("b.md");
  assert.deepEqual(decideDelete(facts(line, { file: null })), { row: 1, outcome: "base-unknown" });
  assert.equal(decideDelete(facts(line, { base: other.first })).row, 1);
  assert.equal(decideDelete(facts(line, { base: null })).row, 1);
});

test("Table D row 2: an already deleted file is already-present, even with a stale base", () => {
  const line = new Line("a.md").edit(hash(3)).delete();
  assert.deepEqual(decideDelete(facts(line, { base: line.first })), {
    row: 2,
    outcome: "already-present",
    current: line.latest,
  });
});

test("Table D row 3: a base that is not the latest revision is delete-stale, before the guard", () => {
  const edited = new Line("a.md").edit(hash(3));
  assert.deepEqual(
    decideDelete(facts(edited, { base: edited.first, guard: { kind: "hold", holdId: HOLD } })),
    {
      row: 3,
      outcome: "delete-stale",
      current: edited.latest,
    },
  );
  const moved = new Line("b.md").move("c.md");
  assert.equal(decideDelete(facts(moved, { base: moved.first })).row, 3, "a move also counts");
});

test("Table D row 4: the guard is consulted, and a hold answer is delete-held", () => {
  const line = new Line("a.md");
  assert.deepEqual(decideDelete(facts(line)), { row: 4, outcome: "consult-guard" });
  assert.deepEqual(decideDelete(facts(line, { guard: { kind: "hold", holdId: HOLD } })), {
    row: 4,
    outcome: "delete-held",
    holdId: HOLD,
  });
});

test("Table D row 5: an apply answer commits the delete", () => {
  const line = new Line("a.md").edit(hash(2));
  assert.deepEqual(decideDelete(facts(line, { guard: { kind: "apply" } })), {
    row: 5,
    outcome: "committed",
  });
});
