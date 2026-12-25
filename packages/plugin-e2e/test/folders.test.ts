/**
 * Skipped folders, through the plugin's own settings and Obsidian's own list to choose from, with the
 * real server: skipping deletes nothing anywhere, changes not sent yet are asked about and still
 * sent, a folder synced again comes down, and a change during a check of all files is safe.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Device, pair, startFirstSync, World, wait } from "#src/index.js";

const under = (device: Device, folder: string): string[] =>
  [...device.files().keys()].filter((path) => path.startsWith(`${folder}/`));

/** Opens the settings tab, as a person does, and draws it again. */
function settings(device: Device): void {
  device.screen.tabs[0]?.display();
}

/** Chooses a folder in Obsidian's list, typed as a person would type it. */
async function choose(device: Device, typed: string): Promise<void> {
  const before = device.screen.suggests.length;
  settings(device);
  device.screen.pressInRow("Skipped folders", "Add folder");
  await wait(() => device.screen.suggests.length > before, "the list of folders");
  const list = device.screen.suggests.at(-1);
  assert.match(list?.placeholder ?? "", /Skipping deletes nothing/);
  const items = list?.items(typed) ?? [];
  assert.ok(items.includes(typed), `${typed} is offered: ${items.join(", ")}`);
  list?.choose(typed);
}

test("skipped folders delete nothing, and come back", { timeout: 900_000 }, async (t) => {
  const world = await World.make();
  t.after(() => world.end());
  const { server, ledger } = world;
  const a = world.device("desk", { speed: 4 });
  for (let i = 0; i < 40; i++) ledger.seeded(a, `archive/old ${i}.md`, `# Old ${i}\n`);
  for (let i = 0; i < 5; i++) ledger.seeded(a, `notes/note ${i}.md`, `# Note ${i}\n`);
  ledger.seeded(a, "work/plan.md", "# Plan\n");
  await a.start();
  await pair(a, server);
  await startFirstSync(a);
  await world.check();
  const b = world.device("phone", { speed: 4, phone: true });

  await t.test("a folder is skipped before the first sync, by its typed name", async () => {
    await b.start();
    await pair(b, server);
    b.screen.button("Choose folders to skip on this device").press();
    await wait(() => b.screen.suggests.length > 0, "the list of folders");
    const list = b.screen.suggests[0];
    assert.deepEqual(list?.items("archive"), ["archive"], "a folder not here yet can be typed");
    list?.choose("archive");
    assert.ok(
      b.screen.notices.some((n) =>
        /"archive" is skipped on this device\. Nothing was deleted/.test(n),
      ),
      b.screen.notices.join("\n"),
    );
    assert.equal(b.screen.modal?.title.textContent, "Before the first sync", "the step stays");
    b.skipped.push("archive");
    await startFirstSync(b);
    await world.check();
    assert.deepEqual(under(b, "archive"), [], "nothing of the folder came down");
    assert.equal(under(a, "archive").length, 40);
    assert.equal([...server.files().keys()].filter((p) => p.startsWith("archive/")).length, 40);
    settings(b);
    assert.equal(
      b.screen.row("archive").description,
      "40 files on the server are not on this device.",
    );
    assert.match(b.screen.row("Skipped folders").description, /Skipping deletes nothing/);
    assert.equal((await b.details()).skipped, "1");
  });

  await t.test("a new file in the skipped folder stays on the server and the desk", async () => {
    ledger.save(a, "archive/new.md");
    await world.check();
    assert.equal(b.files().has("archive/new.md"), false);
    settings(b);
    await wait(
      () => b.screen.row("archive").description.startsWith("41 files"),
      "the count of files not here",
    );
  });

  await t.test(
    "a folder with a change not sent yet is asked about, and the change is still sent",
    async () => {
      b.goOffline();
      ledger.save(b, "work/plan.md");
      await wait(async () => (await b.details()).waiting !== "0", "the change to wait");
      await choose(b, "work");
      await wait(
        () => b.screen.modal?.title.textContent === 'Skip "work" on this device?',
        "the question",
      );
      assert.match(
        b.screen.describe(),
        /1 change in this folder was not sent yet\. It is still sent/,
      );
      b.screen.press("Skip the folder");
      b.skipped.push("work");
      b.goOnline();
      // The ledger holds the phone's text: the check fails if the server never got it.
      await world.check();
      const after = ledger.save(a, "work/plan.md");
      await world.check();
      assert.notEqual(b.io.text("work/plan.md"), after, "a skipped folder takes no change");
      assert.ok(b.files().has("work/plan.md"), "and its file stays here");
    },
  );

  await t.test("a folder synced again comes down, and its own changes are kept", async () => {
    settings(b);
    b.screen.pressInRow("archive", "Undo");
    b.skipped.splice(b.skipped.indexOf("archive"), 1);
    assert.ok(b.screen.notices.some((n) => /"archive" syncs on this device again/.test(n)));
    await world.check();
    assert.equal(under(b, "archive").length, 41);
    settings(b);
    b.screen.pressInRow("work", "Undo");
    b.skipped.splice(b.skipped.indexOf("work"), 1);
    await world.check();
    assert.equal((await b.details()).skipped, "0");
  });

  await t.test("a folder skipped while every file is checked is safe", async () => {
    const c = world.device("laptop", { speed: 4 });
    // Not in the ledger: a file in a folder skipped during the check may stay here alone (FR-066).
    for (let i = 0; i < 30; i++) c.io.seed(`archive/laptop ${i}.md`, `laptop ${i}`);
    await c.start();
    await pair(c, server);
    await startFirstSync(c, true);
    // As soon as the check runs, the person skips a folder.
    await wait(async () => (await c.details()).fullCheck === "true", "the check", 60_000).catch(
      () => t.diagnostic("the check ended before it was seen"),
    );
    const seen = (await c.details()).fullCheck === "true";
    await choose(c, "archive");
    c.skipped.push("archive");
    if (seen) {
      settings(c);
      t.diagnostic(c.screen.row("Skipped folders").description);
    }
    if (c.screen.modal?.title.textContent === "Connected") c.screen.press("Done");
    else if (c.screen.modal !== null) c.screen.press("Continue in the background");
    await world.check(300_000);
    // Nothing was deleted on the server, and the laptop kept every file of its own.
    const onServer = [...server.files().keys()].filter((p) => p.startsWith("archive/"));
    assert.ok(onServer.length >= 41, `${onServer.length} files of the folder on the server`);
    assert.equal(under(c, "archive").filter((p) => p.includes("laptop")).length, 30);
  });

  await t.test(
    "pausing sync, skipping a folder with unsent changes, and resuming stops sending it",
    async () => {
      b.goOffline();
      b.io.userSave("drafts/secret.md", "local only draft");
      await wait(async () => (await b.details()).waiting !== "0", "the draft change to wait");
      b.command("pause-sync");
      await wait(async () => (await b.details()).running === "false", "sync to pause");
      await choose(b, "drafts");
      b.skipped.push("drafts");
      b.goOnline();
      b.command("resume-sync");
      await world.settled();
      assert.equal(
        server.files().has("drafts/secret.md"),
        false,
        "paused then skipped folder was not sent",
      );
      assert.equal(
        b.io.text("drafts/secret.md"),
        "local only draft",
        "local file is kept untouched",
      );
    },
  );
});
