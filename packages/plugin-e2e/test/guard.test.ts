/** The guard and the pairing screens, in the built plugin. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { GUARD_FILE, GUARD_LINE } from "@obsidockd/plugin";
import { bundlePlugin } from "@obsidockd/plugin/build";
import { type Device, pair, startFirstSync, World, wait } from "#src/index.js";

const untouched = (device: Device): unknown => ({
  files: [...device.io.getFiles()].map(({ path }) => [path, device.io.text(path)]),
  hidden: device.hidden(),
  calls: device.io.calls.length,
  local: [...device.local.keys()].filter((key) => !key.endsWith(":log")),
  databases: [...device.disk.files.keys()],
});

test("in a vault that is no test vault the plugin reads one name, says so with one button, and does nothing", async (t) => {
  const world = await World.make();
  t.after(() => world.end());
  for (const line of [null, "I am my real vault", ` ${GUARD_LINE}`]) {
    const device = world.device("real", { testVault: false });
    device.io.seed("diary.md", "private");
    if (line !== null) device.io.seed(GUARD_FILE, line);
    const before = untouched(device);
    const { reads } = device.io;
    await device.start();
    await delay(50);
    assert.deepEqual(untouched(device), before);
    assert.ok(device.io.reads <= reads + 1, "at most the note itself was read");
    assert.equal(device.requests, 0);
    // It is said in the status bar, and once in a notice with one button.
    assert.match(device.screen.statusBars[0]?.textContent ?? "", /Test-vault note missing/);
    assert.equal(device.screen.notices.length, 1);
    assert.match(
      device.screen.notices[0] as string,
      /Sync is off in this vault.*files are untouched/,
    );
    // The settings say the same and offer nothing to set.
    device.screen.tabs[0]?.display();
    assert.equal(
      device.screen.row("Test-vault note missing").description,
      "Sync is off until the note is back.",
    );
    assert.deepEqual(
      device.screen.rows.flatMap((row) => row.buttons.map((button) => button.label)),
      ["What to do", "What to do", "What to do"],
      "the notice and two rows of the settings, each with the one button that explains",
    );
    // Every way in explains instead: a command, and a pairing link.
    device.command("connect");
    await wait(() => device.screen.modal?.title.textContent === "Sync is off in this vault", "why");
    device.screen.press("Close");
    device.screen.protocolHandlers.get("itsyncs")?.({
      server: "https://x.example",
      code: "K7M49QXT",
    });
    await wait(() => device.screen.modal?.title.textContent === "Sync is off in this vault", "why");
    assert.match(
      device.screen.describe(),
      line === null ? /is not in the top folder/ : /is not exactly/,
    );
    assert.deepEqual(untouched(device), before);
    assert.ok(device.io.reads <= reads + 3, "nothing but the note itself was read, when asked");
    assert.equal(device.requests, 0);
    device.kill();
  }
  assert.deepEqual([...world.server.files()], []);
});

test("a vault that stops being a test vault is left alone at once", async (t) => {
  const world = await World.make({ ITSYNCS_TEST_SERVER: "yes" });
  t.after(() => world.end());
  const [a, b] = [world.device("a"), world.device("b")];
  for (const device of [a, b]) {
    await device.start();
    await pair(device, world.server);
    await startFirstSync(device);
  }
  a.io.userSave("one.md", "one");
  await world.check();
  b.io.userDelete(GUARD_FILE);
  await delay(50);
  a.io.userSave("two.md", "two");
  await wait(
    () => b.screen.notices.some((n) => /Sync is off in this vault/.test(n)),
    "the refusal",
    20_000,
  );
  await delay(500);
  assert.equal(b.files().has("two.md"), false);
  assert.equal(a.io.text(GUARD_FILE), `${GUARD_LINE}\n`, "the note itself is never synced");
  assert.equal(world.server.files().has(GUARD_FILE), false);
  assert.equal(
    b.screen.notices.filter((n) => /Sync is off in this vault/.test(n)).length,
    1,
    "said once",
  );
  // Connecting explains instead, and sync goes on by itself once the note is back.
  b.command("connect");
  await wait(() => b.screen.modal?.title.textContent === "Sync is off in this vault", "why");
  b.io.userSave(GUARD_FILE, GUARD_LINE);
  await world.check();
  assert.equal(b.io.text("two.md"), "two");
});

test("nothing is synced before the owner says it, also after a restart of the app", async (t) => {
  const world = await World.make();
  t.after(() => world.end());
  const device = world.device("a");
  device.io.seed("note.md", "text");
  await device.start();
  await pair(device, world.server);
  assert.throws(() => device.screen.press("Start first sync"), /is off/);
  device.screen.press("Not now");
  device.kill();
  await device.start();
  await delay(300);
  assert.equal(world.server.files().size, 0);
  assert.equal(device.disk.files.size, 0, "no database was made");
  device.command("connect");
  await wait(() => device.screen.modal?.title.textContent === "Before the first sync", "the step");
  await startFirstSync(device);
  await world.check();
  assert.equal(world.server.files().size, 1);
});

test("a wrong code, a used code, a wrong address and a stopped server each say what to do", async (t) => {
  const world = await World.make();
  t.after(() => world.end());
  const device = world.device("a");
  await device.start();
  const { screen } = device;
  const tries = async (address: string, code: string): Promise<string> => {
    const before = screen.describe();
    screen.type("Server address", address);
    screen.type("Code", code);
    screen.press(screen.describe().includes("Try again") ? "Try again" : "Continue");
    await wait(() => screen.describe() !== before || screen.modal === null, "an answer");
    await delay(300);
    return screen.describe();
  };
  device.command("connect");
  await wait(() => screen.modal !== null, "the dialog");
  assert.match(await tries("http://notes.example.com", "K7M49QXT"), /starts with \\"http\\"/);
  assert.match(await tries("http://127.0.0.1:9", "K7M49QXT"), /No server answers/);
  assert.match(await tries(world.server.url, "abc"), /code does not match/);
  assert.match(await tries(world.server.url, "K7M49QXT"), /Is this your server/);
  screen.press("Connect this device");
  await wait(() => screen.describe().includes("code does not match"), "the refusal");
  const { shortCode } = await world.server.code();
  assert.match(await tries(world.server.url, shortCode), /Is this your server/);
  screen.press("Connect this device");
  await wait(() => screen.describe().includes("Before the first sync"), "the third step");
  screen.press("Not now");
  const other = world.device("b");
  await other.start();
  other.command("connect");
  await wait(() => other.screen.modal !== null, "the dialog");
  other.screen.type("Server address", world.server.url);
  other.screen.type("Code", shortCode);
  other.screen.press("Continue");
  await wait(() => other.screen.describe().includes("Is this your server"), "the second step");
  other.screen.press("Connect this device");
  await wait(() => other.screen.describe().includes("already used"), "the refusal");
  // No code is in anything the device kept or said.
  const kept = [...device.local.values(), ...other.local.values()].join("\n");
  assert.ok(!kept.includes(shortCode));
  // A link that is no pairing link opens nothing.
  other.screen.press("Cancel");
  other.screen.protocolHandlers.get("itsyncs")?.({ server: "x" });
  await wait(
    () => other.screen.notices.some((n) => /This link can't connect a device/.test(n)),
    "the message",
  );
  assert.equal(other.screen.modal, null);
});

test("a device the owner removed stops, keeps its files, and can connect again", async (t) => {
  const world = await World.make({ ITSYNCS_TEST_SERVER: "yes" });
  t.after(() => world.end());
  const device = world.device("a", { speed: 5 });
  await device.start();
  await pair(device, world.server);
  await startFirstSync(device);
  world.ledger.save(device, "note.md");
  await world.check();
  const { devices } = (await world.server.ask("GET", "/devices")) as {
    devices: { device: string }[];
  };
  await world.server.ask("POST", "/remove-device", { device: devices[0]?.device });
  world.ledger.save(device, "after.md");
  await wait(async () => (await device.details()).nextStep === "pair-again", "the stop", 60_000);
  assert.equal(device.files().size, 2);
  await pair(device, world.server);
  await startFirstSync(device);
  await world.check();
  assert.equal(device.files().size, 2, "no second copies");
});

test("two windows on one vault: the second waits, says so, and never runs", async (t) => {
  const world = await World.make({ ITSYNCS_TEST_SERVER: "yes" });
  t.after(() => world.end());
  const device = world.device("a", { speed: 20 });
  await device.start();
  await pair(device, world.server);
  await startFirstSync(device);
  await world.check();
  // Another page of the same app holds the lock.
  const storeId = JSON.parse(device.local.get("itsyncs:device") ?? "{}").storeId as string;
  await device.unload();
  device.disk.lockHolders.set(`obsidockd-run-${storeId}`, {} as never);
  await device.start();
  await wait(() => device.screen.notices.some((n) => /Another window/.test(n)), "the message");
  assert.equal((await device.details()).running, "false");
  device.disk.lockHolders.delete(`obsidockd-run-${storeId}`);
  device.command("sync-now");
  await world.check();
});

test("the bundle asks for Obsidian alone, and reaches no platform but the browser", async () => {
  const { code } = await bundlePlugin();
  const asked = [...code.matchAll(/require\("([^"]+)"\)/g)].map((match) => match[1]);
  assert.deepEqual([...new Set(asked)], ["obsidian"]);
  assert.doesNotMatch(
    code,
    /\bprocess\.(env|versions)|innerHTML|\beval\(|new Function\(|child_process|electron/,
  );
  assert.doesNotMatch(code, /XMLHttpRequest|\bfetch\(/, "requests go through requestUrl alone");
});
