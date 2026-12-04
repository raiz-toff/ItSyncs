import assert from "node:assert/strict";
import { test } from "node:test";
import { pair, startFirstSync, World } from "#src/index.js";

test("two vaults pair through the plugin's screens and sync", { timeout: 120_000 }, async (t) => {
  const world = await World.make();
  t.after(() => world.end());
  const a = world.device("desk");
  const b = world.device("phone", { phone: true });
  await a.start();
  await b.start();
  world.ledger.save(a, "hello.md");
  await pair(a, world.server);
  assert.ok(
    a.screen.button("Start first sync").off,
    "the owner has to say that it is a test vault",
  );
  assert.equal(world.server.files().size, 0, "nothing is sent before the first sync starts");
  await startFirstSync(a);
  await pair(b, world.server, "link");
  await startFirstSync(b);
  await world.check();
  world.ledger.save(b, "folder/reply.md");
  await world.check();
  assert.equal(b.files().size, 2);
});
