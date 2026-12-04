/** Until there is an admin nothing syncs, and an admin whose data is gone is never made anew by itself. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { REQUEST_KINDS } from "@obsidockd/protocol";
import { askControl } from "#src/control.js";
import { AdminBrowser, CHEAP, PASSWORD, raw, startAdmin, startFresh } from "./support/admin.js";
import { type RunningApp, startApp, until } from "./support/app.js";
import { dataDirectory, openOn, plainFiles } from "./support/disk.js";
import { HeadlessDevice } from "./support/headless-device.js";
import { freePort, ServerProcess } from "./support/server-process.js";

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));

const reopen = (
  t: TestContext,
  directory: string,
  env: Record<string, string> = {},
): Promise<RunningApp> =>
  startApp(t, {
    storage: openOn(directory, { resetAdmin: env.ITSYNCS_RESET_ADMIN === "yes" }),
    scryptCost: CHEAP,
    env: { ITSYNCS_WITHOUT_ADMIN: "no", ...env },
  });

const statusOf = async (app: RunningApp): Promise<Record<string, unknown>> =>
  (await askControl(app.config.controlSocket, "GET", "/status")).body as Record<string, unknown>;

async function upgradeStatus(url: string): Promise<number> {
  const { hostname, port } = new URL(url);
  return new Promise((resolve, reject) => {
    const request = http.request({
      hostname,
      port,
      path: "/sync/live",
      agent: false,
      headers: {
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": Buffer.alloc(16).toString("base64"),
      },
    });
    request.on("response", (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.on("upgrade", (_response, socket) => {
      socket.destroy();
      resolve(101);
    });
    request.on("error", reject);
    request.end();
  });
}

test("before the first admin no device joins or syncs, by any route, and then all do", async (t) => {
  const app = await startFresh(t);
  const body = JSON.stringify({ kind: "x" });
  for (const route of ["pair", ...REQUEST_KINDS.map((kind) => `sync/${kind}`)]) {
    const answer = await raw(`${app.url}/${route}`, {
      method: "POST",
      body,
      headers: { "content-type": "application/json" },
    });
    assert.deepEqual([answer.status, answer.body.error], [503, "setup-first"], route);
    assert.match(String(answer.body.message), /^Set up the server first/);
    assert.equal(answer.headers["retry-after"], "60");
  }
  assert.equal(await upgradeStatus(app.url), 503);
  const asked = await askControl(app.config.controlSocket, "POST", "/pair", { vault: "notes" });
  assert.deepEqual([asked.status, asked.body], [409, { error: "setup-first" }]);
  const before = await statusOf(app);
  assert.deepEqual([before.admin, before.sync], ["first-start", "setup-first"]);
  assert.ok(app.lines.join("").includes("sync-waits-for-first-start"));
  assert.equal((await raw(`${app.url}/healthz`)).status, 200, "the container is healthy");

  const code = app.app.admin?.setupCode();
  await app.browser.post("setup", { code, password: PASSWORD });
  const after = await statusOf(app);
  assert.deepEqual([after.admin, after.sync], ["ready", "open"]);
  assert.equal(await upgradeStatus(app.url), 101);
  const device = new HeadlessDevice(app.url, await app.pair());
  t.after(() => device.end());
  device.start();
  device.save("a.md", "after the first start");
  await until(() => plainFiles(app.directory).has("a.md"), "it syncs");
});

test("with ITSYNCS_WITHOUT_ADMIN=yes devices sync, and the server says so each time", async (t) => {
  const app = await startFresh(t, { env: { ITSYNCS_WITHOUT_ADMIN: "yes" } });
  assert.ok(app.lines.join("").includes("runs-without-admin"));
  const status = await statusOf(app);
  assert.deepEqual([status.admin, status.sync, status.withoutAdmin], ["first-start", "open", true]);
  assert.equal((await app.pair()).vault, "notes");
  // The first start stays open, and afterwards the setting says nothing any more.
  const code = app.app.admin?.setupCode();
  assert.equal((await app.browser.post("setup", { code, password: PASSWORD })).status, 200);
  assert.equal((await statusOf(app)).withoutAdmin, undefined);
  await app.stop();
  const again = await reopen(t, app.directory);
  assert.equal((await statusOf(again)).sync, "open");
});

/** The server of a test on one port, so that its devices find it again. */
async function onOnePort(t: TestContext) {
  const env = { ITSYNCS_LISTEN: `127.0.0.1:${await freePort()}` };
  const app = await startAdmin(t, { env });
  const paired = await app.pair();
  const device = new HeadlessDevice(app.url, paired);
  t.after(() => device.end());
  device.start();
  device.save("a.md", "one");
  await until(() => plainFiles(app.directory).has("a.md"), "it syncs");
  await until(() => device.queueLength() === 0, "it is acknowledged");
  const file = path.join(app.directory, "db", "admin.sqlite");
  return {
    app,
    device,
    paired,
    file,
    files: () => plainFiles(app.directory),
    lose: () => {
      for (const end of ["", "-wal", "-shm"]) rmSync(`${file}${end}`, { force: true });
    },
    again: (more: Record<string, string> = {}) => reopen(t, app.directory, { ...env, ...more }),
  };
}

/** The user opens the app again and again until it is so. */
async function coming(device: HeadlessDevice, check: () => boolean, what: string): Promise<void> {
  let turn = 0;
  await until(
    () => {
      if (turn++ % 100 === 0) device.returnToApp();
      return check();
    },
    what,
    60_000,
  );
}

