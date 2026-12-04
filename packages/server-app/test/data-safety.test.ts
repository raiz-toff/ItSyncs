/**
 * The commands of spec 003 against the real server process: a backup while a device syncs, its check,
 * a restore, a server that starts from it, an export, and what the owner is told at each step.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { until } from "./support/app.js";
import { dataDirectory, plainFiles } from "./support/disk.js";
import { HeadlessDevice } from "./support/headless-device.js";
import { freePort, ServerProcess } from "./support/server-process.js";

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));

interface Ran {
  readonly code: number | null;
  readonly out: string;
  readonly err: string;
}

/** Runs the command as a person would, with the server's settings, and does not block this process. */
function run(server: ServerProcess, ...args: string[]): Promise<Ran> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: server.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (piece: Buffer) => {
      out += piece.toString();
    });
    child.stderr.on("data", (piece: Buffer) => {
      err += piece.toString();
    });
    child.once("close", (code) => resolve({ code, out, err }));
  });
}

async function startServer(t: TestContext, directory = dataDirectory()) {
  const server = new ServerProcess(directory, await freePort());
  t.after(() => server.kill());
  server.start();
  assert.ok(await server.serving(), server.stderr);
  return { server, directory };
}

const sorted = (files: Map<string, string>): [string, string][] =>
  [...files].sort(([a], [b]) => (a < b ? -1 : 1));

