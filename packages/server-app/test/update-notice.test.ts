/**
 * The update check as the server offers it (spec 011): its settings, the commands that fit how the
 * server was started, and what the admin page is told and may ask, over real HTTP.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { ConfigError, loadConfig, settingWarnings } from "#src/config.js";
import { ownerCommands, TRY_FOLDER, TRY_PORT } from "#src/how-it-runs.js";
import { OLD_SETTING_PREFIX } from "#src/old-names.js";
import { AdminBrowser, PASSWORD, startAdmin, startFresh } from "./support/admin.js";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));

/** The two settings under the name of before the rename, which the server still reads. */
const OLD_UPDATE_CHECK = `${OLD_SETTING_PREFIX}UPDATE_CHECK`;
const OLD_RUNS_IN = `${OLD_SETTING_PREFIX}RUNS_IN`;

// Settings

test("the update check is on unless the setting says no, under the new name or the old one", () => {
  assert.equal(loadConfig({}).updateCheck, true);
  for (const [value, on] of [
    ["yes", true],
    ["on", true],
    ["no", false],
    ["off", false],
    ["", true],
  ] as const) {
    assert.equal(loadConfig({ ITSYNCS_UPDATE_CHECK: value }).updateCheck, on, value);
    assert.equal(loadConfig({ [OLD_UPDATE_CHECK]: value }).updateCheck, on, `old ${value}`);
  }
  // The new name wins, and the old one is named in one plain sentence.
  const both = { [OLD_UPDATE_CHECK]: "yes", ITSYNCS_UPDATE_CHECK: "no" };
  assert.equal(loadConfig(both).updateCheck, false);
  assert.deepEqual(settingWarnings({ [OLD_UPDATE_CHECK]: "no" }), [
    `${OLD_UPDATE_CHECK} is the old name; use ITSYNCS_UPDATE_CHECK.`,
  ]);
  for (const value of ["maybe", "true", "0", "NO"]) {
    assert.throws(
      () => loadConfig({ ITSYNCS_UPDATE_CHECK: value }),
      (cause) =>
        cause instanceof ConfigError &&
        /ITSYNCS_UPDATE_CHECK must be yes or no/.test(cause.message),
      value,
    );
  }
});

test("GitHub is asked unless a test names a stand-in, which is this machine and nothing else", () => {
  assert.equal(loadConfig({}).updateCheckTestUrl, null);
  const here = "http://127.0.0.1:4010/repos/raiz-toff/ItSyncs/releases/latest";
  assert.equal(loadConfig({ ITSYNCS_UPDATE_CHECK_TEST_URL: here }).updateCheckTestUrl, here);
  for (const other of [
    "https://api.github.com.evil.example/latest",
    "https://example.com/latest",
    "http://example.com/latest",
    "http://192.168.1.10:4010/latest",
    "http://localhost.evil.example/latest",
    "http://127.0.0.1.evil.example/latest",
    "http://user:secret@127.0.0.1:4010/latest",
    "https://127.0.0.1:4010/latest",
    "file:///etc/passwd",
    "127.0.0.1:4010",
  ]) {
    assert.throws(
      () => loadConfig({ ITSYNCS_UPDATE_CHECK_TEST_URL: other }),
      (cause) => cause instanceof ConfigError,
      other,
    );
  }
});

test("how the server was started is one of three, and directly when nothing says so", () => {
  assert.equal(loadConfig({}).runsIn, "direct");
  for (const value of ["docker", "try", "direct"] as const) {
    assert.equal(loadConfig({ ITSYNCS_RUNS_IN: value }).runsIn, value);
    assert.equal(loadConfig({ [OLD_RUNS_IN]: value }).runsIn, value);
  }
  assert.throws(() => loadConfig({ ITSYNCS_RUNS_IN: "podman" }), ConfigError);
});

// The three signals, and the commands they give

