/**
 * Passkeys in a real browser against the real server, with the browser's own passkey made in
 * software: added in the first start, signing in alone, a new password after it, renaming, removing,
 * the server's code that removes them all, and the addresses where no passkey can work.
 */
import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Browser, type Page } from "./chrome.js";
import { type Demo, startDemo } from "./drive.js";

const CLI = fileURLToPath(new URL("../../../server-app/dist/src/cli.js", import.meta.url));
const WEB = fileURLToPath(new URL("../web", import.meta.url));
const PASSWORD = "a password for the test";
const NEXT = "the password after the passkey";
/** A name that is no `localhost`, reached without https: no browser takes a passkey there. */
const PLAIN_NAME = "itsyncs.test";

const folder = mkdtempSync(path.join(tmpdir(), "itsyncs-passkeys-"));
let server: ChildProcess;
let browser: Browser;
let demo: Demo;
let page: Page;
let port = 0;
let printed = "";
let env: NodeJS.ProcessEnv = {};
let authenticator = "";

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const found = (probe.address() as { port: number }).port;
      probe.close(() => resolve(found));
    });
  });

async function until(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`did not happen: ${what}\n${printed}`);
}

const at = (host: string): string => `http://${host}:${port}/`;

before(async () => {
  port = await freePort();
  const inherited = Object.entries(process.env).filter(([n]) => !n.startsWith("ITSYNCS_"));
  env = {
    ...Object.fromEntries(inherited),
    NODE_NO_WARNINGS: "1",
    ITSYNCS_DATA_DIR: path.join(folder, "data"),
    ITSYNCS_LISTEN: `127.0.0.1:${port}`,
    ITSYNCS_CONTROL_SOCKET:
      process.platform === "win32"
        ? `\\\\.\\pipe\\itsyncs-passkeys-${process.pid}`
        : path.join(folder, "run", "sock"),
    ITSYNCS_PUBLIC_URL: at("localhost"),
    ITSYNCS_ALLOWED_HOSTS: `localhost,127.0.0.1,${PLAIN_NAME}`,
    ITSYNCS_WEB_DIR: WEB,
    // No test asks GitHub anything.
    ITSYNCS_UPDATE_CHECK: "no",
    ITSYNCS_LOG_LEVEL: "info",
  };
  server = spawn(process.execPath, [CLI, "serve"], { env, stdio: ["ignore", "pipe", "pipe"] });
  for (const stream of [server.stdout, server.stderr]) {
    stream?.on("data", (piece: Buffer) => {
      printed += piece.toString();
    });
  }
  await until(() => printed.includes('"code":"serving"') && printed.includes("setup-code"), "up");
  // The name that is no `localhost` leads to this machine, as a line in a hosts file would.
  browser = await Browser.start([`--host-resolver-rules=MAP ${PLAIN_NAME} 127.0.0.1`]);
  ({ page } = await browser.page());
  await page.look({ width: 1280, height: 900 });
  // The browser's own passkey in software: it is in this device, and it checks the person.
  await page.send("WebAuthn.enable");
  const made = await page.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  authenticator = String(made.authenticatorId);
  demo = await startDemo();
});

