/**
 * The authenticator app as a person meets it: the second screen of a sign-in, the ways on without
 * the app, setting it up with a picture, a link and a key, and turning it off.
 */
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import type { Look, Page } from "./chrome.js";
import { type Demo, startDemo } from "./drive.js";

let demo: Demo;
let page: Page;
let context: string;
const DESK: Look = { width: 1280, height: 900 };
const PHONE: Look = { width: 375, height: 812, touch: true };
const WITH_APP = "signed out, authenticator on";
const KEY = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";

before(async () => {
  demo = await startDemo();
});
after(() => demo.stop());
beforeEach(async () => {
  ({ page, context } = await demo.browser.page());
  await page.look(DESK);
});

const open = (scene: string, place: string, more = ""): Promise<void> =>
  page.open(demo.url(scene, place, more));
const count = (selector: string): Promise<number> =>
  page.run(`document.querySelectorAll(${JSON.stringify(selector)}).length`);
const text = (): Promise<string> => page.run("document.body.innerText");
const shows = (words: string): Promise<void> =>
  page.until(`document.body.innerText.includes(${JSON.stringify(words)})`);
const title = (words: string): Promise<void> =>
  page.until(`document.querySelector("main h1")?.textContent === ${JSON.stringify(words)}`);
const active = (selector: string): Promise<boolean> =>
  page.run(`document.activeElement?.matches(${JSON.stringify(selector)}) === true`);
const value = (selector: string): Promise<string> =>
  page.run(`document.querySelector(${JSON.stringify(selector)}).value`);
const CODE = "input[name=authenticator]";

/** The password, as the first screen takes it. */
async function password(): Promise<void> {
  await page.click("input[name=password]");
  await page.type("the right password");
  await page.press("Enter");
}

test("signing in: the password, then one field for six digits that sends itself", async () => {
  await open(WITH_APP, "overview");
  assert.equal(await count(CODE), 0, "nothing of the second step before the password");
  await page.click("input[name=password]");
  await page.type("wrong");
  await page.press("Enter");
  await shows("That password does not match. Nothing was changed.");
  assert.equal(await count(CODE), 0, "a wrong password is told nothing about the app");
  await page.run("document.querySelector('input[name=password]').select()");
  await page.type("the right password");
  await page.press("Enter");
  await title("Type the code from your app");
  assert.ok(await active(CODE), "the keyboard is in the field");
  assert.deepEqual(
    await page.run(
      `(() => { const i = document.querySelector("${CODE}"); return [i.inputMode, i.autocomplete, i.type, i.labels[0].textContent]; })()`,
    ),
    ["numeric", "one-time-code", "text", "6-digit code (required)"],
  );
  assert.equal(await count("input[type=password]"), 0, "the password is not on this screen");
  // Enter with nothing, then too few.
  await page.press("Enter");
  await shows("Type the 6 digits the app shows.");
  await page.type("12 34");
  assert.equal(await value(CODE), "1234", "what is no digit is left out");
  await page.press("Enter");
  await shows("Type the 6 digits the app shows.");
  // A wrong code: said, the field emptied, and the keyboard still in it.
  await page.run(`document.querySelector("${CODE}").select()`);
  await page.type("000000");
  await shows("That code does not match, or it was used before. Nothing was changed.");
  await page.until(`document.querySelector("${CODE}").value === ""`);
  assert.ok(await active(CODE));
  assert.equal(
    await page.run(`document.querySelector("${CODE}").getAttribute("aria-invalid")`),
    "true",
  );
  // Pasted as an app shows it, with a space: it goes on by itself.
  await page.type("123 456");
  await title("Your server is ready.");
});

test("a code of another time is not taken, and both clocks are shown", async () => {
  await open(WITH_APP, "overview");
  await password();
  await title("Type the code from your app");
  await page.type("999999");
  await shows("That code belongs to another time, so it was not taken.");
  const said = await text();
  const clocks =
    /The server's clock shows (\d{1,2} [A-Z][a-z]{2} \d{4}, \d{2}:\d{2}:\d{2})\. This device shows (\d{1,2} [A-Z][a-z]{2} \d{4}, \d{2}:\d{2}:\d{2})\./.exec(
      said,
    );
  assert.ok(clocks !== null, said);
  assert.notEqual(clocks[1], clocks[2], "the two differ, and the owner sees by how much");
  assert.equal(await value(CODE), "");
  assert.equal(await count("nav"), 0, "nobody is in");
});

