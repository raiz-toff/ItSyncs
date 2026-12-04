/** The page in a real browser against the real server: the first start, a sign-in, and what it shows. */
import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Browser, type Page } from "./chrome.js";

const CLI = fileURLToPath(new URL("../../../server-app/dist/src/cli.js", import.meta.url));
const WEB = fileURLToPath(new URL("../web", import.meta.url));
const PASSWORD = "a password for the test";
const UNDER = "/some/path";

const folder = mkdtempSync(path.join(tmpdir(), "itsyncs-server-"));
let server: ChildProcess;
let browser: Browser;
let address = "";
let printed = "";
/** The recovery codes of the first start, for the tests after it. */
let codes: string[] = [];
let env: NodeJS.ProcessEnv = {};

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });

async function until(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`did not happen: ${what}\n${printed}`);
}

before(async () => {
  const port = await freePort();
  address = `http://127.0.0.1:${port}${UNDER}/`;
  const inherited = Object.entries(process.env).filter(([n]) => !n.startsWith("ITSYNCS_"));
  env = {
    ...Object.fromEntries(inherited),
    NODE_NO_WARNINGS: "1",
    ITSYNCS_DATA_DIR: path.join(folder, "data"),
    ITSYNCS_LISTEN: `127.0.0.1:${port}`,
    ITSYNCS_CONTROL_SOCKET:
      process.platform === "win32"
        ? `\\\\.\\pipe\\itsyncs-page-${process.pid}`
        : path.join(folder, "run", "sock"),
    ITSYNCS_PUBLIC_URL: address,
    ITSYNCS_WEB_DIR: WEB,
    // No test asks GitHub anything.
    ITSYNCS_UPDATE_CHECK: "no",
    // The page asks the server for little. Nothing here is slowed down by it.
    ITSYNCS_LOG_LEVEL: "info",
  };
  server = spawn(process.execPath, [CLI, "serve"], { env, stdio: ["ignore", "pipe", "pipe"] });
  for (const stream of [server.stdout, server.stderr]) {
    stream?.on("data", (piece: Buffer) => {
      printed += piece.toString();
    });
  }
  await until(() => printed.includes('"code":"serving"') && printed.includes("setup-code"), "up");
  browser = await Browser.start();
});

