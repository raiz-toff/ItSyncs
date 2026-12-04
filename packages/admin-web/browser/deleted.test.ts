/**
 * Deleted files, their restore, the space of a vault and a conflict, in a real browser against the
 * real server, with a device that syncs (spec 007).
 */
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Browser, type Page } from "./chrome.js";

const CLI = fileURLToPath(new URL("../../../server-app/dist/src/cli.js", import.meta.url));
const WEB = fileURLToPath(new URL("../web", import.meta.url));
const PASSWORD = "a password of this test alone";

const folder = mkdtempSync(path.join(tmpdir(), "itsyncs-deleted-"));
const data = path.join(folder, "data");
let server: ChildProcess;
let browser: Browser;
let page: Page;
let address = "";
let printed = "";

interface Result {
  readonly file: string;
  readonly revision: unknown;
}
interface Device {
  join(): Promise<void>;
  pull(): Promise<unknown>;
  create(at: string, text: string): Promise<{ readonly result: Result }>;
  push(
    operations: readonly unknown[],
  ): Promise<{ readonly results: readonly { outcome: string }[] }>;
}
let RawDevice: new (url: string, paired: unknown) => Device;
let deleteOperation: (file: string, base: unknown) => unknown;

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
  address = `http://127.0.0.1:${port}/`;
  const inherited = Object.entries(process.env).filter(([n]) => !n.startsWith("ITSYNCS_"));
  const env = {
    ...Object.fromEntries(inherited),
    NODE_NO_WARNINGS: "1",
    ITSYNCS_DATA_DIR: data,
    ITSYNCS_LISTEN: `127.0.0.1:${port}`,
    ITSYNCS_CONTROL_SOCKET:
      process.platform === "win32"
        ? `\\\\.\\pipe\\itsyncs-deleted-${process.pid}`
        : path.join(folder, "run", "sock"),
    ITSYNCS_PUBLIC_URL: address,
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
  for (let i = 0; !(printed.includes('"code":"serving"') && printed.includes("setup-code")); i++) {
    if (i > 400) throw new Error(`the server did not start\n${printed}`);
    await new Promise((r) => setTimeout(r, 25));
  }
  const support = new URL("../../../server-app/dist/test/support/raw-device.js", import.meta.url);
  ({ RawDevice, deleteOperation } = (await import(support.href)) as {
    RawDevice: typeof RawDevice;
    deleteOperation: typeof deleteOperation;
  });
  // The first start is another test's. Here the admin is made as the page makes it, without a browser.
  const made = await fetch(`${address}api/admin/setup`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-requested-with": "itsyncs-admin",
      origin: new URL(address).origin,
    },
    body: JSON.stringify({ code: /"setupCode":"([^"]+)"/.exec(printed)?.[1], password: PASSWORD }),
  });
  assert.equal(made.status, 200);
  browser = await Browser.start();
  ({ page } = await browser.page());
  await page.look({ width: 1280, height: 900 });
  await page.open(address);
  await page.until("document.querySelector('input[type=password]') !== null");
  await page.run("document.querySelector('input[type=password]').focus()");
  await page.type(PASSWORD);
  await page.press("Enter");
  // The recovery codes of this admin were never saved: that step comes first, as for every owner.
  await shows("Save your recovery codes");
  await page.click("button", "Show my recovery codes");
  await page.until("document.querySelectorAll('[data-codes] li').length === 10");
  const code = await page.run<string>("document.querySelector('[data-codes] li').textContent");
  await page.run("document.querySelector('input[name=code]').focus()");
  await page.type(code);
  await page.press("Enter");
  await page.until("document.querySelector('main h1') !== null");
});

after(async () => {
  await browser?.stop();
  const ended = new Promise((r) => server.once("close", r));
  server.kill();
  await ended;
  rmSync(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

const text = (): Promise<string> => page.run("document.body.innerText");
const shows = (words: string): Promise<void> =>
  page.until(`document.body.innerText.includes(${JSON.stringify(words)})`, 15_000);
const rows = (): Promise<string[]> =>
  page.run(
    "[...document.querySelectorAll('main [data-row] [data-path]')].map((a) => a.textContent)",
  );

/** A device that is connected with a code the page made. */
async function connect(name: string): Promise<Device> {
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
  const answer = await fetch(`${address}pair`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, deviceName: name, platform: "android", pluginVersion: "1" }),
  });
  const device = new RawDevice(address.replace(/\/$/, ""), await answer.json());
  await device.join();
  return device;
}

/** Every plain file of the vault on the server's disk, with its content. */
function onDisk(): Map<string, string> {
  const root = path.join(data, "vaults", "notes");
  const out = new Map<string, string>();
  const walk = (at: string): void => {
    for (const entry of readdirSync(path.join(root, at), { withFileTypes: true })) {
      const name = at === "" ? entry.name : `${at}/${entry.name}`;
      if (entry.isDirectory()) walk(name);
      else out.set(name, readFileSync(path.join(root, name), "utf8"));
    }
  };
  walk("");
  return out;
}

/**
 * Waits until the Vaults page says the vault keeps this. The page asks the server every second
 * whether anything changed, so the numbers follow a device's change within a moment.
 */