test("without the app: a recovery code signs in, and the page asks what becomes of the app", async () => {
  await open(WITH_APP, "overview");
  await password();
  await title("Type the code from your app");
  await page.click("button", "I can't use my authenticator app");
  await title("Sign in with a recovery code");
  assert.ok(await active("input[name=recoveryCode]"));
  assert.match(await text(), /The recovery code is used up\./);
  await page.press("Enter");
  await shows("Type one of your recovery codes.");
  await page.type("ABCD-EFGH-JKMN-PQRS-TUVW");
  await page.press("Enter");
  await shows("That recovery code does not match, or it was used before.");
  assert.equal(await value("input[name=recoveryCode]"), "ABCD-EFGH-JKMN-PQRS-TUVW");
  // And back to the app's code, and here again.
  await page.click("button", "Back to the code from the app");
  await title("Type the code from your app");
  await page.click("button", "I can't use my authenticator app");
  assert.equal(await value("input[name=recoveryCode]"), "", "nothing typed before is left");
  await page.type("hv8e 2jqy kd5m t7xb r3gw");
  await page.press("Enter");
  await title("Your authenticator app is still on");
  assert.match(await text(), /That code is used up\. 9 of 10 recovery codes are left\./);
  assert.equal(await count("nav"), 0, "this stands before every page");
  // Keep it: said once, and the page goes on.
  await page.click("button", "Keep it as it is");
  await title("Your server is ready.");
  await shows("The authenticator app stays on.");
});

test("without the app and without a recovery code, the way is the server's code", async () => {
  await open(WITH_APP, "overview");
  await password();
  await page.click("button", "I can't use my authenticator app");
  await page.click("button", "I have no recovery code either");
  await title("Use a code from the server");
  assert.match(
    await text(),
    /An authenticator app that was on is turned off, and every passkey is removed\./,
  );
  await page.click("button", "Back to sign in");
  await title("Sign in");
  assert.equal(await value("input[name=password]"), "", "the password is not kept");
});

test("after a sign-in without the app, it is set up again: a picture, a link, a key, then a code", async () => {
  await open("authenticator lost", "overview");
  await title("Your authenticator app is still on");
  await page.click("button", "Set it up again");
  await page.until("document.querySelector('svg.qr') !== null");
  assert.equal(await count("input[type=password]"), 0, "nothing more is asked");
  assert.equal(await count("input[name=recoveryCode]"), 0);
  // What an app needs, three ways.
  assert.match(
    await page.run("document.querySelector('svg.qr').getAttribute('aria-label')"),
    /^QR code that sets up the authenticator app\./,
  );
  const link = await page.run<string>(
    "[...document.querySelectorAll('a')].find((a) => a.textContent === 'Open in an authenticator app').href",
  );
  assert.equal(link, `otpauth://totp/ItSyncs:home.example.net?secret=${KEY}&issuer=ItSyncs`);
  assert.equal(
    await page.run("document.querySelector('[role=group] code').textContent"),
    "JBSW Y3DP EHPK 3PXP JBSW Y3DP EHPK 3PXP",
  );
  assert.match(await text(), /As its name, use ItSyncs and home\.example\.net\./);
  await demo.browser.allowClipboard(context);
  await page.click("button[aria-label='Copy the key']");
  await shows("The key is copied.");
  assert.equal(await page.run("navigator.clipboard.readText()"), KEY, "without the spaces");
  // A wrong code turns nothing on.
  await page.click(CODE);
  await page.type("000000");
  await shows("That code does not match, or it was used before.");
  assert.equal(await value(CODE), "");
  await page.type("999999");
  await shows("That code belongs to another time");
  await page.type("246 810");
  await shows("The new app is the one that counts now.");
  assert.match(await text(), /a recovery code gets you in\. You have 9 left\./);
  await page.click("button", "Done");
  await title("Nothing needs attention.");
});

