/**
 * Pause, another sync tool, the look before the first sync, and the consent of a release build, in
 * the built plugin (specs/005-plugin-safety).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { GUARD_FILE, GUARD_LINE } from "@obsidockd/plugin";
import { compared, type Device, hashOf, pair, startFirstSync, World, wait } from "#src/index.js";

const TEST_SERVER = { ITSYNCS_TEST_SERVER: "yes" };

const bar = (device: Device): string => device.screen.statusBars[0]?.textContent ?? "";

/** What must not change while nothing is confirmed: the vault, the database, and what was kept. */
const untouched = (device: Device): unknown => ({
  files: [...device.io.getFiles()].map(({ path }) => [path, device.io.text(path)]),
  hidden: device.hidden(),
  databases: [...device.disk.files.keys()],
});

/** Stands in for the route `/device/files` of a later server, with the files of one device. */
function listsFilesOf(device: Device, source: Device): { asked: number } {
  const count = { asked: 0 };
  device.answers = (url) => {
    if (!url.endsWith("/device/files")) return null;
    count.asked++;
    const files = [...source.io.getFiles()]
      .filter(({ path }) => path !== GUARD_FILE)
      .map(({ path, stat }) => ({
        path,
        size: stat.size,
        hash: `sha256:${hashOf(source.io.bytes(path) ?? new Uint8Array())}`,
      }));
    return { status: 200, text: JSON.stringify({ files, next: null }) };
  };
  return count;
}

test("pause stops sending and receiving, is said everywhere, outlives a restart, and loses nothing", async (t) => {
  const world = await World.make(TEST_SERVER);
  t.after(() => world.end());
  const [a, b] = [world.device("a", { speed: 5 }), world.device("b", { speed: 5 })];
  for (const device of [a, b]) {
    await device.start();
    await pair(device, world.server);
    await startFirstSync(device);
  }
  a.io.userSave("one.md", "one");
  await world.check();
  assert.equal(a.screen.statusBars.length, 2, "the switch stands beside the status");
  a.command("pause-sync");
  await wait(() => /Paused/.test(bar(a)), "the status bar to say that it is paused");
  await wait(async () => (await a.details()).running === "false", "sync to end");
  assert.ok(a.screen.notices.some((n) => /Sync is paused\. Nothing is sent or received/.test(n)));
  // Both sides go on changing.
  a.io.userSave("from a.md", "written while paused");
  a.io.userSave("one.md", "one, edited while paused");
  b.io.userSave("from b.md", "written elsewhere");
  await wait(() => world.server.files().has("from b.md"), "the other device to sync");
  await delay(1_500);
  assert.equal(world.server.files().has("from a.md"), false, "nothing was sent");
  assert.equal(a.io.text("from b.md"), null, "nothing was taken");
  // "Sync now" does not sync: it says why, and offers to resume.
  a.command("sync-now");
  await wait(() => a.screen.notices.some((n) => /Resume sync first/.test(n)), "the answer");
  // The panel and the settings say the same as the status bar.
  a.screen.tabs[0]?.display();
  assert.equal(a.screen.row("Paused").description, "Nothing is sent or received until you resume.");
  assert.equal(a.screen.row("Pause sync").toggle?.on, true);
  const details = await a.details();
  assert.equal(details.hold, "paused");
  assert.equal(details.paused, "true");
  // A restart of Obsidian, and a death of it, change nothing of that.
  await a.unload();
  await a.start();
  await delay(1_500);
  assert.match(bar(a), /Paused/);
  a.kill();
  a.io.outsideWrite("offline.md", "written while Obsidian was closed");
  await a.start();
  await delay(1_500);
  assert.match(bar(a), /Paused/);
  assert.equal((await a.details()).running, "false");
  assert.equal(world.server.files().has("from a.md"), false);
  assert.equal(a.io.text("from b.md"), null);
  // One press on the switch of the status bar resumes, and everything of both sides arrives.
  a.screen.pressStatusBar(1);
  await wait(() => !/Paused/.test(bar(a)), "the status bar to leave the pause");
  await world.check();
  assert.equal(b.io.text("from a.md"), "written while paused");
  assert.equal(b.io.text("one.md"), "one, edited while paused");
  assert.equal(b.io.text("offline.md"), "written while Obsidian was closed");
  assert.equal(a.io.text("from b.md"), "written elsewhere");
  assert.equal((await a.details()).paused, "false");
  // The switch of the settings pauses and resumes too.
  a.screen.tabs[0]?.display();
  a.screen.row("Pause sync").toggle?.change(true);
  await wait(() => /Paused/.test(bar(a)), "the pause from the settings");
  b.io.userSave("later.md", "later");
  await wait(() => world.server.files().has("later.md"), "the other device to sync");
  a.command("resume-sync");
  await world.check();
  assert.equal(a.io.text("later.md"), "later");
});