test("the admin's file is gone: no first start, no change, and the paired devices sync on", async (t) => {
  const { app, device, file, files, lose, again } = await onOnePort(t);
  await app.stop();
  for (const gone of ["deleted", "emptied"]) {
    lose();
    if (gone === "emptied") writeFileSync(file, "");
    const next = await again();
    assert.equal(next.app.admin, null);
    assert.ok(!next.lines.join("").includes("setup-code"));
    assert.equal((await askControl(next.config.controlSocket, "GET", "/setup-code")).status, 404);
    const told = await raw(`${next.url}/api/admin/session`);
    assert.deepEqual([told.status, told.body.error], [503, "admin-data-missing"]);
    const status = await statusOf(next);
    assert.deepEqual([status.admin, status.sync], ["admin-data-missing", "open"]);
    device.save(`${gone}.md`, gone);
    await coming(device, () => files().has(`${gone}.md`), "sync goes on");
    await next.stop();
    if (gone === "deleted") assert.ok(!existsSync(file), "nothing was made in its place");
    else assert.equal(readFileSync(file).length, 0);
  }
});

test("a reset needs both: the file gone and the setting. Devices then wait, and lose nothing", async (t) => {
  const { app, device, paired, files, lose, again } = await onOnePort(t);
  await app.stop();
  // The setting alone changes nothing.
  const kept = await again({ ITSYNCS_RESET_ADMIN: "yes" });
  assert.equal(kept.app.admin?.hasAdmin(), true);
  assert.equal(kept.app.admin?.setupCode(), null);
  assert.equal((await new AdminBrowser(kept.url).signIn()).status, 200);
  await kept.stop();

  lose();
  const next = await again({ ITSYNCS_RESET_ADMIN: "yes" });
  device.refused.length = 0;
  device.save("while-waiting.md", "kept on the device");
  device.save("a.md", "two");
  await coming(device, () => device.refused.length > 0, "the device was told to wait");
  assert.ok(device.refused.every((words) => words.startsWith("Set up the server first")));
  assert.ok(!files().has("while-waiting.md"));
  assert.equal(files().get("a.md"), "one");
  assert.equal(device.text("while-waiting.md"), "kept on the device");
  assert.ok(device.queueLength() > 0, "its changes wait");

  const browser = new AdminBrowser(next.url);
  assert.equal((await browser.get("session")).body.state, "first-start");
  const code = next.app.admin?.setupCode();
  const made = await browser.post("setup", { code, password: "another password" });
  assert.equal(made.status, 200);
  const sent = (): boolean => files().has("while-waiting.md") && files().get("a.md") === "two";
  await coming(device, sent, "both are sent now");
  assert.deepEqual([...files().keys()].sort(), ["a.md", "while-waiting.md"], "and no copies");
  const devices = (await browser.get("devices")).body.devices as { device: string }[];
  assert.deepEqual(
    devices.map((row) => row.device),
    [paired.device],
    "the device is still paired",
  );
});

test("a server that was never used needs no setting, and one stopped before its first admin goes on", async (t) => {
  const app = await startFresh(t);
  await app.stop();
  const again = await reopen(t, app.directory);
  assert.ok(again.app.admin?.setupCode());
  await again.stop();
  rmSync(path.join(app.directory, "db", "admin.sqlite"));
  const third = await reopen(t, app.directory);
  assert.ok(third.app.admin?.setupCode(), "there is nothing to protect");
});

test("the command says in words why there is no page, and how to choose a new password", async (t) => {
  const directory = dataDirectory();
  const server = new ServerProcess(directory, await freePort());
  t.after(() => server.kill());
  server.start();
  assert.ok(await server.serving(), server.stderr);
  await server.pair("a");
  await server.stop();
  rmSync(path.join(directory, "db", "admin.sqlite"));
  server.start();
  assert.ok(await server.serving(), server.stderr);
  assert.match(server.stderr, /admin\.sqlite is gone.*ITSYNCS_RESET_ADMIN=yes/);
  await server.stop();
  server.env.ITSYNCS_RESET_ADMIN = "yes";
  server.start();
  assert.ok(await server.serving(), server.stderr);
  assert.ok(server.stdout.includes('"code":"admin-reset"'));
  const shown = spawnSync(process.execPath, [CLI, "setup-code"], {
    env: server.env,
    encoding: "utf8",
  });
  assert.match(shown.stdout, /^(?:[2-9A-Z]{4}-){3}[2-9A-Z]{4}\r?\n$/);
  assert.equal(
    spawnSync(process.execPath, [CLI, "status"], {
      env: { ...server.env, ITSYNCS_RESET_ADMIN: "perhaps" },
      encoding: "utf8",
    }).status,
    64,
  );
});

test("an address is in the log only when the owner wants it", async (t) => {
  const quiet = await startAdmin(t);
  await quiet.browser.signIn("not the password");
  assert.ok(quiet.lines.some((line) => line.includes("admin-password-refused")));
  assert.ok(quiet.lines.every((line) => !line.includes("127.0.0.1")));
  const loud = await startAdmin(t, { env: { ITSYNCS_LOG_ADDRESSES: "yes" } });
  await loud.browser.signIn("not the password");
  const line = loud.lines.find((one) => one.includes("admin-password-refused")) ?? "{}";
  assert.equal((JSON.parse(line) as { address?: string }).address, "127.0.0.1");
});