async function keeps(expected: Readonly<Record<string, string>>): Promise<void> {
  await page.hash("#/vaults");
  await shows("Kept in all");
  const read = `JSON.stringify(Object.fromEntries([...document.querySelectorAll("main dl > div")].slice(0, 4).map((row) => [row.querySelector("dt").firstChild.textContent, row.querySelector("dd").textContent])))`;
  await page
    .until(`${read} === ${JSON.stringify(JSON.stringify(expected))}`, 15_000)
    .catch(() => undefined);
  assert.deepEqual(JSON.parse(await page.run<string>(read)), expected);
}
test("files a device deleted are listed, restored one and many, and the numbers of the vault follow", async () => {
  const phone = await connect("Phone");
  const made = new Map<string, Result>();
  for (const name of [
    "Inbox/one.md",
    "Inbox/two.md",
    "Inbox/three.md",
    "Projects/plan.md",
    "kept.md",
  ]) {
    made.set(name, (await phone.create(name, `text of ${name}`)).result);
  }
  await keeps({
    "Files now": "5 files, 101 bytes",
    History: "0 bytes",
    "Deleted files": "0 files, 0 bytes",
    "Kept in all": "101 bytes",
  });
  assert.match(await text(), /Enough space/);
  assert.match(await text(), /[\d.,]+ [KMGT]B free of [\d.,]+ [KMGT]B/);

  for (const name of ["Inbox/one.md", "Inbox/two.md", "Inbox/three.md", "Projects/plan.md"]) {
    const one = made.get(name) as Result;
    const pushed = await phone.push([deleteOperation(one.file, one.revision)]);
    assert.equal(pushed.results[0]?.outcome, "committed");
  }
  // Another file takes the place of a deleted one.
  await phone.create("Projects/plan.md", "the new plan");
  assert.deepEqual([...onDisk().keys()].sort(), ["Projects/plan.md", "kept.md"]);
  await keeps({
    "Files now": "2 files, 27 bytes",
    History: "0 bytes",
    "Deleted files": "4 files, 86 bytes",
    "Kept in all": "113 bytes",
  });

  await page.hash("#/deleted");
  await shows("4 deleted files");
  assert.deepEqual(await rows(), [
    "Projects/plan.md",
    "Inbox/three.md",
    "Inbox/two.md",
    "Inbox/one.md",
  ]);
  assert.match(await text(), /Deleted[\s\S]{0,60}by Phone, 20 bytes/);

  // One, from its line: the one whose place another file has by now.
  await page.click("main [data-row] button", "Restore");
  await shows("1 file restored.");
  const result = await page.run<string>(
    "document.querySelector('[aria-label=\"Result of the restore\"]').innerText",
  );
  assert.match(result, /1 came back under another name, because another file has its place now\./);
  assert.match(result, /Was:\s*Projects\/plan\.md/);
  const [, now = ""] = /Now:\s*(.+)/.exec(result) ?? [];
  assert.notEqual(now.trim(), "Projects/plan.md");
  assert.equal(onDisk().get("Projects/plan.md"), "the new plan", "nothing was written over");
  assert.equal(onDisk().get(now.trim()), "text of Projects/plan.md");
  await page.until("document.querySelectorAll('main [data-row]').length === 3");

  // The rest together, each where it was.
  await page.click("button", "Close");
  await page.click("main [role=checkbox]");
  await page.click("main button", "Restore 3 files");
  await shows("3 files restored.");
  const disk = onDisk();
  for (const name of ["Inbox/one.md", "Inbox/two.md", "Inbox/three.md"]) {
    assert.equal(disk.get(name), `text of ${name}`);
  }
  assert.equal(disk.size, 6);
  await shows("No deleted files.");

  await keeps({
    "Files now": "6 files, 113 bytes",
    History: "0 bytes",
    "Deleted files": "0 files, 0 bytes",
    "Kept in all": "113 bytes",
  });
  // The device gets the files back with its next pull.
  const pulled = JSON.stringify(await phone.pull(), (_key, value) =>
    typeof value === "bigint" ? `${value}` : value,
  );
  assert.ok(pulled.includes("Inbox/three.md"));
});

test("a conflict is shown with both sides, and keeping the file puts the copy under Deleted files", async () => {
  const a = await connect("Desk");
  const b = await connect("Tablet");
  await a.create("cake.md", "as the desk has it");
  await b.create("cake.md", "as the tablet has it");
  await page.hash("#/conflicts");
  await shows("Conflict copy from Tablet");
  await page.click("main [data-row]", "cake.md");
  await shows("Only in the conflict copy:");
  assert.match(await text(), /as the desk has it[\s\S]*as the tablet has it/);
  await page.click("main button", "Keep the file");
  await page.until("document.querySelector('[role=alertdialog]') !== null");
  assert.match(await text(), /Keep "cake\.md" and delete its conflict copy\?/);
  await page.click("[role=alertdialog] button", "Keep the file");
  await shows("The conflict is settled.");
  assert.equal(onDisk().get("cake.md"), "as the desk has it");
  assert.equal([...onDisk().keys()].filter((name) => name.includes("cake")).length, 1);
  await page.hash("#/deleted");
  await shows("1 deleted file");
  assert.match((await rows())[0] ?? "", /cake/);
  assert.match(await text(), /Deleted[\s\S]{0,60}by the admin page, 20 bytes/);
  assert.deepEqual(
    page.problems.filter((problem) => !/status of (?:401|403)/.test(problem)),
    [],
  );
});