test("the test-vault note goes: sync says so with one button, and starts by itself when it is back", async (t) => {
  const world = await World.make(TEST_SERVER);
  t.after(() => world.end());
  const [a, b] = [world.device("a", { speed: 5 }), world.device("b", { speed: 5 })];
  for (const device of [a, b]) {
    await device.start();
    await pair(device, world.server);
    await startFirstSync(device);
  }
  a.io.userSave("one.md", "one");
  await world.check();
  // The owner deletes the note by mistake, while Obsidian runs.
  b.io.userDelete(GUARD_FILE);
  await wait(() => /Test-vault note missing/.test(bar(b)), "the status bar to say it");
  await wait(() => b.screen.notices.some((n) => /Sync is off in this vault/.test(n)), "the notice");
  assert.equal(b.screen.statusBars[0]?.children.length !== 0, true);
  a.io.userSave("two.md", "two");
  b.io.userSave("mine.md", "written without the note");
  await wait(() => world.server.files().has("two.md"), "the other device to sync");
  await delay(1_500);
  assert.equal(b.io.text("two.md"), null, "nothing is taken");
  assert.equal(world.server.files().has("mine.md"), false, "nothing is sent");
  assert.equal(
    b.screen.notices.filter((n) => /Sync is off in this vault/.test(n)).length,
    1,
    "said once",
  );
  // The one button of the notice says what to do, and offers nothing that makes the note.
  b.screen.pressNewest("What to do");
  await wait(() => b.screen.modal?.title.textContent === "Sync is off in this vault", "the dialog");
  const told = b.screen.describe();
  assert.ok(told.includes(GUARD_FILE) && told.includes(GUARD_LINE));
  assert.match(told, /Sync then starts again by itself/);
  b.screen.press("Copy name and first line");
  await wait(() => b.screen.clipboard === `${GUARD_FILE}\n${GUARD_LINE}`, "the copy");
  // Every other action explains the same, and does nothing else.
  b.screen.press("Close");
  for (const command of ["connect", "sync-now", "pause-sync"]) {
    b.command(command);
    await wait(() => b.screen.modal?.title.textContent === "Sync is off in this vault", command);
    b.screen.press("Close");
  }
  b.screen.tabs[0]?.display();
  assert.equal(
    b.screen.row("Test-vault note missing").description,
    "Sync is off until the note is back.",
  );
  assert.match(b.screen.row("Test-vault note").description, /is not in the top folder/);
  assert.throws(() => b.screen.row("Disconnect this device"), /no row/);
  // A restart without the note: the same words, one notice, nothing read or written.
  await b.unload();
  const before = untouched(b);
  await b.start();
  await delay(1_000);
  assert.match(bar(b), /Test-vault note missing/);
  assert.equal(b.screen.notices.filter((n) => /Sync is off in this vault/.test(n)).length, 1);
  assert.deepEqual(untouched(b), before);
  assert.equal((await b.details()).hold, "test-vault-note");
  // A note with a wrong first line does not open the vault, and says which line is wanted.
  b.io.userSave(GUARD_FILE, "I am a test vault, I think");
  await delay(500);
  assert.match(bar(b), /Test-vault note missing/);
  b.command("connect");
  await wait(() => b.screen.describe().includes("is not exactly"), "the reason");
  // The note is back: no restart, no button. Sync starts again and both sides arrive.
  b.io.userSave(GUARD_FILE, `${GUARD_LINE}\n`);
  await wait(
    () => b.screen.notices.some((n) => /note is back\. Sync is on again/.test(n)),
    "the word",
  );
  assert.equal(b.screen.modal, null, "the dialog about the note closes by itself");
  await world.check();
  assert.equal(b.io.text("two.md"), "two");
  assert.equal(a.io.text("mine.md"), "written without the note");
  assert.equal(world.server.files().has(GUARD_FILE), false, "the note itself is never synced");
});

