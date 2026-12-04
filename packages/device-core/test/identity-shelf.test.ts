/** What the seen map keeps of each file (data-model 3.11): a change never shows in an older one. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { EMPTY_SHELF, type Shelf, shelve, shelved, unshelve } from "#src/identity/shelf.js";

test("a shelf answers as a map does, and an older one stays as it was", () => {
  const model = new Map<string, number>();
  let shelf: Shelf<string, number> = EMPTY_SHELF;
  const kept: [Shelf<string, number>, Map<string, number>][] = [];
  const keys = Array.from({ length: 1_700 }, (_, i) => `f${i}/n.md`);
  for (let i = 0; i < 5_000; i += 1) {
    const key = keys[(i * 7_919) % keys.length] as string;
    if (i % 3 === 2) {
      model.delete(key);
      shelf = unshelve(shelf, key);
    } else {
      model.set(key, i);
      shelf = shelve(shelf, key, i);
    }
    if (i % 500 === 0) kept.push([shelf, new Map(model)]);
  }
  kept.push([shelf, model]);
  for (const [one, is] of kept)
    for (const key of keys) assert.equal(shelved(one, key), is.get(key));
});

test("taking away what is not there changes nothing, and a number is a key", () => {
  const one = shelve(EMPTY_SHELF as Shelf<number, string>, 130, "a");
  assert.equal(unshelve(one, 2), one);
  assert.equal(shelved(one, 2), undefined);
  assert.equal(shelved(one, 130), "a");
});