test("after a sign-in without the app, it is turned off with one more press, or left with Back", async () => {
  await open("authenticator lost", "overview");
  await page.click("button", "Turn it off");
  await title("Turn the authenticator app off");
  assert.match(await text(), /After this, signing in needs the password alone\./);
  assert.equal(await count("input"), 0, "both proofs were given a moment ago");
  await page.click("button", "Back");
  await title("Your authenticator app is still on");
  await page.click("button", "Turn it off");
  await page.click("button[type=submit]", "Turn it off");
  await title("Nothing needs attention.");
  await shows("The authenticator app is off. Signing in needs the password alone.");
});

test("Settings: the app is set up, nothing is on before its code, and a slip does not close the key", async () => {
  await open("fine", "settings");
  await shows("Authenticator app");
  await page.click("button", "Set up an authenticator app");
  await page.until("document.querySelector('[role=dialog] svg.qr') !== null");
  assert.equal(
    await page.run("document.querySelector('[role=dialog] h2').textContent"),
    "Set up an authenticator app",
  );
  // Esc with a key on the screen asks first.
  await page.press("Escape");
  await shows("Close before the app is turned on?");
  assert.match(await text(), /Nothing was changed yet: the authenticator app stays off\./);
  await page.press("Enter");
  assert.equal(await count("[role=dialog] svg.qr"), 1, "Enter is the safe choice");
  await page.click(`[role=dialog] ${CODE}`);
  await page.type("135790");
  await shows("The authenticator app is on. From the next sign-in on");
  await page.click("[role=dialog] button", "Done");
  await page.until("document.querySelector('[role=dialog]') === null");
  await shows("Signing in asks for your password, and then for the 6-digit code the app shows.");
  assert.equal(
    await page.run(
      "[...document.querySelectorAll('[data-slot=badge]')].some((b) => b.textContent === 'Status: On')",
    ),
    true,
  );
  assert.equal(await count("svg.qr"), 0, "the key is gone from the page");
});

test("Settings: turning it off, or over to another phone, asks for the app's code or a recovery code", async () => {
  await open("authenticator on", "settings");
  await page.click("button", "Turn it off");
  await page.until("document.querySelector('[role=dialog]') !== null");
  assert.ok(await active(CODE), "the field for the code is there from the start");
  await page.press("Enter");
  await shows("Type the 6 digits the app shows.");
  await page.type("000000");
  await shows("That code does not match, or it was used before.");
  // A recovery code in its place.
  await page.click("[role=dialog] button", "Use a recovery code instead");
  assert.ok(await active("input[name=recoveryCode]"));
  await page.type("not a code");
  await page.press("Enter");
  await shows("That recovery code does not match, or it was used before.");
  await page.run("document.querySelector('input[name=recoveryCode]').select()");
  await page.type("7KQ2-MXHD-93TB-WRPA-4NZC");
  await page.press("Enter");
  await page.until("document.querySelector('[role=dialog]') === null");
  await shows("The authenticator app is off. Signing in needs the password alone.");
  await shows("Set up an authenticator app");

  // Another phone: the code of the app that is on, then the key for the new one.
  await open("authenticator on", "settings");
  await page.click("button", "Use another app or phone");
  await page.until(`document.querySelector("[role=dialog] ${CODE}") !== null`);
  assert.equal(await count("svg.qr"), 0, "no key before the proof");
  assert.match(await text(), /The app you use now keeps working until the new one has shown/);
  await page.type("123456");
  await page.until("document.querySelector('[role=dialog] svg.qr') !== null");
  await page.click(`[role=dialog] ${CODE}`);
  await page.type("654321");
  await shows("The new app is the one that counts now.");
});

test("when the password was given a while ago, the same form asks for it, and the key waits", async () => {
  await open("fine", "settings", "&proof=old");
  await page.click("button", "Set up an authenticator app");
  await shows("The server asks for your password again");
  await page.until(
    "document.activeElement?.matches('[role=dialog] input[type=password]') === true",
  );
  assert.equal(await count("svg.qr"), 0);
  await page.press("Enter");
  await shows("Type your password.");
  await page.type("wrong");
  await page.press("Enter");
  await shows("That password does not match. Nothing was changed.");
  await page.run("document.activeElement.select()");
  await page.type("the right one");
  await page.press("Enter");
  await page.until("document.querySelector('[role=dialog] svg.qr') !== null");
});