test("another sync tool on the vault is named before the first sync and at each start, and needs a choice", async (t) => {
  const world = await World.make(TEST_SERVER);
  t.after(() => world.end());
  const a = world.device("a", { speed: 5 });
  const b = world.device("b", { speed: 5, folder: "C:\\Users\\Ana\\OneDrive\\Notes" });
  b.io.seed(".stfolder/syncthing-folder-ab12.txt", "");
  await a.start();
  await pair(a, world.server);
  await startFirstSync(a);
  a.io.userSave("one.md", "one");
  await wait(() => world.server.files().has("one.md"), "the first device to sync");
  await b.start();
  await pair(b, world.server);
  await compared(b);
  // Before the first sync: both signs are named, with what can go wrong, and a tick is needed.
  const asked = b.screen.describe();
  assert.match(asked, /OneDrive/);
  assert.match(asked, /inside the folder \\"OneDrive\\"/);
  assert.match(asked, /Syncthing/);
  assert.match(asked, /cannot tell that from you deleting/);
  assert.throws(() => b.screen.press("Start first sync"), /is off/);
  assert.equal(b.io.text("one.md"), null, "nothing was taken yet");
  await startFirstSync(b);
  await world.check();
  // The same signs at the next start: the choice is kept, and nothing is asked.
  await b.unload();
  await b.start();
  a.io.userSave("two.md", "two");
  await world.check();
  assert.ok(!b.screen.notices.some((n) => /Sync has not started/.test(n)));
  b.screen.tabs[0]?.display();
  assert.match(
    b.screen.row("Other sync tools on this vault").description,
    /OneDrive and Syncthing\. You chose to sync anyway\./,
  );
  // A new sign: another sync plugin is turned on. Sync does not start, and says so.
  await b.unload();
  b.io.seed(".obsidian/community-plugins.json", '["dataview","obsidian-livesync"]');
  const before = untouched(b);
  await b.start();
  await wait(() => /Waiting for your answer/.test(bar(b)), "the status");
  await wait(
    () => b.screen.notices.some((n) => /also looks synced by Self-hosted LiveSync/.test(n)),
    "the notice",
  );
  a.io.userSave("three.md", "three");
  b.io.outsideWrite("mine.md", "mine");
  await wait(() => world.server.files().has("three.md"), "the other device to sync");
  await delay(1_500);
  assert.equal(b.io.text("three.md"), null, "nothing is taken while the question is open");
  assert.equal(world.server.files().has("mine.md"), false, "nothing is sent");
  assert.equal((await b.details()).hold, "other-sync");
  assert.deepEqual(
    (untouched(b) as { databases: string[] }).databases,
    (before as { databases: string[] }).databases,
  );
  // "Keep sync off" keeps it off. "Sync anyway" works only after the tick.
  b.screen.pressNewest("Review");
  await wait(() => b.screen.modal !== null, "the question");
  assert.match(b.screen.describe(), /Self-hosted LiveSync/);
  assert.match(b.screen.describe(), /Two sync plugins on one vault/);
  assert.throws(() => b.screen.press("Sync anyway"), /is off/);
  b.screen.press("Keep sync off");
  await delay(500);
  assert.match(bar(b), /Waiting for your answer/);
  b.command("sync-now");
  await wait(() => b.screen.modal !== null, "the question again");
  b.screen.toggle("I understand the risk");
  b.screen.press("Sync anyway");
  await world.check();
  assert.equal(b.io.text("three.md"), "three");
  assert.equal(a.io.text("mine.md"), "mine");
  // Nothing of the other tools was touched.
  assert.equal(
    b.io.hiddenFiles().some(({ path }) => path === ".stfolder/syncthing-folder-ab12.txt"),
    true,
  );
});

