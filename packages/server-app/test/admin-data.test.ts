/** What the admin reads and does, over real HTTP, on the real storage, with devices that sync. */
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { NOT_OFFERED } from "#src/admin/api.js";
import { DELETES_PER_DAY, RecordedAlerts } from "#src/standins.js";
import {
  type AdminApp,
  AdminBrowser,
  CHEAP,
  PASSWORD,
  type RawAnswer,
  startAdmin,
} from "./support/admin.js";
import { startApp, until } from "./support/app.js";
import { openOn, plainFiles } from "./support/disk.js";
import { deleteOperation, RawDevice } from "./support/raw-device.js";

type Row = Record<string, unknown>;
const rows = (answer: RawAnswer, name: string): Row[] => answer.body[name] as Row[];

async function device(app: AdminApp, vault = "notes"): Promise<RawDevice> {
  const made = new RawDevice(app.url, await app.pair(vault));
  await made.join();
  return made;
}

/** Deletes so many files that the last one is held, and returns its path. */
async function heldDelete(app: AdminApp, of: RawDevice): Promise<string> {
  for (let i = 0; i <= DELETES_PER_DAY; i++) {
    const { result } = await of.create(`d${i}.md`, `${i}`);
    assert.ok(result?.file && result.revision);
    const pushed = await of.push([deleteOperation(result.file, result.revision)]);
    const wanted = i < DELETES_PER_DAY ? "committed" : "delete-held";
    assert.equal(pushed.results[0]?.outcome, wanted);
  }
  assert.equal(app.crashes.count, 0);
  return `d${DELETES_PER_DAY}.md`;
}

test("an empty server: every list is there, empty, and says that it ends", async (t) => {
  const { browser } = await startAdmin(t);
  const status = await browser.get("status");
  assert.equal(status.body.phase, "serving");
  assert.deepEqual(status.body.vaults, ["notes", "other"]);
  assert.equal(rows(status, "contents")[0]?.head, "0");
  for (const [route, name] of [
    ["devices", "devices"],
    ["holds", "rows"],
    ["findings", "rows"],
    ["alerts", "rows"],
    ["files", "files"],
    ["conflicts", "conflicts"],
  ] as const) {
    const answer = await browser.get(route);
    assert.deepEqual([answer.status, answer.body[name], answer.body.next], [200, [], null], route);
  }
  assert.deepEqual((await browser.get("activity")).body, { activity: [] });
  assert.deepEqual((await browser.get("undo-points")).body, { undoPoints: [] });
  assert.equal((await browser.get("history?file=nothing")).status, 404);
  assert.equal((await browser.get("history")).status, 400);
});

