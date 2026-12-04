/**
 * What a person does with the notice of a newer version, in the demo: the keyboard, the sheet with
 * the steps, hiding with Undo, "Check now", the switch, and the command for a lost password.
 */
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import type { Look, Page } from "./chrome.js";
import { type Demo, startDemo } from "./drive.js";

let demo: Demo;
let page: Page;
const DESK: Look = { width: 1280, height: 900 };

before(async () => {
  demo = await startDemo();
});
after(() => demo.stop());
beforeEach(async () => {
  ({ page } = await demo.browser.page());
  await page.look(DESK);
});

const open = (scene: string, place: string, more = ""): Promise<void> =>
  page.open(demo.url(scene, place, more));
const asked = (): Promise<{ kind: string; target?: string; on?: boolean }[]> =>
  page.run("window.demoClient.asked");
const focus = (): Promise<string> =>
  page.run(
    "(document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent ?? '').trim()",
  );
const text = (): Promise<string> => page.run("document.body.innerText");
const shows = (words: string): Promise<void> =>
  page.until(`document.body.innerText.includes(${JSON.stringify(words)})`);
const notice = (): Promise<boolean> =>
  page.run("document.querySelector('[data-update-notice]') !== null");
const updates = (): Promise<string> =>
  page.run("document.querySelector('section[aria-label=\"New versions\"]').innerText");

test("the notice is one calm panel: its sentence, two links, and a button that hides it", async () => {
  await open("update available", "overview");
  const words = await page.run<string>("document.querySelector('[data-update-notice]').innerText");
  assert.match(words, /^ItSyncs 0\.2\.0 is available\. You have 0\.1\.0\./);
  assert.match(words, /What is new/);
  assert.match(words, /How to update/);
  // No colour or role of an alert, and nothing that moves.
  assert.equal(
    await page.run(
      "document.querySelector('[data-update-notice]').querySelector('[role=alert], [role=status], [data-tone=attention]')",
    ),
    null,
  );
  const link = await page.run<[string, string, string]>(
    "(() => { const a = document.querySelector('[data-update-notice] a'); return [a.href, a.target, a.rel]; })()",
  );
  assert.deepEqual(link, [
    "https://github.com/raiz-toff/ItSyncs/releases/tag/0.2.0",
    "_blank",
    "noopener noreferrer",
  ]);
  // The page's first sentence is about the notes, as it is without the notice.
  assert.equal(
    await page.run("document.querySelector('h1').textContent"),
    "Nothing needs attention.",
  );
});

test("the notice stands under what needs attention, and never inside it", async () => {
  await open("needs", "overview", "&finds=0.2.0");
  assert.equal(await notice(), false, "nothing newer is known yet");
  await page.run("window.demoClient.act({ kind: 'check-for-update' }).then(() => true)");
  await page.until("document.querySelector('[data-update-notice]') !== null");
  const order = await page.run<string[]>(
    "[...document.querySelectorAll('main h1, main [aria-label=\"Needs attention\"], [data-update-notice], main h2')].map((e) => e.dataset.updateNotice === '' ? 'notice' : (e.getAttribute('aria-label') ?? e.textContent))",
  );
  assert.equal(order[0], "3 things need attention.");
  assert.ok(order.indexOf("Needs attention") > 0);
  assert.ok(order.indexOf("Needs attention") < order.indexOf("notice"));
  assert.ok(order.indexOf("notice") < order.indexOf("Where each device stands"));
  assert.equal(
    await page.run(
      "document.querySelector('[aria-label=\"Needs attention\"]').contains(document.querySelector('[data-update-notice]'))",
    ),
    false,
  );
});