test("before the first sync both sides are shown in numbers, and nothing is done until it is started", async (t) => {
  const world = await World.make(TEST_SERVER);
  t.after(() => world.end());
  const a = world.device("a", { speed: 5 });
  for (let i = 0; i < 60; i++) a.io.seed(`notes/n${i}.md`, `note ${i}`);
  a.io.seed("shared/same.md", "the same text");
  a.io.seed("shared/differs.md", "the server's text");
  await a.start();
  await pair(a, world.server);
  // The server lists its files (`/device/files`): it is empty, which is said, and the start stays
  // the person's.
  await compared(a);
  assert.match(a.screen.describe(), /on the server is empty, and this vault holds 62 files/);
  assert.match(a.screen.describe(), /62 files/);
  await startFirstSync(a);
  await world.settled();
  assert.equal(world.server.files().size, 62);

  // A second device with other notes: these look like two vaults.
  const b = world.device("b", { speed: 5 });
  for (let i = 0; i < 30; i++) b.io.seed(`journal/day ${i}.md`, `day ${i}`);
  b.io.seed("shared/same.md", "the same text");
  b.io.seed("shared/differs.md", "this device's text, longer");
  b.io.seed("Thumbs.db", "never counted");
  const listed = listsFilesOf(b, a);
  await b.start();
  await pair(b, world.server);
  await compared(b);
  const before = untouched(b);
  const shown = b.screen.describe();
  assert.match(shown, /Only on this device30 files, /);
  assert.match(shown, /They are sent to the server/);
  assert.match(shown, /Only on the server60 files, /);
  assert.match(shown, /Different in both places1 file, 26 bytes\. Both versions are kept/);
  assert.match(shown, /The same in both places1 file, 13 bytes\. They are left as they are/);
  assert.match(shown, /Nothing is deleted, here or on the server/);
  assert.match(
    shown,
    /These look like two different vaults\. Only 2 files here have the same path/,
  );
  assert.throws(() => b.screen.press("Start first sync"), /is off/);
  // Nothing was written, no database was made, and the server holds what it held.
  assert.deepEqual(untouched(b), before);
  assert.equal(b.disk.files.size, 0, "no database was made");
  assert.equal(world.server.files().size, 62);
  assert.equal(listed.asked, 1);
  // "Not now" leaves everything as it is, also over a restart.
  b.screen.press("Not now");
  b.kill();
  await b.start();
  await delay(1_000);
  assert.match(bar(b), /First sync not started/);
  assert.equal(b.disk.files.size, 0);
  assert.equal(world.server.files().size, 62);
  // The status has the way back to the same screen.
  b.command("connect");
  await compared(b);
  assert.match(b.screen.describe(), /two different vaults/);
  // What a system writes by itself was never counted, and is nobody's note.
  b.io.userDelete("Thumbs.db");
  b.screen.toggle("These belong together");
  b.screen.press("Start first sync");
  await wait(() => b.screen.modal?.title.textContent !== "Before the first sync", "the start");
  b.screen.press(
    b.screen.modal?.title.textContent === "Connected" ? "Done" : "Continue in the background",
  );
  await world.settled();
  // Both versions of the file that differed are there, and nothing was deleted anywhere.
  assert.equal(b.io.text("notes/n7.md"), "note 7");
  assert.equal(a.io.text("journal/day 3.md"), "day 3");
  const texts = [...a.io.getFiles()].map(({ path }) => a.io.text(path));
  assert.ok(texts.includes("the server's text") && texts.includes("this device's text, longer"));
});

