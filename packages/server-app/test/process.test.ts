/** The real command as a process: two devices across restarts, a first sync, and every refusal to start. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { until } from "./support/app.js";
import { dataDirectory, openOn, plainFiles } from "./support/disk.js";
import { HeadlessDevice } from "./support/headless-device.js";
import { createOperation, RawDevice } from "./support/raw-device.js";
import { freePort, ServerProcess } from "./support/server-process.js";

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const WINDOWS = process.platform === "win32";
/** Raise it for a timing, such as `ITSYNCS_FILES=2000`. */
const FILES = Number(process.env.ITSYNCS_FILES ?? 100);

async function startServer(t: TestContext, env: NodeJS.ProcessEnv = {}) {
  const directory = dataDirectory();
  const server = new ServerProcess(directory, await freePort(), env);
  t.after(() => server.kill());
  server.start();
  assert.ok(await server.serving(), server.stderr);
  return { server, directory };
}

const contentsOf = (device: HeadlessDevice): [string, string][] =>
  device
    .paths()
    .map((name): [string, string] => [name, device.text(name) ?? ""])
    .sort(([a], [b]) => (a < b ? -1 : 1));

const onDisk = (directory: string): [string, string][] =>
  [...plainFiles(directory)].sort(([a], [b]) => (a < b ? -1 : 1));

test("pair, push, pull, conflict, rename and delete, with a restart after each", async (t) => {
  const { server, directory } = await startServer(t);
  const a = new HeadlessDevice(server.url, await server.pair("a"));
  const restart = async (): Promise<void> => {
    const ended = await server.stop();
    if (!WINDOWS) {
      assert.deepEqual(ended, { code: 0, signal: null }, "a graceful end");
      assert.ok(server.stdout.includes('"code":"stopped"'));
    }
    assert.equal(server.stderr, "");
    server.start();
    assert.ok(await server.serving(), server.stderr);
  };
  const agree = async (what: string, files: readonly (readonly [string, string])[]) => {
    const wanted = JSON.stringify(files);
    let turn = 0;
    await until(
      () => {
        if (turn++ % 100 === 0) for (const device of [a, b]) device.returnToApp();
        return (
          a.queueLength() === 0 &&
          b.queueLength() === 0 &&
          JSON.stringify(contentsOf(a)) === wanted &&
          JSON.stringify(contentsOf(b)) === wanted &&
          JSON.stringify(onDisk(directory)) === wanted
        );
      },
      what,
      30_000,
    );
  };
  // A device paired before the restart, and one paired after it.
  await restart();
  const b = new HeadlessDevice(server.url, await server.pair("b"));
  t.after(() => {
    a.end();
    b.end();
  });
  a.start();
  b.start();
  a.stayConnected();
  b.stayConnected();

  a.save("notes/one.md", "1");
  await agree("the push arrived", [["notes/one.md", "1"]]);
  await restart();
  b.save("notes/one.md", "2");
  await agree("the pull arrived", [["notes/one.md", "2"]]);
  await server.stop();
  // Both edit while the server is away.
  a.save("notes/one.md", "from a");
  b.save("notes/one.md", "from b");
  server.start();
  assert.ok(await server.serving());
  await until(
    () => {
      const texts = onDisk(directory).map(([, text]) => text);
      return (
        texts.length === 2 &&
        JSON.stringify(contentsOf(a)) === JSON.stringify(onDisk(directory)) &&
        JSON.stringify(contentsOf(b)) === JSON.stringify(onDisk(directory))
      );
    },
    "both hold both versions",
    30_000,
  );
  const both = onDisk(directory);
  assert.deepEqual(both.map(([, text]) => text).sort(), ["from a", "from b"]);
  await restart();
  a.rename("notes/one.md", "moved/one.md");
  const renamed = both
    .map(([name, text]): [string, string] => [
      name === "notes/one.md" ? "moved/one.md" : name,
      text,
    ])
    .sort(([x], [y]) => (x < y ? -1 : 1));
  await agree("the rename arrived", renamed);
  await restart();
  b.remove("moved/one.md");
  await agree(
    "the delete arrived",
    renamed.filter(([name]) => name !== "moved/one.md"),
  );
  await restart();
  await agree(
    "and stays after a restart",
    renamed.filter(([name]) => name !== "moved/one.md"),
  );
  assert.equal(a.failure ?? b.failure, null);
});

test(`a first sync of ${FILES} files, and a second device that takes them`, async (t) => {
  const { server, directory } = await startServer(t);
  const a = new HeadlessDevice(server.url, await server.pair("a"));
  const b = new HeadlessDevice(server.url, await server.pair("b"));
  t.after(() => {
    a.end();
    b.end();
  });
  let bytes = 0;
  for (let i = 0; i < FILES; i++) {
    const text = `# note ${i}\n${"words of a note. ".repeat(20 + (i % 200))}`;
    bytes += text.length;
    a.vault.seedFile(`folder ${i % 40}/note ${i}.md` as never, new TextEncoder().encode(text));
  }
  const begun = performance.now();
  a.start();
  for (;;) {
    const { body } = await server.ask("GET", "/status");
    const { files } = (body as { contents: { files: number }[] }).contents[0] ?? { files: 0 };
    if (files === FILES && a.queueLength() === 0) break;
    if (performance.now() - begun > 1_500_000) throw new Error(`${files} files after 25 minutes`);
    await delay(50);
  }
  const pushed = performance.now();
  b.start();
  await until(() => b.paths().length === FILES, "B has every file", 1_200_000);
  const pulled = performance.now();
  assert.deepEqual(contentsOf(a), contentsOf(b));
  assert.deepEqual(contentsOf(a), onDisk(directory));
  const restarting = performance.now();
  await server.stop();
  server.start();
  assert.ok(await server.serving());
  const seconds = (from: number, to: number): string => ((to - from) / 1000).toFixed(1);
  t.diagnostic(
    `${FILES} files, ${bytes} bytes: up ${seconds(begun, pushed)} s, down ${seconds(pushed, pulled)} s, restart ${seconds(restarting, performance.now())} s`,
  );
});

