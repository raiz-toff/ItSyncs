/** What the server says instead of taking something, in the plugin's words. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Device, pair, startFirstSync, World, wait } from "#src/index.js";

async function firstStep(world: World, device: Device): Promise<void> {
  device.command("connect");
  await wait(() => device.screen.modal !== null, "the first step");
  device.screen.type("Server address", world.server.url);
  device.screen.type("Code", "K7M49QXT");
}

test("a server with no admin: connecting says to set it up first, and works afterwards", async (t) => {
  const world = await World.make({ ITSYNCS_WITHOUT_ADMIN: "no", ITSYNCS_TEST_SERVER: "yes" });
  t.after(() => world.end());
  const a = world.device("desk");
  await a.start();
  world.ledger.save(a, "hello.md");
  await firstStep(world, a);
  a.screen.press("Continue");
  await wait(() => a.screen.describe().includes("The server is not set up yet"), "the words");
  assert.match(a.screen.describe(), /Nothing on this device was changed/);
  a.screen.press("Cancel");
  await world.server.makeAdmin();
  await pair(a, world.server);
  await startFirstSync(a);
  await world.check();
});

test("a paired device whose server has no admin says so, keeps its changes and goes on", async (t) => {
  const world = await World.make({ ITSYNCS_TEST_SERVER: "yes" });
  t.after(() => world.end());
  const a = world.device("desk");
  await a.start();
  await pair(a, world.server);
  await startFirstSync(a);
  world.ledger.save(a, "before.md");
  await world.check();
  await world.server.kill();
  await world.server.start({ ITSYNCS_WITHOUT_ADMIN: "no" });
  world.ledger.save(a, "while.md");
  a.command("sync-now");
  await wait(async () => (await a.details()).serverSays === "setup-first", "the server's word");
  await wait(
    () => a.screen.statusBar?.textContent.includes("Set up the server first") === true,
    "the status",
  );
  assert.equal(world.server.files().has("while.md"), false);
  await world.server.makeAdmin();
  a.command("sync-now");
  await world.check();
  assert.equal((await a.details()).serverSays, "nothing");
  assert.ok(world.server.files().has("while.md"));
});

test("a code that was used, and too many tries, each say what to do", async (t) => {
  const world = await World.make();
  t.after(() => world.end());
  const a = world.device("desk");
  await a.start();
  for (let i = 0; i < 5; i++) {
    await fetch(`${world.server.url}/pair`, { method: "POST", body: "{}" });
  }
  await firstStep(world, a);
  a.screen.press("Continue");
  await wait(() => a.screen.modal?.title.textContent === "Is this your server?", "the second step");
  a.screen.press("Connect this device");
  await wait(() => a.screen.describe().includes("Wait a minute and try again"), "the words");
  assert.match(a.screen.describe(), /too many requests.*Nothing on this device was changed/);
});