after(async () => {
  await browser.stop();
  const ended = new Promise((r) => server.once("close", r));
  server.kill();
  await ended;
  rmSync(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

const text = (page: Page): Promise<string> => page.run("document.body.innerText");
const shows = (page: Page, words: string): Promise<void> =>
  page.until(`document.body.innerText.includes(${JSON.stringify(words)})`);
const fill = async (page: Page, name: string, value: string): Promise<void> => {
  await page.until(`document.querySelector("input[name=${name}]") !== null`);
  await page.run(`document.querySelector("input[name=${name}]").focus()`);
  await page.type(value);
};
/** The answers a person asked to see that were refused, such as a wrong password, are no faults. */
const faults = (page: Page): string[] =>
  page.problems.filter((problem) => !/status of (?:401|403)/.test(problem));

test("the first start in the browser, then a device's code, then the overview", async () => {
  const { page } = await browser.page();
  await page.look({ width: 1280, height: 900 });
  await page.open(address);
  await shows(page, "Set up ItSyncs");
  await fill(page, "code", "WRONG-CODE");
  await page.click("button[type=submit]");
  await shows(page, "That code does not match");
  const code = /"setupCode":"([^"]+)"/.exec(printed)?.[1] ?? "";
  await page.run(`document.querySelector("input[name=code]").select()`);
  await page.type(code);
  await page.click("button[type=submit]");
  await shows(page, "How is the server reached?");
  await page.click("button[type=submit]", "Test the connection");
  await shows(page, "The server was reached");
  await page.click("button[type=submit]", "Continue");
  await shows(page, "Choose a password");
  await fill(page, "password", PASSWORD);
  await fill(page, "again", PASSWORD);
  await page.click("button[type=submit]");
  await shows(page, "Save your recovery codes");
  await page.until("document.querySelectorAll('[data-codes] li').length === 10");
  codes = await page.run<string[]>(
    "[...document.querySelectorAll('[data-codes] li')].map((e) => e.textContent)",
  );
  for (const code of codes) assert.ok(!printed.includes(code), "no code is in the log");
  await fill(page, "code", (codes[9] ?? "").toLowerCase());
  await page.click("button[type=submit]");
  // The authenticator app is offered, and left for later.
  await shows(page, "Step 5 of 8: Authenticator app");
  await page.click("button", "Skip for now");
  // The page was opened at 127.0.0.1, where no browser takes a passkey: the step says where one
  // works, and goes on.
  await shows(page, "Step 6 of 8: Passkey");
  await shows(page, "Passkeys work only at http://localhost:");
  await page.click("button", "Continue");
  // The vaults are named in the server's settings, so there is none to make.
  await shows(page, "Connect the first device");
  await page.click("button", "Add a device");
  await page.until("document.querySelector('[role=dialog]') !== null");
  await page.click("[role=dialog] button", "Show code");
  await page.until(
    "/[2-9A-Z]{4}.?[2-9A-Z]{4}/.test(document.querySelector('[role=dialog]').innerText)",
  );
  await page.press("Escape");
  await shows(page, "Overview");
  await page.until("document.querySelector('#main, main') !== null");
  for (const place of [
    "devices",
    "vaults",
    "decisions",
    "conflicts",
    "history",
    "alerts",
    "health",
    "settings",
  ]) {
    await page.hash(`#/${place}`);
    await page.settle();
    const shown = await text(page);
    assert.doesNotMatch(shown, /gave no answer|can't be reached/, place);
  }
  await shows(page, "127.0.0.1");
  assert.deepEqual(faults(page), []);
  assert.ok(
    page.requests.every((url) => url.startsWith(address) || url === "about:blank"),
    "everything it asked for is under its path",
  );
  assert.deepEqual(
    await page.run("[document.cookie, localStorage.length, sessionStorage.length]"),
    ["", 0, 0],
  );
});

test("another browser signs in, changes the colours for everybody, and is sent to sign in when its session ends", async () => {
  const { page } = await browser.page();
  await page.look({ width: 1280, height: 900 });
  await page.open(address);
  await shows(page, "Sign in");
  await fill(page, "password", "not the password");
  await page.click("button[type=submit]");
  await shows(page, "That password does not match");
  await page.run(`document.querySelector("input[name=password]").select()`);
  await page.type(PASSWORD);
  await page.click("button[type=submit]");
  await shows(page, "Overview");
  await page.hash("#/settings");
  await shows(page, "Use for everybody who has chosen none");
  // As the page's own client sends it.
  const before = await page.run<string>("document.documentElement.dataset.set");
  await page.run(`(async () => {
    const asked = await fetch("api/admin/status");
    await fetch("api/admin/default-set", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-requested-with": "itsyncs-admin",
        "x-csrf-token": asked.headers.get("x-csrf-token"),
      },
      body: JSON.stringify({ set: "warm-paper" }),
    });
  })()`);
  await page.open(address);
  await shows(page, "Overview");
  const set = await page.run<string>("document.documentElement.dataset.set");
  assert.notEqual(set, before);
  assert.equal(set, "warm-paper");
  // No script written into the page runs, and no other site is asked.
  const ran = await page.run<boolean>(`(async () => {
    const script = document.createElement("script");
    script.textContent = "window.ran = true";
    document.head.append(script);
    await fetch("https://example.com/").catch(() => null);
    return window.ran === true;
  })()`);
  assert.equal(ran, false);
  assert.ok(page.problems.some((problem) => /Content Security Policy/i.test(problem)));
  await page.run(`(async () => {
    const asked = await fetch("api/admin/status");
    await fetch("api/admin/sign-out-everywhere", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-requested-with": "itsyncs-admin",
        "x-csrf-token": asked.headers.get("x-csrf-token"),
      },
      body: "{}",
    });
  })()`);
  await page.open(address);
  await shows(page, "Sign in");
  assert.doesNotMatch(await text(page), /Overview/);
});

test("a file's versions are read and compared, more are found page by page, and a password is changed", async () => {
  const { page } = await browser.page();
  await page.look({ width: 1280, height: 900 });
  await page.open(address);
  await fill(page, "password", PASSWORD);
  await page.click("button[type=submit]");
  await shows(page, "Overview");
  const code = await page.run<string>(`(async () => {
    const asked = await fetch("api/admin/status");
    const made = await fetch("api/admin/pair", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-requested-with": "itsyncs-admin",
        "x-csrf-token": asked.headers.get("x-csrf-token"),
      },
      body: JSON.stringify({ vault: "notes" }),
    });
    return (await made.json()).code;
  })()`);
  const support = new URL("../../../server-app/dist/test/support/raw-device.js", import.meta.url);
  const { RawDevice, editOperation } = (await import(support.href)) as {
    RawDevice: new (url: string, paired: unknown) => Device;
    editOperation: (file: unknown, base: unknown, hash: unknown, size: number) => unknown;
  };
  const answer = await fetch(`${address}pair`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, deviceName: "d", platform: "phone", pluginVersion: "1" }),
  });
  const device = new RawDevice(address.replace(/\/$/, ""), await answer.json());
  await device.join();
  const { result } = await device.create("Überblick.md", "first line\n<b>not bold</b>\n");
  const bytes = new TextEncoder().encode("another line\n<b>not bold</b>\n");
  const hash = await device.upload(bytes);
  await device.push([editOperation(result.file, result.revision, hash, bytes.length)]);
  for (let i = 0; i < 205; i += 1) await device.create(`many ${i}.md`, "x");

  await page.hash("#/history");
  await page.until("document.querySelector('[data-find]') !== null");
  await page.run("document.querySelector('[data-find]').focus()");
  await page.type("ÜBERBLICK");
  await shows(page, "Überblick.md");
  await page.click("a[data-row]", "Überblick.md");
  await shows(page, "Created");
  await page.click("ol button", "Created");
  await page.until("document.querySelector('[data-content]') !== null");
  const content = await page.run<string>("document.querySelector('[data-content]').innerText");
  assert.match(content, /first line\n<b>not bold<\/b>/);
  assert.equal(await page.run("document.querySelectorAll('[data-content] b').length"), 0);
  await page.click("[role=dialog] [role=radio]", "Compare");
  await page.until("document.querySelector('[data-diff=gone]') !== null");
  const lines = await page.run<string[]>(
    "[...document.querySelectorAll('[data-diff]')].map((e) => e.dataset.diff + ' ' + e.innerText.trim())",
  );
  assert.ok(lines.some((line) => line.startsWith("gone") && line.includes("first line")));
  assert.ok(lines.some((line) => line.startsWith("new") && line.includes("another line")));
  await page.press("Escape");

  await page.hash("#/history");
  await page.run("document.querySelector('[data-find]').select()");
  await page.type("MANY ");
  await shows(page, "Show more files");
  await page.click("button", "Show more files");
  await page.until("!document.body.innerText.includes('Show more files')");
  assert.equal(
    await page.run(
      "Number(document.querySelector('[aria-label=Files][data-windowed]').dataset.windowed)",
    ),
    205,
  );

  await page.hash("#/settings");
  await page.click("button", "Change the password");
  await fill(page, "current", "not the password");
  await fill(page, "password", "the next password");
  await fill(page, "again", "the next password");
  await page.click("[role=dialog] button[type=submit]");
  await shows(page, "That password does not match");
  await page.run("document.querySelector('input[name=current]').select()");
  await page.type(PASSWORD);
  await page.click("[role=dialog] button[type=submit]");
  await shows(page, "The password was changed");
  await page.until("document.querySelector('[role=dialog]') === null");
  await page.click("button", "Sign out");
  await page.until("document.querySelector('input[name=password]') !== null");
  await fill(page, "password", "the next password");
  await page.click("button[type=submit]");
  await shows(page, "Overview");
  assert.deepEqual(faults(page), []);
});