test("what a device did: its state, the newest changes, the files, and the versions of one", async (t) => {
  const app = await startAdmin(t);
  const { browser } = app;
  const a = await device(app);
  const other = await device(app, "other");
  await a.create("first.md", "one");
  await a.create("Second 100%.md", "two");
  await other.create("first.md", "elsewhere");

  const devices = rows(await browser.get("devices"), "devices");
  assert.equal(devices.length, 2);
  const mine = devices.find((row) => row.device === a.paired.device);
  assert.equal(mine?.name, "test device");
  assert.equal(mine?.suspended, false);
  const state = mine?.state as Row;
  assert.equal(state.lag, 2, "two changes it has not pulled");
  assert.equal(typeof state.lastContactAt, "number");
  assert.deepEqual(state.flags, []);
  assert.ok(!JSON.stringify(devices).includes(a.paired.token));

  const activity = rows(await browser.get("activity"), "activity");
  assert.deepEqual(
    activity.map((row) => [row.vault, row.kind, row.path, row.origin, row.device, row.deviceName]),
    [
      ["other", "create", "first.md", "device", other.paired.device, "test device"],
      ["notes", "create", "Second 100%.md", "device", a.paired.device, "test device"],
      ["notes", "create", "first.md", "device", a.paired.device, "test device"],
    ],
  );
  // The owner's name is the one that is shown, also after the device is gone.
  await browser.post("rename-device", { device: a.paired.device, name: "Old phone" });
  await browser.post("remove-device", { device: a.paired.device });
  const later = rows(await browser.get("activity?vault=notes"), "activity");
  assert.deepEqual(
    later.map((row) => row.deviceName),
    ["Old phone", "Old phone"],
  );
  const one = rows(await browser.get("activity?vault=notes&limit=1"), "activity");
  const next = await browser.get(`activity?vault=notes&limit=1&before=${one[0]?.seq}`);
  assert.equal(rows(next, "activity")[0]?.path, "first.md");
  assert.equal((await browser.get("activity?before=1")).status, 400);

  const found = async (find: string): Promise<unknown[]> =>
    rows(await browser.get(`files?find=${encodeURIComponent(find)}`), "files").map((r) => r.path);
  assert.deepEqual(await found("FIRST"), ["first.md", "first.md"]);
  assert.deepEqual(await found("100%"), ["Second 100%.md"]);
  assert.deepEqual(await found("%"), ["Second 100%.md"], "a sign is a sign");
  assert.deepEqual(await found("_"), []);
  assert.deepEqual(await found("' OR 1=1 --"), []);
  // Page by page, over both vaults, each file once.
  const seen: unknown[] = [];
  let after: unknown = null;
  for (let i = 0; i < 10; i++) {
    const page = await browser.get(
      `files?limit=1${after === null ? "" : `&after=${encodeURIComponent(String(after))}`}`,
    );
    seen.push(...rows(page, "files").map((row) => `${row.vault}/${row.path}`));
    after = page.body.next;
    if (after === null) break;
  }
  assert.deepEqual(seen, ["notes/Second 100%.md", "notes/first.md", "other/first.md"]);

  const [file] = rows(await browser.get("files?vault=other"), "files");
  const history = await browser.get(`history?file=${file?.id}`);
  assert.equal(history.body.vault, "other");
  const [version] = rows(history, "versions");
  assert.deepEqual(
    [version?.kind, version?.current, version?.contentKept, version?.size],
    ["create", true, true, 9],
  );
  assert.equal(history.body.base, version?.revision);
});

test("many alerts are paged, and a dismissed one stays away until it is brought back", async (t) => {
  const app = await startAdmin(t);
  const { browser } = app;
  const { records } = app.storage;
  assert.ok(records);
  const alerts = new RecordedAlerts({ warn: () => {} } as never, records, () => 1_700_000_000_000);
  for (let i = 0; i < 450; i++) alerts.alert({ kind: "quota", vault: "notes" });
  const ids: number[] = [];
  let after = "";
  for (let i = 0; i < 10; i++) {
    const page = await browser.get(`alerts?limit=100${after}`);
    ids.push(...rows(page, "rows").map((row) => Number(row.id)));
    if (page.body.next === null) break;
    after = `&after=${page.body.next}`;
  }
  assert.equal(new Set(ids).size, 450);
  assert.deepEqual(
    ids,
    [...ids].sort((x, y) => y - x),
  );
  const [newest = 0] = ids;
  assert.equal((await browser.post("dismiss-alert", { id: newest })).status, 200);
  assert.equal(rows(await browser.get("alerts?limit=1"), "rows")[0]?.id, newest - 1);
  assert.equal(rows(await browser.get("attention"), "alerts")[0]?.id, newest - 1);
  assert.equal((await browser.post("bring-alert-back", { id: newest })).status, 200);
  assert.equal(rows(await browser.get("alerts?limit=1"), "rows")[0]?.id, newest);
  assert.equal((await browser.post("dismiss-alert", { id: newest + 100 })).status, 404);
  for (const id of ["1", -1, 1.5, null, 2 ** 60]) {
    assert.equal((await browser.post("dismiss-alert", { id })).status, 400, `${id}`);
  }
});

