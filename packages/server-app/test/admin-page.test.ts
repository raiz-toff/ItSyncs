/** The page's files over real HTTP: what is served, with which headers, and what never is. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { ConfigError, loadConfig } from "#src/config.js";
import { AdminBrowser, PASSWORD, raw, startAdmin, startFresh } from "./support/admin.js";
import { startApp } from "./support/app.js";
import { openOn } from "./support/disk.js";

const HTML = `<!doctype html>
<html lang="en" dir="ltr">
<head>
<script src="./theme.js"></script>
<link rel="stylesheet" href="./app.css">
<link rel="manifest" href="./app.webmanifest">
<script type="module" src="./app.js"></script>
</head><body></body></html>
`;

function folder(t: TestContext): string {
  const root = mkdtempSync(path.join(tmpdir(), "itsyncs-web-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const web = path.join(root, "web");
  mkdirSync(path.join(web, "deep"), { recursive: true });
  const files: Record<string, string> = {
    "index.html": HTML,
    "app.js": `"${"x".repeat(5000)}"`,
    "theme.js": "1",
    "app.css": "a{}",
    "app.webmanifest": "{}",
    "icon.png": "png",
    "security-headers.json": "{}",
    ".hidden.js": "no",
    "Upper.js": "no",
    "page.exe": "no",
    "deep/app.js": "no",
    "../secret.txt": "no",
  };
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(web, name), text);
  return web;
}

const hashedIn = (html: string, name: string): string =>
  new RegExp(`"\\./(${name}\\.[0-9a-f]{16}\\.js)"`).exec(html)?.[1] ?? "";

test("the page runs nothing but its own files, and nobody may frame it or learn where a link led", async (t) => {
  const app = await startFresh(t, { env: { ITSYNCS_WEB_DIR: folder(t) } });
  const page = await raw(`${app.url}/`);
  assert.equal(page.status, 200);
  assert.equal(page.headers["content-type"], "text/html; charset=utf-8");
  const policy = String(page.headers["content-security-policy"]);
  for (const part of [
    "default-src 'none'",
    "script-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
  ]) {
    assert.ok(policy.split("; ").includes(part), part);
  }
  assert.doesNotMatch(policy, /unsafe|\*/);
  assert.equal(page.headers["x-frame-options"], "DENY");
  assert.equal(page.headers["referrer-policy"], "no-referrer");
  assert.equal(page.headers["x-content-type-options"], "nosniff");
  assert.equal(page.headers["cross-origin-opener-policy"], "same-origin");
  assert.equal(page.headers["strict-transport-security"], undefined, "not over plain HTTP");
  assert.equal(page.headers["cache-control"], "no-cache");
  for (const route of ["api/admin/session", "api/admin/status", "api/admin/nothing"]) {
    const answer = await raw(`${app.url}/${route}`);
    assert.equal(answer.headers["cache-control"], "no-store", route);
    assert.equal(answer.headers["x-frame-options"], "DENY");
    assert.match(String(answer.headers["content-security-policy"]), /default-src 'none'/);
  }
});

test("a file with its hash in its name is kept for a year, the page is asked for each time", async (t) => {
  const app = await startFresh(t, { env: { ITSYNCS_WEB_DIR: folder(t) } });
  const page = await raw(`${app.url}/`);
  for (const name of ["app", "theme"]) assert.notEqual(hashedIn(page.text, name), "", name);
  const script = await raw(`${app.url}/${hashedIn(page.text, "app")}`, {
    headers: { "accept-encoding": "gzip" },
  });
  assert.equal(script.headers["cache-control"], "public, max-age=31536000, immutable");
  assert.equal(script.headers["content-encoding"], "gzip");
  const plain = await raw(`${app.url}/app.js`);
  assert.equal(plain.headers["cache-control"], "no-cache");
  assert.equal(plain.headers["content-encoding"], undefined);
  const { etag = "" } = page.headers;
  const same = await raw(`${app.url}/`, { headers: { "if-none-match": etag } });
  assert.deepEqual([same.status, same.text], [304, ""]);
  const head = await raw(`${app.url}/`, { method: "HEAD" });
  assert.deepEqual([head.status, head.text], [200, ""]);
  assert.equal(head.headers["content-length"], page.headers["content-length"]);
});

test("nothing but the page's own files is served, whatever the path says", async (t) => {
  const app = await startFresh(t, { env: { ITSYNCS_WEB_DIR: folder(t) } });
  for (const route of [
    "/security-headers.json",
    "/.hidden.js",
    "/Upper.js",
    "/page.exe",
    "/deep/app.js",
    "/../secret.txt",
    "/..%2fsecret.txt",
    "/%2e%2e/secret.txt",
    "/..\\secret.txt",
    "//secret.txt",
    "/app.js/",
    "/app.js%00.png",
    "/__proto__",
    "/constructor",
    "/vaults/notes/a.md",
    "/db/admin.sqlite",
  ]) {
    const answer = await raw(`${app.url}${route}`);
    assert.equal(answer.status, 404, route);
    assert.equal(answer.body.error, "no-such-route", route);
  }
  assert.equal((await raw(`${app.url}/app.js?x=1`)).status, 200);
  assert.equal((await raw(`${app.url}/`, { method: "POST" })).status, 404);
  assert.equal((await raw(`${app.url}/healthz`)).body.status, "ok");
});