test("the keyboard reaches both links and the button, and the steps open, keep the focus and give it back", async () => {
  await open("update available", "overview");
  await page.run("document.querySelector('[data-update-notice] a').focus()");
  assert.match(await focus(), /^What is new/);
  await page.press("Tab");
  assert.equal(await focus(), "How to update");
  await page.press("Enter");
  await page.until("document.querySelector('[role=dialog]') !== null");
  const steps = await page.run<string>("document.querySelector('[role=dialog]').innerText");
  assert.match(steps, /^How to update/);
  assert.match(steps, /ItSyncs does not update by itself\./);
  assert.match(steps, /Make a backup first\./);
  // Both ways with Docker, the published image first, each under the sentence that says whom it is for.
  const parts = [
    "With the published image. This is for you if",
    "docker compose pull",
    "docker compose up -d",
    "From the source. This is for you if",
    "git pull",
    "docker compose -f compose.yaml -f compose.build.yaml up -d --build",
    "Then update the plugin on each device",
  ];
  const at = parts.map((part) => steps.indexOf(part));
  for (const [i, where] of at.entries()) {
    assert.ok(where >= 0, parts[i]);
    assert.ok(i === 0 || where > (at[i - 1] ?? -1), parts[i]);
  }
  for (let i = 0; i < 12; i += 1) {
    await page.press("Tab");
    assert.ok(
      await page.run("document.querySelector('[role=dialog]').contains(document.activeElement)"),
    );
  }
  await page.press("Escape");
  await page.until("document.querySelector('[role=dialog]') === null");
  await page.until("document.activeElement.textContent === 'How to update'");
  await page.press("Tab");
  assert.equal(await focus(), "Hide this notice until the next version");
});

test("a line of the steps is copied exactly as it is shown", async () => {
  const { page: own, context } = await demo.browser.page();
  await demo.browser.allowClipboard(context);
  await own.look(DESK);
  await own.open(demo.url("update, in a try", "overview"));
  await own.click("[data-update-notice] button", "How to update");
  await own.until("document.querySelector('[role=dialog]') !== null");
  await own.click(
    "[role=dialog] button[aria-label='Copy this line: node dist/try/server.mjs start --port 8081']",
  );
  await own.until("document.body.innerText.includes('Copied')");
  assert.equal(
    await own.run("navigator.clipboard.readText()"),
    "node dist/try/server.mjs start --port 8081",
  );
  // The words of a command stay whole when a line breaks.
  assert.equal(
    await own.run(
      "[...document.querySelectorAll('[role=dialog] code span')].every((e) => getComputedStyle(e).whiteSpace === 'nowrap')",
    ),
    true,
  );
  await own.send("Page.close").catch(() => undefined);
});

test("hiding the notice is one call for that version, and Undo is one call that shows it again", async () => {
  await open("update available", "overview");
  await page.click("[data-update-notice] button[aria-label^='Hide this notice']");
  await page.until("document.querySelector('[data-update-notice]') === null");
  await shows("Hidden until the next version. Settings still shows it.");
  assert.deepEqual(await asked(), [{ kind: "dismiss-update", target: "0.2.0" }]);
  await page.click("button", "Undo");
  await page.until("document.querySelector('[data-update-notice]') !== null");
  assert.deepEqual(await asked(), [
    { kind: "dismiss-update", target: "0.2.0" },
    { kind: "show-update", target: "0.2.0" },
  ]);
});

test("a hidden notice stays hidden, Settings shows the version, and the next version brings it back", async () => {
  await open("update, hidden", "overview", "&finds=0.3.0");
  assert.equal(await notice(), false);
  await page.hash("#/settings");
  await shows("ItSyncs 0.2.0 is available. You have 0.1.0.");
  await page.click("main button", "Check now");
  await shows("ItSyncs 0.3.0 is available. You have 0.1.0.");
  await page.hash("#/overview");
  await page.until("document.querySelector('[data-update-notice]') !== null");
  assert.match(await text(), /ItSyncs 0\.3\.0 is available\./);
});

test("Check now says what it found, and a second press a moment later says that it was just checked", async () => {
  await open("fine", "settings");
  assert.match(await updates(), /ItSyncs is up to date\. You have 0\.1\.0\./);
  assert.match(await updates(), /Last checked: 5 hours ago/);
  await page.click("main button", "Check now");
  await page.until("window.demoClient.asked.length === 1");
  await shows("Last checked: less than a minute ago");
  assert.deepEqual(await asked(), [{ kind: "check-for-update" }]);
  await page.click("main button", "Check now");
  await shows("It was checked a moment ago. Try again in a minute.");
});