test("in Docker the commands go through docker exec", () => {
  const config = loadConfig({ ITSYNCS_RUNS_IN: "docker" });
  assert.deepEqual(ownerCommands(config), {
    runsIn: "docker",
    setupCode: "docker exec itsyncs setup-code",
    resetCode: "docker exec itsyncs reset-code",
    backup: "docker exec itsyncs itsyncs backup",
    start: null,
    withData: false,
  });
});

test("started directly, the commands are the server's own", () => {
  assert.deepEqual(ownerCommands(loadConfig({})), {
    runsIn: "direct",
    setupCode: "itsyncs setup-code",
    resetCode: "itsyncs reset-code",
    backup: "itsyncs backup",
    start: null,
    withData: false,
  });
});

test("in a try the commands are the try's, with its port and a word about its data folder", () => {
  const home = path.resolve("/home/ana");
  const usual = path.join(home, TRY_FOLDER, "data");
  const tried = (env: Record<string, string>) =>
    ownerCommands(loadConfig({ ITSYNCS_RUNS_IN: "try", ITSYNCS_DATA_DIR: usual, ...env }), home);
  assert.deepEqual(tried({ ITSYNCS_LISTEN: "127.0.0.1:8080" }), {
    runsIn: "try",
    setupCode: "node dist/try/server.mjs setup-code",
    resetCode: "node dist/try/server.mjs reset-code",
    backup: "node dist/try/server.mjs backup",
    start: "node dist/try/server.mjs start",
    withData: false,
  });
  assert.deepEqual(tried({ ITSYNCS_LISTEN: "127.0.0.1:8123" }), {
    runsIn: "try",
    setupCode: "node dist/try/server.mjs setup-code --port 8123",
    resetCode: "node dist/try/server.mjs reset-code --port 8123",
    backup: "node dist/try/server.mjs backup --port 8123",
    start: "node dist/try/server.mjs start --port 8123",
    withData: false,
  });
  // Another data folder is said, and not named: a person who is not signed in sees these.
  const elsewhere = tried({ ITSYNCS_DATA_DIR: path.join(home, "secret place", "data") });
  assert.equal(elsewhere.withData, true);
  assert.doesNotMatch(JSON.stringify(elsewhere), /secret place|ana/);
});