test("a forgotten password with the app on: its code is asked for once the recovery code is right", async () => {
  await open(WITH_APP, "overview");
  await page.click("button", "Forgot password?");
  await title("Choose a new password");
  assert.equal(await count(CODE), 0, "nobody is told that the app is on");
  const fill = async (name: string, typed: string): Promise<void> => {
    await page.run(`document.querySelector("input[name=${name}]").focus()`);
    await page.run(`document.querySelector("input[name=${name}]").select()`);
    await page.type(typed);
  };
  await fill("code", "ABCD-EFGH-JKMN-PQRS-TUVW");
  await fill("password", "a long enough one");
  await fill("again", "a long enough one");
  await page.press("Enter");
  await shows("That code does not match, or it was used before.");
  assert.equal(await count(CODE), 0, "a wrong recovery code is told nothing about the app");
  await fill("code", "7kq2 mxhd 93tb wrpa 4nzc");
  await page.press("Enter");
  await shows("The authenticator app is on for this server, so its code is needed too.");
  assert.ok(await active(CODE), "the keyboard is in the new field");
  assert.equal(await value("input[name=password]"), "a long enough one", "nothing typed is lost");
  assert.match(
    await text(),
    /A recovery code stands in for the password or for the app, not for both\./,
  );
  await page.type("000000");
  await page.press("Enter");
  await shows("The recovery code or the 6-digit code does not match");
  // Both lost: the way on is said here.
  await page.until(
    "[...document.querySelectorAll('button')].some((b) => b.textContent === \"I can't use my authenticator app either\")",
  );
  await page.click(CODE);
  await page.type("123456");
  await page.press("Enter");
  await title("Your server is ready.");
  await shows("The new password is set.");
});

test("on a phone the link to the app stands before the picture, and nothing is wider than the screen", async () => {
  await page.look(PHONE);
  await open("authenticator lost", "overview");
  await page.click("button", "Set it up again");
  await page.until("document.querySelector('svg.qr') !== null");
  const [link, picture, width, inner] = await page.run<number[]>(
    `(() => {
      const a = [...document.querySelectorAll("a")].find((x) => x.textContent === "Open in an authenticator app");
      const q = document.querySelector("svg.qr");
      return [a.getBoundingClientRect().top, q.getBoundingClientRect().top, document.documentElement.scrollWidth, innerWidth];
    })()`,
  );
  assert.ok((link ?? 0) < (picture ?? 0), "the link comes first");
  assert.ok((width ?? 0) <= (inner ?? 0), "nothing is cut off or scrolls sideways");
  // A finger hits the link and the button.
  const sizes = await page.run<number[]>(
    `[...document.querySelectorAll("main a, main button")].map((e) => e.getBoundingClientRect().height)`,
  );
  assert.ok(
    sizes.every((height) => height >= 44),
    JSON.stringify(sizes),
  );
});

test("the first start offers the app as a step of its own, and goes on without it", async () => {
  await open("first start, secure", "overview");
  await page.click("input[name=code]");
  await page.type("abcdefgh12");
  await page.press("Enter");
  await page.click("button", "Test the connection");
  await shows("was reached");
  await page.click("button", "Continue");
  await page.click("input[name=password]");
  await page.type("a long enough one");
  await page.click("input[name=again]");
  await page.type("a long enough one");
  await page.press("Enter");
  await page.until("document.querySelectorAll('[data-codes] li').length === 10");
  const code = await page.run<string>("document.querySelector('[data-codes] li').textContent");
  await page.click("input[name=code]");
  await page.type(code);
  await page.press("Enter");
  await shows("Step 5 of 8: Authenticator app");
  await page.until("document.activeElement.textContent === 'Add an authenticator app'");
  assert.match(await text(), /This step is optional\. You can do it later under Settings\./);
  assert.equal(await count("svg.qr"), 0, "no key before it is asked for");
  await page.click("button", "Set it up");
  await page.until("document.querySelector('svg.qr') !== null");
  // Skipped also from here.
  await page.click("button", "Skip for now");
  await shows("Step 6 of 8: Passkey");
});

test("with no script or style from outside, and none inline, everything above worked", () => {
  assert.deepEqual(page.problems, []);
});
