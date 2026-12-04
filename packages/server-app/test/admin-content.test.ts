/** What versions hold, as text alone, and a delete of the admin page through the write lane. */
import assert from "node:assert/strict";
import { readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { RevisionId, VaultPath } from "@obsidockd/protocol";
import { CONTENTS_PER_MINUTE } from "#src/admin/api.js";
import { MAX_TEXT_BYTES, textOf } from "#src/admin/views.js";
import { DELETES_PER_DAY } from "#src/standins.js";
import { type AdminApp, AdminBrowser, CHEAP, type RawAnswer, startAdmin } from "./support/admin.js";
import { startApp } from "./support/app.js";
import { openOn, plainFiles } from "./support/disk.js";
import { createOperation, deleteOperation, RawDevice } from "./support/raw-device.js";

type Row = Record<string, unknown>;

async function device(app: AdminApp, vault = "notes"): Promise<RawDevice> {
  const made = new RawDevice(app.url, await app.pair(vault));
  await made.join();
  return made;
}

async function createBytes(of: RawDevice, at: string, bytes: Uint8Array): Promise<void> {
  const hash = await of.upload(bytes);
  const pushed = await of.push([createOperation(at, hash, bytes.length)]);
  assert.equal(pushed.results[0]?.outcome, "committed");
}

async function versionsOf(browser: AdminBrowser, find: string): Promise<Row[]> {
  const files = (await browser.get(`files?find=${encodeURIComponent(find)}`)).body.files as Row[];
  const history = await browser.get(`history?file=${files[0]?.id}`);
  return history.body.versions as Row[];
}

async function read(browser: AdminBrowser, find: string): Promise<RawAnswer> {
  const [newest] = await versionsOf(browser, find);
  return browser.get(`version?revision=${newest?.revision}`);
}

test("a version's text is told as JSON that no browser makes a page of", async (t) => {
  const app = await startAdmin(t);
  const a = await device(app);
  const html = "<script>alert(1)</script>\r\n# Ümlaut 😀\n";
  await a.create("page.html", html);
  const answer = await read(app.browser, "page.html");
  assert.equal(answer.status, 200);
  assert.deepEqual(
    [answer.body.kind, answer.body.text, answer.body.path, answer.body.vault],
    ["text", html, "page.html", "notes"],
  );
  assert.equal(answer.headers["content-type"], "application/json; charset=utf-8");
  assert.equal(answer.headers["x-content-type-options"], "nosniff");
  assert.equal(answer.headers["cache-control"], "no-store");
  const policy = String(answer.headers["content-security-policy"]).split("; ");
  assert.ok(policy.includes("sandbox") && policy.includes("default-src 'none'"));
  assert.equal(answer.headers["content-disposition"], undefined);

  await a.create("empty.md", "");
  assert.deepEqual((await read(app.browser, "empty.md")).body.text, "");
});

test("bytes that are no text, and too much of it, are told by size and kind alone", async (t) => {
  const app = await startAdmin(t);
  const a = await device(app);
  await createBytes(a, "picture.png", Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 1]));
  await createBytes(a, "latin1.txt", Uint8Array.from([0x63, 0x61, 0x66, 0xe9]));
  await createBytes(a, "control.txt", new TextEncoder().encode("a\u0001b"));
  await createBytes(a, "most.txt", new Uint8Array(MAX_TEXT_BYTES).fill(0x61));
  await createBytes(a, "more.txt", new Uint8Array(MAX_TEXT_BYTES + 1).fill(0x61));
  const told = async (find: string): Promise<unknown[]> => {
    const { body } = await read(app.browser, find);
    return [body.kind, body.size, body.text === null ? null : String(body.text).length];
  };
  assert.deepEqual(await told("picture.png"), ["binary", 7, null]);
  assert.deepEqual(await told("latin1.txt"), ["binary", 4, null]);
  assert.deepEqual(await told("control.txt"), ["binary", 3, null]);
  assert.deepEqual(await told("most.txt"), ["text", MAX_TEXT_BYTES, MAX_TEXT_BYTES]);
  assert.deepEqual(await told("more.txt"), ["too-large", MAX_TEXT_BYTES + 1, null]);
  assert.equal(
    textOf(new TextEncoder().encode("tab\tform\u000cesc\u001b[0m")),
    "tab\tform\u000cesc\u001b[0m",
  );
  assert.equal(textOf(Uint8Array.from([0xff, 0xfe, 0x61, 0])), null);
});

test("content that is damaged or gone on the disk is said to be, and the server runs on", async (t) => {
  const app = await startAdmin(t);
  const a = await device(app);
  await a.create("a.md", "the only text");
  await app.stop();
  const blobs = path.join(app.directory, "blobs");
  const walk = (folder: string): string[] =>
    readdirSync(folder, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? walk(path.join(folder, entry.name)) : [path.join(folder, entry.name)],
    );
  const [blob = ""] = walk(blobs);
  writeFileSync(blob, "another text.");
  const again = await startApp(t, { storage: openOn(app.directory), scryptCost: CHEAP });
  const browser = await new AdminBrowser(again.url).mustSignIn();
  const damaged = await read(browser, "a.md");
  assert.deepEqual([damaged.body.kind, damaged.body.text], ["not-kept", null]);
  rmSync(blob);
  assert.equal((await read(browser, "a.md")).body.kind, "not-kept");
  assert.equal(again.crashes.count, 0);
});