after(async () => {
  await demo.stop();
  await browser.stop();
  const ended = new Promise((r) => server.once("close", r));
  server.kill();
  await ended;
  rmSync(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

const text = (on: Page = page): Promise<string> => on.run("document.body.innerText");
/** Waits for the words. When they do not come, what the page says in their place is told. */
const shows = (words: string, on: Page = page): Promise<void> =>
  on.until(`document.body.innerText.includes(${JSON.stringify(words)})`).catch(async () => {
    const said = (await text(on)).replaceAll("\n", " | ");
    throw new Error(`the page does not show "${words}". It says: ${said}`);
  });
const count = (selector: string, on: Page = page): Promise<number> =>
  on.run(`document.querySelectorAll(${JSON.stringify(selector)}).length`);
const fill = async (name: string, value: string, on: Page = page): Promise<void> => {
  await on.until(`document.querySelector("input[name=${name}]") !== null`);
  await on.run(`document.querySelector("input[name=${name}]").select()`);
  await on.type(value);
};
/** The answers a person asked to see that were refused, such as a wrong passkey, are no faults. */
const faults = (on: Page = page): string[] =>
  on.problems.filter(
    // Over plain http the browser also notes that it ignores a header meant for https.
    (problem) => !/status of (?:401|403)|Cross-Origin-Opener-Policy header/.test(problem),
  );
const kept = async (): Promise<number> =>
  (
    (await page.send("WebAuthn.getCredentials", { authenticatorId: authenticator }))
      .credentials as unknown[]
  ).length;
const verified = (isUserVerified: boolean): Promise<unknown> =>
  page.send("WebAuthn.setUserVerified", { authenticatorId: authenticator, isUserVerified });
const row = (): Promise<string> =>
  page.run("document.querySelector('[data-passkey]')?.innerText ?? ''");

/**
 * Whether the passkey in software answers by itself. It would also answer what the page offers
 * below the password field, where a person must choose first, so it is off until a button is pressed.
 */
const answers = (enabled: boolean): Promise<unknown> =>
  page.send("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId: authenticator, enabled });

async function signOut(): Promise<void> {
  await answers(false);
  await page.hash("#/settings");
  await page.click("button", "Sign out");
  await shows("Forgot password?");
}

/** Signs in with the passkey alone: one press, and nothing is typed. */
async function withPasskey(): Promise<void> {
  await pressPasskey();
  await page.until("document.querySelector('nav') !== null").catch(async (cause: Error) => {
    const said = [cause.message, "The page says:", await text(), ...page.problems];
    throw new Error(said.join(" | "));
  });
}

/** Lets the passkey answer again, and presses the button: the window that opens gets its answer. */
async function pressPasskey(): Promise<void> {
  await answers(true);
  await page.click("button", "Sign in with a passkey");
}

test("the first start offers a passkey after the authenticator app, and adds one", async () => {
  await page.open(at("localhost"));
  await shows("Set up ItSyncs");
  await fill("code", /"setupCode":"([^"]+)"/.exec(printed)?.[1] ?? "");
  await page.click("button[type=submit]");
  await page.click("button[type=submit]", "Test the connection");
  await shows("The server was reached");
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
  await shows("Step 5 of 8: Authenticator app");
  await page.click("button", "Skip for now");
  await shows("Step 6 of 8: Passkey");
  await page.until("document.activeElement.textContent === 'Add a passkey'");
  const said = await text();
  assert.match(said, /without the password\. The password keeps working\./);
  assert.match(said, /This step is optional\. You can do it later under Settings\./);
  assert.equal(await kept(), 0, "nothing is made before it is asked for");
  await page.click("button", "Add a passkey");
  // The password was given a moment ago, so nothing is asked: the name comes next.
  await page.until("document.querySelector('input[name=name]') !== null");
  const first = await page.run<string>("document.querySelector('input[name=name]').value");
  assert.match(first, /^(Chrome|Edge) on \w+$/, "a name to begin with, from the browser");
  assert.equal(
    await page.run("document.activeElement === document.querySelector('input[name=name]')"),
    true,
    "the name is ready to be typed over",
  );
  await page.type("  ");
  await page.press("Enter");
  await shows("Type a name for the passkey.");
  assert.equal(await kept(), 0);
  await fill("name", "The test laptop");
  await page.press("Enter");
  await shows("The passkey is added. From the next sign-in on, choose Sign in with a passkey.");
  assert.equal(await kept(), 1, "the browser's passkey holds it");
  await page.click("button", "Done");
  await shows("Connect the first device");
  await page.click("button", "Later");
  await shows("Overview");
  assert.match(printed, /"code":"admin-passkey-added"/);
});

test("Settings list the passkey: its name, when, where it lives, and the address it belongs to", async () => {
  await page.hash("#/settings");
  await shows("Passkeys");
  await page.until("document.querySelector('[data-passkey]') !== null");
  const shown = await row();
  assert.match(shown, /^The test laptop\n/);
  assert.match(shown, /Added \d{1,2} [A-Z][a-z]{2} \d{4}, \d{2}:\d{2}\. Not used yet\./);
  assert.match(shown, /Only on the device it was made on\./);
  assert.equal(
    await page.run("document.querySelector('[data-passkey-address]').textContent"),
    `A passkey belongs to this address, http://localhost:${port}. If the server's address changes, the passkeys stop working, and you sign in with your password.`,
  );
  assert.equal(await count("[data-passkey-off]"), 0);
  assert.match(await text(), /Status:\s*1 added/);
  await page.hash("#/alerts");
  await shows("A passkey was added");
});

test("the passkey alone signs in: one press, no password and no code", async () => {
  await signOut();
  assert.equal(
    await page.run("document.querySelector('input[name=password]').autocomplete"),
    "current-password webauthn",
    "the browser may offer its passkeys below the password field",
  );
  const before = page.requests.filter((url) => url.endsWith("/sign-in")).length;
  await withPasskey();
  await shows("Overview");
  assert.equal(
    page.requests.filter((url) => url.endsWith("/sign-in")).length,
    before,
    "no password was sent",
  );
  await page.hash("#/settings");
  await page.until("document.querySelector('[data-passkey]') !== null");
  assert.match(await row(), /Last used \d{1,2} [A-Z][a-z]{2} \d{4}, \d{2}:\d{2}\./);
  assert.match(printed, /"code":"admin-signed-in".*"second":"passkey"/);
});

test("nothing chosen is said calmly and is no fault, and the next press works", async () => {
  await signOut();
  // The person is not recognised: the browser gives nothing, as when its window is closed.
  await verified(false);
  await pressPasskey();
  await shows(
    "Nothing was chosen, so nobody was signed in. Choose a passkey, or use your password.",
  );
  assert.equal(await count("[data-passkey-said=quiet][role=status]"), 1);
  assert.equal(await count("[role=alert]"), 0, "it is no alert");
  assert.equal(await count("nav"), 0);
  await verified(true);
  await withPasskey();
  await shows("Overview");
});

test("a new password after the passkey, without the old one", async () => {
  await page.hash("#/settings");
  await page.click("button", "Set a new password with a passkey");
  await shows("You showed a passkey a moment ago, so nothing more is asked.");
  assert.equal(await count("[role=dialog] input[name=current]"), 0, "the old one is not asked");
  await fill("password", "short");
  await page.press("Enter");
  await shows("Use at least 12 characters.");
  await fill("password", NEXT);
  await fill("again", NEXT);
  await page.press("Enter");
  await shows("The new password is set. Every other browser must sign in again.");
  await page.until("document.querySelector('[role=dialog]') === null");
  await page.hash("#/alerts");
  await shows("The admin password was reset");
  // The old password is over, the new one signs in, and the passkey still does.
  await signOut();
  await fill("password", PASSWORD);
  await page.press("Enter");
  await shows("That password does not match. Nothing was changed.");
  await fill("password", NEXT);
  await page.press("Enter");
  await page.until("document.querySelector('nav') !== null");
  await signOut();
  await withPasskey();
  assert.match(printed, /"code":"admin-password-reset".*"result":"passkey"/);
});

test("renaming, and a second passkey that the same device will not make", async () => {
  await page.hash("#/settings");
  await page.click("[data-passkey] button", "Rename");
  await page.until("document.querySelector('[role=dialog] input[name=name]') !== null");
  assert.equal(
    await page.run("document.querySelector('[role=dialog] input[name=name]').value"),
    "The test laptop",
  );
  await fill("name", "Laptop on the desk");
  await page.press("Enter");
  await shows("The passkey is now called Laptop on the desk.");
  await page.until("document.querySelector('[role=dialog]') === null");
  assert.match(await row(), /^Laptop on the desk\n/);
  // The device is told which passkeys there are, and makes no second one.
  await page.click("button", "Add a passkey");
  await page.until("document.querySelector('[role=dialog] input[name=name]') !== null");
  await page.press("Enter");
  await shows(
    "This device or password manager has a passkey for this server already, so no second one was made. Nothing was changed.",
  );
  assert.equal(await kept(), 1);
  await page.press("Escape");
  await page.until("document.querySelector('[role=dialog]') === null");
  assert.equal(await count("[data-passkey]"), 1);
});

test("removing the last passkey is said plainly, and then it signs in no more", async () => {
  await page.hash("#/settings");
  await page.click("[data-passkey] button", "Remove");
  await shows(
    'After this, the passkey "Laptop on the desk" no longer signs in. Your password keeps working.',
  );
  const said = await page.run<string>("document.querySelector('[role=dialog]').innerText");
  assert.match(
    said,
    /It is your last passkey\. That is fine: signing in then needs your password\./,
  );
  assert.match(said, /delete it as well where it is kept/);
  // Cancel changes nothing.
  await page.click("[role=dialog] button", "Cancel");
  await page.until("document.querySelector('[role=dialog]') === null");
  assert.equal(await count("[data-passkey]"), 1);
  await page.click("[data-passkey] button", "Remove");
  await page.click("[role=dialog] button[type=submit]", "Remove the passkey");
  await shows('The passkey "Laptop on the desk" was removed. It no longer signs in.');
  await page.until("document.querySelector('[data-passkey]') === null");
  assert.match(await text(), /Passkeys\s+Status:\s*None/);
  await page.hash("#/alerts");
  await shows("A passkey was removed");
  // The browser still has it. The server does not, and says so without a word on why.
  await signOut();
  const sent = (): number => page.requests.filter((url) => url.endsWith("/passkey-sign-in")).length;
  const before = sent();
  await pressPasskey();
  await shows(
    "That passkey does not sign in here. It may have been removed, or belong to another server. Nothing was changed. Use your password.",
  );
  // A passkey that answers without a person is not sent again and again: wrong tries are counted.
  await new Promise((r) => setTimeout(r, 1500));
  assert.ok(sent() - before <= 2, `sent ${sent() - before} times`);
  assert.equal(await count("[data-passkey-said=problem][role=alert]"), 1);
  assert.equal(await count("nav"), 0);
  assert.match(printed, /"code":"admin-passkey-removed".*"result":"settings"/);
});

test("the server's code removes every passkey with the password", async () => {
  await fill("password", NEXT);
  await page.press("Enter");
  await page.until("document.querySelector('nav') !== null");
  // The browser's passkey is emptied as a person would, and a new one is added.
  await page.send("WebAuthn.clearCredentials", { authenticatorId: authenticator });
  await page.hash("#/settings");
  await page.click("button", "Add a passkey");
  await page.until("document.querySelector('[role=dialog] input[name=name]') !== null");
  await fill("name", "Added before the reset");
  await page.press("Enter");
  await shows("The passkey is added.");
  await page.click("[role=dialog] button", "Done");
  await page.until("document.querySelector('[data-passkey]') !== null");
  await signOut();
  const said = execFileSync(process.execPath, [CLI, "reset-code"], { env, encoding: "utf8" });
  const code = /^code:\s+(\S+)$/m.exec(said)?.[1] ?? "";
  await page.click("button", "Forgot password?");
  await page.click("button", "I have a code from the server");
  await shows("An authenticator app that was on is turned off, and every passkey is removed.");
  await fill("code", code);
  await fill("password", PASSWORD);
  await fill("again", PASSWORD);
  await page.press("Enter");
  await shows("Save your recovery codes");
  await page.click("button", "Show my recovery codes");
  await page.until("document.querySelectorAll('[data-codes] li').length === 10");
  await fill(
    "code",
    await page.run<string>("document.querySelector('[data-codes] li').textContent"),
  );
  await page.press("Enter");
  await shows("Overview");
  await page.hash("#/settings");
  await shows("Passkeys");
  assert.equal(await count("[data-passkey]"), 0, "none is left");
  await page.hash("#/alerts");
  await shows("Every passkey was removed");
  await signOut();
  await pressPasskey();
  await shows("That passkey does not sign in here.");
  assert.match(printed, /"code":"admin-passkey-removed".*"result":"server-code"/);
  assert.deepEqual(faults(), []);
});

test("at 127.0.0.1 no browser takes a passkey: the page says where one works, and the password signs in", async () => {
  const { page: other } = await browser.page();
  await other.look({ width: 1280, height: 900 });
  await other.open(at("127.0.0.1"));
  await shows("Forgot password?", other);
  assert.equal(await count("button", other), 2, "Sign in, and Forgot password?");
  assert.equal(
    await other.run("document.querySelector('[data-passkey-off]').textContent"),
    "Passkeys do not work at the address this page was opened at.",
  );
  assert.equal(
    await other.run("document.querySelector('input[name=password]').autocomplete"),
    "current-password",
  );
  assert.ok(!other.requests.some((url) => url.includes("passkey")), "nothing is asked for one");
  await fill("password", PASSWORD, other);
  await other.press("Enter");
  await other.until("document.querySelector('nav') !== null");
  await other.hash("#/settings");
  await shows("Passkeys", other);
  assert.equal(
    await other.run("document.querySelector('[data-passkey-off]').textContent"),
    `Passkeys work only at http://localhost:${port}, and this page was opened at another address.`,
  );
  assert.equal(await count("[data-passkey-address]", other), 0);
  const add = `[...document.querySelectorAll("button")].find((b) => b.textContent.startsWith("Add a passkey"))`;
  assert.equal(await other.run(`${add}.getAttribute("aria-disabled")`), "true");
  assert.match(await other.run<string>(`${add}.textContent`), /Passkeys work only at/);
  await other.click("button", "Add a passkey");
  assert.equal(await count("[role=dialog]", other), 0, "pressing it opens nothing");
  assert.deepEqual(faults(other), []);
});

test("over plain http at a name that is no localhost, the page falls back to the password and says why", async () => {
  const { page: other } = await browser.page();
  await other.look({ width: 1280, height: 900 });
  await other.open(at(PLAIN_NAME));
  await shows("Forgot password?", other);
  assert.equal(await other.run("window.isSecureContext"), false, "the browser offers no passkey");
  assert.equal(await count("button", other), 2);
  const reason =
    "Passkeys work only at an address that starts with https, or at localhost on the server's own machine.";
  assert.equal(await other.run("document.querySelector('[data-passkey-off]').textContent"), reason);
  assert.equal(
    await other.run("document.querySelector('input[name=password]').autocomplete"),
    "current-password",
  );
  await fill("password", PASSWORD, other);
  await other.press("Enter");
  await other.until("document.querySelector('nav') !== null");
  await other.hash("#/settings");
  await shows("Passkeys", other);
  assert.equal(await other.run("document.querySelector('[data-passkey-off]').textContent"), reason);
  const add = `[...document.querySelectorAll("button")].find((b) => b.textContent.startsWith("Add a passkey"))`;
  assert.equal(await other.run(`${add}.getAttribute("aria-disabled")`), "true");
  assert.deepEqual(faults(other), []);
});

test("the list says where each passkey lives, and one of another address says so", async () => {
  const { page: shown } = await demo.browser.page();
  await shown.look({ width: 1280, height: 900 });
  await shown.open(demo.url("passkeys", "settings"));
  await shown.until("document.querySelectorAll('[data-passkey]').length === 4");
  const rows = await shown.run<string[]>(
    "[...document.querySelectorAll('[data-passkey]')].map((e) => e.innerText)",
  );
  assert.match(
    rows[0] ?? "",
    /^Password manager\n.*Last used .*\nKept in your password manager and available on your other devices\./,
  );
  assert.match(
    rows[1] ?? "",
    /^Laptop in the study\n.*Not used yet\.\nOnly on the device it was made on\./,
  );
  assert.match(rows[2] ?? "", /^Security key on the key ring\n.*\nOn a security key\./);
  assert.match(
    rows[3] ?? "",
    /It belongs to another address, notes\.old\.example, and does not work at this one\./,
  );
  assert.match(await text(shown), /Status:\s*4 added/);
  // Each button says which passkey it is for.
  assert.equal(
    await shown.run("document.querySelector('[data-passkey] button').getAttribute('aria-label')"),
    "Rename… Password manager",
  );
  // Removing one of several does not call it the last.
  await shown.click("[data-passkey] button", "Remove");
  await shows('After this, the passkey "Password manager" no longer signs in.', shown);
  assert.doesNotMatch(
    await shown.run<string>("document.querySelector('[role=dialog]').innerText"),
    /last passkey/,
  );
  await shown.click("[role=dialog] button[type=submit]", "Remove the passkey");
  await shown.until("document.querySelectorAll('[data-passkey]').length === 3");
  assert.deepEqual(shown.problems, []);
});

test("a phone shows the sign-in page and the list without a sideways scroll", async () => {
  const { page: phone } = await demo.browser.page();
  await phone.look({ width: 375, height: 812, touch: true });
  await phone.open(demo.url("passkeys", "settings"));
  await phone.until("document.querySelectorAll('[data-passkey]').length === 4");
  assert.equal(await phone.run("document.documentElement.scrollWidth <= window.innerWidth"), true);
  await phone.open(at("localhost"));
  await shows("Sign in with a passkey", phone);
  assert.equal(await phone.run("document.documentElement.scrollWidth <= window.innerWidth"), true);
  const size = await phone.run<number>(
    `[...document.querySelectorAll("button")].find((b) => b.textContent === "Sign in with a passkey").getBoundingClientRect().height`,
  );
  assert.ok(size >= 44, "large enough for a finger");
});
