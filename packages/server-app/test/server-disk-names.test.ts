/**
 * The server's own disk is a platform too (specs/004-path-rules, rules 6 and 7, request R7). A server
 * on Windows cannot hold `Re: plan.md`, `CON.md` or `note.` as a plain file. Such a file is whole in
 * the content store, syncs as any other, and the owner is told once and plainly. On a disk that can
 * hold these names, each is an ordinary plain file.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { startApp, until } from "./support/app.js";
import { dataDirectory, openOn, plainFiles } from "./support/disk.js";
import { HeadlessDevice } from "./support/headless-device.js";

const WINDOWS = process.platform === "win32";
const LONG = `deep/${"d".repeat(120)}/${"e".repeat(120)}/${"f".repeat(60)}.md`;
/** Names a Windows disk cannot hold, a path longer than its old limit, and a plain name. */
const HARD = ["Re: plan.md", "CON.md", "note.", "folder/aux.tar.gz", "what?.md"];
const NAMES = [...HARD, LONG, "plain.md"];

const settled = (one: HeadlessDevice): boolean => {
  const statuses = one.status.received().filter((record) => record.kind === "status");
  const last = statuses.at(-1);
  return one.queueLength() === 0 && last?.kind === "status" && last.state === "synced";
};

const textOf = (name: string): string => `the text of ${name.slice(0, 20)}\n`;

test("names the server's disk cannot hold sync, survive a restart, and the owner is told once", async (t) => {
  const directory = dataDirectory();
  let app = await startApp(t, { storage: openOn(directory) });
  const [first, second] = [await app.pair(), await app.pair()];
  const a = new HeadlessDevice(app.url, first);
  const b = new HeadlessDevice(app.url, second);
  t.after(() => {
    a.end();
    b.end();
  });
  a.start();
  await a.listen();
  b.start();
  await b.listen();
  for (const name of NAMES) a.save(name, textOf(name));
  await until(
    () => settled(a) && settled(b) && NAMES.every((name) => b.text(name) === textOf(name)),
    "the other device has every file",
  );
  const held = (): string[] => [...plainFiles(directory).keys()].sort();
  const plain = WINDOWS ? [LONG, "plain.md"] : NAMES;
  await until(() => held().length === plain.length, "the plain files are written");
  assert.deepEqual(held(), [...plain].sort(), "what the disk can hold is there as a plain file");
  const summary = (): unknown => {
    const found = app.storage.overview?.summary("notes");
    return [found?.files, found?.pendingPlainChanges, found?.openFindings];
  };
  assert.deepEqual(
    summary(),
    [NAMES.length, 0, 0],
    "no change waits, and nothing is called missing",
  );

  const alerts = (): { kind: string; path?: string; message?: string }[] =>
    (app.storage.overview?.alerts(100) ?? []).map(({ alert }) => alert as { kind: string });
  if (WINDOWS) {
    assert.deepEqual(
      alerts()
        .map((alert) => `${alert.kind} ${alert.path}`)
        .sort(),
      HARD.map((name) => `name-not-on-server-disk ${name}`).sort(),
      "one word to the owner for each name, and none for the others",
    );
    const colon = alerts().find((alert) => alert.path === "Re: plan.md");
    assert.match(
      String(colon?.message),
      /"Re: plan.md" cannot exist on Windows, because .* contains ":"/,
    );
    assert.match(String(colon?.message), /Nothing was lost/);
    const device = alerts().find((alert) => alert.path === "CON.md");
    assert.match(String(device?.message), /"CON" is the name of a device/);
  } else {
    assert.deepEqual(alerts(), []);
  }

  // An edit of such a file travels, and says nothing again.
  a.save("Re: plan.md", "edited\n");
  await until(() => b.text("Re: plan.md") === "edited\n", "the edit reached the other device");
  assert.equal(alerts().length, WINDOWS ? HARD.length : 0);

  // A stop and a start: the vault serves, and a new device gets every file.
  a.end();
  b.end();
  await app.stop();
  app = await startApp(t, { storage: openOn(directory) });
  assert.equal(app.app.driver.phase().kind, "serving");
  assert.deepEqual(summary(), [NAMES.length, 0, 0]);
  assert.equal(alerts().length, WINDOWS ? HARD.length : 0, "a restart tells nothing twice");
  const c = new HeadlessDevice(app.url, await app.pair());
  t.after(() => c.end());
  c.start();
  await c.listen();
  await until(() => settled(c) && c.paths().length === NAMES.length, "a new device has every file");
  assert.equal(c.text("Re: plan.md"), "edited\n");
  for (const name of NAMES.slice(1)) assert.equal(c.text(name), textOf(name), name);

  // A rename to a name the disk can hold brings the plain copy, and one back takes it away again.
  c.rename("CON.md", "console.md");
  await until(() => plainFiles(directory).get("console.md") === textOf("CON.md"), "renamed");
  c.rename("plain.md", "plain: two.md");
  await until(
    () => settled(c) && !plainFiles(directory).has("plain.md"),
    "the plain copy left with the name",
  );
  if (WINDOWS) assert.equal(plainFiles(directory).has("plain: two.md"), false);
  else assert.equal(plainFiles(directory).get("plain: two.md"), textOf("plain.md"));
  c.remove("note.");
  await until(() => settled(c) && app.storage.overview?.summary("notes").files === 6, "deleted");
  assert.deepEqual(summary(), [NAMES.length - 1, 0, 0]);
  assert.deepEqual(app.storage.overview?.findings("notes"), []);
  assert.equal(app.crashes.count, 0);
  assert.equal(alerts().filter((alert) => alert.path === "plain: two.md").length, WINDOWS ? 1 : 0);
});
