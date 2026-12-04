/**
 * A delete from another device lands while the user saves the same file (plugin-e2e kill seed 70: the
 * save went to the bin with the file, and every device and the server agreed it was gone).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Oracle, type TestDevice, World } from "#src/index.js";

const NOTE = "notes/note.md";

async function synced() {
  const world = new World();
  const oracle = new Oracle();
  const a = world.device("A");
  const b = world.device("B");
  a.io.seed(NOTE, "base");
  oracle.wrote("base");
  a.start();
  b.start();
  await world.run(2_000);
  assert.equal(b.io.text(NOTE), "base");
  return { world, oracle, a, b };
}

/** Before the `nth` read or change of B's host, B's user saves the note. False when B made fewer. */
function saveAt(oracle: Oracle, b: TestDevice, nth: number): () => boolean {
  let seen = 0;
  let saved = false;
  const point = (): void => {
    if (saved || seen++ !== nth) return;
    saved = true;
    oracle.save(b, NOTE, `saved on B at point ${nth}`);
  };
  b.io.beforeCall = point;
  b.io.afterRead = point;
  return () => saved;
}

test("a save at any point of applying a delete from elsewhere is kept", async () => {
  for (let nth = 0; ; nth++) {
    const { world, oracle, a, b } = await synced();
    const saved = saveAt(oracle, b, nth);
    oracle.delete(a, NOTE);
    await world.run(120_000);
    if (!saved()) break;
    b.io.beforeCall = () => {};
    b.io.afterRead = () => {};
    await world.run(120_000);
    const label = `a save at point ${nth}`;
    assert.deepEqual(oracle.lost(world.server), [], label);
    assert.deepEqual(b.files(), world.server.files(), label);
    assert.deepEqual(a.files(), world.server.files(), label);
    assert.deepEqual(b.io.hiddenFiles(), [], label);
  }
});