test("backup while a device syncs, check, restore, a server from the restore, and export", async (t) => {
  const { server, directory } = await startServer(t);
  const device = new HeadlessDevice(server.url, await server.pair("laptop"));
  t.after(() => device.end());
  device.start();
  device.stayConnected();
  for (let n = 0; n < 30; n++) device.save(`notes/n${n}.md`, `note ${n}\n`.repeat(n + 1));
  await until(() => plainFiles(directory).size === 30, "the first notes arrived", 60_000);

  // The device goes on saving while the backup is made.
  let saving = true;
  let saved = 0;
  const saver = (async () => {
    while (saving) {
      device.save(`during/d${saved}.md`, `saved during the backup ${saved}\n`);
      device.save("notes/n0.md", `edited during the backup ${saved}\n`);
      saved++;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
  })();
  const backupFile = path.join(path.dirname(directory), "backup.tar");
  const made = await run(server, "backup", "--to", backupFile);
  await new Promise((resolve) => setTimeout(resolve, 200));
  saving = false;
  await saver;
  assert.equal(made.code, 0, made.err + made.out);
  assert.match(made.out, /^Backup made: .*backup\.tar$/m);
  assert.match(made.out, /1 vault, \d+ files, \d+ versions in the history/);
  assert.match(made.out, /The server kept running\. No device was interrupted\./);
  assert.match(made.out, /Keep it private/);
  assert.equal(made.err, "");
  assert.ok(saved > 3, "the device saved while the backup ran");
  await until(() => device.queueLength() === 0, "the device sent everything", 60_000);
  await until(
    () => plainFiles(directory).size === 30 + saved,
    "the server went on taking changes during and after the backup",
    60_000,
  );

  const again = await run(server, "backup", "--to", backupFile);
  assert.equal(again.code, 1);
  assert.match(again.err, /No backup was made: .*is there already\. A backup never writes over/);

  const checked = await run(server, "verify", "--from", backupFile);
  assert.equal(checked.code, 0, checked.err);
  assert.match(checked.out, /^The backup is whole: /);

  // A restore over the folder the server runs on is refused, with --replace too.
  const over = await run(server, "restore", "--from", backupFile, "--to", directory, "--replace");
  assert.equal(over.code, 1);
  assert.match(over.err, /Nothing was restored: a server is running on .* Stop that server first/);

  const restored = dataDirectory();
  const brought = await run(server, "restore", "--from", backupFile, "--to", restored);
  assert.equal(brought.code, 0, brought.err + brought.out);
  assert.match(brought.out, /^Restored into: /);
  assert.match(brought.out, /Checked: a server starts from this folder\./);
  assert.match(brought.out, /itsyncs action confirm-restore/);

  // A server starts from the restored folder and serves what the backup held.
  const second = await startServer(t, restored);
  const held = plainFiles(restored);
  assert.ok(held.size >= 30 && held.size <= 30 + saved, `${held.size} files of one moment`);
  for (let n = 1; n < 30; n++) {
    assert.equal(held.get(`notes/n${n}.md`), `note ${n}\n`.repeat(n + 1));
  }
  const status = await second.server.ask("GET", "/status");
  const told = status.body as {
    phase: string;
    contents: { files: number; openFindings: number }[];
  };
  assert.equal(told.phase, "serving");
  assert.equal(told.contents[0]?.openFindings, 0, "nothing on the restored disk surprises it");
  await until(
    () => plainFiles(restored).size === told.contents[0]?.files,
    "what waited for the plain files was finished",
  );
  // A new device gets exactly what was restored.
  const phone = new HeadlessDevice(second.server.url, await second.server.pair("phone"));
  t.after(() => phone.end());
  phone.start();
  const wanted = JSON.stringify(sorted(plainFiles(restored)));
  await until(
    () =>
      JSON.stringify(
        phone
          .paths()
          .map((name) => [name, phone.text(name)])
          .sort(),
      ) === wanted,
    "a new device holds the restored notes",
    60_000,
  );

  // An export from the running server, with the history.
  const exported = path.join(path.dirname(restored), "exported");
  const out = await run(second.server, "export", "--to", exported, "--history");
  assert.equal(out.code, 0, out.err + out.out);
  assert.match(out.out, /^Exported the vault notes to: /);
  assert.match(out.out, /History: \d+ versions/);
  assert.deepEqual(sorted(plainFiles(exported, "../notes")), sorted(plainFiles(restored)));
  assert.ok(existsSync(path.join(exported, "export.json")));
  const taken = await run(second.server, "export", "--to", exported);
  assert.equal(taken.code, 1);
  assert.match(taken.err, /Nothing was exported: .* An export never writes over anything/);
  const unknown = await run(second.server, "export", "--vault", "holiday", "--to", `${exported}-2`);
  assert.equal(unknown.code, 1);
  assert.match(unknown.err, /this server has no vault named holiday\. Its vaults: notes/);

  // With no server running, the same commands work on the folder itself.
  await second.server.kill();
  const offline = path.join(path.dirname(restored), "offline-backup");
  const alone = await run(second.server, "backup", "--to", offline);
  assert.equal(alone.code, 0, alone.err);
  assert.doesNotMatch(alone.out, /kept running/);
  assert.equal((await run(second.server, "verify", "--from", offline)).code, 0);
  const plain = await run(second.server, "export", "--to", `${exported}-offline`);
  assert.equal(plain.code, 0, plain.err);
  assert.deepEqual(
    sorted(plainFiles(`${exported}-offline`, "../notes")),
    sorted(plainFiles(restored)),
  );
  const version = await run(second.server, "data-version");
  assert.equal(version.code, 0);
  assert.match(version.out, /the journal +version 4 +current/);
});

test("a backup with no place named goes beside the data, and says to copy it away", async (t) => {
  const { server, directory } = await startServer(t);
  const made = await run(server, "backup");
  assert.equal(made.code, 0, made.err);
  const file = /^Backup made: (.*)$/m.exec(made.out)?.[1] ?? "";
  assert.equal(path.dirname(file), path.join(directory, "backups"));
  assert.match(path.basename(file), /^itsyncs-backup-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\dZ\.tar$/);
  assert.match(
    made.out,
    /It is on the same disk as the data\. Copy it to another disk or computer/,
  );
  assert.equal((await run(server, "verify", "--from", file)).code, 0);
  // The server starts again with a backup inside its data folder.
  await server.kill();
  server.start();
  assert.ok(await server.serving(), server.stderr);
});

test("a damaged backup is told in plain words, and nothing is restored from it", async (t) => {
  const { server, directory } = await startServer(t);
  const device = new HeadlessDevice(server.url, await server.pair("laptop"));
  t.after(() => device.end());
  device.start();
  device.save("a.md", "some text\n".repeat(400));
  await until(() => plainFiles(directory).size === 1, "the note arrived", 60_000);
  const file = path.join(path.dirname(directory), "damaged.tar");
  assert.equal((await run(server, "backup", "--to", file)).code, 0);
  const bytes = readFileSync(file);
  bytes[bytes.length - 3000] = (bytes[bytes.length - 3000] as number) ^ 1;
  writeFileSync(file, bytes);

  const checked = await run(server, "verify", "--from", file);
  assert.equal(checked.code, 1);
  assert.match(checked.err, /^The backup is NOT whole: /);
  assert.match(checked.err, /Do not rely on it\. Make a new backup, or use another copy/);
  const to = dataDirectory();
  const refused = await run(server, "restore", "--from", file, "--to", to);
  assert.equal(refused.code, 1);
  assert.match(
    refused.err,
    /Nothing was restored: the backup at .* is damaged, so nothing was restored/,
  );
  assert.equal(existsSync(to), false);

  for (const [args, words] of [
    [["restore", "--from", file], /--to is missing: name the data folder to restore into/],
    [["restore", "--to", to], /--from is missing/],
    [["verify"], /--from is missing/],
  ] as const) {
    const wrong = await run(server, ...args);
    assert.equal(wrong.code, 64);
    assert.match(wrong.err, words);
    assert.match(wrong.err, /For example: {2}itsyncs /);
  }
});

test("bringing an older backup back over the data: the server holds sync until the owner says yes, and the device loses nothing", async (t) => {
  const { server, directory } = await startServer(t);
  const device = new HeadlessDevice(server.url, await server.pair("laptop"));
  t.after(() => device.end());
  device.start();
  device.stayConnected();
  device.save("kept.md", "in the backup\n");
  await until(() => plainFiles(directory).size === 1, "the first note arrived", 60_000);
  const file = path.join(path.dirname(directory), "yesterday.tar");
  assert.equal((await run(server, "backup", "--to", file)).code, 0);
  // Written after the backup: the device knows more than the backup does.
  device.save("newer.md", "written after the backup\n");
  device.save("kept.md", "edited after the backup\n");
  await until(() => plainFiles(directory).size === 2, "the newer note arrived", 60_000);
  await until(() => device.queueLength() === 0, "all was sent", 60_000);

  await server.stop();
  await server.kill();
  const refused = await run(server, "restore", "--from", file, "--to", directory);
  assert.equal(refused.code, 1);
  assert.match(
    refused.err,
    /already holds the data of a server\. Nothing was changed\. .* add --replace/,
  );
  const brought = await run(server, "restore", "--from", file, "--to", directory, "--replace");
  assert.equal(brought.code, 0, brought.err + brought.out);
  assert.match(
    brought.out,
    /What was in the folder before is now in .*replaced-.* Nothing was deleted/,
  );
  assert.deepEqual(sorted(plainFiles(directory)), [["kept.md", "in the backup\n"]]);

  server.start();
  assert.ok(await server.serving(), server.stderr);
  const phase = async (): Promise<string> =>
    ((await server.ask("GET", "/status")).body as { phase: string }).phase;
  let seen = "";
  await until(
    () => {
      device.returnToApp();
      void phase().then((now) => {
        seen = now;
      });
      return seen === "held";
    },
    "the server holds sync when the device that knows more connects",
    60_000,
  );
  for (const action of ["confirm-restore", "confirm-device-list"]) {
    const said = await run(server, "action", action);
    assert.equal(said.code, 0, `${action}: ${said.err}${said.out}`);
  }
  await until(
    () => {
      device.returnToApp();
      const files = plainFiles(directory);
      return (
        files.get("newer.md") === "written after the backup\n" &&
        [...files.values()].includes("edited after the backup\n")
      );
    },
    "the device sent what it had that was newer",
    60_000,
  );
  assert.equal(device.text("newer.md"), "written after the backup\n");
});