test("a forgotten password is set anew with a recovery code, and with the server's code when those are lost too", async () => {
  const { page } = await browser.page();
  await page.look({ width: 1280, height: 900 });
  await page.open(address);
  await shows(page, "Sign in");
  await page.click("button", "Forgot password?");
  await shows(page, "Choose a new password");
  await fill(page, "code", "ABCD-EFGH-JKMN-PQRS-TUVW");
  await fill(page, "password", "the third password");
  await fill(page, "again", "the third password");
  await page.click("button[type=submit]");
  await shows(page, "That code does not match, or it was used before");
  await page.run(`document.querySelector("input[name=code]").select()`);
  await page.type(codes[0] ?? "");
  await page.click("button[type=submit]");
  await shows(page, "Overview");
  await shows(page, "The new password is set");
  await page.hash("#/alerts");
  await shows(page, "The admin password was reset");
  await page.hash("#/settings");
  await shows(page, "9 of 10 recovery codes are left.");
  await page.click("button", "Sign out");
  await shows(page, "Forgot password?");

  // Every way in is lost: the command on the server's machine, while the server runs.
  const said = execFileSync(process.execPath, [CLI, "reset-code"], { env, encoding: "utf8" });
  const code = /^code:\s+(\S+)$/m.exec(said)?.[1] ?? "";
  assert.match(code, /^(?:[2-9A-Z]{4}-){3}[2-9A-Z]{4}$/);
  assert.match(said, /works once, for 15 minutes/);
  assert.ok(!printed.includes(code), "the code is in no log");
  await page.click("button", "Forgot password?");
  await page.click("button", "I have a code from the server");
  // This server was started directly, so the command is the server's own, without Docker.
  await shows(page, "itsyncs reset-code");
  await shows(page, "Here itsyncs is the server's own command");
  assert.doesNotMatch(await text(page), /docker exec/);
  await fill(page, "code", code);
  await fill(page, "password", "the fourth password");
  await fill(page, "again", "the fourth password");
  await page.click("button[type=submit]");
  await shows(page, "Save your recovery codes");
  await page.click("button", "Show my recovery codes");
  await page.until("document.querySelectorAll('[data-codes] li').length === 10");
  const fresh = await page.run<string[]>(
    "[...document.querySelectorAll('[data-codes] li')].map((e) => e.textContent)",
  );
  assert.ok(fresh.every((one) => !codes.includes(one)));
  codes = fresh;
  await fill(page, "code", fresh[0] ?? "");
  await page.click("button[type=submit]");
  await shows(page, "Overview");
  await page.hash("#/settings");
  await shows(page, "10 of 10 recovery codes are left.");
  assert.deepEqual(faults(page), []);
  assert.match(printed, /"code":"admin-password-reset".*"result":"server-code"/);
});

