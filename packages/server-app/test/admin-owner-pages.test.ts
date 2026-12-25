/**
 * Deleted files with their restore, the space vaults take, one side of a conflict, and the hook for
 * backup and export (spec 007), over real HTTP, on the real storage, with devices that sync.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { NEEDS_DATA } from "#src/admin/api.js";
import { diskFacts, GUARD_BYTES, WARN_TIMES } from "#src/admin/disk-level.js";
import { MOST_RESTORED } from "#src/admin/owner-pages.js";
import { type AdminApp, AdminBrowser, type RawAnswer, startAdmin } from "./support/admin.js";
import { plainFiles } from "./support/disk.js";
import { deleteOperation, editOperation, RawDevice } from "./support/raw-device.js";
import { ROOMY } from "./support/roomy.js";

type Row = Record<string, unknown>;

async function device(app: AdminApp, vault = "notes"): Promise<RawDevice> {
  const made = new RawDevice(app.url, await app.pair(vault));
  await made.join();
  return made;
}

/** Creates a file and deletes it again, as a device does. */
async function deleted(of: RawDevice, at: string, text: string): Promise<void> {
  const { result } = await of.create(at, text);
  assert.ok(result?.file && result.revision);
  const pushed = await of.push([deleteOperation(result.file, result.revision)]);
  assert.equal(pushed.results[0]?.outcome, "committed");
}

async function list(browser: AdminBrowser, more = ""): Promise<Row[]> {
  const answer = await browser.get(`deleted?vault=notes${more}`);
  assert.equal(answer.status, 200, more);
  return answer.body.files as Row[];
}

const restore = (
  browser: AdminBrowser,
  files: readonly Row[],
  vault = "notes",
): Promise<RawAnswer> =>
  browser.post("restore-deleted", {
    vault,
    files: files.map((row) => ({ file: row.id, base: row.base })),
  });

test("the deleted files of a vault: what, when, by whom, how large, found and sorted", async (t) => {
  const app = await startAdmin(t);
  const { browser } = app;
  const a = await device(app);
  assert.deepEqual((await browser.get("deleted?vault=notes")).body, {
    vault: "notes",
    total: 0,
    serving: true,
    files: [],
    next: null,
  });
  const before = Date.now();
  await deleted(a, "Garden/Beds.md", "four beds");
  await deleted(a, "garden/apples.md", "a");
  await deleted(a, "Zebra.md", "the longest text of them all");
  await a.create("kept.md", "kept");
  const other = await device(app, "other");
  await deleted(other, "elsewhere.md", "x");

  const rows = await list(browser);
  assert.deepEqual(
    rows.map((row) => row.path),
    ["Zebra.md", "garden/apples.md", "Garden/Beds.md"],
    "newest first",
  );
  const [zebra] = rows;
  assert.equal(zebra?.size, 28);
  assert.equal(zebra?.restorable, true);
  assert.equal(zebra?.deviceName, "test device");
  assert.equal(zebra?.origin, "device");
  assert.equal(zebra?.device, a.paired.device);
  assert.ok(Number(zebra?.deletedAt) >= before && Number(zebra?.deletedAt) <= Date.now());
  assert.equal(typeof zebra?.base, "string");
  assert.equal((await browser.get("deleted?vault=notes")).body.total, 3);

  const paths = async (more: string): Promise<unknown[]> =>
    (await list(browser, more)).map((row) => row.path);
  assert.deepEqual(await paths("&sort=oldest"), ["Garden/Beds.md", "garden/apples.md", "Zebra.md"]);
  assert.deepEqual(await paths("&sort=name"), ["garden/apples.md", "Garden/Beds.md", "Zebra.md"]);
  assert.deepEqual(await paths("&sort=largest"), [
    "Zebra.md",
    "Garden/Beds.md",
    "garden/apples.md",
  ]);
  assert.deepEqual(await paths("&find=GARDEN&sort=name"), ["garden/apples.md", "Garden/Beds.md"]);
  assert.deepEqual(await paths("&find=nothing"), []);
  assert.equal((await browser.get("deleted?vault=notes&find=garden")).body.total, 2);
  assert.deepEqual(
    ((await browser.get("deleted?vault=other")).body.files as Row[]).map((row) => row.path),
    ["elsewhere.md"],
  );

  for (const bad of [
    "vault=nope",
    "vault=notes&sort=best",
    "vault=notes&after=x",
    "vault=notes&after=-1",
  ]) {
    assert.equal((await browser.get(`deleted?${bad}`)).status, 400, bad);
  }
  assert.equal((await browser.get(`deleted?vault=notes&find=${"x".repeat(201)}`)).status, 400);
  assert.equal((await new AdminBrowser(app.url).get("deleted?vault=notes")).status, 401);
});

