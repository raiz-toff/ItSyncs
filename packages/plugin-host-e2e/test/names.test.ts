/** Case and Unicode forms of names, on disks that fold them (A6, R6). */
import assert from "node:assert/strict";
import { test } from "node:test";
import { NfcPathPolicy } from "@obsidockd/plugin-host/testing";
import { localOnly, VaultPaths } from "@obsidockd/sync-rules";
import { type TestDevice, type TestDeviceOptions, World } from "#src/index.js";

const E_ONE = "café";
const E_TWO = "café";

async function pair(b: TestDeviceOptions, seed: Readonly<Record<string, string>>) {
  const world = new World();
  const a = world.device("A");
  const device = world.device("B", b);
  for (const [path, text] of Object.entries(seed)) a.io.seed(path, text);
  a.start();
  device.start();
  await world.run(3_000);
  return { world, a, b: device };
}

const same = (world: World, ...devices: TestDevice[]): void => {
  for (const device of devices) assert.deepEqual(device.files(), world.server.files());
};

test("a disk that decomposes names syncs both ways in NFC", async () => {
  for (const refuses of [true, false]) {
    const { world, a, b } = await pair(
      { behaviour: { decomposes: true }, assumptions: { renameRefusesExistingTarget: refuses } },
      { [`${E_ONE}/${E_ONE}.md`]: "one" },
    );
    same(world, a, b);
    assert.deepEqual(
      b.io.getFiles().map((file) => file.path),
      [`${E_TWO}/${E_TWO}.md`],
    );
    b.io.userSave(`${E_TWO}/${E_TWO}.md`, "edited on B");
    b.io.userSave(`${E_TWO}/new ${E_TWO}.md`, "new on B");
    await world.run(3_000);
    a.io.userRename(`${E_ONE}/new ${E_ONE}.md`, `${E_ONE}/${E_ONE} 2.md`);
    a.io.userSave(`${E_ONE}/${E_ONE}.md`, "edited on A");
    await world.run(3_000);
    same(world, a, b);
    assert.deepEqual(world.server.files(), {
      [`${E_ONE}/${E_ONE} 2.md`]: "new on B",
      [`${E_ONE}/${E_ONE}.md`]: "edited on A",
    });
    b.kill();
    b.start();
    await world.run(60_000);
    same(world, a, b);
    assert.equal(b.storeDisk.tables.missing.size, 0);
  }
});

test("on a disk that folds case, a rename that changes only the case syncs", async () => {
  for (const refuses of [true, false]) {
    const { world, a, b } = await pair(
      { behaviour: { foldsCase: true }, assumptions: { renameRefusesExistingTarget: refuses } },
      { "Note.md": "text", "dir/x.md": "x" },
    );
    same(world, a, b);
    a.io.userRename("Note.md", "note.md");
    await world.run(60_000);
    assert.deepEqual(Object.keys(b.files()), ["dir/x.md", "note.md"]);
    b.io.userRename("note.md", "NOTE.md");
    await world.run(60_000);
    same(world, a, b);
    assert.deepEqual(Object.keys(a.files()), ["NOTE.md", "dir/x.md"]);
  }
});

test("a file of another spelling is never overwritten, and nothing spins", async () => {
  for (const refuses of [true, false]) {
    const { world, a, b } = await pair(
      {
        behaviour: { foldsCase: true, renameOntoExisting: "replaces" },
        assumptions: { renameRefusesExistingTarget: refuses },
        live: false,
      },
      {},
    );
    // B writes its own file while a file of another spelling arrives.
    b.io.seed("clash.md", "B's own");
    a.io.userSave("Clash.md", "A's");
    await world.run(600_000);
    assert.equal(b.io.text("clash.md"), "B's own");
    assert.ok(b.notices.withheldFiles.some((file) => file.reason === "name-clash"));
    assert.deepEqual(b.stopped, []);
    const applies = b.log.count("intent-io-failed");
    assert.ok(applies > 0 && applies < 60, `${applies} tries in 10 minutes`);
    // The user renames their file out of the way: the arriving one lands.
    b.io.userRename("clash.md", "mine.md");
    await world.run(600_000);
    const files = Object.values(b.files());
    assert.ok(files.includes("A's") && files.includes("B's own"), JSON.stringify(b.files()));
  }
});

test("a folder of another spelling is not written into", async () => {
  const { world, a, b } = await pair({ behaviour: { foldsCase: true }, live: false }, {});
  b.io.seed("Dir/own.txt", "own");
  a.io.userSave("dir/new.md", "new");
  await world.run(600_000);
  assert.ok(b.notices.withheldFiles.some((file) => file.reason === "folder-clash"));
  assert.equal(b.io.text("Dir/own.txt"), "own");
  assert.deepEqual(b.stopped, []);
});

test("names this platform cannot store stay on the server and are never deleted", async () => {
  const { world, a, b } = await pair(
    { platform: "windows" },
    { "what?.md": "q", "con.md": "c", "fine.md": "f", "trail./x.md": "t" },
  );
  await world.run(60_000);
  assert.deepEqual(b.files(), { "fine.md": "f" });
  assert.equal(b.storeDisk.tables.exclusions.size, 3);
  assert.equal(Object.keys(world.server.files()).length, 4);
  assert.equal(Object.keys(a.files()).length, 4);
});