test("pairing: a link to the public address, a state to wait for, a name, and the end of a device", async (t) => {
  const app = await startAdmin(t, { env: { ITSYNCS_PUBLIC_URL: "https://home.example.com/n" } });
  const { browser } = app;
  assert.equal((await browser.post("pair", { vault: "nope" })).body.error, "unknown-vault");
  const made = await browser.post("pair", { vault: "notes", server: "https://evil.example" });
  assert.equal(made.status, 200);
  const link = new URL(String(made.body.link));
  assert.equal(link.searchParams.get("server"), "https://home.example.com/n");
  assert.equal(link.searchParams.get("code"), made.body.code);
  assert.ok(Date.parse(String(made.body.expiresAt)) > Date.now());
  const state = async (): Promise<Row> => (await browser.get(`pairing?id=${made.body.id}`)).body;
  assert.equal((await state()).kind, "waiting");
  assert.equal((await browser.get("pairing?id=other")).body.kind, "expired");
  const lines = app.lines.join("");
  assert.ok(
    !lines.includes(String(made.body.code)) && !lines.includes(String(made.body.shortCode)),
  );

  const answer = await fetch(`${app.url}/pair`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      code: made.body.shortCode,
      deviceName: "my phone",
      platform: "phone",
      pluginVersion: "1",
    }),
  });
  const paired = (await answer.json()) as Row;
  const connected = await state();
  assert.deepEqual([connected.kind, connected.deviceName], ["connected", "my phone"]);

  const rename = (name: unknown, id: unknown = paired.device): Promise<RawAnswer> =>
    browser.post("rename-device", { device: id, name });
  for (const name of ["", "  ", "a\nb", "x".repeat(101), 5]) {
    assert.equal((await rename(name)).body.error, "bad-device-name");
  }
  assert.equal((await rename("x", "device-none")).status, 404);
  assert.equal((await rename(" Phone of Ada ")).status, 200);
  assert.equal(rows(await browser.get("devices"), "devices")[0]?.name, "Phone of Ada");
  await app.stop();

  const again = await startApp(t, { storage: openOn(app.directory), scryptCost: CHEAP });
  const back = await new AdminBrowser(again.url).mustSignIn();
  assert.equal(rows(await back.get("devices"), "devices")[0]?.name, "Phone of Ada");
  assert.equal((await back.post("remove-device", { device: paired.device })).status, 200);
  assert.deepEqual(rows(await back.get("devices"), "devices"), []);
  assert.equal((await back.post("remove-device", { device: paired.device })).status, 404);
  assert.equal(again.storage.tokens.identify(String(paired.token)), null);
});

test("a held delete: the owner keeps the file, or deletes it, through the write lane", async (t) => {
  const app = await startAdmin(t);
  const { browser, directory } = app;
  const a = await device(app);
  const held = await heldDelete(app, a);
  const [hold] = rows(await browser.get("attention"), "holds");
  assert.equal(hold?.path, held);
  const act = (action: string, more: Row = {}): Promise<RawAnswer> =>
    browser.post("owner-action", { action, ...more });
  // The page names the hold alone. The server knows its vault.
  const unknown = await act("accept-hold", { target: "00000000-0000-4000-8000-000000000000" });
  assert.deepEqual(unknown.body, { kind: "refused", reason: "unknown-target" });
  const open = async (): Promise<unknown> =>
    rows(await browser.get("status"), "contents")[0]?.openHolds;
  assert.equal(await open(), 1);
  assert.equal((await act("decide-later", { target: hold?.holdId })).body.kind, "done");
  assert.equal((await act("restore-hold", { target: hold?.holdId })).body.kind, "done");
  assert.deepEqual(rows(await browser.get("attention"), "holds"), []);
  assert.equal(await open(), 0, "the count is new after an action");
  const late = (await act("accept-hold", { target: hold?.holdId })).body;
  assert.deepEqual([late.kind, late.reason], ["refused", "not-pending"]);
  assert.ok(plainFiles(directory).has(held));
  assert.equal((await act("launch")).status, 400);
  assert.equal((await act("accept-hold", { target: 5 })).status, 400);
  assert.equal((await act("__proto__", { target: "x" })).status, 400);
  assert.ok(app.lines.some((line) => line.includes('"owner-action"')));
});