test("only a version of this server, only for whoever is signed in, and not without end", async (t) => {
  const app = await startAdmin(t);
  const a = await device(app);
  await a.create("a.md", "secret text");
  const [version] = await versionsOf(app.browser, "a.md");
  const route = `version?revision=${version?.revision}`;
  assert.equal((await new AdminBrowser(app.url).get(route)).status, 401);
  for (const bad of ["version", "version?revision=", `version?revision=${"x".repeat(101)}`]) {
    assert.equal((await app.browser.get(bad)).status, 400, bad);
  }
  for (const none of ["version?revision=../../a.md", "conflict?id=none"]) {
    assert.equal((await app.browser.get(none)).status, 404, none);
  }
  let last = 0;
  for (let i = 0; i < CONTENTS_PER_MINUTE + 5; i++) last = (await app.browser.get(route)).status;
  assert.equal(last, 429);
  assert.ok(!app.lines.join("").includes("secret text"));
});

test("the two files of a conflict, as they are now", async (t) => {
  const app = await startAdmin(t);
  const a = await device(app);
  const b = await device(app);
  await a.create("same.md", "from a");
  await b.create("same.md", "from b");
  const [conflict] = (await app.browser.get("conflicts")).body.conflicts as Row[];
  const answer = await app.browser.get(`conflict?id=${conflict?.id}`);
  const { server, copy } = answer.body as { server: Row; copy: Row };
  assert.deepEqual([server.kind, server.text], ["text", "from a"]);
  assert.deepEqual([copy.kind, copy.text], ["text", "from b"]);
  assert.match(String(answer.headers["content-security-policy"]), /^sandbox;/);
  // Both stay until the owner keeps one. No action ends a conflict while both stay.
  assert.equal((await app.browser.post("keep-both", { target: conflict?.id })).status, 501);
  // Without the first file there is nothing to compare.
  await remove(app.browser, "same.md", (await versionsOf(app.browser, "same.md"))[0]?.revision);
  assert.equal((await app.browser.get(`conflict?id=${conflict?.id}`)).status, 404);
});

async function remove(
  browser: AdminBrowser,
  at: string,
  base: unknown,
  vault = "notes",
): Promise<RawAnswer> {
  return browser.post("web-delete", { vault, path: at, base });
}

test("a delete of the page names what it saw, is one change in the journal, and can be put back", async (t) => {
  const app = await startAdmin(t);
  const { browser, directory } = app;
  const a = await device(app);
  await a.create("a.md", "text");
  const [seen] = await versionsOf(browser, "a.md");
  for (const [at, base, vault] of [
    ["a.md", undefined, "notes"],
    ["a.md", null, "notes"],
    ["a.md", "nonsense", "notes"],
    ["", seen?.revision, "notes"],
    ["a.md", seen?.revision, "nope"],
  ] as const) {
    assert.equal((await remove(browser, at, base, vault)).status, 400, `${at} ${base} ${vault}`);
  }
  assert.equal((await remove(browser, "other.md", seen?.revision)).status, 404);
  assert.equal((await remove(browser, "../a.md", seen?.revision)).status, 404);
  assert.equal((await remove(browser, "a.md", seen?.revision, "other")).status, 404);
  assert.ok(plainFiles(directory).has("a.md"));
  const done = await remove(browser, "a.md", seen?.revision);
  assert.deepEqual([done.body.kind, done.body.outcome], ["done", "committed"]);
  assert.ok(!plainFiles(directory).has("a.md"));
  const versions = await versionsOf(browser, "a.md");
  assert.deepEqual(
    versions.map((row) => [row.kind, row.origin, row.deleted]),
    [
      ["delete", "web", true],
      ["create", "device", false],
    ],
  );
  const again = await remove(browser, "a.md", seen?.revision);
  assert.notEqual(again.body.outcome, "committed", "once is once");
  const back = await browser.post("owner-action", {
    action: "restore-file",
    vault: "notes",
    target: versions[1]?.revision,
    base: versions[0]?.revision,
  });
  assert.equal(back.body.kind, "done");
  assert.equal(plainFiles(directory).get("a.md"), "text");
});

test("a delete on what is no longer the newest version deletes nothing", async (t) => {
  const app = await startAdmin(t);
  const a = await device(app);
  await a.create("a.md", "one");
  const [seen] = await versionsOf(app.browser, "a.md");
  const [file] = (await app.browser.get("files?find=a.md")).body.files as Row[];
  await remove(app.browser, "a.md", seen?.revision);
  await app.browser.post("owner-action", {
    action: "restore-file",
    vault: "notes",
    target: seen?.revision,
    base: (await versionsOf(app.browser, "a.md"))[0]?.revision,
  });
  const stale = await remove(app.browser, "a.md", seen?.revision);
  assert.notEqual(stale.body.outcome, "committed");
  assert.equal(plainFiles(app.directory).get("a.md"), "one");
  assert.ok(file !== undefined);
});

