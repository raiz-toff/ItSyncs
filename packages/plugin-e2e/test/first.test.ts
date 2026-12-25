import assert from "node:assert/strict";
import { test } from "node:test";
import { pair, startFirstSync, World, wait } from "#src/index.js";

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

test("pasting a connect link or scanning a QR code in-app fills address and code and pairs", {
  timeout: 120_000,
}, async (t) => {
  const world = await World.make();
  t.after(() => world.end());

  const desk = world.device("desk");
  await desk.start();
  const firstCode = await world.server.code();
  desk.command("connect");
  await wait(() => desk.screen.modal !== null, "connect dialog");
  // Paste the full obsidian://itsyncs?server=...&code=... link straight into Server address.
  desk.screen.type("Server address", firstCode.link);
  desk.screen.press("Continue");
  await wait(
    () => desk.screen.modal?.title.textContent === "Is this your server?",
    "step 2 after pasted link",
  );
  desk.screen.type("Name of this device", "desk");
  desk.screen.press("Connect this device");
  await wait(
    () => desk.screen.modal?.title.textContent === "Before the first sync",
    "step 3 after pasted link",
  );
  await startFirstSync(desk);

  const phone = world.device("phone", { phone: true });
  const secondCode = await world.server.code();
  phone.qrShown = secondCode.link;
  await phone.start();
  phone.command("connect");
  await wait(() => phone.screen.modal !== null, "phone connect dialog");
  phone.screen.press("Scan QR code");
  await wait(
    () => phone.screen.modal?.title.textContent === "Is this your server?",
    "step 2 after QR scan",
  );
  phone.screen.type("Name of this device", "phone");
  phone.screen.press("Connect this device");
  await wait(
    () => phone.screen.modal?.title.textContent === "Before the first sync",
    "step 3 after QR scan",
  );
  await startFirstSync(phone);
  await world.check();
});
