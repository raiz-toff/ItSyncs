/**
 * A newer version of ItSyncs in a real browser, against the real server and a stand-in for GitHub
 * on this machine (spec 011): the notice, hiding it, Settings, "Check now", the switch, and the
 * commands that fit a server started by the try.
 */
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Browser, type Page } from "./chrome.js";

const CLI = fileURLToPath(new URL("../../../server-app/dist/src/cli.js", import.meta.url));
const WEB = fileURLToPath(new URL("../web", import.meta.url));
const PASSWORD = "a password for the test";

const folder = mkdtempSync(path.join(tmpdir(), "itsyncs-updates-"));
let server: ChildProcess;
let browser: Browser;
let page: Page;
let address = "";
let port = 0;
let printed = "";

/** What the stand-in for GitHub was asked, and the newest release it tells of. */
const github = {
  asked: [] as { readonly url: string; readonly headers: Record<string, string> }[],
  tag: "99.0.0",
};
let fake: http.Server;

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port: free } = probe.address() as { port: number };
      probe.close(() => resolve(free));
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
  fake = http.createServer((request, response) => {
    const headers: Record<string, string> = {};
    for (let at = 0; at < request.rawHeaders.length; at += 2) {
      headers[(request.rawHeaders[at] ?? "").toLowerCase()] = request.rawHeaders[at + 1] ?? "";
    }
    github.asked.push({ url: request.url ?? "", headers });
    response.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    // As GitHub answers, with a name and notes that must never reach the page.
    response.end(
      JSON.stringify({
        tag_name: github.tag,
        name: "<img src=x onerror=document.title='owned'>",
        body: "<script>document.title='owned'</script>",
        html_url: "https://evil.example/",
        draft: false,
        prerelease: false,
      }),
    );
  });
  await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
  const githubPort = (fake.address() as AddressInfo).port;

  port = await freePort();
  address = `http://127.0.0.1:${port}/`;
  const inherited = Object.entries(process.env).filter(([n]) => !n.startsWith("ITSYNCS_"));
  const env = {
    ...Object.fromEntries(inherited),
    NODE_NO_WARNINGS: "1",
    ITSYNCS_DATA_DIR: path.join(folder, "data"),
    ITSYNCS_LISTEN: `127.0.0.1:${port}`,
    ITSYNCS_CONTROL_SOCKET:
      process.platform === "win32"
        ? `\\\\.\\pipe\\itsyncs-updates-${process.pid}`
        : path.join(folder, "run", "sock"),
    ITSYNCS_PUBLIC_URL: address,
    ITSYNCS_WEB_DIR: WEB,
    ITSYNCS_LOG_LEVEL: "info",
    // As the try starts it. The check asks the stand-in, and nobody else.
    ITSYNCS_RUNS_IN: "try",
    ITSYNCS_UPDATE_CHECK_TEST_URL: `http://127.0.0.1:${githubPort}/repos/raiz-toff/ItSyncs/releases/latest`,
  };
  server = spawn(process.execPath, [CLI, "serve"], { env, stdio: ["ignore", "pipe", "pipe"] });
  for (const stream of [server.stdout, server.stderr]) {
    stream?.on("data", (piece: Buffer) => {
      printed += piece.toString();
    });
  }
  await until(() => printed.includes('"code":"serving"') && printed.includes("setup-code"), "up");
  browser = await Browser.start();
  ({ page } = await browser.page());
  await page.look({ width: 1280, height: 900 });
});