test("the image and the try say how they run, with the words the server reads", () => {
  const docker = readFileSync(path.join(ROOT, "packages/server-app/docker/Dockerfile"), "utf8");
  assert.match(docker, /^ENV [^#]*\bITSYNCS_RUNS_IN=docker\b/ms);
  const tried = readFileSync(path.join(ROOT, "tools/try/server.mjs"), "utf8");
  assert.match(tried, /ITSYNCS_RUNS_IN: "try"/);
  // What the try uses when nothing else is named is what the server takes for usual.
  assert.ok(tried.includes(`path.join(homedir(), "${TRY_FOLDER}")`));
  assert.ok(tried.includes(`values.port ?? ${TRY_PORT}`));
  assert.ok(tried.includes('path.join(home, "data")'));
});

// The page

interface FakeGitHub {
  readonly url: string;
  asked: number;
  tag: string;
}

async function fakeGitHub(t: TestContext, tag = "99.0.0"): Promise<FakeGitHub> {
  const fake: FakeGitHub = { url: "", asked: 0, tag };
  const server = http.createServer((_, response) => {
    fake.asked += 1;
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ tag_name: fake.tag, name: "<b>hello</b>", draft: false }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  Object.assign(fake, { url: `http://127.0.0.1:${port}/repos/raiz-toff/ItSyncs/releases/latest` });
  return fake;
}

const running = (): string =>
  (
    JSON.parse(readFileSync(path.join(ROOT, "packages/server-app/package.json"), "utf8")) as {
      version: string;
    }
  ).version;

const updateOf = async (browser: AdminBrowser): Promise<Record<string, unknown>> =>
  ((await browser.get("settings")).body as { update: Record<string, unknown> }).update;

test("the running version is the one the release tooling writes into the server's package", () => {
  const places = readFileSync(path.join(ROOT, "tools/release/version.mjs"), "utf8");
  assert.match(places, /packages\/server-app\/package\.json\s+"version": what the server says/);
  assert.match(running(), /^\d+\.\d+\.\d+$/);
});

test("Settings tells the version, the check and the commands; Check now asks once", async (t) => {
  const fake = await fakeGitHub(t);
  const app = await startAdmin(t, {
    env: { ITSYNCS_UPDATE_CHECK: "yes", ITSYNCS_UPDATE_CHECK_TEST_URL: fake.url },
  });
  const { browser } = app;
  assert.deepEqual(await updateOf(browser), {
    current: running(),
    check: "on",
    checkedAt: null,
    result: null,
    latest: null,
    releasePage: null,
    dismissed: false,
    runsIn: "direct",
    setupCode: "itsyncs setup-code",
    resetCode: "itsyncs reset-code",
    backup: "itsyncs backup",
    start: null,
    withData: false,
  });
  assert.equal(fake.asked, 0, "the start asked nothing");

  const mark = (await browser.get("changes")).body.mark;
  const checked = await browser.post("update-check");
  assert.deepEqual([checked.status, checked.body], [200, { kind: "done" }]);
  assert.equal(fake.asked, 1);
  assert.notEqual((await browser.get("changes")).body.mark, mark, "the page loads again");
  const update = await updateOf(browser);
  assert.equal(update.result, "newer");
  assert.equal(update.latest, "99.0.0");
  assert.equal(update.releasePage, "https://github.com/raiz-toff/ItSyncs/releases/tag/99.0.0");
  assert.equal(typeof update.checkedAt, "string");
  assert.doesNotMatch(JSON.stringify(update), /hello/);

  // A moment later nothing is asked again, and the page is told so.
  const again = await browser.post("update-check");
  assert.deepEqual(again.body, { kind: "refused", reason: "too-soon" });
  assert.equal(fake.asked, 1);

  // A newer version is information. Nothing waits for the owner, and no alert is made.
  const attention = (await browser.get("attention")).body as Record<string, unknown[]>;
  assert.deepEqual([attention.holds, attention.findings, attention.alerts], [[], [], []]);
  const lines = app.lines.map((line) => JSON.parse(line) as { level: string; code: string });
  assert.deepEqual(
    lines.filter((line) => line.code.startsWith("update-check")).map((line) => line.level),
    ["info"],
  );
});

test("the notice is hidden for the version found, and shown again when asked", async (t) => {
  const fake = await fakeGitHub(t);
  const { browser } = await startAdmin(t, {
    env: { ITSYNCS_UPDATE_CHECK: "yes", ITSYNCS_UPDATE_CHECK_TEST_URL: fake.url },
  });
  await browser.post("update-check");
  const other = await browser.post("update-dismiss", { version: "98.0.0", dismissed: true });
  assert.deepEqual([other.status, other.body.error], [404, "unknown-target"]);
  for (const body of [{}, { version: 99, dismissed: true }, { version: "99.0.0" }]) {
    assert.equal((await browser.post("update-dismiss", body)).status, 400);
  }
  const hidden = await browser.post("update-dismiss", { version: "99.0.0", dismissed: true });
  assert.deepEqual([hidden.status, hidden.body], [200, { kind: "done" }]);
  assert.equal((await updateOf(browser)).dismissed, true);
  await browser.post("update-dismiss", { version: "99.0.0", dismissed: false });
  assert.equal((await updateOf(browser)).dismissed, false);
});

test("the switch on the page turns the check off and on with no restart", async (t) => {
  const fake = await fakeGitHub(t);
  const { browser } = await startAdmin(t, {
    env: { ITSYNCS_UPDATE_CHECK: "yes", ITSYNCS_UPDATE_CHECK_TEST_URL: fake.url },
  });
  await browser.post("update-check");
  assert.equal(fake.asked, 1);
  assert.deepEqual((await browser.post("update-switch", { on: false })).body, { kind: "done" });
  const off = await updateOf(browser);
  assert.deepEqual([off.check, off.result, off.latest, off.checkedAt], ["off", null, null, null]);
  assert.deepEqual((await browser.post("update-check")).body, { kind: "refused", reason: "off" });
  assert.equal(fake.asked, 1, "nothing is asked while it is off");
  assert.equal((await browser.post("update-switch", { on: "yes" })).status, 400);
  assert.deepEqual((await browser.post("update-switch", { on: true })).body, { kind: "done" });
  assert.equal((await updateOf(browser)).check, "on");
});

test("turned off by the setting: the page cannot turn it on, and nobody is asked", async (t) => {
  const fake = await fakeGitHub(t);
  const { browser } = await startAdmin(t, {
    env: { ITSYNCS_UPDATE_CHECK: "no", ITSYNCS_UPDATE_CHECK_TEST_URL: fake.url },
  });
  assert.equal((await updateOf(browser)).check, "off-by-setting");
  assert.deepEqual((await browser.post("update-switch", { on: true })).body, {
    kind: "refused",
    reason: "off-by-setting",
  });
  assert.deepEqual((await browser.post("update-check")).body, { kind: "refused", reason: "off" });
  assert.equal((await updateOf(browser)).check, "off-by-setting");
  assert.equal(fake.asked, 0);
});

test("nobody who is not signed in may ask, turn or hide anything", async (t) => {
  const fake = await fakeGitHub(t);
  const app = await startAdmin(t, {
    env: { ITSYNCS_UPDATE_CHECK: "yes", ITSYNCS_UPDATE_CHECK_TEST_URL: fake.url },
  });
  const stranger = new AdminBrowser(app.url);
  for (const route of ["update-check", "update-switch", "update-dismiss"]) {
    assert.equal((await stranger.post(route, { on: false })).status, 401, route);
  }
  assert.equal(fake.asked, 0);
  assert.equal((await updateOf(app.browser)).check, "on");
});

test("the first start and the sign-in page name the command that fits how the server runs", async (t) => {
  for (const [runsIn, setup, reset] of [
    ["docker", "docker exec itsyncs setup-code", "docker exec itsyncs reset-code"],
    ["direct", "itsyncs setup-code", "itsyncs reset-code"],
    ["try", "node dist/try/server.mjs setup-code", "node dist/try/server.mjs reset-code"],
  ] as const) {
    const app = await startFresh(t, { env: { ITSYNCS_RUNS_IN: runsIn } });
    const first = (await app.browser.get("session")).body;
    assert.deepEqual([first.state, first.command, first.runsIn], ["first-start", setup, runsIn]);
    const code = app.app.admin?.setupCode();
    await app.browser.post("setup", { code, password: PASSWORD });
    const out = (await new AdminBrowser(app.url).get("session")).body;
    assert.deepEqual([out.state, out.resetCommand, out.runsIn], ["signed-out", reset, runsIn]);
    await app.stop();
  }
});

test("Settings names the backup command that fits how the server runs, with the check on or off", async (t) => {
  // The backup is made while the server runs. The page shows the command for it, not a stop and a copy.
  const backupOf = async (env: Record<string, string>): Promise<unknown> => {
    const app = await startAdmin(t, { env });
    const { backup } = (await app.browser.get("settings")).body as { backup: unknown };
    await app.stop();
    return backup;
  };
  assert.deepEqual(await backupOf({ ITSYNCS_RUNS_IN: "docker" }), {
    command: "docker exec itsyncs itsyncs backup",
    runsIn: "docker",
    withData: false,
  });
  assert.deepEqual(await backupOf({}), {
    command: "itsyncs backup",
    runsIn: "direct",
    withData: false,
  });
  // A try with a data folder of its own: the page is told so, and the folder is not named.
  assert.deepEqual(await backupOf({ ITSYNCS_RUNS_IN: "try" }), {
    command: "node dist/try/server.mjs backup",
    runsIn: "try",
    withData: true,
  });
  // It does not depend on the update check.
  assert.deepEqual(await backupOf({ ITSYNCS_RUNS_IN: "docker", ITSYNCS_UPDATE_CHECK: "no" }), {
    command: "docker exec itsyncs itsyncs backup",
    runsIn: "docker",
    withData: false,
  });
});
