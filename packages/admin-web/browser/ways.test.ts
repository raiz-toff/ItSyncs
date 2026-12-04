/** What a person does: with the keyboard, in a dialog, with Undo, in the second step, with the look. */
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import type { Look, Page } from "./chrome.js";
import { type Demo, startDemo } from "./drive.js";

let demo: Demo;
let page: Page;
let context: string;
const DESK: Look = { width: 1280, height: 900 };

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
const asked = (): Promise<{ kind: string; target?: string }[]> =>
  page.run("window.demoClient.asked");
const focus = (): Promise<string> =>
  page.run(
    "(document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent ?? '').trim()",
  );
const count = (selector: string): Promise<number> =>
  page.run(`document.querySelectorAll(${JSON.stringify(selector)}).length`);
const text = (): Promise<string> => page.run("document.body.innerText");
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function askToRemove(): Promise<void> {
  await page.click("button[data-row-action]");
  await page.click("[role=menuitem]", "Remove");
  await page.until("document.querySelector('[role=alertdialog]') !== null");
}

test("the first Tab is a way past the menu", async () => {
  await open("needs", "devices");
  await page.press("Tab");
  assert.equal(await focus(), "Skip to content");
  await page.press("Enter");
  assert.equal(await focus(), "Devices");
});

test("every control can be reached with Tab, and shows where the focus is", async () => {
  await open("needs", "decisions");
  const n = await page.run<number>(
    "[...document.querySelectorAll('a[href], button, input')].filter((e) => e.getClientRects().length > 0 && e.tabIndex >= 0).length",
  );
  const seen = new Set<string>();
  for (let i = 0; i < n; i += 1) {
    await page.press("Tab");
    const [key, ring] = await page.run<[string, boolean]>(
      "(() => { const e = document.activeElement; e.dataset.tab ??= String(Math.random()); const s = getComputedStyle(e); return [e.dataset.tab, s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) >= 2]; })()",
    );
    assert.ok(ring, `no ring on ${await focus()}`);
    seen.add(key);
  }
  assert.equal(seen.size, n);
});

test("a question starts on the safe choice, keeps the focus, and Esc gives it back", async () => {
  await open("needs", "devices");
  await askToRemove();
  assert.equal(await focus(), "Cancel");
  for (let i = 0; i < 5; i += 1) {
    await page.press("Tab");
    assert.ok(
      await page.run(
        "document.querySelector('[role=alertdialog]').contains(document.activeElement)",
      ),
    );
  }
  await page.press("Escape");
  await page.until("document.querySelector('[role=alertdialog]') === null");
  assert.deepEqual(await asked(), []);
  await page.until("document.activeElement.textContent.startsWith('Actions for')");
});

test("Enter in a question that removes does the safe thing", async () => {
  await open("needs", "devices");
  await askToRemove();
  await page.press("Enter");
  await page.until("document.querySelector('[role=alertdialog]') === null");
  await wait(200);
  assert.deepEqual(await asked(), []);
  assert.equal(await count("tbody tr"), 8);
});

test("a removal waits, can be undone, and then nothing was sent", async () => {
  await open("needs", "devices");
  await askToRemove();
  await page.click("[role=alertdialog] button", "Remove device");
  await page.until("document.body.innerText.includes('is removed in 10 seconds')");
  assert.match(await text(), /Nothing has been sent yet/);
  assert.match(await text(), /Removed in a moment/);
  assert.deepEqual(await asked(), []);
  await page.click("button", "Undo");
  await page.until("document.body.innerText.includes('Nothing was sent')");
  await wait(11_000);
  assert.deepEqual(await asked(), []);
  assert.equal(await count("tbody tr"), 8);
});

test("a removal that is not undone is sent once, after its time", async () => {
  await open("needs", "devices");
  await askToRemove();
  await page.click("[role=alertdialog] button", "Remove device");
  await wait(8000);
  assert.deepEqual(await asked(), []);
  await page.until("window.demoClient.asked.length > 0", 6000);
  assert.deepEqual(await asked(), [{ kind: "remove-device", target: "d5" }]);
  await page.until("document.querySelectorAll('tbody tr').length === 7");
});

test("deleting is a second step, for the chosen files only", async () => {
  await open("needs", "decisions");
  await page.click("main button", "Look at files");
  assert.equal(
    await count("[data-variant=destructive]"),
    0,
    "nothing that removes is there at first",
  );
  await page.click("[role=dialog] li [role=checkbox]");
  await page.click("[data-removes]", "Delete 1 file");
  assert.equal(await focus(), "Keep the file");
  assert.match(await text(), /319 other files stay/);
  assert.deepEqual(await asked(), []);
  await page.click("[role=alertdialog] button", "Delete the file");
  assert.deepEqual(await asked(), []);
  await page.until("window.demoClient.asked.length > 0", 13_000);
  assert.deepEqual(await asked(), [{ kind: "accept-hold", target: "hold-1" }]);
});

test("restoring a group sends one decision for each file, and says how many", async () => {
  await open("needs", "decisions");
  await page.click("main ul li:last-child button", "Restore");
  await page.until("document.body.innerText.includes('1 file is kept')");
  assert.deepEqual(await asked(), [{ kind: "restore-hold", target: "one" }]);
});

test("no answer is never called done", async () => {
  await open("needs", "decisions", "&fail=no-answer");
  await page.click("main ul li:last-child button", "Restore");
  await page.until("document.body.innerText.includes('gave no answer')");
  assert.match(await text(), /not known whether the last action was done/);
  assert.doesNotMatch(await text(), /file is kept/);
});

test("a refusal says why, and that nothing was changed", async () => {
  await open("needs", "decisions", "&fail=not-pending");
  await page.click("main ul li:last-child button", "Restore");
  await page.until("document.body.innerText.includes('already decided')");
  assert.match(await text(), /Nothing more was changed/);
});