test("one deleted file and many are put back where they were, as a new version", async (t) => {
  const app = await startAdmin(t);
  const { browser, directory } = app;
  const a = await device(app);
  for (const name of ["one.md", "two.md", "deep/three.md"])
    await deleted(a, name, `text of ${name}`);
  assert.equal(plainFiles(directory).size, 0);

  const [three, two, one] = await list(browser);
  const first = await restore(browser, [one as Row]);
  assert.deepEqual(first.body.results, [{ file: one?.id, kind: "restored", path: "one.md" }]);
  assert.equal(plainFiles(directory).get("one.md"), "text of one.md");

  const many = await restore(browser, [two as Row, three as Row]);
  assert.deepEqual(
    (many.body.results as Row[]).map((row) => [row.kind, row.path]),
    [
      ["restored", "two.md"],
      ["restored", "deep/three.md"],
    ],
  );
  assert.deepEqual([...plainFiles(directory)].sort(), [
    ["deep/three.md", "text of deep/three.md"],
    ["one.md", "text of one.md"],
    ["two.md", "text of two.md"],
  ]);
  assert.deepEqual(await list(browser), []);

  // The delete stays in the history, with the restore on top of it.
  const files = (await browser.get("files?find=one.md")).body.files as Row[];
  const history = await browser.get(`history?file=${files[0]?.id}`);
  assert.deepEqual(
    (history.body.versions as Row[]).map((row) => [row.origin, row.deleted]),
    [
      ["restore", false],
      ["device", true],
      ["device", false],
    ],
  );
  // A device gets the file back with its next pull.
  const pulled = await a.pull();
  const text = JSON.stringify(pulled, (_key, value) =>
    typeof value === "bigint" ? `${value}` : value,
  );
  assert.ok(text.includes("one.md"));
  assert.equal(app.crashes.count, 0);
});

test("a restore never writes over a file: where the place is taken, it comes back beside it", async (t) => {
  const app = await startAdmin(t);
  const { browser, directory } = app;
  const a = await device(app);
  await deleted(a, "plan.md", "the old plan");
  await a.create("plan.md", "the new plan");

  const [row] = await list(browser);
  const answer = await restore(browser, [row as Row]);
  const [result] = answer.body.results as Row[];
  assert.equal(result?.kind, "restored-elsewhere");
  assert.equal(result?.path, "plan.md");
  const as = String(result?.restoredAs);
  assert.notEqual(as, "plan.md");
  const now = plainFiles(directory);
  assert.equal(now.get("plan.md"), "the new plan", "what took the place stays as it is");
  assert.equal(now.get(as), "the old plan");
  assert.equal(now.size, 2);
});

test("what cannot be put back is said for each file, and the others are still done", async (t) => {
  const app = await startAdmin(t);
  const { browser, directory } = app;
  const a = await device(app);
  await deleted(a, "a.md", "a");
  await deleted(a, "b.md", "b");
  const [b, aRow] = await list(browser);
  assert.equal((await restore(browser, [aRow as Row])).status, 200);

  const again = await restore(browser, [aRow as Row, b as Row, { id: "nothing", base: b?.base }]);
  assert.deepEqual(
    (again.body.results as Row[]).map((row) => [row.kind, row.reason ?? null]),
    [
      ["not-restored", "not-deleted"],
      ["restored", null],
      ["not-restored", "unknown-target"],
    ],
  );
  assert.deepEqual([...plainFiles(directory).keys()].sort(), ["a.md", "b.md"]);

  // A file deleted again since the page looked has another delete than the one it showed.
  const files = (await browser.get("files?find=a.md")).body.files as Row[];
  const [newest] = (await browser.get(`history?file=${files[0]?.id}`)).body.versions as Row[];
  await browser.post("web-delete", { vault: "notes", path: "a.md", base: newest?.revision });
  const stale = await restore(browser, [aRow as Row]);
  assert.deepEqual((stale.body.results as Row[])[0]?.reason, "not-committed");
  assert.ok(!plainFiles(directory).has("a.md"));

  for (const body of [
    {},
    { vault: "notes" },
    { vault: "notes", files: [] },
    { vault: "notes", files: [{ file: aRow?.id }] },
    { vault: "notes", files: [{ file: aRow?.id, base: "a.md" }] },
    {
      vault: "notes",
      files: Array.from({ length: MOST_RESTORED + 1 }, () => ({ file: "x", base: b?.base })),
    },
    { vault: "nope", files: [{ file: aRow?.id, base: aRow?.base }] },
  ]) {
    assert.equal((await browser.post("restore-deleted", body)).status, 400, JSON.stringify(body));
  }
  // A file of another vault is not found in this one.
  const wrong = await restore(browser, await list(browser), "other");
  assert.deepEqual((wrong.body.results as Row[])[0]?.reason, "unknown-target");
  assert.equal((await new AdminBrowser(app.url).post("restore-deleted", {})).status, 401);
  assert.equal(app.crashes.count, 0);
});