test("a version comes back as the owner saw it, and one that names no base, or an old one, does not win", async (t) => {
  const app = await startAdmin(t);
  const { browser, directory } = app;
  const a = await device(app);
  const { result } = await a.create("a.md", "the first text");
  assert.ok(result?.file && result.revision);
  await a.push([deleteOperation(result.file, result.revision)]);
  assert.ok(!plainFiles(directory).has("a.md"));
  const [file] = rows(await browser.get("files?find=a.md"), "files");
  assert.equal(file?.deleted, true, "the recycle bin");
  const history = await browser.get(`history?file=${file?.id}`);
  const versions = rows(history, "versions");
  assert.deepEqual(
    versions.map((row) => [row.kind, row.deleted, row.current]),
    [
      ["delete", true, true],
      ["create", false, false],
    ],
  );
  const restore = (more: Row): Promise<RawAnswer> =>
    browser.post("owner-action", {
      action: "restore-file",
      vault: history.body.vault,
      target: versions[1]?.revision,
      ...more,
    });
  assert.deepEqual((await restore({})).body, { kind: "refused", reason: "base-required" });
  assert.equal((await restore({ base: "nonsense" })).status, 400);
  assert.equal((await restore({ base: history.body.base })).body.kind, "done");
  assert.equal(plainFiles(directory).get("a.md"), "the first text");
  // The same again names a base that is no longer the newest, and changes nothing that is there.
  await restore({ base: history.body.base });
  assert.equal(plainFiles(directory).get("a.md"), "the first text");
});