test("the colour set for everybody is on the page before anything is drawn", async (t) => {
  const app = await startAdmin(t, { env: { ITSYNCS_WEB_DIR: folder(t) } });
  const before = await raw(`${app.url}/`);
  assert.match(before.text, /<html lang="en" dir="ltr">/);
  assert.equal((await app.browser.post("default-set", { set: "warm-paper" })).status, 200);
  const after = await raw(`${app.url}/index.html`);
  assert.match(after.text, /<html data-default-set="warm-paper" lang="en" dir="ltr">/);
  assert.notEqual(after.headers.etag, before.headers.etag);
  assert.equal((await app.browser.get("settings")).body.defaultSet, "warm-paper");
  await app.browser.post("default-set", { set: null });
  assert.equal((await raw(`${app.url}/`)).text, before.text);
});

test("below a path, whether the proxy leaves it on or takes it off", async (t) => {
  const env = {
    ITSYNCS_WEB_DIR: folder(t),
    ITSYNCS_TRUSTED_PROXIES: "127.0.0.1",
    ITSYNCS_PUBLIC_URL: "https://home.example.com/notes",
  };
  const app = await startFresh(t, { env });
  const headers = {
    host: "home.example.com",
    "x-forwarded-for": "203.0.113.7",
    "x-forwarded-proto": "https",
  };
  for (const route of ["/", "/notes/", "/notes/app.js", "/app.js", "/notes/healthz"]) {
    const answer = await raw(`${app.url}${route}`, { headers });
    assert.equal(answer.status, 200, route);
  }
  const page = await raw(`${app.url}/notes/`, { headers });
  assert.equal(page.headers["strict-transport-security"], "max-age=31536000");
  const bare = await raw(`${app.url}/notes`, { headers });
  assert.deepEqual([bare.status, bare.headers.location], [308, "/notes/"]);
  for (const at of [app.url, `${app.url}/notes`]) {
    const answer = await raw(`${at}/api/admin/session`, { headers });
    assert.equal(answer.body.state, "first-start");
  }
  const browser = new AdminBrowser(`${app.url}/notes`, headers);
  const code = app.app.admin?.setupCode();
  assert.equal((await browser.post("setup", { code, password: PASSWORD })).status, 200);
  assert.equal((await browser.get("status")).status, 200);
  // A device's routes too.
  const pair = await raw(`${app.url}/notes/pair`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ code: "12345678", deviceName: "d", platform: "p", pluginVersion: "1" }),
  });
  assert.equal(pair.body.error, "code-invalid");
  for (const bad of ["https://h/a b", "https://h/a?x", "https://h/a#x", "https://h/a%2eb/x"]) {
    assert.throws(() => loadConfig({ ITSYNCS_PUBLIC_URL: bad }), ConfigError, bad);
  }
});

test("over plain HTTP the page sends the browser to the secure address, or says no", async (t) => {
  const web = folder(t);
  const proxied = { ITSYNCS_WEB_DIR: web, ITSYNCS_TRUSTED_PROXIES: "127.0.0.1" };
  const headers = { "x-forwarded-for": "203.0.113.7", "x-forwarded-proto": "http" };
  const app = await startFresh(t, {
    env: { ...proxied, ITSYNCS_PUBLIC_URL: "https://home.example.com/" },
  });
  const sent = await raw(`${app.url}/`, { headers });
  assert.deepEqual([sent.status, sent.headers.location], [308, "https://home.example.com/"]);
  const none = await startFresh(t, { env: proxied });
  assert.equal((await raw(`${none.url}/`, { headers })).body.error, "https-required");
});

test("with no page, or no admin data, the server runs on and says nothing of either", async (t) => {
  const app = await startFresh(t, { env: { ITSYNCS_WEB_DIR: path.join(folder(t), "none") } });
  assert.equal((await raw(`${app.url}/`)).status, 404);
  assert.equal((await raw(`${app.url}/api/admin/session`)).status, 200);
  assert.ok(app.lines.join("").includes("admin-page-missing"));
  // Damaged, or of a newer version: no page, and above all no new first start.
  await app.stop();
  const file = path.join(app.directory, "db", "admin.sqlite");
  const newer = new DatabaseSync(file);
  newer.exec("PRAGMA user_version = 99");
  newer.close();
  for (const damage of ["newer", "damaged"]) {
    if (damage === "damaged") writeFileSync(file, "this is no database, and long enough to see it");
    const again = await startApp(t, { storage: openOn(app.directory) });
    assert.equal(again.app.admin, null, damage);
    const told = await raw(`${again.url}/api/admin/session`);
    assert.deepEqual([told.status, told.body.error], [503, "admin-data-unusable"]);
    assert.ok(!again.lines.join("").includes("setup-code"));
    assert.equal((await again.pair()).vault, "notes", "sync goes on");
    await again.stop();
  }
  const memory = await startApp(t);
  assert.equal((await raw(`${memory.url}/api/admin/session`)).status, 404);
  assert.equal((await raw(`${memory.url}/`)).status, 404);
});
