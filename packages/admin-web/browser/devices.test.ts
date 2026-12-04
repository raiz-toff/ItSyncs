/**
 * The owner's first try, step by step, in a real browser against the real server: the first start
 * with "Later", then devices that connect through the plugin's own code in the fake Obsidian and
 * through the command line. Each one is on the page within two seconds, with nothing loaded again.
 */
import assert from "node:assert/strict";
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Browser, type Page } from "./chrome.js";

const CLI = fileURLToPath(new URL("../../../server-app/dist/src/cli.js", import.meta.url));
const WEB = fileURLToPath(new URL("../web", import.meta.url));
const E2E = new URL("../../../plugin-e2e/dist/src/index.js", import.meta.url);
const PASSWORD = "a password for the try";
/** What the owner asked for: a device is on the page this soon after it connected. */
const SOON_MS = 2_000;

interface Screen {
  modal: { title: { textContent: string } } | null;
  rows: { buttons: { label: string; press(): void }[] }[];
  tabs: { display(): void }[];
  type(label: string, text: string): void;
  press(label: string): void;
}
interface Device {
  readonly screen: Screen;
  start(): Promise<void>;
  command(id: string): void;
  kill(): void;
}
interface E2e {
  Device: new (options: { name: string }) => Device;
  startFirstSync(device: Device): Promise<void>;
  wait(check: () => boolean, what: string, ms?: number): Promise<void>;
}

const folder = mkdtempSync(path.join(tmpdir(), "itsyncs-devices-"));
let server: ChildProcess;
let browser: Browser;
let address = "";
let printed = "";
let env: NodeJS.ProcessEnv = {};
let e2e: E2e;
const devices: Device[] = [];

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });

before(async () => {
  const port = await freePort();
  // As the try does it: no public address is set, and the page is opened at the plain one.
  address = `http://127.0.0.1:${port}`;
  const inherited = Object.entries(process.env).filter(([n]) => !n.startsWith("ITSYNCS_"));
  env = {
    ...Object.fromEntries(inherited),
    NODE_NO_WARNINGS: "1",
    ITSYNCS_DATA_DIR: path.join(folder, "data"),
    ITSYNCS_LISTEN: `127.0.0.1:${port}`,
    ITSYNCS_CONTROL_SOCKET:
      process.platform === "win32"
        ? `\\\\.\\pipe\\itsyncs-devices-${process.pid}`
        : path.join(folder, "sock"),
    ITSYNCS_VAULTS: "notes",
    ITSYNCS_TEST_SERVER: "yes",
    ITSYNCS_WEB_DIR: WEB,
    // No test asks GitHub anything.
    ITSYNCS_UPDATE_CHECK: "no",
  };
  server = spawn(process.execPath, [CLI, "serve"], { env, stdio: ["ignore", "pipe", "pipe"] });
  for (const stream of [server.stdout, server.stderr]) {
    stream?.on("data", (piece: Buffer) => {
      printed += piece.toString();
    });
  }
  for (let i = 0; !(printed.includes('"code":"serving"') && printed.includes("setup-code")); i++) {
    if (i > 400) throw new Error(`the server did not start\n${printed}`);
    await new Promise((r) => setTimeout(r, 25));
  }
  e2e = (await import(E2E.href)) as E2e;
  browser = await Browser.start();
});

