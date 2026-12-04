/**
 * A server that kept its files under the stand-in path rules is started with the real ones
 * (specs/004-path-rules, rule 13). Two files whose names became one name are parted by an ordinary
 * move, which every device sees as a rename, and the owner is told which two files they were.
 */
import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import type { Paired } from "./support/app.js";
import { type RunningApp, startApp, until } from "./support/app.js";
import { dataDirectory, openOn, plainFiles } from "./support/disk.js";
import { type DeviceHome, HeadlessDevice } from "./support/headless-device.js";
import { asJournal3, standInRules } from "./support/stand-in.js";

const settled = (one: HeadlessDevice): boolean => {
  const statuses = one.status.received().filter((record) => record.kind === "status");
  const last = statuses.at(-1);
  return one.queueLength() === 0 && last?.kind === "status" && last.state === "synced";
};

interface Before {
  readonly directory: string;
  readonly paired: Paired;
  readonly home: DeviceHome;
}

/** An older server and an older device, with two files that are one name under the real rules. */
async function olderServerWithTwoStreets(t: TestContext): Promise<Before> {
  const directory = dataDirectory();
  const old = standInRules();
  const app = await startApp(t, {
    storage: openOn(directory, { paths: old.paths }),
    rules: old,
  });
  const paired = await app.pair();
  const device = new HeadlessDevice(app.url, paired, { rules: old });
  device.start();
  await device.listen();
  await until(() => settled(device), "the older device has synced");
  for (const [name, text] of [
    ["Straße.md", "the street, written first\n"],
    ["STRASSE.md", "THE STREET, written second\n"],
    ["emoji/\u2764\ufe0f.md", "a heart\n"],
    ["plain.md", "plain\n"],
  ] as const) {
    device.save(name, text);
    await until(() => plainFiles(directory).get(name) === text, `the server holds ${name}`);
  }
  await until(() => settled(device), "the older device has sent everything");
  device.end();
  await app.stop();
  // From here on the folder is what a server with stand-in rules left behind.
  asJournal3(directory);
  return { directory, paired, home: device.home };
}

const RENAMED = "STRASSE (same name 2).md";

function assertParted(directory: string, app: RunningApp): void {
  const files = plainFiles(directory);
  assert.deepEqual(
    [...files.keys()].sort(),
    [RENAMED, "Straße.md", "emoji/\u2764\ufe0f.md", "plain.md"].sort(),
    "every file is there once, and the newer street has its new name",
  );
  assert.equal(
    files.get("Straße.md"),
    "the street, written first\n",
    "the older file kept its name",
  );
  assert.equal(files.get(RENAMED), "THE STREET, written second\n", "the newer file kept its text");
  const alerts = app.storage.overview?.alerts(100) ?? [];
  const told = alerts.map(({ alert }) => alert as { kind: string; message?: string });
  assert.deepEqual(
    told.map((alert) => alert.kind),
    ["same-name-renamed"],
    "the owner is told once",
  );
  assert.match(String(told[0]?.message), /"Straße.md" and "STRASSE.md"/, "both files are named");
  assert.match(String(told[0]?.message), /renamed to "STRASSE \(same name 2\).md"/);
  assert.equal(app.storage.names?.waiting().length, 0, "nothing waits any more");
}

test("two files that became one name are parted by a move every device sees, and the owner is told", async (t) => {
  const { directory, paired, home } = await olderServerWithTwoStreets(t);
  const app = await startApp(t, { storage: openOn(directory) });
  // The move was made before the server let any device in.
  assertParted(directory, app);

  // The device still runs the older rules. It sees an ordinary rename.
  const device = new HeadlessDevice(app.url, paired, { rules: standInRules(), home });
  t.after(() => device.end());
  device.start();
  await device.listen();
  await until(() => device.text(RENAMED) !== null && settled(device), "the device has the rename");
  assert.deepEqual(
    [...device.paths()].sort(),
    [RENAMED, "Straße.md", "emoji/\u2764\ufe0f.md", "plain.md"].sort(),
    "nothing is lost, deleted or there twice on the device",
  );
  assert.equal(device.text("Straße.md"), "the street, written first\n");
  assert.equal(device.text(RENAMED), "THE STREET, written second\n");
  assert.deepEqual(device.refused, []);

  // Both files go on syncing as two files.
  device.save("Straße.md", "the street, edited\n");
  device.save(RENAMED, "THE STREET, edited\n");
  await until(
    () =>
      plainFiles(directory).get("Straße.md") === "the street, edited\n" &&
      plainFiles(directory).get(RENAMED) === "THE STREET, edited\n",
    "both edits reached the server, each in its own file",
  );
  assert.equal(plainFiles(directory).size, 4);
  assert.equal(app.crashes.count, 0);
});

test("a server stopped between the new keys and the move makes the move at its next start", async (t) => {
  const { directory, paired, home } = await olderServerWithTwoStreets(t);
  // The keys are converted here, and the process ends before any move.
  const first = openOn(directory);
  const waiting = first.names?.waiting() ?? [];
  assert.deepEqual(
    waiting.map(({ from, to, keeps, state }) => ({ from, to, keeps, state })),
    [{ from: "STRASSE.md", to: RENAMED, keeps: "Straße.md", state: "waiting" }],
  );
  assert.deepEqual(first.overview?.alerts(100), [], "nothing is said before it is true");
  await first.close();
  assert.ok(plainFiles(directory).has("STRASSE.md"), "no file was touched yet");

  const app = await startApp(t, { storage: openOn(directory) });
  assertParted(directory, app);
  await app.stop();

  // A third start finds nothing to do and says nothing twice.
  const again = await startApp(t, { storage: openOn(directory) });
  assertParted(directory, again);
  const device = new HeadlessDevice(again.url, paired, { home });
  t.after(() => device.end());
  device.start();
  await device.listen();
  await until(() => device.text(RENAMED) !== null && settled(device), "the device has the rename");
  assert.equal(device.paths().length, 4);
});