after(async () => {
  await browser.stop();
  const ended = new Promise((r) => server.once("close", r));
  server.kill();
  await ended;
  fake.closeAllConnections();
  fake.close();
  rmSync(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

const text = (): Promise<string> => page.run("document.body.innerText");
const shows = (words: string): Promise<void> =>
  page.until(`document.body.innerText.includes(${JSON.stringify(words)})`);
const fill = async (name: string, value: string): Promise<void> => {
  await page.until(`document.querySelector("input[name=${name}]") !== null`);
  await page.run(`document.querySelector("input[name=${name}]").focus()`);
  await page.type(value);
};
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** The lines of the server's log about the check, as level and result. */
const checks = (): string[] =>
  printed
    .split("\n")
    .filter((line) => line.includes('"code":"update-check"'))
    .map((line) => {
      const said = JSON.parse(line) as { level: string; result: string };
      return `${said.level} ${said.result}`;
    });

test("the first start names the try's command, says that the check exists, and asks nothing", async () => {
  await page.open(address);
  await shows("Set up ItSyncs");
  // The command of the try with its port, and no command of Docker.
  await shows(`node dist/try/server.mjs setup-code --port ${port}`);
  await shows("The server printed a setup code in its window when it started.");
  await shows("You started the server with --data, so add the same --data here.");
  assert.doesNotMatch(await text(), /docker|container/i);

  const code = /"setupCode":"([^"]+)"/.exec(printed)?.[1] ?? "";
  await fill("code", code);
  await page.click("button[type=submit]");
  await shows("How is the server reached?");
  await page.click("button[type=submit]", "Test the connection");
  await shows("The server was reached");
  await page.click("button[type=submit]", "Continue");
  await shows("Choose a password");
  await fill("password", PASSWORD);
  await fill("again", PASSWORD);
  await page.click("button[type=submit]");
  await shows("Save your recovery codes");
  await page.until("document.querySelectorAll('[data-codes] li').length === 10");
  const codes = await page.run<string[]>(
    "[...document.querySelectorAll('[data-codes] li')].map((e) => e.textContent)",
  );
  await fill("code", codes[0] ?? "");
  await page.click("button[type=submit]");
  await shows("Step 5 of 8: Authenticator app");
  await page.click("button", "Skip for now");
  await shows("Step 6 of 8: Passkey");
  await page.click("button", "Continue");
  await shows("Connect the first device");
  // Said before any check is made, with the way to turn it off.
  await shows(
    "Once a day this server asks GitHub whether a newer ItSyncs exists. It sends nothing about you or your notes. You can turn this off under Settings.",
  );
  await page.click("button", "Later");
  await shows("Overview");
  assert.equal(github.asked.length, 0, "nothing was asked during the first start");
  assert.doesNotMatch(await text(), /is available/);
});

test("Settings: not checked yet, then Check now asks once and tells the newer version", async () => {
  await page.hash("#/settings");
  await shows("New versions");
  await shows("Not checked yet.");
  const running = await page.run<string>(
    "/You have ItSyncs (\\d+\\.\\d+\\.\\d+)\\./.exec(document.body.innerText)[1]",
  );
  await page.click("main button", "Check now");
  await shows(`ItSyncs 99.0.0 is available. You have ${running}.`);
  await shows("Last checked: less than a minute ago");
  assert.equal(github.asked.length, 1);
  // What the stand-in received is all that was sent: nothing about this server.
  assert.deepEqual(github.asked[0], {
    url: "/repos/raiz-toff/ItSyncs/releases/latest",
    headers: {
      "user-agent": "ItSyncs",
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      connection: "close",
      host: github.asked[0]?.headers.host ?? "",
    },
  });
  assert.doesNotMatch(JSON.stringify(github.asked[0]), new RegExp(running.replaceAll(".", "\\.")));
  // Nothing GitHub wrote is on the page, as text or as anything else.
  assert.doesNotMatch(await text(), /owned|onerror|evil|script/);
  assert.notEqual(await page.run("document.title"), "owned");
  assert.equal(await page.run("document.querySelectorAll('main img').length"), 0);

  // A second press a moment later asks nobody, and says why.
  await page.click("main button", "Check now");
  await shows("It was checked a moment ago. Try again in a minute.");
  assert.equal(github.asked.length, 1);
  assert.deepEqual(checks(), ["info newer"]);
});

test("the Overview shows the notice with its two links, and the steps fit the try", async () => {
  await page.hash("#/overview");
  await shows("ItSyncs 99.0.0 is available.");
  const link = await page.run<[string, string, string]>(
    "(() => { const a = [...document.querySelectorAll('[data-update-notice] a')].find((e) => e.textContent.startsWith('What is new')); return [a.href, a.target, a.rel]; })()",
  );
  assert.deepEqual(link, [
    "https://github.com/raiz-toff/ItSyncs/releases/tag/99.0.0",
    "_blank",
    "noopener noreferrer",
  ]);
  // It is information: the page's first sentence does not count it.
  assert.equal(await page.run("document.querySelector('h1').textContent"), "Your server is ready.");
  assert.equal(
    await page.run(
      "document.querySelector('[aria-label=\"Needs attention\"] [data-update-notice]')",
    ),
    null,
  );

  await page.click("[data-update-notice] button", "How to update");
  await page.until("document.querySelector('[role=dialog]') !== null");
  const steps = await page.run<string>("document.querySelector('[role=dialog]').innerText");
  assert.match(steps, /ItSyncs does not update by itself\./);
  for (const line of [
    "git pull",
    "npm ci",
    "npm run try",
    `node dist/try/server.mjs start --port ${port}`,
  ]) {
    assert.ok(steps.includes(line), line);
  }
  assert.doesNotMatch(steps, /docker/i);
  const guide = await page.run<[string, string, string]>(
    "(() => { const a = document.querySelector('[role=dialog] a'); return [a.href, a.target, a.rel]; })()",
  );
  assert.deepEqual(guide, [
    "https://github.com/raiz-toff/ItSyncs/blob/main/TRY-IT.md",
    "_blank",
    "noopener noreferrer",
  ]);
  await page.press("Escape");
  await page.until("document.querySelector('[role=dialog]') === null");
});

test("the notice is hidden for this version, in every browser, and Settings goes on showing it", async () => {
  await page.click("[data-update-notice] button[aria-label^='Hide this notice']");
  await page.until("document.querySelector('[data-update-notice]') === null");
  await shows("Hidden until the next version. Settings still shows it.");
  // Undo brings it back, and hiding it again holds.
  await page.click("button", "Undo");
  await page.until("document.querySelector('[data-update-notice]') !== null");
  await page.click("[data-update-notice] button[aria-label^='Hide this notice']");
  await page.until("document.querySelector('[data-update-notice]') === null");

  // Loaded anew, it stays hidden: the server keeps it, not this browser.
  await page.open(address);
  await shows("Your server is ready.");
  await wait(300);
  assert.equal(await page.run("document.querySelector('[data-update-notice]')"), null);
  assert.deepEqual(await page.run("[localStorage.length, sessionStorage.length]"), [0, 0]);
  await page.hash("#/settings");
  await shows("ItSyncs 99.0.0 is available.");
  assert.equal(github.asked.length, 1, "hiding and loading asked nobody");
});

test("the switch turns the check off with no restart: nothing is asked, and the page says so", async () => {
  await page.click("main [data-update-switch] [role=switch]");
  await shows("Update check is off. You have ItSyncs");
  await shows("Update check is off. The server asks GitHub nothing.");
  assert.equal(
    await page.run("document.querySelector('[data-update-switch] [role=switch]').ariaChecked"),
    "false",
  );
  const shown = await page.run<string>(
    "document.querySelector('section[aria-label=\"New versions\"] [data-panel]').innerText",
  );
  assert.doesNotMatch(shown, /Check now|Last checked|is available/);
  await page.hash("#/overview");
  await shows("Your server is ready.");
  assert.equal(await page.run("document.querySelector('[data-update-notice]')"), null);
  await wait(1500);
  assert.equal(github.asked.length, 1, "not one request while it is off");

  // On again: the page says so. The last check was a moment ago, so nobody is asked again yet.
  await page.hash("#/settings");
  await page.click("main [data-update-switch] [role=switch]");
  await shows("Update check is on.");
  await shows("ItSyncs 99.0.0 is available.");
  // Turning it on asks as "Check now" does: not again within a minute of the last check.
  assert.ok(github.asked.length <= 2);
  // The whole time the log has nothing above `info` about the check.
  assert.ok(checks().every((line) => line.startsWith("info ")));
  assert.deepEqual(
    page.problems.filter((problem) => !/status of (?:401|403)/.test(problem)),
    [],
  );
});

test("a lost password: the page names the try's command, with its port and a word about --data", async () => {
  await page.click("button", "Sign out");
  await shows("Forgot password?");
  await page.click("button", "Forgot password?");
  await page.click("button", "I have a code from the server");
  await shows(`node dist/try/server.mjs reset-code --port ${port}`);
  await shows(
    "Run it in the folder of ItSyncs, in a second window. You started the server with --data, so add the same --data here.",
  );
  const shown = await text();
  assert.doesNotMatch(shown, /docker/i);
  // The data folder itself is not told to a person who is not signed in.
  assert.ok(!shown.includes(folder) && !shown.includes(path.basename(folder)));
});