after(async () => {
  for (const device of devices) device.kill();
  await browser?.stop();
  const ended = new Promise((r) => server.once("close", r));
  server.kill();
  await ended;
  rmSync(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

const cli = async (...args: string[]): Promise<string> =>
  (await promisify(execFile)(process.execPath, [CLI, ...args], { env })).stdout;
const main = (page: Page): Promise<string> =>
  page.run("document.querySelector('main')?.innerText ?? ''");
/** The time until the page shows it, with nothing loaded again by hand. */
async function shownWithin(page: Page, words: string, ms = SOON_MS): Promise<number> {
  const start = Date.now();
  await page.until(
    `document.querySelector('main')?.innerText.includes(${JSON.stringify(words)})`,
    ms,
  );
  return Date.now() - start;
}

/** The plugin's own steps, with the name it offers left as it is: as the owner did. */
async function connect(device: Device, code: string): Promise<void> {
  const { screen } = device;
  device.command("connect");
  await e2e.wait(() => screen.modal !== null, "the first step");
  screen.type("Server address", address);
  screen.type("Code", code);
  screen.press("Continue");
  await e2e.wait(() => screen.modal?.title.textContent === "Is this your server?", "the address");
  screen.press("Connect this device");
  await e2e.wait(
    () => screen.modal?.title.textContent === "Before the first sync",
    "the last step",
  );
}

test("devices the owner connects show up on Devices and the Overview within two seconds", async () => {
  const { page } = await browser.page();
  await page.look({ width: 1280, height: 900 });
  await page.open(address);
  const fill = async (name: string, value: string): Promise<void> => {
    await page.until(`document.querySelector("input[name=${name}]") !== null`);
    await page.run(`document.querySelector("input[name=${name}]").focus()`);
    await page.type(value);
  };
  // The first start, as TRY-IT.md says it: the code, the address, a password, the recovery codes,
  // the authenticator app skipped, and "Later".
  await page.until("document.body.innerText.includes('Set up ItSyncs')");
  await fill("code", /"setupCode":"([^"]+)"/.exec(printed)?.[1] ?? "");
  await page.click("button[type=submit]");
  await page.until("document.body.innerText.includes('How is the server reached?')");
  await page.run("document.querySelector('input[name=address]')?.select()");
  await page.type(address);
  await page.click("button[type=submit]", "Test the connection");
  await page.until("document.body.innerText.includes('The server was reached')");
  await page.click("button[type=submit]", "Continue");
  await fill("password", PASSWORD);
  await fill("again", PASSWORD);
  await page.click("button[type=submit]");
  await page.until("document.querySelectorAll('[data-codes] li').length === 10");
  await fill(
    "code",
    await page.run<string>("document.querySelector('[data-codes] li').textContent"),
  );
  await page.click("button[type=submit]");
  await page.click("button", "Skip for now");
  // At 127.0.0.1 no browser takes a passkey: the step says so, and goes on.
  await page.until("document.body.innerText.includes('Passkeys work only at')");
  await page.click("button", "Continue");
  await page.until("document.body.innerText.includes('Connect the first device')");
  await page.click("button", "Later");
  await page.until("document.body.innerText.includes('Overview')");

  // Devices, Add a device, Show code: the first vault connects with the short code.
  await page.hash("#/devices");
  await page.until("document.body.innerText.includes('No devices yet')");
  await page.click("button", "Add a device");
  await page.click("[role=dialog] button", "Show code");
  await page.until(
    "/[2-9A-Z]{4}.?[2-9A-Z]{4}/.test(document.querySelector('[role=dialog]').innerText)",
  );
  const shown = await page.run<string>("document.querySelector('[role=dialog]').innerText");
  const code = (/([2-9A-Z]{4}).?([2-9A-Z]{4})/.exec(shown) ?? []).slice(1).join("");
  const one = new e2e.Device({ name: "Test one" });
  devices.push(one);
  await one.start();
  await connect(one, code);
  await page.until("!document.querySelector('[role=dialog]').innerText.includes('Show code')");
  await page.press("Escape");
  await shownWithin(page, "Linux computer");
  await shownWithin(page, "Connected, has not synced yet");
  assert.doesNotMatch(await main(page), /No devices yet/);

  // The first sync: its state follows.
  await e2e.startFirstSync(one);
  await shownWithin(page, "Up to date", 5_000);

  // The second vault on the same computer: a code from the command line, nothing on the page.
  const second = /short code: (\S+)/.exec(
    await cli("pair", "--vault", "notes", "--server", address),
  )?.[1];
  const two = new e2e.Device({ name: "Test two" });
  devices.push(two);
  await two.start();
  await connect(two, second ?? "");
  const took = await shownWithin(page, "Linux computer 2");
  assert.ok(took < SOON_MS, `${took} ms`);

  // And one more with the command line alone, as a device would.
  const third = /short code: (\S+)/.exec(await cli("pair", "--vault", "notes"))?.[1] ?? "";
  await cli("exchange", "--server", address, "--code", third, "--device", "Desk");
  await shownWithin(page, "Desk");

  const text = await main(page);
  // Each with what it is and its plugin's version.
  assert.match(text, /Linux computer 2\s*notes, Linux, plugin \d/);
  assert.match(text, /Desk\s*notes, \w+, plugin cli/);
  assert.equal(await page.run("document.querySelectorAll('main [data-row]').length"), 3);

  // The details say when it connected and when it was last seen.
  await page.click("main [data-row] button", "Linux computer 2");
  await page.until("document.querySelector('[role=dialog]') !== null");
  const details = await page.run<string>("document.querySelector('[role=dialog]').innerText");
  assert.match(details, /Device type\s*Linux/);
  assert.match(details, /Connected\s*less than a minute ago/);
  assert.match(details, /Last seen\s*Never/);
  await page.press("Escape");

  // The Overview, without loading it again.
  await page.hash("#/overview");
  await page.until("document.querySelector('main')?.innerText.includes('Where each device')");
  const overview = await main(page);
  assert.match(
    overview,
    /Connected, have not synced yet: "(Linux computer 2|Desk)", "(Linux computer 2|Desk)"\./,
    overview,
  );
  assert.match(overview, /Up to date: 1\./, overview);

  // Loaded again by hand, it shows the same.
  await page.open(`${address}/#/devices`);
  await shownWithin(page, "Linux computer 2", 10_000);
  assert.equal(await page.run("document.querySelectorAll('main [data-row]').length"), 3);

  // Renamed on the page: the new name is there at once, and the list keeps it.
  await page.click("main button[data-row-action]", "Actions for Desk");
  await page.click("[role=menuitem]", "Rename");
  await page.until("document.querySelector('input[name=name]') !== null");
  await page.run("document.querySelector('input[name=name]').select()");
  await page.type("Study desk");
  await page.click("[role=dialog] button[type=submit]");
  await shownWithin(page, "Study desk");

  // The first vault is disconnected in Obsidian, and connected again with a code from its row.
  one.screen.tabs[0]?.display();
  const buttons = one.screen.rows.flatMap((row) => row.buttons);
  const disconnect = buttons.findLast((button) => button.label === "Disconnect");
  assert.ok(disconnect, buttons.map((b) => b.label).join(", "));
  disconnect.press();
  await e2e.wait(() => one.screen.modal !== null, "the question");
  one.screen.press("Disconnect");
  await e2e.wait(() => one.screen.modal === null, "the question to close");
  await page.run(`[...document.querySelectorAll("main button[data-row-action]")]
    .find((b) => b.textContent.trim() === "Actions for Linux computer")
    .setAttribute("data-chosen", "")`);
  await page.click("main button[data-chosen]");
  await page.click("[role=menuitem]", "Connect again");
  await page.click("[role=dialog] button", "Show code");
  await page.until(
    "/[2-9A-Z]{4}.?[2-9A-Z]{4}/.test(document.querySelector('[role=dialog]').innerText)",
  );
  const againText = await page.run<string>("document.querySelector('[role=dialog]').innerText");
  const againCode = (/([2-9A-Z]{4}).?([2-9A-Z]{4})/.exec(againText) ?? []).slice(1).join("");
  await connect(one, againCode);
  await page.press("Escape");
  await shownWithin(page, "Connected again");
  const rows = await page.run<string[]>(
    "[...document.querySelectorAll('main [data-row]')].map((r) => r.innerText.replace(/\\s+/g, ' '))",
  );
  assert.equal(rows.length, 4);
  // One entry is marked as the older one. No other two have the same name.
  assert.equal(rows.filter((r) => r.includes("Connected again")).length, 1);
  assert.equal(rows.filter((r) => /Linux computer notes/.test(r)).length, 2, rows.join("\n"));
  assert.ok(!rows.some((r) => /Linux computer 3/.test(r)), rows.join("\n"));
  assert.deepEqual(
    page.problems.filter((problem) => !/status of (?:401|403)/.test(problem)),
    [],
  );
});

test("what a device does is on Vaults, History, Decisions and the Overview within two seconds", async () => {
  const { page } = await browser.page();
  await page.look({ width: 1280, height: 900 });
  await page.open(address);
  await page.until("document.querySelector('input[name=password]') !== null");
  await page.run("document.querySelector('input[name=password]').focus()");
  await page.type(PASSWORD);
  await page.click("button[type=submit]");
  await page.until("document.body.innerText.includes('Overview')");
  const support = new URL("../../../server-app/dist/test/support/raw-device.js", import.meta.url);
  const { RawDevice, deleteOperation } = (await import(support.href)) as {
    RawDevice: new (url: string, paired: unknown) => RawSync;
    deleteOperation: (file: unknown, base: unknown) => unknown;
  };
  const code = /short code: (\S+)/.exec(await cli("pair", "--vault", "notes"))?.[1] ?? "";
  const paired = await fetch(`${address}/pair`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, deviceName: "Busy", platform: "android", pluginVersion: "1" }),
  });
  const device = new RawDevice(address, await paired.json());
  await device.join();

  await page.hash("#/vaults");
  const files = Number(/(\d+) files?/.exec(await main(page))?.[1] ?? 0);
  await device.create("From the device.md", "hello");
  await shownWithin(page, `${files + 1} file`);

  await page.hash("#/history");
  await page.until("document.querySelector('[data-find]') !== null");
  await device.create("Made while History is open.md", "x");
  await shownWithin(page, "Made while History is open.md");

  await page.hash("#/decisions");
  const made: { file: unknown; revision: unknown }[] = [];
  for (let i = 0; i < 21; i++) made.push((await device.create(`many ${i}.md`, `${i}`)).result);
  for (const { file, revision } of made) await device.push([deleteOperation(file, revision)]);
  // The 21st delete of the day waits for the owner, named with the device that asked.
  await shownWithin(page, "Busy asked to delete 1 file");

  await page.hash("#/overview");
  await page.until("document.querySelector('main')?.innerText.includes('Activity')");
  await device.create("The newest one.md", "x");
  await shownWithin(page, "The newest one.md");
  assert.deepEqual(
    page.problems.filter((problem) => !/status of (?:401|403)/.test(problem)),
    [],
  );
});

interface RawSync {
  join(): Promise<void>;
  create(
    path: string,
    text: string,
  ): Promise<{ readonly result: { readonly file: unknown; readonly revision: unknown } }>;
  push(operations: readonly unknown[]): Promise<unknown>;
}