test("the space a vault takes: files now, history and deleted files add up to all it keeps", async (t) => {
  const app = await startAdmin(t);
  const { browser } = app;
  const a = await device(app);
  const of = async (): Promise<Row> => {
    // As the page does every second: after a change no count is told again as it was.
    await browser.get("changes");
    const told = (await browser.get("storage")).body.vaults as Row[];
    return told.find((row) => row.vault === "notes") as Row;
  };
  const adds = (row: Row): void =>
    assert.equal(
      Number(row.keptForFiles) + Number(row.keptForHistory) + Number(row.keptForDeleted),
      row.keptBytes,
    );
  assert.deepEqual(await of(), {
    vault: "notes",
    files: 0,
    fileBytes: 0,
    deletedFiles: 0,
    keptBytes: 0,
    keptForFiles: 0,
    keptForDeleted: 0,
    keptForHistory: 0,
  });

  const made = await a.create("note.md", "12345");
  await a.create("same.md", "12345");
  let now = await of();
  // Two files with one content: 10 bytes as plain files, kept once.
  assert.deepEqual([now.files, now.fileBytes, now.keptBytes, now.keptForFiles], [2, 10, 5, 5]);

  const bytes = new TextEncoder().encode("1234567890");
  const hash = await a.upload(bytes);
  assert.ok(made.result?.file && made.result.revision);
  const edited = await a.push([editOperation(made.result.file, made.result.revision, hash, 10)]);
  assert.equal(edited.results[0]?.outcome, "committed");

  now = await of();
  assert.deepEqual(
    [now.files, now.fileBytes, now.keptBytes, now.keptForFiles, now.keptForHistory],
    [2, 15, 15, 15, 0],
    "the first content is still that of the other file",
  );

  await deleted(a, "gone.md", "abc");
  const [gone] = await list(browser);
  now = await of();
  assert.deepEqual([now.deletedFiles, now.keptForDeleted, now.keptBytes], [1, 3, 18]);
  adds(now);

  await restore(browser, [gone as Row]);
  now = await of();
  assert.deepEqual(
    [now.files, now.deletedFiles, now.keptForDeleted, now.keptForFiles],
    [3, 0, 0, 18],
  );
  adds(now);
  const all = (await browser.get("storage")).body.vaults as Row[];
  assert.deepEqual(
    all.map((row) => [row.vault, row.files]),
    [
      ["notes", 3],
      ["other", 0],
    ],
  );
  assert.equal((await new AdminBrowser(app.url).get("storage")).status, 401);
});