test("the delete guard holds the page's deletes as it holds a device's", async (t) => {
  const app = await startAdmin(t);
  const { browser, directory } = app;
  const a = await device(app);
  for (let i = 0; i < DELETES_PER_DAY; i++) {
    const { result } = await a.create(`d${i}.md`, `${i}`);
    assert.ok(result?.file && result.revision);
    await a.push([deleteOperation(result.file, result.revision)]);
  }
  await a.create("kept.md", "kept");
  const [seen] = await versionsOf(browser, "kept.md");
  const held = await remove(browser, "kept.md", seen?.revision);
  assert.deepEqual([held.body.kind, held.body.outcome], ["done", "delete-held"]);
  assert.ok(plainFiles(directory).has("kept.md"));
  const [hold] = (await browser.get("attention")).body.holds as Row[];
  assert.equal(hold?.path, "kept.md");
  const accepted = await browser.post("owner-action", {
    action: "accept-hold",
    target: hold?.holdId,
  });
  assert.equal(accepted.body.kind, "done");
  assert.ok(!plainFiles(directory).has("kept.md"));
});

test("deletes of the page and a device's changes take turns, and a stop drops what has not begun", async (t) => {
  const app = await startAdmin(t);
  const a = await device(app);
  const bases: unknown[] = [];
  for (let i = 0; i < 10; i++) {
    await a.create(`f${i}.md`, `${i}`);
    bases.push((await versionsOf(app.browser, `f${i}.md`))[0]?.revision);
  }
  const answers = await Promise.all([
    ...bases.slice(0, 5).map((base, i) => remove(app.browser, `f${i}.md`, base)),
    a.create("between.md", "x").then(() => null),
  ]);
  assert.ok(answers.slice(0, 5).every((answer) => answer?.body.outcome === "committed"));
  // They wait in the driver, where a stop can still drop them, and one at a time in the machine.
  const { driver } = app.app;
  const waited = bases.slice(0, 5).map((base, i) =>
    driver.webChange({
      origin: "web",
      action: "delete",
      vault: "notes",
      path: `f${i}.md` as VaultPath,
      base: base as RevisionId,
    }),
  );
  assert.ok(driver.waiting() >= 3, `${driver.waiting()}`);
  assert.ok((await Promise.all(waited)).every((result) => result?.kind === "done"));
  const late = bases.slice(5).map((base, i) =>
    remove(app.browser, `f${i + 5}.md`, base).then(
      (x) => x.status,
      () => 0,
    ),
  );
  await app.stop();
  assert.ok((await Promise.all(late)).every((status) => [0, 200, 503].includes(status)));
  assert.equal(app.crashes.count, 0);
  // Each file is there or deleted, by the journal and on the disk alike.
  const again = await startApp(t, { storage: openOn(app.directory), scryptCost: CHEAP });
  const browser = await new AdminBrowser(again.url).mustSignIn();
  const listed = ((await browser.get("files?find=")).body.files as Row[])
    .filter((row) => row.deleted === false)
    .map((row) => row.path);
  assert.deepEqual(listed, [...plainFiles(app.directory).keys()].sort());
});

test("a missing file: the page is told its newest version, and a restore of it puts the file back", async (t) => {
  const app = await startAdmin(t);
  const a = await device(app);
  await a.create("a.md", "text");
  await app.stop();
  rmSync(path.join(app.directory, "vaults", "notes", "a.md"));
  const again = await startApp(t, { storage: openOn(app.directory), scryptCost: CHEAP });
  const browser = await new AdminBrowser(again.url).mustSignIn();
  const [finding] = (await browser.get("attention")).body.findings as Row[];
  assert.equal(finding?.category, "missing");
  const asked = { target: finding?.findingId, base: finding?.latest };
  for (const body of [
    {},
    { target: asked.target },
    { ...asked, base: "a.md" },
    { base: asked.base },
  ]) {
    assert.equal((await browser.post("restore-missing", body)).status, 400);
  }
  const no = async (body: Record<string, unknown>): Promise<unknown> =>
    (await browser.post("restore-missing", body)).body;
  const other = `${finding?.latest}`.replace(/^./, (c) => (c === "A" ? "B" : "A"));
  assert.deepEqual(await no({ ...asked, target: "nothing" }), {
    kind: "refused",
    reason: "unknown-target",
  });
  assert.deepEqual(await no({ ...asked, base: other }), {
    kind: "refused",
    reason: "not-committed",
  });
  assert.ok(!plainFiles(app.directory).has("a.md"));
  // The journal misses nothing, so no revision is made; the file itself is written again (FR-141).
  const restored = await browser.post("restore-missing", asked);
  assert.deepEqual([restored.body.kind, restored.body.outcome], ["done", "already-present"]);
  assert.ok(plainFiles(app.directory).has("a.md"));
  assert.deepEqual((await browser.get("attention")).body.findings, []);
  assert.deepEqual(await no(asked), { kind: "refused", reason: "finding-not-open" });
  const deleted = await remove(browser, String(finding?.path), finding?.latest);
  assert.equal(deleted.body.outcome, "committed");
});
