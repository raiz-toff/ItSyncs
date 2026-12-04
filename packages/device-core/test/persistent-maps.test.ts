/** The maps and lists the machine keeps of every file: they answer as the ordinary ones do, and an older one stays. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { withEntry, without } from "#src/identity/ordered-map.js";
import { EMPTY_SHELF, type Shelf, shelfValues, shelve, shelved } from "#src/identity/shelf.js";
import {
  added,
  arrayOf,
  EMPTY_LINE,
  EMPTY_LIST,
  firstIn,
  joined,
  type Line,
  type List,
  leftBy,
} from "#src/list.js";

/** A fixed sequence with no pattern the keys share. */
const pick = (step: number, of: number): number => (Math.imul(step, 0x9e3779b1) >>> 7) % of;

test("a map keeps the order and the answers of an ordinary one through any changes", () => {
  let map: ReadonlyMap<string, number> = new Map();
  const model = new Map<string, number>();
  const kept: [ReadonlyMap<string, number>, [string, number][]][] = [];
  for (let step = 0; step < 4_000; step++) {
    const key = `folder/${pick(step, 180)}.md`;
    if (pick(step + 7, 3) === 0) {
      map = without(map, key);
      model.delete(key);
    } else {
      map = withEntry(map, key, step);
      model.set(key, step);
    }
    if (step % 400 === 0) kept.push([map, [...model]]);
  }
  kept.push([map, [...model]]);
  for (const [one, is] of kept) {
    assert.deepEqual([...one], is);
    assert.equal(one.size, is.length);
    assert.deepEqual([...one.keys()], [...new Map(is).keys()]);
    assert.deepEqual([...one.values()], [...new Map(is).values()]);
    for (const [key, value] of is) assert.equal(one.get(key), value);
    assert.equal(one.has("none"), false);
    const seen: [string, number][] = [];
    one.forEach((value, key) => {
      seen.push([key, value]);
    });
    assert.deepEqual(seen, is);
  }
});

test("keys of one hash are told apart", () => {
  // The hash of a string is a polynomial in 31, so "Aa" and "BB" share one.
  let shelf: Shelf<string, string> = EMPTY_SHELF;
  for (const key of ["Aa", "BB", "AaAa", "AaBB", "BBAa", "BBBB"]) shelf = shelve(shelf, key, key);
  for (const key of ["Aa", "BB", "AaAa", "AaBB", "BBAa", "BBBB"]) {
    assert.equal(shelved(shelf, key), key);
  }
  assert.equal([...shelfValues(shelf)].length, 6);
});

test("a list holds what was added, in order", () => {
  let list: List<number> = EMPTY_LIST;
  for (let n = 0; n < 1_000; n++) list = added(list, n * 3);
  assert.deepEqual(
    arrayOf(list),
    Array.from({ length: 1_000 }, (_, n) => n * 3),
  );
});

test("a line gives its keys in the order they joined, each once, whichever leave", () => {
  let line: Line<string> = EMPTY_LINE;
  let model: string[] = [];
  for (let step = 0; step < 3_000; step++) {
    const key = `p${pick(step, 60)}`;
    if (pick(step + 3, 2) === 0) {
      line = joined(line, key);
      if (!model.includes(key)) model.push(key);
    } else {
      const gone = pick(step, 3) === 0 ? (model[0] ?? key) : key;
      line = leftBy(line, gone);
      model = model.filter((k) => k !== gone);
    }
    assert.equal(firstIn(line), model[0]);
  }
});
