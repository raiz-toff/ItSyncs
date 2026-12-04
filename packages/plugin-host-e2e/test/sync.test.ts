import assert from "node:assert/strict";
import { test } from "node:test";
import { World } from "#src/index.js";

test("two devices sync creates, edits, renames and deletes through real hosts", async () => {
  const world = new World();
  const a = world.device("A");
  const b = world.device("B");
  a.io.seed("notes/one.md", "one");
  a.start();
  b.start();
  await world.run(2_000);
  assert.deepEqual(world.server.files(), { "notes/one.md": "one" });
  assert.deepEqual(b.files(), { "notes/one.md": "one" });

  b.io.userSave("notes/two.md", "two");
  b.io.userSave("notes/one.md", "one, edited");
  await world.run(2_000);
  assert.deepEqual(a.files(), { "notes/one.md": "one, edited", "notes/two.md": "two" });

  a.io.userRename("notes/two.md", "moved/two.md");
  await world.run(2_000);
  assert.deepEqual(b.files(), { "moved/two.md": "two", "notes/one.md": "one, edited" });

  b.io.userDelete("notes/one.md");
  await world.run(2_000);
  assert.deepEqual(a.files(), { "moved/two.md": "two" });
  assert.deepEqual(world.server.files(), { "moved/two.md": "two" });
  // The bin shows the file under its own name.
  assert.deepEqual(
    a.io.trashed.map((file) => [
      file.path.slice(file.path.lastIndexOf("/") + 1),
      file.bytes.length,
    ]),
    [["one.md", "one, edited".length]],
  );
  assert.deepEqual(a.io.hiddenFiles(), []);
  assert.deepEqual(b.io.hiddenFiles(), []);
});