test("the disk: the page is warned before the guard stops new content, and told when it has", async (t) => {
  const total = 100 * GUARD_BYTES;
  const stopsAt = 5 * GUARD_BYTES;
  // Every storage of these tests asks this one object for the space of its disk.
  const roomy = { ...ROOMY };
  t.after(() => Object.assign(ROOMY, roomy));
  const space = Object.assign(ROOMY, { free: total / 2, total });
  const again = await startAdmin(t);
  const { browser } = again;
  const told = async (): Promise<unknown[]> => {
    // An action: nothing is told again as it was counted before.
    await browser.post("default-set", { set: null });
    const disk = (await browser.get("storage")).body.disk as Row;
    const status = (await browser.get("status")).body;
    const check = (status.checks as Row[]).find((row) => row.id === "disk-space");
    assert.deepEqual(status.disk, disk);
    return [disk.state, check?.result, disk.free, disk.stopsAt, disk.warnsAt];
  };
  assert.deepEqual(await told(), ["ok", "ok", total / 2, stopsAt, stopsAt * WARN_TIMES]);
  space.free = stopsAt * WARN_TIMES - 1;
  assert.deepEqual((await told()).slice(0, 2), ["low", "attention"]);
  space.free = stopsAt;
  assert.deepEqual(
    (await told()).slice(0, 2),
    ["low", "attention"],
    "at the guard's amount it still takes content",
  );
  space.free = stopsAt - 1;
  assert.deepEqual((await told()).slice(0, 2), ["full", "stopped"]);
  // A small disk: 1 GB counts, not 5 %.
  assert.deepEqual(diskFacts({ free: GUARD_BYTES * 3, total: GUARD_BYTES * 4, guarded: false }), {
    free: GUARD_BYTES * 3,
    total: GUARD_BYTES * 4,
    stopsAt: GUARD_BYTES,
    warnsAt: GUARD_BYTES * WARN_TIMES,
    state: "ok",
  });
  // The page's amounts are the store's own: where the page says "full", the store guards.
  for (const free of [stopsAt - 1, stopsAt, GUARD_BYTES - 1]) {
    space.free = free;
    const { guarded } = again.storage.admin?.journal.disk() ?? { guarded: null };
    assert.equal(guarded, free < stopsAt, `${free}`);
  }
  assert.deepEqual(
    ((await browser.get("status")).body.checks as Row[]).map((row) => row.id),
    ["disk-space", "https"],
  );
});

async function conflict(app: AdminApp) {
  const a = await device(app);
  const b = await device(app);
  const made = (await a.create("same.md", "from a")).result;
  await b.create("same.md", "from b");
  assert.ok(made?.file && made.revision);
  const [row] = (await app.browser.get("conflicts")).body.conflicts as Row[];
  assert.ok(row !== undefined);
  return { a, b, row, file: made.file, revision: made.revision };
}

const keep = (browser: AdminBrowser, side: string, row: Row): Promise<RawAnswer> =>
  browser.post(`keep-${side}`, { id: row.id, server: row.serverRevision, copy: row.copyRevision });

test("a conflict names the device its copy came from, and the two versions the page saw", async (t) => {
  const app = await startAdmin(t);
  const { b, row } = await conflict(app);
  // The second device that was connected made the copy.
  assert.match(String(row.deviceName), /^test device/);
  assert.equal(row.device, b.paired.device);
  assert.equal(typeof row.serverRevision, "string");
  assert.equal(typeof row.copyRevision, "string");
  assert.notEqual(row.serverRevision, row.copyRevision);
});

test("keeping the file deletes the conflict copy, which stays in the deleted files", async (t) => {
  const app = await startAdmin(t);
  const { browser, directory } = app;
  const { row } = await conflict(app);
  assert.equal(plainFiles(directory).size, 2);
  const done = await keep(browser, "server", row);
  assert.deepEqual(done.body, { kind: "done", outcome: "committed" });
  assert.deepEqual([...plainFiles(directory)], [["same.md", "from a"]]);
  assert.deepEqual((await browser.get("conflicts")).body.conflicts, []);
  const [gone] = await list(browser);
  assert.equal(gone?.path, row.copyPath);
  assert.deepEqual(
    [gone?.origin, gone?.device],
    ["web", null],
    "the page deleted it, not a device",
  );
  assert.equal(gone?.restorable, true);
  // Once is once: the conflict is no longer there.
  assert.deepEqual((await keep(browser, "server", row)).body, {
    kind: "refused",
    reason: "unknown-target",
  });
});

test("keeping the copy makes its content the file's newest version, then deletes the copy", async (t) => {
  const app = await startAdmin(t);
  const { browser, directory } = app;
  const { row } = await conflict(app);
  const done = await keep(browser, "copy", row);
  assert.deepEqual(done.body, { kind: "done", outcome: "committed" });
  assert.deepEqual([...plainFiles(directory)], [["same.md", "from b"]]);
  assert.deepEqual((await browser.get("conflicts")).body.conflicts, []);
  // What was not kept is in the file's history.
  const files = ((await browser.get("files?find=same.md")).body.files as Row[]).filter(
    (file) => file.path === "same.md",
  );
  const versions = (await browser.get(`history?file=${files[0]?.id}`)).body.versions as Row[];
  assert.deepEqual(
    versions.map((version) => version.origin),
    ["web", "device"],
  );
  const old = await browser.get(`version?revision=${versions[1]?.revision}`);
  assert.equal(old.body.text, "from a");
  assert.equal(app.crashes.count, 0);
});