test("hidden files and the hidden folder are neither listed nor sent", async () => {
  const { world, a } = await pair({}, { "n.md": "n" });
  a.io.seed(".obsidian/app.json", "{}");
  a.io.seed("sub/.hidden/x.md", "x");
  a.io.outsideWrite(".trash/y.md", "y");
  a.kill();
  a.start();
  await world.run(60_000);
  assert.deepEqual(world.server.files(), { "n.md": "n" });
  a.io.userRename("n.md", ".trash/n.md");
  await world.run(60_000);
  assert.deepEqual(world.server.files(), {}, "moving a file out of the vault is a delete");
});

/** The rules of the plugin: what `localOnly` names stays on its device. */
const localRules = (settingsFolder: string): VaultPaths =>
  new VaultPaths((path) => localOnly(path, { settingsFolder }) !== null);

test("what a system writes by itself, and a renamed settings folder, are never sent or taken", async () => {
  const world = new World();
  const a = world.device("A");
  const b = world.device("B", { paths: () => localRules("config") });
  // A is an older device that sent such files as if they were notes.
  a.io.seed("Thumbs.db", "A's thumbs");
  a.io.seed("pictures/desktop.ini", "A's ini");
  a.io.seed("n.md", "n");
  const own = {
    "Thumbs.db": "B's thumbs",
    "desktop.ini": "B's ini",
    "work/~$Report.docx": "lock",
    "config/app.json": "{}",
    "config/plugins/x/data.json": "{}",
  };
  for (const [path, text] of Object.entries(own)) b.io.seed(path, text);
  b.io.seed("mine.md", "mine");
  a.start();
  await world.run(60_000);
  b.start();
  await world.run(60_000);
  assert.deepEqual(world.server.files(), {
    "Thumbs.db": "A's thumbs",
    "mine.md": "mine",
    "n.md": "n",
    "pictures/desktop.ini": "A's ini",
  });
  // B holds its own, untouched, and took none of A's.
  for (const [path, text] of Object.entries(own)) assert.equal(b.io.text(path), text, path);
  assert.equal(b.io.text("pictures/desktop.ini"), null);
  assert.equal(b.io.text("n.md"), "n");
  // A change or a delete of such a file here is this device's own business.
  b.io.userSave("Thumbs.db", "B's thumbs, newer");
  b.io.userDelete("desktop.ini");
  b.io.userSave("config/workspace.json", "{}");
  await world.run(60_000);
  b.kill();
  b.start();
  await world.run(60_000);
  assert.equal(world.server.files()["Thumbs.db"], "A's thumbs");
  assert.equal(Object.keys(world.server.files()).length, 4);
  assert.equal(b.io.text("Thumbs.db"), "B's thumbs, newer");
  assert.deepEqual(b.stopped, []);
});

test("a file this device synced before the rule knew it is kept here and on the server", async () => {
  const world = new World();
  let rules: (() => VaultPaths) | undefined;
  const a = world.device("A");
  const b = world.device("B", { paths: () => rules?.() ?? (new NfcPathPolicy() as never) });
  b.io.seed("Thumbs.db", "thumbs");
  b.io.seed("n.md", "n");
  // A is an older device that holds the file as a note. No device of today takes such a file from
  // the server, whatever its rules say (security review, finding S1).
  a.io.seed("Thumbs.db", "thumbs");
  a.start();
  b.start();
  await world.run(60_000);
  assert.equal(world.server.files()["Thumbs.db"], "thumbs");
  // The plugin is updated: the next start has the rule.
  b.kill();
  rules = () => localRules(".obsidian");
  b.start();
  await world.run(60_000);
  b.io.userSave("Thumbs.db", "thumbs, changed here");
  b.io.userSave("n.md", "n2");
  await world.run(60_000);
  assert.equal(b.io.text("Thumbs.db"), "thumbs, changed here", "this device's file is its own");
  assert.equal(world.server.files()["Thumbs.db"], "thumbs", "no delete and no edit was sent");
  assert.equal(world.server.files()["n.md"], "n2");
  assert.equal(a.io.text("Thumbs.db"), "thumbs");
  // The older device deletes it: this device's own file stays.
  a.io.userDelete("Thumbs.db");
  await world.run(60_000);
  assert.equal(b.io.text("Thumbs.db"), "thumbs, changed here");
  assert.deepEqual(b.stopped, []);
});

test("a file of such a name that an older device sends later is not taken either", async () => {
  const world = new World();
  const a = world.device("A");
  const b = world.device("B", { paths: () => localRules(".obsidian") });
  a.start();
  b.start();
  await world.run(60_000);
  a.io.userSave("pictures/desktop.ini", "A's ini");
  await world.run(60_000);
  assert.equal(world.server.files()["pictures/desktop.ini"], "A's ini");
  assert.equal(b.io.text("pictures/desktop.ini"), null);
});