test("a whole vault goes back to a time and forward again, and a stale head is the core's to judge", async (t) => {
  let now = Date.now() - 100_000;
  const app = await startAdmin(t, { nowMs: () => Date.now() });
  const { browser, directory } = app;
  const a = await device(app);
  const { result } = await a.create("a.md", "early");
  assert.ok(result?.file && result.revision);
  const [first] = rows(await browser.get("activity"), "activity");
  now = Number(first?.at);
  await new Promise((resolve) => setTimeout(resolve, 20));
  await a.push([deleteOperation(result.file, result.revision)]);
  await a.create("late.md", "late");
  const headNow = async (): Promise<unknown> =>
    rows(await browser.get("status"), "contents")[0]?.head;
  const restore = (more: Row): Promise<RawAnswer> =>
    browser.post("owner-action", { action: "restore-vault", vault: "notes", ...more });
  assert.deepEqual((await restore({ to: now })).body, { kind: "refused", reason: "head-required" });
  assert.deepEqual((await restore({ to: 1, head: await headNow() })).body, {
    kind: "refused",
    reason: "not-in-history",
  });
  assert.equal((await restore({ to: "now", head: await headNow() })).status, 400);
  assert.equal((await restore({ to: now, vault: "nope", head: await headNow() })).status, 400);
  const done = await restore({ to: now, head: await headNow() });
  assert.equal(done.body.kind, "done", JSON.stringify(done.body));
  await until(() => plainFiles(directory).get("a.md") === "early", "the file is back");
  assert.ok(plainFiles(directory).has("late.md"), "nothing is deleted");
  const points = async (): Promise<Row[]> => rows(await browser.get("undo-points"), "undoPoints");
  let [point] = await points();
  for (let i = 0; i < 200 && point?.running === true; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    [point] = await points();
  }
  assert.deepEqual([point?.running, point?.restoredTo, point?.vault], [false, now, "notes"]);
  const undo = await browser.post("owner-action", {
    action: "undo-vault-restore",
    target: point?.id,
  });
  assert.equal(undo.body.kind, "done", JSON.stringify(undo.body));
  let last: Row = {};
  for (let i = 0; i < 200; i++) {
    const answer = await browser.post("owner-action", {
      action: "delete-undo-point",
      target: point?.id,
    });
    last = answer.body;
    if (last.kind === "done") break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(last.kind, "done", JSON.stringify(last));
  assert.deepEqual(await points(), []);
  assert.ok(plainFiles(directory).has("late.md"), "an undo deletes nothing either");
});

test("a file changed on the server's disk: the owner uses it", async (t) => {
  const app = await startAdmin(t);
  const a = await device(app);
  await a.create("a.md", "journal");
  await app.stop();
  rmSync(path.join(app.directory, "vaults", "notes", "a.md"));
  const again = await startApp(t, { storage: openOn(app.directory), scryptCost: CHEAP });
  const browser = await new AdminBrowser(again.url).mustSignIn();
  const [finding] = rows(await browser.get("attention"), "findings");
  assert.deepEqual([finding?.category, finding?.path], ["missing", "a.md"]);
  const used = await browser.post("owner-action", {
    action: "use-disk-version",
    target: finding?.findingId,
  });
  assert.deepEqual([used.body.kind, used.body.reason], ["refused", "finding-unusable"]);
  writeFileSync(path.join(app.directory, "vaults", "notes", "a.md"), "journal");
});

test("second copies are listed where they are", async (t) => {
  const app = await startAdmin(t);
  const a = await device(app);
  const b = await device(app);
  await a.create("same.md", "from a");
  const { result } = await b.create("same.md", "from b");
  const conflicts = rows(await app.browser.get("conflicts"), "conflicts");
  if (result?.outcome === "conflict-copy") {
    assert.equal(conflicts.length, 1);
    assert.equal(conflicts[0]?.path, "same.md");
    assert.notEqual(conflicts[0]?.copyPath, "same.md");
  } else assert.fail(`the second create was answered ${result?.outcome}`);
});

test("while sync waits for the owner, only what ends the wait is done", async (t) => {
  const app = await startAdmin(t);
  const a = await device(app);
  await a.create("a.md", "1");
  await app.stop();
  // A journal older than what was served, and the owner must look at the devices.
  const database = new DatabaseSync(path.join(app.directory, "evidence", "served.sqlite"));
  database.exec("UPDATE served SET head = head + 5");
  database.close();
  const again = await startApp(t, { storage: openOn(app.directory), scryptCost: CHEAP });
  const browser = new AdminBrowser(again.url);
  browser.cookie = app.browser.cookie;
  assert.equal((await browser.get("status")).status, 401, "a session from before a restore");
  await browser.mustSignIn();
  const status = await browser.get("status");
  assert.equal(status.body.devicesSuspended, true);
  const [suspended] = rows(await browser.get("devices"), "devices");
  assert.equal(suspended?.suspended, true);
  assert.equal(
    (await browser.post("owner-action", { action: "confirm-device-list" })).body.kind,
    "done",
  );
  assert.equal((await browser.get("status")).body.devicesSuspended, false);
  assert.equal(rows(await browser.get("devices"), "devices")[0]?.suspended, false);

  // As the machine holds it.
  const { driver } = again.app;
  const phase = driver.phase();
  driver.phase = () =>
    ({ ...phase, kind: "held", reason: "restore-suspected" }) as ReturnType<typeof driver.phase>;
  assert.equal((await browser.post("pair", { vault: "notes" })).body.error, "server-held");
  assert.equal((await browser.get("status")).body.hold, "restore-suspected");
  assert.equal((await browser.post("remove-device", { device: a.paired.device })).status, 200);
});

test("what the server cannot do is said with a reason, and only to whoever is signed in", async (t) => {
  const app = await startAdmin(t);
  for (const name of Object.keys(NOT_OFFERED)) {
    const [method, route = ""] = name.split(" ");
    const ask = (browser: AdminBrowser): Promise<RawAnswer> =>
      method === "GET" ? browser.get(route) : browser.post(route);
    const answer = await ask(app.browser);
    assert.deepEqual([answer.status, answer.body.reason], [501, "not-implemented"], name);
    assert.equal(typeof answer.body.needs, "string");
    assert.equal((await ask(new AdminBrowser(app.url))).status, 401, name);
  }
});

test("no path, text or name of a note reaches the log by the admin page", async (t) => {
  const app = await startAdmin(t, { env: { ITSYNCS_LOG_LEVEL: "info" } });
  const a = await device(app);
  await a.create("secret-title.md", "secret-text");
  await app.browser.get("files?find=secret-title");
  await app.browser.get("files?find=secret-title&limit=0");
  await app.browser.get("secret-title");
  await app.browser.post("rename-device", { device: a.paired.device, name: "secret-name" });
  const lines = app.lines.join("");
  for (const secret of ["secret-title", "secret-text", "secret-name", PASSWORD]) {
    assert.ok(!lines.includes(secret), secret);
  }
});