test("a conflict whose file changed since the page looked is left as it is", async (t) => {
  const app = await startAdmin(t);
  const { browser, directory } = app;
  const { a, row, file, revision } = await conflict(app);
  // The device edits the file after the page has read the list.
  const bytes = new TextEncoder().encode("from a, edited");
  const hash = await a.upload(bytes);
  const edited = await a.push([editOperation(file, revision, hash, bytes.length)]);
  assert.equal(edited.results[0]?.outcome, "committed");

  for (const side of ["copy", "server"]) {
    assert.deepEqual((await keep(browser, side, row)).body, {
      kind: "refused",
      reason: "not-committed",
    });
  }
  const now = plainFiles(directory);
  assert.equal(now.get("same.md"), "from a, edited");
  assert.equal(now.get(String(row.copyPath)), "from b");

  for (const body of [{}, { id: row.id }, { id: row.id, server: "x", copy: "y" }]) {
    assert.equal((await browser.post("keep-copy", body)).status, 400);
  }
  assert.equal((await browser.post("keep-both", { id: row.id })).status, 501);
  assert.equal((await new AdminBrowser(app.url).post("keep-server", {})).status, 401);
});

test("backup and export: refused with a reason without the functions, done by them when there", async (t) => {
  // A server started without them, such as one that keeps nothing on a disk.
  const plain = await startAdmin(t, { adminData: null });
  assert.deepEqual((await plain.browser.get("status")).body.offers, [
    "storage",
    "deleted-files",
    "keep-server",
    "keep-copy",
    "create-vault",
    "rename-vault",
    "server-address",
  ]);
  for (const [route, body] of [
    ["backup", {}],
    ["export", { vault: "notes" }],
  ] as const) {
    const answer = await plain.browser.post(route, body);
    assert.deepEqual(
      [answer.status, answer.body.reason, answer.body.needs],
      [501, "not-implemented", NEEDS_DATA[`POST ${route}`]],
    );
    assert.equal((await new AdminBrowser(plain.url).post(route, body)).status, 401);
  }

  const asked: string[] = [];
  let fails = false;
  const app = await startAdmin(t, {
    adminData: {
      backupNow: async () => {
        asked.push("backup");
        if (fails) throw new Error("the place is taken");
        return { place: "backups/one.tar", files: 3, bytes: 30 };
      },
      exportVault: async (vault) => {
        asked.push(`export ${vault}`);
        return { place: `exports/${vault}`, files: 2, bytes: 20 };
      },
    },
  });
  const offers = (await app.browser.get("status")).body.offers as string[];
  assert.ok(offers.includes("backup-now") && offers.includes("export-vault"));
  assert.deepEqual((await app.browser.post("backup")).body, {
    kind: "done",
    place: "backups/one.tar",
    files: 3,
    bytes: 30,
  });
  assert.deepEqual((await app.browser.post("export", { vault: "other" })).body, {
    kind: "done",
    place: "exports/other",
    files: 2,
    bytes: 20,
  });
  assert.equal((await app.browser.post("export", { vault: "nope" })).status, 400);
  fails = true;
  assert.deepEqual((await app.browser.post("backup")).body, {
    kind: "refused",
    reason: "not-done",
  });
  assert.deepEqual(asked, ["backup", "export other", "backup"]);
  assert.ok(!app.lines.join("").includes("the place is taken"), "a cause may quote a path");
});

test("backup and export from the page are this server's own, each at its place in the data folder", async (t) => {
  const app = await startAdmin(t);
  const a = new RawDevice(app.url, await app.pair("notes"));
  await a.join();
  await a.create("kept.md", "kept\n");
  const offers = (await app.browser.get("status")).body.offers as string[];
  assert.ok(offers.includes("backup-now") && offers.includes("export-vault"));

  const backup = await app.browser.post("backup");
  assert.equal(backup.body.kind, "done");
  const made = String(backup.body.place);
  assert.equal(path.dirname(made), path.join(app.directory, "backups"));
  assert.match(path.basename(made), /^itsyncs-backup-.+\.tar$/);
  assert.ok(existsSync(made));
  assert.ok(Number(backup.body.files) > 0 && Number(backup.body.bytes) > 0);

  const exported = await app.browser.post("export", { vault: "notes" });
  assert.equal(exported.body.kind, "done");
  const notes = String(exported.body.place);
  assert.ok(notes.startsWith(path.join(app.directory, "exports", "notes-")), notes);
  assert.equal(readFileSync(path.join(notes, "kept.md"), "utf8"), "kept\n");
  assert.ok(Number(exported.body.files) >= 1);
});