const offButtons = (): Promise<number> =>
  page.run(
    "document.querySelectorAll('main [aria-disabled=true], [role=dialog] [aria-disabled=true]').length",
  );

test("what the server does not do has no button: the page says what to do, and sends nothing", async () => {
  // A vault is added on the server. The page shows the steps, and the raw names only when asked.
  await open("fine", "vaults");
  assert.equal(await offButtons(), 0);
  assert.doesNotMatch(await text(), /Create a vault|can't do that yet|does not tell this page/);
  await page.click("main button", "How to add a vault");
  await page.until("document.querySelector('[role=dialog]') !== null");
  assert.match(await text(), /The admin page can't add a vault\./);
  assert.match(await text(), /Add the name to the list of vaults/);
  assert.equal(await page.run("document.querySelector('[role=dialog] details').open"), false);
  await page.click("[role=dialog] summary", "Details for support");
  assert.match(
    await page.run("document.querySelector('[role=dialog] details').innerText"),
    /ITSYNCS_VAULTS/,
  );
  await page.press("Escape");

  // No backup from the page: no dead button, and the steps that work today.
  await page.hash("#/health");
  assert.equal(await offButtons(), 0);
  assert.equal(await count("main button"), 1, "only the disk check opens something");
  assert.match(await text(), /The admin page can't make a backup on this server\./);
  assert.match(await text(), /The server keeps running while the backup is made/);
  assert.match(await text(), /Run the backup command on the machine the server runs on\./);
  // The advice of before is gone. The recovery steps below are another matter, and stay.
  assert.doesNotMatch(
    await text(),
    /Stop the server\.|Copy the whole data folder to another place/,
  );
  assert.doesNotMatch(await text(), /Make a backup now|not tell this page/);

  // No export from the page: where the files are instead.
  await page.hash("#/vaults/vault-1");
  await page.until("document.querySelector('[role=dialog]') !== null");
  assert.equal(await offButtons(), 0);
  assert.match(await text(), /The admin page can't export a vault on this server\./);
  assert.doesNotMatch(await text(), /Export every file and version/);
  assert.deepEqual(await asked(), []);
});

test("a server that makes backups and exports gets real buttons, which show that they work", async () => {
  await page.open(demo.url("with backup", "health").replace("latency=0", "latency=500"));
  await page.until("document.querySelector('main h1')?.textContent === 'Health and backup'");
  await page.click("main button", "Make a backup now");
  await page.until(
    "document.querySelector('main button[data-busy]')?.innerText.includes('Making a backup')",
  );
  assert.match(await text(), /Working/);
  await page.until("document.body.innerText.includes('The backup is made.')");
  assert.deepEqual(await asked(), [{ kind: "backup-now" }]);
  assert.equal(await count("main button[data-busy]"), 0);
  await page.hash("#/vaults/vault-1");
  await page.click("[role=dialog] button", "Export every file and version");
  await page.until("document.body.innerText.includes('The export is made.')");
  assert.deepEqual((await asked())[1], { kind: "export-vault", target: "vault-1" });
});

test("an address that names nothing says so, with a way back", async () => {
  for (const [place, words, back] of [
    ["devices/nothing", "This device is not in the list.", "All devices"],
    ["vaults/nothing", "This server has no vault with that name.", "All vaults"],
    ["conflicts/nothing", "This conflict is no longer in the list.", "All conflicts"],
    ["deleted/nothing", "This server has no vault with that name.", "All deleted files"],
  ] as const) {
    await open("fine", place);
    await page.until(`document.body.innerText.includes(${JSON.stringify(words)})`);
    assert.match(await text(), /Nothing was changed\./, place);
    await page.click("main a", back);
    await page.until(`location.hash === "#/${place.split("/")[0]}"`);
  }
});

const rows = (): Promise<string[]> =>
  page.run(
    "[...document.querySelectorAll('main [data-row] [data-path]')].map((a) => a.textContent)",
  );
const restored = (): Promise<string[][]> => page.run("window.demoClient.restored");
const status = (): Promise<string> =>
  page.run("document.querySelector('main [data-panel] [role=status]').textContent");

test("deleted files: found by a part of the name, sorted, and each says since when and by whom", async () => {
  await open("fine", "deleted");
  await page.until("document.querySelectorAll('main [data-row]').length === 8");
  assert.equal(await status(), "8 deleted files");
  assert.match(await text(), /Deleted[\s\S]{0,80}by Phone, 2\.4 KB/);
  assert.equal((await rows())[0], "Inbox/old list.md", "deleted last comes first");
  await page.run(
    "document.querySelector('main select').value = 'name'; document.querySelector('main select').dispatchEvent(new Event('change', { bubbles: true }))",
  );
  await page.until(
    "document.querySelector('main [data-row] [data-path]').textContent === 'Attachments/kitchen before.png'",
  );
  await page.click("main input[type=search]");
  await page.type("HOUSE");
  await page.until("document.querySelectorAll('main [data-row]').length === 2");
  assert.deepEqual(await rows(), [
    "Projects/House/Bathroom/tiles.md",
    "Projects/House/first quote.pdf",
  ]);
  await page.type("zzz");
  await page.until("document.body.innerText.includes('No deleted file matches \"HOUSEzzz\"')");
  // A file whose content is gone has no box and no button, and says why.
  await open("fine", "deleted");
  await page.until("document.querySelectorAll('main [data-row]').length === 8");
  assert.equal(await count("main [data-row] [role=checkbox]"), 7);
  assert.equal(await count("main [data-row] button"), 7 + 7);
  assert.match(await text(), /Its content is no longer kept, so it can't be restored\./);
});

test("deleted files: many are selected and restored at once, and the page says exactly what came back", async () => {
  await open("fine", "deleted");
  await page.until("document.querySelectorAll('main [data-row]').length === 8");
  // Nothing is selected: the button says what to do first, and sends nothing.
  await page.click("main button", "Restore selected");
  assert.deepEqual(await restored(), []);
  await page.click("main [data-row] [role=checkbox]");
  assert.equal(await status(), "1 file selected, 2.4 KB");
  await page.click("main [role=checkbox]");
  assert.equal(await status(), "7 files selected, 1.1 MB");
  await page.click("main button", "Restore 7 files");
  await page.until("document.body.innerText.includes('7 files restored.')");
  assert.equal((await restored())[0]?.length, 7);
  // One had its place taken: it is named with its new name, and nothing was written over.
  const result = await page.run<string>(
    "document.querySelector('[aria-label=\"Result of the restore\"]').innerText",
  );
  assert.match(
    result,
    /1 came back under another name, because another file has its place now\. Nothing was written over\./,
  );
  assert.match(
    result,
    /Was: Projects\/House\/first quote\.pdf\s+Now: Projects\/House\/first quote \(restored\)\.pdf/,
  );
  assert.match(result, /To take a restore back, delete the file again\./);
  await page.until("document.querySelectorAll('main [data-row]').length === 1");
  assert.equal(await status(), "1 deleted file");
});

test("deleted files: one is restored from its line, and no answer is never called restored", async () => {
  await page.open(demo.url("fine", "deleted").replace("latency=0", "latency=400"));
  await page.until("document.querySelectorAll('main [data-row]').length === 8");
  await page.click("main [data-row] button", "Restore");
  await page.until(
    "document.querySelector('main [data-row] button[data-busy]')?.innerText.includes('Restoring')",
  );
  await page.until("document.body.innerText.includes('1 file restored.')");
  assert.deepEqual(await restored(), [["gone-0"]]);
  await page.until("document.querySelectorAll('main [data-row]').length === 7");

  await open("fine", "deleted", "&fail=no-answer");
  await page.until("document.querySelectorAll('main [data-row]').length === 8");
  await page.click("main [data-row] button", "Restore");
  await page.until("document.body.innerText.includes('The file was not restored.')");
  assert.match(await text(), /not known whether it was restored/);
  assert.doesNotMatch(await text(), /1 file restored/);
  assert.equal(await count("main [data-row]"), 8, "it is still in the list");
});

test("deleted files with the keyboard: lines, Space, a range with Shift, and Enter for the history", async () => {
  await open("fine", "deleted");
  await page.until("document.querySelectorAll('main [data-row]').length === 8");
  await page.press("j");
  assert.equal(await page.run("document.activeElement.dataset.row"), "");
  await page.press(" ");
  assert.equal(await status(), "1 file selected, 2.4 KB");
  await page.press("j");
  await page.press("j");
  await page.press("j");
  await page.press(" ", { shift: true });
  assert.match(await status(), /^4 files selected/);
  await page.press(" ");
  assert.match(await status(), /^3 files selected/);
  // Every box and every button of the list is reached with Tab, and shows where the focus is.
  await page.run("document.querySelector('main [role=checkbox]').focus()");
  await page.press(" ");
  assert.match(await status(), /^7 files selected/);
  await page.press("k");
  await page.press("Enter");
  await page.until("location.hash.startsWith('#/history/gone-')");
});

test("deleted files: 1,000 of them come in pages, and all that are shown can be selected", async () => {
  await open("thousand", "deleted");
  await page.until("document.querySelector('[data-windowed]') !== null");
  assert.equal(await status(), "200 of 1,000 deleted files shown");
  await page.click("main button", "Show more deleted files");
  await page.until(
    "document.querySelector('main [data-panel] [role=status]').textContent === '400 of 1,000 deleted files shown'",
  );
  await page.click("main [role=checkbox]");
  // Five of the 400 have no content left: they have no box, and are not counted.
  assert.match(await status(), /^395 files selected/);
  await page.click("main button", "Restore 395 files");
  await page.until("document.body.innerText.includes('395 files restored.')", 20_000);
  assert.deepEqual(
    (await restored()).map((some) => some.length),
    [395],
  );
});

test("a conflict: one side is kept after a question that names what happens, and it is sent at once", async () => {
  await open("needs", "conflicts/conflict-1");
  assert.equal(await offButtons(), 0);
  assert.doesNotMatch(await text(), /second copy/i);
  assert.deepEqual(
    await page.run("[...document.querySelectorAll('main button')].map((b) => b.textContent)"),
    ["Keep the file", "Keep the conflict copy"],
  );
  assert.match(await text(), /To keep both, there is nothing to do\./);
  await page.click("main button", "Keep the conflict copy");
  await page.until("document.querySelector('[role=alertdialog]') !== null");
  assert.equal(await focus(), "Cancel");
  assert.match(await text(), /Replace "plan\.md" with its conflict copy\?/);
  assert.match(await text(), /What the file holds now stays in its history/);
  await page.press("Enter");
  await page.until("document.querySelector('[role=alertdialog]') === null");
  assert.deepEqual(await page.run("window.demoClient.kept"), []);
  await page.click("main button", "Keep the file");
  assert.match(await text(), /Keep "plan\.md" and delete its conflict copy\?/);
  await page.click("[role=alertdialog] button", "Keep the file");
  await page.until("document.body.innerText.includes('The conflict is settled.')");
  assert.deepEqual(await page.run("window.demoClient.kept"), [{ id: "conflict-1", side: "file" }]);
  await page.until("location.hash === '#/conflicts'");
  assert.equal(await count("main [data-row]"), 2);
});

test("a conflict that changed meanwhile, or got no answer, is not called settled", async () => {
  await open("needs", "conflicts/conflict-1", "&fail=not-committed");
  await page.click("main button", "Keep the file");
  await page.click("[role=alertdialog] button", "Keep the file");
  await page.until(
    "document.body.innerText.includes('One of the two files changed after you looked.')",
  );
  assert.match(await text(), /Nothing was changed\.\s+Look at both versions again, then choose\./);
  assert.equal(await page.run("location.hash"), "#/conflicts/conflict-1");
  await open("needs", "conflicts/conflict-1", "&fail=no-answer");
  await page.click("main button", "Keep the conflict copy");
  await page.click("[role=alertdialog] button", "Use the conflict copy");
  await page.until("document.body.innerText.includes('Lost the connection to the server.')");
  assert.doesNotMatch(await text(), /The conflict is settled/);
});

test("adding a device: the button shows that it works, and a check that fails is said with a way on", async () => {
  await page.open(
    demo.url("fine", "devices", "&pairing=fails").replace("latency=0", "latency=500"),
  );
  await page.until("document.querySelector('main h1')?.textContent === 'Devices'");
  await page.click("main button", "Add a device");
  await page.click("[role=dialog] button", "Show code");
  await page.until(
    "document.querySelector('[role=dialog] button[data-busy]')?.innerText.includes('Making a code')",
  );
  await page.until(
    "/[2-9A-Z]{4}.?[2-9A-Z]{4}/.test(document.querySelector('[role=dialog]').innerText)",
  );
  // Two checks without an answer: it stops turning and says so.
  await page.until("document.querySelector('[role=dialog] [role=alert]') !== null", 8000);
  const said = await page.run<string>("document.querySelector('[role=dialog]').innerText");
  assert.match(
    said,
    /could not ask the server whether the device has connected\. The code still works/,
  );
  assert.doesNotMatch(said, /Waiting for the device/);
  await page.click("[role=dialog] button", "Try again");
  assert.match(await page.run("document.querySelector('[role=dialog]').innerText"), /K7M4/);
});

test("the disk: a warning before the server stops taking changes, with the numbers and what to do", async () => {
  await open("disk low", "overview");
  assert.match(
    await text(),
    /The server's disk is getting full\.\s+Syncing still works\. Nothing is removed\./,
  );
  await page.click("main [aria-label='Needs attention'] button", "Show");
  await page.until("location.hash === '#/vaults'");
  await page.until("document.body.innerText.includes('Low on space')");
  assert.match(await text(), /19 GB free of 250 GB/);
  assert.match(
    await text(),
    /When less than 13 GB is free, the server takes no new changes\. Nothing is removed\./,
  );
  assert.match(
    await text(),
    /Files now\s+The newest version of every file that exists\.\s+8,312 files, 1\.4 GB/,
  );
  assert.match(
    await text(),
    /Deleted files\s+What a restore of a deleted file brings back\.\s+8 files, 1\.1 MB/,
  );
  await open("disk full", "health");
  assert.match(
    await text(),
    /Disk space\s+9\.4 GB free of 250 GB\. The server takes no new changes\./,
  );
  await open("fine", "overview");
  assert.doesNotMatch(await text(), /disk is/);
});

test("alerts are dismissed, and come back with Undo", async () => {
  await open("needs", "alerts");
  await page.click("main button", "Dismiss all 6");
  await page.until("document.body.innerText.includes('No alerts.')");
  await page.click("button", "Undo");
  await page.until("document.body.innerText.includes('started fresh')");
  assert.equal(await count("main [data-row]"), 3);
});

test("a device is renamed from the keyboard alone", async () => {
  await open("needs", "devices");
  await page.run("document.querySelector('tbody button[data-row-action]').focus()");
  await page.press("Enter");
  await page.press("Enter");
  await page.until("document.activeElement.tagName === 'INPUT'");
  await page.run("document.activeElement.select()");
  await page.type("Tablet in the hall");
  await page.press("Enter");
  await page.until("document.body.innerText.includes('is now called Tablet in the hall')");
  assert.match(await page.run("document.querySelector('tbody').innerText"), /Tablet in the hall/);
});

test("an empty name is said next to the field", async () => {
  await open("needs", "devices");
  await page.click("button[data-row-action]");
  await page.click("[role=menuitem]", "Rename");
  await page.until("document.activeElement.tagName === 'INPUT'");
  await page.run(
    "document.querySelector('[role=dialog] form').noValidate = true; document.activeElement.select()",
  );
  await page.type(" ");
  await page.press("Enter");
  await page.until("document.querySelector('[role=alert]') !== null");
  const linked = await page.run<string>(
    "document.getElementById(document.activeElement.getAttribute('aria-describedby').split(' ')[0]).textContent",
  );
  assert.equal(linked, "Type a name for this device.");
});

test("Find opens with Ctrl K, goes to a page, and removes nothing", async () => {
  await open("needs", "overview");
  await page.press("k", { ctrl: true });
  assert.equal(await page.run("document.activeElement.getAttribute('role')"), "combobox");
  const items = await page.run<string[]>(
    "[...document.querySelectorAll('[cmdk-item]')].map((e) => e.textContent)",
  );
  // "Deleted files" is a page to look at. Nothing in the list removes, deletes or restores.
  for (const item of items) assert.doesNotMatch(item, /\b(remove|delete|restore|dismiss)\b/i);
  await page.type("backup");
  await page.press("Enter");
  await page.until("location.hash === '#/health'");
  await page.until("document.activeElement.textContent === 'Health and backup'");
  await page.press("k", { ctrl: true });
  await page.press("Escape");
  await page.until("document.querySelector('[role=dialog]') === null");
});

test("single keys go to pages and lines, not from a field, and can be turned off", async () => {
  await open("thousand", "overview");
  await page.press("g");
  await page.press("d");
  await page.until("location.hash === '#/devices'");
  await page.press("j");
  await page.press("j");
  assert.match(await focus(), /^Device 100/);
  await page.run("document.querySelector('input[type=search]').focus()");
  await page.press("g");
  await page.press("v");
  assert.equal(await page.run("location.hash"), "#/devices");
  await page.run("document.activeElement.blur()");
  await page.press("?");
  await page.until("document.querySelector('[role=dialog]') !== null");
  await page.click("[role=dialog] [role=switch]");
  await page.press("Escape");
  await page.press("g");
  await page.press("v");
  await wait(200);
  assert.equal(await page.run("location.hash"), "#/devices");
});

test("devices are found and sorted, and the order is said", async () => {
  await open("thousand", "devices");
  await page.click("input[type=search]");
  await page.type("Device 77");
  await page.until("document.querySelector('[role=status]').textContent.startsWith('11 of')");
  await page.click("th button", "Device");
  await page.until("document.querySelector('th').ariaSort === 'ascending'");
  const first = await page.run<string>("document.querySelector('tbody tr').innerText");
  assert.match(first, /^Device 77\b/);
});

// The look

const look = (): Promise<string[]> =>
  page.run(
    "['set','mode','density','text','motion'].map((k) => document.documentElement.dataset[k])",
  );

test("six sets are radio buttons, the arrow keys move between them, and nothing is loaded again", async () => {
  await open("needs", "settings");
  assert.deepEqual(await look(), ["fog-lamp", "light", "comfortable", "100", "system"]);
  await page.run(
    "window.mark = 1; document.querySelector('[data-tile][data-state=checked]').focus()",
  );
  const requests = page.requests.length;
  await page.press("ArrowRight");
  await page.until("document.documentElement.dataset.set === 'petrol-ice'");
  await page.press("ArrowLeft");
  await page.press("ArrowLeft");
  await page.until("document.documentElement.dataset.set === 'warm-paper'");
  assert.equal(await page.run("window.mark"), 1);
  assert.equal(page.requests.length, requests, "a change of colours asks for nothing");
  const names = await page.run<string[]>(
    "[...document.querySelectorAll('[data-tile]')].map((e) => e.ariaLabel)",
  );
  assert.deepEqual(names, [
    "Petrol and ice",
    "Obsidian glass",
    "Slate-indigo",
    "Neutral grey",
    "Warm paper",
    "Fog and lamp",
  ]);
});

test("each tile is drawn in its own colours, light and dark", async () => {
  await open("needs", "settings");
  const tiles = (): Promise<string[]> =>
    page.run(
      "[...document.querySelectorAll('[data-tile] .bg-background')].map((e) => getComputedStyle(e).backgroundColor)",
    );
  const light = await tiles();
  assert.equal(new Set(light).size, 6);
  await page.click("[role=radio]", "Dark");
  await page.until("document.documentElement.dataset.mode === 'dark'");
  await page.settle();
  const dark = await tiles();
  assert.equal(new Set([...light, ...dark]).size, 12);
});

test("the cross-fade is short, and there is none when less motion is asked for", async () => {
  await open("needs", "settings");
  await page.run(
    "window.fades = 0; { const was = document.startViewTransition.bind(document); document.startViewTransition = (f) => { window.fades += 1; const t = was(f); t.ready.then(() => { window.longest = Math.max(0, ...document.getAnimations().map((a) => a.effect.getTiming().duration)); }); return t; }; }",
  );
  await page.click("[role=radio]", "Dark");
  await page.until("window.longest !== undefined");
  assert.equal(await page.run("window.fades"), 1);
  assert.ok((await page.run<number>("window.longest")) < 200);
  await page.click("[role=radio]", "Reduced");
  await page.click("[role=radio]", "Light");
  await page.until("document.documentElement.dataset.mode === 'light'");
  assert.equal(await page.run("window.fades"), 1);
});

test("the look is there before the first thing is drawn, and after a reload", async () => {
  await open("fine", "settings");
  await page.run(
    `localStorage.setItem("itsyncs-appearance", JSON.stringify({ set: "slate-indigo", mode: "dark", density: "compact", text: 120, motion: "reduce" }))`,
  );
  await page.send("Page.addScriptToEvaluateOnNewDocument", {
    source:
      "new MutationObserver((_, o) => { if (document.body) { window.atBody = { ...document.documentElement.dataset }; o.disconnect(); } }).observe(document, { childList: true, subtree: true });",
  });
  await open("fine", "overview");
  const at = await page.run<Record<string, string>>("window.atBody");
  assert.equal(at.set, "slate-indigo");
  assert.equal(at.mode, "dark");
  assert.deepEqual(await look(), ["slate-indigo", "dark", "compact", "120", "reduce"]);
});

test("another tab of the same browser follows, and a new browser starts with the default", async () => {
  await open("fine", "settings");
  const second = (await demo.browser.page(context)).page;
  await second.look(DESK);
  await second.open(demo.url("fine", "overview"));
  await page.click("[data-tile=neutral-grey]");
  await second.until("document.documentElement.dataset.set === 'neutral-grey'");
  const other = (await demo.browser.page()).page;
  await other.look(DESK);
  await other.open(demo.url("fine", "overview"));
  assert.equal(await other.run("document.documentElement.dataset.set"), "fog-lamp");
});

test("light or dark follows the system until the person chooses", async () => {
  await open("fine", "settings");
  await page.look({ ...DESK, dark: true });
  await page.until("document.documentElement.dataset.mode === 'dark'");
  await page.settle();
  await page.click("[role=radio]", "Light");
  await page.until("document.documentElement.dataset.mode === 'light'");
  await page.look(DESK);
  await page.look({ ...DESK, dark: true });
  await wait(100);
  assert.equal(await page.run("document.documentElement.dataset.mode"), "light");
});

test("text size, density and reset", async () => {
  await open("fine", "settings");
  await page.run("document.querySelector('[role=slider]').focus()");
  await page.press("End");
  await page.until("document.documentElement.dataset.text === '130'");
  assert.equal(
    await page.run("document.querySelector('[role=slider]').getAttribute('aria-valuetext')"),
    "130 per cent",
  );
  await page.click("[role=radio]", "Compact");
  await page.until("document.documentElement.dataset.density === 'compact'");
  await page.click("main button", "Reset");
  await page.until(
    "document.documentElement.dataset.text === '100' && document.documentElement.dataset.density === 'comfortable'",
  );
  await page.click("button", "Undo");
  await page.until("document.documentElement.dataset.text === '130'");
});

test("the default of the server is used by who has chosen none", async () => {
  await open("fine", "settings");
  await page.click("[data-tile=warm-paper]");
  await page.click("main button", "Make these the default");
  await page.until("window.demoClient.asked.length > 0");
  assert.deepEqual(await asked(), [{ kind: "set-default-set", set: "warm-paper" }]);
});

// First start, pairing, connection

test("the first start: a wrong code is said, no password without a secure address", async () => {
  await open("first start", "overview");
  await page.click("input[name=code]");
  await page.type("ab");
  await page.press("Enter");
  await page.until("document.body.innerText.includes('does not match')");
  assert.match(await text(), /Nothing was changed/);
  await page.type("cdefgh12");
  await page.press("Enter");
  await page.until("document.body.innerText.includes('Step 2 of 8')");
  await page.click("button", "Test the connection");
  await page.until("document.body.innerText.includes('was reached')");
  await page.click("button", "Continue");
  await page.until("document.body.innerText.includes('asks for no password here')");
  assert.equal(await count("input[type=password]"), 0);
});

test("the first start to the end, with a first vault", async () => {
  await open("first start, secure", "overview");
  await page.click("input[name=code]");
  await page.type("abcdefgh12");
  await page.press("Enter");
  await page.until("document.body.innerText.includes('Step 2 of 8')");
  await page.click("button", "Test the connection");
  await page.until("document.body.innerText.includes('was reached')");
  await page.click("button", "Continue");
  await page.until("document.querySelector('input[type=password]') !== null");
  const left = (): Promise<string> =>
    page.run("[...document.querySelectorAll('input')].map((i) => i.value).join('')");
  assert.equal(await left(), "", "nothing typed before is in a field of this step");
  assert.equal(await page.run("localStorage.length"), 0);
  await page.click("input[name=password]");
  await page.type("a long enough one");
  await page.click("input[name=again]");
  await page.type("another one here");
  await page.press("Enter");
  await page.until("document.body.innerText.includes('are not the same')");
  await page.run("document.querySelector('input[name=again]').select()");
  await page.type("a long enough one");
  await page.press("Enter");
  await page.until("document.body.innerText.includes('Step 4 of 8: Recovery codes')");
  assert.equal(await left(), "", "no password is left in the next field");
  assert.equal(await count("[data-codes] li"), 10);
  await page.click("input[name=code]");
  await page.press("Enter");
  await page.until("document.body.innerText.includes('Type one of the codes from the list')");
  await page.type(await codeShown(3));
  await page.press("Enter");
  await page.until("document.body.innerText.includes('Step 5 of 8: Authenticator app')");
  assert.equal(await left(), "", "no code is left in the next field");
  await page.click("button", "Skip for now");
  await page.until("document.body.innerText.includes('Step 6 of 8: Passkey')");
  await page.click("button", "Continue");
  await page.until("document.body.innerText.includes('Step 7 of 8')");
  await page.click("input[name=name]");
  await page.type("Family");
  await page.press("Enter");
  await page.until("document.body.innerText.includes('Step 8 of 8')");
  await page.click("button", "Later");
  await page.until(
    "document.querySelector('main h1').textContent.includes('Your server is ready')",
  );
});

test("the first start: a setup code that expired while the password was chosen leads back to the code", async () => {
  await open("first start, secure", "overview", "&fail=expired");
  await page.click("input[name=code]");
  await page.type("abcdefgh12");
  await page.press("Enter");
  await page.click("button", "Test the connection");
  await page.until("document.body.innerText.includes('was reached')");
  await page.click("button", "Continue");
  await page.click("input[name=password]");
  await page.type("a long enough one");
  await page.click("input[name=again]");
  await page.type("a long enough one");
  await page.press("Enter");
  await page.until("document.body.innerText.includes('Step 1 of 8: Setup code')");
  assert.match(await text(), /This code has expired\. Nothing was changed\./);
  assert.equal(
    await count("input[type=password]"),
    0,
    "the password is asked again after the code",
  );
  await page.until("document.activeElement.matches('main h1')");
  assert.ok(await page.run("document.querySelector('input[name=code]') !== null"));
});

// Recovery codes, a forgotten password

/** One of the codes on the screen, as a person in a hurry types it. */
const codeShown = async (at: number): Promise<string> =>
  (await page.run<string>(`document.querySelectorAll("[data-codes] li")[${at}].textContent`))
    .toLowerCase()
    .replaceAll("-", " ");
const shows = (words: string): Promise<void> =>
  page.until(`document.body.innerText.includes(${JSON.stringify(words)})`);

test("the step that saves recovery codes stands before every page, and ends when one is typed back", async () => {
  await open("save codes", "devices");
  assert.equal(
    await page.run("document.querySelector('main h1').textContent"),
    "Save your recovery codes",
  );
  assert.equal(await count("nav a"), 0, "no other page is reached before it");
  assert.match(await text(), /Devices sync on while you do this/);
  assert.equal(await count("[data-codes]"), 0, "no code is made before it is asked for");
  assert.equal(await focus(), "Save your recovery codes", "the keyboard starts at the title");
  await page.press("Tab");
  assert.equal(await focus(), "Show my recovery codes");
  await page.press("Enter");
  await page.until("document.querySelectorAll('[data-codes] li').length === 10");
  assert.ok(
    await page.run("document.activeElement.matches('[data-codes]')"),
    "the codes get the keyboard",
  );
  const codes = await page.run<string[]>(
    "[...document.querySelectorAll('[data-codes] li')].map((e) => e.textContent)",
  );
  for (const code of codes) assert.match(code, /^(?:[2-9A-HJKMNP-Z]{4}-){4}[2-9A-HJKMNP-Z]{4}$/);
  for (const name of ["Copy", "Download", "Print"]) {
    assert.equal(await count("button"), await count("button:not([disabled])"));
    assert.ok(
      await page.run(
        `[...document.querySelectorAll("button")].some((b) => b.textContent === "${name}")`,
      ),
      name,
    );
  }
  await page.click("input[name=code]");
  await page.type("ABCD-EFGH-JKMN-PQRS-TUVW");
  await page.press("Enter");
  await shows("That is not one of these codes. Compare it with the list above");
  assert.ok(
    await page.run(
      "document.querySelector('input[name=code]').getAttribute('aria-invalid') === 'true'",
    ),
  );
  assert.equal(await count("[data-codes] li"), 10, "the codes stay on the screen");
  await page.run("document.querySelector('input[name=code]').select()");
  await page.type(await codeShown(7));
  await page.press("Enter");
  await page.until("document.querySelector('main h1').textContent === 'Devices'");
  await shows("Your recovery codes are saved.");
});

test("codes are copied as ten lines, and the file says what they are for", async () => {
  await demo.browser.allowClipboard(context);
  await open("save codes", "overview");
  await page.click("button", "Show my recovery codes");
  await page.until("document.querySelectorAll('[data-codes] li').length === 10");
  await page.click("button", "Copy");
  await shows("The 10 codes are copied.");
  // Windows hands a line end back as two characters.
  const copied = (await page.run<string>("navigator.clipboard.readText()")).split(/\r?\n/);
  assert.equal(copied.length, 10);
  assert.equal(copied[0], await page.run("document.querySelector('[data-codes] li').textContent"));
  // What Download hands over, read before the browser takes it.
  await page.run(`(() => {
    window.madeFiles = [];
    const make = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (blob) => { blob.text().then((t) => window.madeFiles.push(t)); return make(blob); };
  })()`);
  await page.click("button", "Download");
  await page.until("window.madeFiles.length === 1");
  const file = await page.run<string>("window.madeFiles[0]");
  assert.match(file, /^ItSyncs recovery codes, made on \d/);
  assert.match(file, /Each code works once\./);
  assert.match(file, /Forgot password\?/);
  assert.equal(
    file.split("\n").filter((line) => /^(?:[2-9A-Z]{4}-){4}[2-9A-Z]{4}$/.test(line)).length,
    10,
  );
  // Printed, the codes are all there is.
  await page.printing(true);
  const seen = await page.run<string[]>(
    "[...document.querySelectorAll('body *')].filter((e) => getComputedStyle(e).visibility === 'visible' && e.children.length === 0 && e.textContent.trim() !== '').map((e) => e.closest('[data-print]') !== null ? 'codes' : e.textContent)",
  );
  await page.printing(false);
  assert.deepEqual([...new Set(seen)], ["codes"]);
});

test("when the password was given a while ago, it is asked for before new codes are shown", async () => {
  await open("save codes", "overview", "&proof=old");
  await page.click("button", "Show my recovery codes");
  await shows("The server asks for your password again");
  assert.equal(await focus(), "", "the password field has the keyboard");
  assert.ok(await page.run("document.activeElement.matches('input[type=password]')"));
  await page.press("Enter");
  await shows("Type your password.");
  await page.type("wrong");
  await page.press("Enter");
  await shows("That password does not match");
  assert.equal(await count("[data-codes]"), 0);
  await page.run("document.activeElement.select()");
  await page.type("the right one");
  await page.press("Enter");
  await page.until("document.querySelectorAll('[data-codes] li').length === 10");
});

test("an empty password is not sent, and what was wrong on one form is not said on the next", async () => {
  await open("signed out", "overview");
  await page.click("input[name=password]");
  await page.press("Enter");
  await shows("Type your password.");
  assert.equal(await page.run("window.demoClient.signIns"), 0, "nothing was sent");
  assert.equal(
    await page.run("document.querySelector('input[name=password]').getAttribute('aria-invalid')"),
    "true",
  );
  await page.type("wrong");
  await page.press("Enter");
  await shows("That password does not match. Nothing was changed.");
  assert.equal(await page.run("window.demoClient.signIns"), 1);
  // To the other form and back: the old words are gone, on both.
  await page.click("button", "Forgot password?");
  await page.until("document.activeElement.textContent === 'Choose a new password'");
  assert.doesNotMatch(await text(), /does not match|Type your password/);
  await page.click("button", "Back to sign in");
  await page.until("document.activeElement.textContent === 'Sign in'");
  assert.doesNotMatch(await text(), /does not match|Type your password/);
  assert.equal(await page.run("document.querySelector('input[name=password]').value"), "");
});

test("a forgotten password, from the keyboard alone: a recovery code and a new password sign in", async () => {
  await open("signed out", "overview");
  await page.click("input[name=password]");
  await page.press("Tab");
  await page.press("Tab");
  assert.equal(await focus(), "Forgot password?");
  await page.press("Enter");
  await page.until("document.activeElement.textContent === 'Choose a new password'");
  assert.match(await text(), /Devices sync on the whole time\. No note is touched\./);
  await page.press("Tab");
  assert.ok(await page.run("document.activeElement.matches('input[name=code]')"));
  await page.press("Enter");
  await shows("Type one of your recovery codes.");
  await page.type("ABCD-EFGH-JKMN-PQRS-TUVW");
  await page.press("Enter");
  await shows("Use at least 12 characters.");
  await page.click("input[name=password]");
  await page.type("a long enough one");
  await page.click("input[name=again]");
  await page.type("a long enough one");
  await page.press("Enter");
  await shows("That code does not match, or it was used before. Nothing was changed.");
  assert.equal(
    await page.run("document.querySelector('input[name=password]').value"),
    "a long enough one",
    "what was typed is not thrown away by a wrong code",
  );
  await page.run("document.querySelector('input[name=code]').select()");
  await page.run("document.querySelector('input[name=code]').focus()");
  await page.type("7kq2 mxhd 93tb wrpa 4nzc");
  await page.press("Enter");
  await page.until("document.querySelector('main h1')?.textContent === 'Your server is ready.'");
  await shows("The new password is set. Every other browser must sign in again.");
});

test("everything lost: the command is shown, its code sets a new password, and new recovery codes come next", async () => {
  await open("signed out", "overview");
  await page.click("button", "Forgot password?");
  await page.click("button", "I have a code from the server");
  await page.until("document.activeElement.textContent === 'Use a code from the server'");
  assert.match(await text(), /docker exec itsyncs reset-code/);
  assert.match(await text(), /works once, for 15 minutes/);
  assert.equal(await page.run("document.querySelector('input[name=code]').value"), "");
  const fill = async (code: string): Promise<void> => {
    for (const [name, value] of [
      ["code", code],
      ["password", "a long enough one"],
      ["again", "a long enough one"],
    ] as const) {
      await page.run(`document.querySelector("input[name=${name}]").focus()`);
      await page.run(`document.querySelector("input[name=${name}]").select()`);
      await page.type(value);
    }
    await page.press("Enter");
  };
  await fill("expired");
  await shows("No code from the server is in force.");
  assert.match(await text(), /Run the command again, and type the new code\./);
  await fill("ABCD-EFGH-JKMN-PQRS");
  await page.until("document.querySelector('main h1').textContent === 'Save your recovery codes'");
  // And back, without a trace of what was typed.
  await open("signed out", "overview");
  await page.click("button", "Forgot password?");
  await page.click("button", "Back to sign in");
  await page.until("document.activeElement.textContent === 'Sign in'");
  assert.equal(await count("input[name=code]"), 0);
});

test("Settings says how many codes are left, warns when they are few, and a new set is not lost by a slip", async () => {
  await open("fine", "settings");
  await shows("10 of 10 recovery codes are left.");
  assert.doesNotMatch(await text(), /Few left|None left/);
  await open("few codes", "settings");
  await shows("2 of 10 recovery codes are left.");
  assert.match(await text(), /Few left/);
  assert.match(await text(), /Make new ones soon\./);
  await page.click("button", "Make new recovery codes");
  await page.until("document.querySelector('[role=dialog]') !== null");
  assert.match(await text(), /The codes you have now stop working at once\./);
  await page.press("Escape");
  await page.until("document.querySelector('[role=dialog]') === null");
  assert.equal(await focus(), "Make new recovery codes…", "the focus goes back to where it was");

  await page.press("Enter");
  await page.click("[role=dialog] button", "Make new codes");
  await page.until("document.querySelectorAll('[data-codes] li').length === 10");
  await page.press("Escape");
  await page.until("document.querySelector('[role=alertdialog]') !== null");
  assert.match(await text(), /Close without saving these codes\?/);
  assert.equal(await focus(), "Back to the codes");
  await page.press("Enter");
  await page.until("document.querySelector('[role=alertdialog]') === null");
  assert.equal(await count("[data-codes] li"), 10, "the codes are still there");
  await page.click("[role=dialog] input[name=code]");
  await page.type(await codeShown(0));
  await page.press("Enter");
  await page.until("document.querySelector('[role=dialog]') === null");
  await shows("Your new recovery codes are saved. The old ones no longer work.");
  await shows("10 of 10 recovery codes are left.");
});

test("pairing: a picture, a code, and the device that came", async () => {
  await open("fine", "devices");
  await page.click("main button", "Add a device");
  await page.click("[role=dialog] button", "Show code");
  await page.until("document.querySelector('.qr path') !== null");
  assert.match(await text(), /K7M4 9QXT/);
  assert.ok(
    (await page.run<number>("document.querySelector('.qr path').getAttribute('d').length")) > 2000,
  );
  await page.until("document.body.innerText.includes('is connected')", 12_000);
  await page.click("[role=dialog] button", "Done");
  await page.until("document.querySelector('tbody').innerText.includes('New phone')");
});

test("without a connection the page says what it shows, and comes back", async () => {
  await open("needs", "devices");
  await page.run("window.demoClient.setOnline(false)");
  await page.until("document.body.innerText.includes('Lost the connection')");
  assert.match(await text(), /loaded at 14:02/);
  assert.equal(await count("tbody tr"), 8, "what was loaded stays");
  await page.run("window.demoClient.setOnline(true)");
  await page.until("!document.body.innerText.includes('Lost the connection')");
});

test("a page that is closed while a removal waits is asked about", async () => {
  await open("needs", "devices");
  await askToRemove();
  await page.click("[role=alertdialog] button", "Remove device");
  await page.until("document.body.innerText.includes('is removed in 10 seconds')");
  const stopped = await page.run<boolean>(
    "(() => { const e = new Event('beforeunload', { cancelable: true }); dispatchEvent(e); return e.defaultPrevented; })()",
  );
  assert.ok(stopped);
});

test("from right to left, a sheet comes from the left", async () => {
  await open("needs", "devices/d5", "&dir=rtl");
  await page.until("document.querySelector('[role=dialog]') !== null");
  await page.settle();
  assert.equal(
    await page.run(
      "Math.round(document.querySelector('[role=dialog]').getBoundingClientRect().left)",
    ),
    0,
  );
});

test("the page under a dialog does not scroll", async () => {
  await open("thousand", "alerts");
  await page.press("?");
  await page.until("document.querySelector('[role=dialog]') !== null");
  await page.send("Input.dispatchMouseEvent", {
    type: "mouseWheel",
    x: 400,
    y: 500,
    deltaX: 0,
    deltaY: 400,
  });
  await wait(300);
  assert.equal(await page.run("window.scrollY"), 0);
});

test("with no script or style from outside, and none inline, everything above worked", () => {
  assert.deepEqual(page.problems, []);
});