test("an empty vault beside a large one on the server is warned of, and takes it after a tick", async (t) => {
  const world = await World.make(TEST_SERVER);
  t.after(() => world.end());
  const a = world.device("a", { speed: 5 });
  for (let i = 0; i < 55; i++) a.io.seed(`n${i}.md`, `note ${i}`);
  await a.start();
  await pair(a, world.server);
  await startFirstSync(a);
  await world.settled();
  const b = world.device("b", { speed: 5 });
  listsFilesOf(b, a);
  await b.start();
  await pair(b, world.server);
  await compared(b);
  assert.match(
    b.screen.describe(),
    /This vault is empty, and \\"[^"]+\\" on the server holds 55 files/,
  );
  assert.match(b.screen.describe(), /If you meant to open another vault in Obsidian, stop here/);
  assert.throws(() => b.screen.press("Start first sync"), /is off/);
  assert.equal([...b.io.getFiles()].length, 1, "only the note of the test vault is here");
  await startFirstSync(b);
  await world.check();
  assert.equal(b.files().size, 55);
});

test("a release build has no test-vault note: it asks once for consent, and does nothing before", async (t) => {
  const world = await World.make();
  t.after(() => world.end());
  const device = world.device("r", { speed: 5, release: true });
  device.io.seed("diary.md", "private");
  // In this build the name of the test-vault note is an ordinary note.
  device.io.seed(GUARD_FILE, "just a note");
  const before = untouched(device);
  const { reads } = device.io;
  await device.start();
  await wait(() => device.screen.modal !== null, "the consent screen");
  assert.match(device.screen.modal?.title.textContent ?? "", /is an early version/);
  assert.match(device.screen.describe(), /Make a backup of this vault before the first sync/);
  assert.match(bar(device), /Not started/);
  assert.throws(() => device.screen.press("Continue"), /is off/);
  // The link goes to Obsidian's own page on backups.
  device.screen.press("How to make a backup");
  assert.deepEqual(device.screen.opened, ["https://help.obsidian.md/backup"]);
  // "Not now": nothing was read, written or sent, and every action leads back to the question.
  device.screen.press("Not now");
  device.command("connect");
  await wait(() => device.screen.modal !== null, "the question again");
  assert.match(device.screen.modal?.title.textContent ?? "", /is an early version/);
  device.screen.press("Not now");
  assert.deepEqual(untouched(device), before);
  assert.equal(device.io.reads, reads, "no file was read");
  assert.equal(device.requests, 0);
  // Not answered: asked again at the next start.
  device.kill();
  await device.start();
  await wait(() => device.screen.modal !== null, "the consent screen after a restart");
  device.screen.toggle("I have a backup of this vault");
  device.screen.press("Continue");
  await wait(() => device.screen.modal === null, "the dialog to close");
  await wait(() => /Not connected/.test(bar(device)), "the status after the consent");
  // Pairing asks for no word about a test vault, and the first sync runs.
  await pair(device, world.server);
  await compared(device);
  assert.doesNotMatch(device.screen.describe(), /test vault/i);
  device.screen.press("Start first sync");
  await wait(() => device.screen.modal?.title.textContent !== "Before the first sync", "the start");
  device.screen.press(
    device.screen.modal?.title.textContent === "Connected" ? "Done" : "Continue in the background",
  );
  await wait(() => world.server.files().size === 2, "both notes on the server");
  assert.equal(world.server.files().has(GUARD_FILE), true, "it is a note like any other here");
  // Answered once for this vault: the next start asks nothing and syncs.
  await device.unload();
  await device.start();
  await delay(500);
  assert.equal(device.screen.modal, null);
  device.io.userSave("after.md", "after");
  await wait(() => world.server.files().has("after.md"), "sync after a restart");
  assert.equal((await device.details()).release, "true");
});