interface Device {
  join(): Promise<void>;
  create(
    path: string,
    text: string,
  ): Promise<{ readonly result: { readonly file: unknown; readonly revision: unknown } }>;
  upload(bytes: Uint8Array): Promise<unknown>;
  push(operations: readonly unknown[]): Promise<unknown>;
}

/** What an authenticator app shows for a key, `steps` half-minutes from now (RFC 6238). */
function appCode(key: string, steps = 0): string {
  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const letter of key) bits += letters.indexOf(letter).toString(2).padStart(5, "0");
  const secret = Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => Number.parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000) + steps));
  const mac = createHmac("sha1", secret).update(counter).digest();
  const at = (mac.at(-1) ?? 0) & 15;
  return `${(mac.readUInt32BE(at) & 0x7fff_ffff) % 1_000_000}`.padStart(6, "0");
}

test("the authenticator app on a real server: set up from its key, asked at sign-in, replaced by a recovery code, and turned off", async () => {
  const { page } = await browser.page();
  await page.look({ width: 1280, height: 900 });
  await page.open(address);
  await shows(page, "Sign in");
  await fill(page, "password", "the fourth password");
  await page.click("button[type=submit]");
  await shows(page, "Overview");
  await page.hash("#/settings");
  await page.click("button", "Set up an authenticator app");
  await page.until("document.querySelector('[role=dialog] svg.qr') !== null");
  const link = await page.run<string>(
    "[...document.querySelectorAll('[role=dialog] a')].find((a) => a.textContent === 'Open in an authenticator app').href",
  );
  const key = new URL(link).searchParams.get("secret") ?? "";
  assert.match(key, /^[A-Z2-7]{32}$/);
  assert.equal(
    decodeURIComponent(new URL(link).pathname),
    `/ItSyncs:${new URL(address).host}`,
    "the entry is named by the server's address",
  );
  assert.equal(
    (await page.run<string>("document.querySelector('[role=dialog] code').textContent")).replaceAll(
      " ",
      "",
    ),
    key,
  );
  assert.ok(!printed.includes(key), "the key is in no log");
  // The code of the half-minute before now: a phone that is a little behind. The codes typed later
  // are then each of a later time, as on a real day.
  const used = appCode(key, -1);
  await fill(page, "authenticator", used);
  await shows(page, "The authenticator app is on.");
  await page.click("[role=dialog] button", "Done");
  await page.hash("#/alerts");
  await shows(page, "The authenticator app was turned on");
  await page.hash("#/settings");
  await page.click("button", "Sign out");

  // The password, then the code. First the code that turned the app on: it is refused as used, or,
  // when the half-minute has turned since, as a code of another time. It never signs in.
  await fill(page, "password", "the fourth password");
  await page.click("button[type=submit]");
  await shows(page, "Type the code from your app");
  await page.type(used);
  await page.until(
    `["That code does not match, or it was used before", "That code belongs to another time, so it was not taken"].some((words) => document.body.innerText.includes(words))`,
  );
  assert.ok((await text(page)).includes("Type the code from your app"), "nobody is signed in");
  await page.type(appCode(key));
  await shows(page, "Overview");
  await page.hash("#/settings");
  await page.click("button", "Sign out");

  // The phone is gone: a recovery code, and the app is set up again with nothing more asked.
  await fill(page, "password", "the fourth password");
  await page.click("button[type=submit]");
  await shows(page, "Type the code from your app");
  await page.click("button", "I can't use my authenticator app");
  await fill(page, "recoveryCode", codes[1] ?? "");
  await page.click("button[type=submit]");
  await shows(page, "Your authenticator app is still on");
  await shows(page, "9 of 10 recovery codes are left.");
  await page.click("button", "Set it up again");
  await page.until("document.querySelector('svg.qr') !== null");
  const next = new URL(
    await page.run<string>(
      "[...document.querySelectorAll('a')].find((a) => a.textContent === 'Open in an authenticator app').href",
    ),
  ).searchParams.get("secret");
  assert.ok(next !== null && next !== key);
  await fill(page, "authenticator", appCode(next, -1));
  await shows(page, "The new app is the one that counts now.");
  await page.click("button", "Done");
  await shows(page, "Overview");

  // Turned off in Settings with the code of the new app.
  await page.hash("#/settings");
  await shows(page, "Use another app or phone");
  await page.click("button", "Turn it off");
  await page.until("document.querySelector('[role=dialog] button[type=submit]') !== null");
  // The second proof is a moment old, so the form asks for nothing: one press.
  assert.equal(await page.run("document.querySelectorAll('[role=dialog] input').length"), 0);
  await page.click("[role=dialog] button[type=submit]", "Turn it off");
  await shows(page, "The authenticator app is off. Signing in needs the password alone.");
  await page.until("document.querySelector('[role=dialog]') === null");
  await page.click("button", "Sign out");
  await fill(page, "password", "the fourth password");
  await page.click("button[type=submit]");
  await shows(page, "Overview");
  await page.hash("#/alerts");
  await shows(page, "The authenticator app was turned off");
  await shows(page, "Another authenticator app was set up");
  assert.deepEqual(faults(page), []);
  for (const secret of [key, next]) assert.ok(!printed.includes(secret));
  assert.match(printed, /"code":"admin-authenticator-on"/);
  assert.match(printed, /"code":"admin-authenticator-off".*"result":"settings"/);
});