test("a server that reaches nobody is told calmly, with no colour of attention", async () => {
  await open("fine", "settings", "&finds=nobody");
  await page.click("main button", "Check now");
  await shows("Could not reach GitHub.");
  const words = await updates();
  assert.match(
    words,
    /Could not reach GitHub\. This is normal for a server without internet access\. Sync is not affected\./,
  );
  assert.match(words, /ItSyncs is up to date|You have ItSyncs 0\.1\.0\./);
  assert.equal(
    await page.run(
      "document.querySelector('section[aria-label=\"New versions\"]').querySelector('[data-tone=attention], [role=alert]')",
    ),
    null,
  );
  await page.hash("#/overview");
  await page.until("document.querySelector('h1') !== null");
  assert.equal(
    await page.run("document.querySelector('h1').textContent"),
    "Nothing needs attention.",
  );
});

test("the switch turns the check off and on, and off leaves no button to check", async () => {
  await open("update available", "settings");
  await page.click("main [data-update-switch] [role=switch]");
  await shows("Update check is off. You have ItSyncs 0.1.0.");
  assert.deepEqual(await asked(), [{ kind: "set-update-check", on: false }]);
  assert.doesNotMatch(await updates(), /Check now\n|Last checked|is available/);
  await page.hash("#/overview");
  await page.until("document.querySelector('h1') !== null");
  assert.equal(await notice(), false);
  await page.hash("#/settings");
  await page.click("main [data-update-switch] [role=switch]");
  await shows("Update check is on.");
  assert.match(await updates(), /Last checked/);
});

test("turned off where the server is started: no switch, one sentence, and the setting under Details for support", async () => {
  await open("update check off by setting", "settings");
  const words = await updates();
  assert.match(words, /Update check is off\. You have ItSyncs 0\.1\.0\./);
  assert.match(words, /so this page can't turn it on/);
  assert.doesNotMatch(words, /ITSYNCS_/);
  assert.equal(await page.run("document.querySelector('[data-update-switch]')"), null);
  await page.click("section[aria-label='New versions'] summary");
  assert.match(await updates(), /ITSYNCS_UPDATE_CHECK=no/);
});

test("a lost password: the command and the line under it fit how the server runs", async () => {
  const command = async (scene: string): Promise<string> => {
    await open(scene, "overview");
    await page.click("button", "Forgot password?");
    await page.click("button", "I have a code from the server");
    await page.until("document.querySelector('code') !== null");
    return page.run("document.querySelector('code').textContent");
  };
  assert.equal(await command("signed out"), "docker exec itsyncs reset-code");
  assert.match(await text(), /If your container has another name than itsyncs, use that name\./);
  assert.equal(
    await command("signed out, in a try"),
    "node dist/try/server.mjs reset-code --port 8081",
  );
  assert.match(await text(), /You started the server with --data, so add the same --data here\./);
  assert.doesNotMatch(await text(), /docker/i);
  assert.equal(await command("signed out, started directly"), "itsyncs reset-code");
  assert.match(await text(), /Here itsyncs is the server's own command/);
  assert.doesNotMatch(await text(), /docker exec/);
  // A server that does not say how it runs: the page shows what it showed before.
  assert.equal(await command("signed out, older server"), "docker exec itsyncs reset-code");
  assert.match(await text(), /Without Docker, run itsyncs reset-code where the server runs\./);
});

test("the first start names the command and the place of the code as the server runs", async () => {
  await open("first start, in a try", "overview");
  await shows("node dist/try/server.mjs setup-code");
  assert.match(await text(), /The server printed a setup code in its window when it started\./);
  assert.doesNotMatch(await text(), /docker|container/i);
  await open("first start, started directly", "overview");
  await shows("itsyncs setup-code");
  assert.match(await text(), /The server printed a setup code in its log when it started\./);
  assert.doesNotMatch(await text(), /docker|container/i);
  await open("first start, secure", "overview");
  await shows("docker exec itsyncs setup-code");
  assert.match(await text(), /in the container's log/);
});

test("a device whose plugin is older than the server is marked in words, and stays as it was", async () => {
  await open("plugins older than the server", "devices");
  await shows("plugin 0.1.0, older than this server (0.2.0)");
  await open("needs", "devices");
  await page.until("document.querySelector('tbody tr') !== null");
  assert.doesNotMatch(await text(), /older than this server/);
  await open("plugins older than the server", "devices/d5");
  await shows(
    "This device has an older plugin than this server, which has 0.2.0. Update the plugin on it.",
  );
});