// Refusals.

interface Refused {
  readonly status: number | null;
  readonly stderr: string;
  readonly stdout: string;
}

function tryToStart(server: ServerProcess): Refused {
  const run = spawnSync(process.execPath, [CLI, "serve"], {
    env: server.env,
    encoding: "utf8",
    timeout: 30_000,
  });
  return { status: run.status, stderr: run.stderr, stdout: run.stdout };
}

/** Every file below the directory, so a test can see that nothing was changed. */
function everyFile(directory: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const name of readdirSync(directory, { recursive: true, encoding: "utf8" })) {
    const at = path.join(directory, name);
    // SQLite may make and remove its own side files while it looks.
    if (/lock|-wal$|-shm$/.test(name) || !statSync(at).isFile()) continue;
    out.set(name, readFileSync(at).toString("base64"));
  }
  return out;
}

async function filled(): Promise<{ directory: string; server: ServerProcess }> {
  const directory = dataDirectory();
  const storage = openOn(directory);
  await storage.close();
  mkdirSync(path.join(directory, "vaults", "notes"), { recursive: true });
  writeFileSync(path.join(directory, "vaults", "notes", "a.md"), "text");
  return { directory, server: new ServerProcess(directory, await freePort()) };
}

test("a second server on the same data is refused, and the first goes on", async (t) => {
  const { server, directory } = await startServer(t);
  const second = new ServerProcess(directory, await freePort());
  const refused = tryToStart(second);
  assert.equal(refused.status, 75);
  assert.match(refused.stderr, /another itsyncs already uses/);
  assert.match(refused.stdout, /"code":"start-refused","result":"data-in-use"/);
  const device = new RawDevice(server.url, await server.pair("a"));
  await device.join();
});

test("data of a newer version is refused and left alone", async () => {
  const { directory, server } = await filled();
  const database = new DatabaseSync(path.join(directory, "db", "obsidockd.sqlite"));
  database.exec("PRAGMA user_version = 999");
  database.close();
  const before = everyFile(directory);
  const refused = tryToStart(server);
  assert.equal(refused.status, 78);
  assert.match(refused.stderr, /written by a newer version \(schema 999/);
  assert.match(refused.stderr, /Nothing was changed/);
  assert.deepEqual(everyFile(directory), before);
});

test("a lost or damaged journal is refused while the vault holds files", async () => {
  const lost = await filled();
  rmSync(path.join(lost.directory, "db"), { recursive: true });
  const refused = tryToStart(lost.server);
  assert.equal(refused.status, 78);
  assert.match(refused.stderr, /journal is missing or empty/);
  assert.match(refused.stderr, /backup/);
  assert.equal(tryToStart(lost.server).status, 78, "and again the next time");
  assert.equal(readFileSync(path.join(lost.directory, "vaults", "notes", "a.md"), "utf8"), "text");

  const damaged = await filled();
  const file = path.join(damaged.directory, "db", "obsidockd.sqlite");
  const bytes = readFileSync(file);
  bytes.fill(0x55, 0, 4_096);
  writeFileSync(file, bytes);
  const unusable = tryToStart(damaged.server);
  assert.equal(unusable.status, 78);
  assert.match(unusable.stderr, /damaged/);
});

test("a data directory that cannot be used is named in plain words", async () => {
  const directory = dataDirectory();
  mkdirSync(path.dirname(directory), { recursive: true });
  writeFileSync(directory, "a file, not a folder");
  const refused = tryToStart(new ServerProcess(directory, await freePort()));
  assert.equal(refused.status, 78);
  assert.match(refused.stderr, /cannot be used \(E[A-Z]+\)/);
});

test("SIGTERM in the middle of a push ends the server cleanly", { skip: WINDOWS }, async (t) => {
  const { server, directory } = await startServer(t);
  const device = new RawDevice(server.url, await server.pair("a"));
  await device.join();
  const operations = [];
  for (let i = 0; i < 50; i++) {
    const text = new TextEncoder().encode(`text ${i}`);
    operations.push(createOperation(`n${i}.md`, await device.upload(text), text.length));
  }
  const pushing = device.push(operations).catch(() => null);
  await until(() => plainFiles(directory).size > 0, "the push has begun");
  const ended = await server.stop();
  assert.deepEqual(ended, { code: 0, signal: null });
  assert.ok(server.stdout.includes('"code":"stopped"'));
  await pushing;
  server.start();
  assert.ok(await server.serving());
  const status = (await server.ask("GET", "/status")).body as {
    contents: { files: number; pendingPlainChanges: number }[];
  };
  assert.equal(status.contents[0]?.files, plainFiles(directory).size);
  assert.equal(status.contents[0]?.pendingPlainChanges, 0);
});

test("the socket and the private folders are the server's own", { skip: WINDOWS }, async (t) => {
  const { server, directory } = await startServer(t);
  const mode = (name: string): string => (statSync(name).mode & 0o777).toString(8);
  assert.equal(mode(server.socket), "600");
  assert.equal(mode(path.dirname(server.socket)), "700");
  assert.equal(mode(path.join(directory, "db")), "700");
  assert.equal(mode(path.join(directory, "evidence")), "700");
});
