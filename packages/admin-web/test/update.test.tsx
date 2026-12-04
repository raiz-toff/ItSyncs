/**
 * A newer version of ItSyncs, as the page reads it from the server and draws it (spec 011): only a
 * version that is three numbers is ever shown, the links are the page's own, and the commands fit
 * how the server was started.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { FakeAdminClient } from "#demo/fake.js";
import { scene } from "#demo/scenes.js";
import { App } from "#src/app.js";
import { AppProvider } from "#src/app-state.js";
import { commandHelp, UpdateSettings } from "#src/components/update.js";
import type { UpdateFacts } from "#src/data/facts.js";
import { HttpAdminClient } from "#src/data/http.js";
import { olderThan } from "#src/lib/versions.js";
import { Health } from "#src/screens/health.js";
import { UPDATE_LINKS, UPDATES } from "#src/words.js";

const BASE = "https://home.example.net/";
type Answers = Readonly<Record<string, readonly [status: number, body: unknown]>>;

function client(answers: Answers): {
  readonly c: HttpAdminClient;
  readonly asked: { url: string; body: unknown }[];
} {
  const asked: { url: string; body: unknown }[] = [];
  const c = new HttpAdminClient(BASE, async (url, init) => {
    const route = url.slice(BASE.length);
    if (init?.method === "POST") asked.push({ url: route, body: JSON.parse(String(init.body)) });
    const found = answers[route];
    if (found === undefined) return new Response('{"error":"no-such-route"}', { status: 404 });
    return new Response(JSON.stringify(found[1]), { status: found[0] });
  });
  return { c, asked };
}

const UPDATE = {
  current: "0.1.0",
  check: "on",
  checkedAt: "2026-12-03T10:00:00.000Z",
  result: "newer",
  latest: "0.2.0",
  releasePage: "https://github.com/raiz-toff/ItSyncs/releases/tag/0.2.0",
  dismissed: false,
  runsIn: "docker",
  setupCode: "docker exec itsyncs setup-code",
  resetCode: "docker exec itsyncs reset-code",
  start: null,
  withData: false,
};

const signedIn = (update: unknown): Answers => ({
  healthz: [200, { status: "ok" }],
  "api/admin/status": [200, { phase: "serving", vaults: ["notes"], contents: [] }],
  "api/admin/devices": [200, { devices: [], next: null }],
  "api/admin/attention": [200, { holds: [], findings: [], alerts: [] }],
  "api/admin/settings": [200, { version: "0.1.0", ...(update === undefined ? {} : { update }) }],
  "api/admin/update-check": [200, { kind: "done" }],
  "api/admin/update-switch": [200, { kind: "done" }],
  "api/admin/update-dismiss": [200, { kind: "done" }],
});

async function read(update: unknown): Promise<UpdateFacts | null | undefined> {
  const { c } = client(signedIn(update));
  await c.refresh();
  return c.getSnapshot().facts?.settings.update;
}

test("what the server tells about a newer version becomes facts", async () => {
  assert.deepEqual(await read(UPDATE), {
    current: "0.1.0",
    check: "on",
    checkedAt: Date.parse("2026-12-03T10:00:00.000Z"),
    result: "newer",
    latest: "0.2.0",
    dismissed: false,
    runsIn: "docker",
    start: null,
    withData: false,
  });
  assert.equal(await read(undefined), null, "an older server tells nothing, and nothing is shown");
});

test("only three numbers are ever a version, whatever the server passes on", async () => {
  for (const latest of [
    "<img src=x onerror=alert(1)>",
    "0.2.0<script>",
    "v0.2.0",
    "0.2.0-rc.1",
    "0.2",
    "javascript:alert(1)",
    " 0.2.0",
    "0.2.0\n",
    7,
    null,
    {},
  ]) {
    const facts = await read({ ...UPDATE, latest, dismissed: true });
    assert.equal(facts?.latest, null, JSON.stringify(latest));
    assert.equal(facts?.dismissed, false);
  }
  assert.equal(await read({ ...UPDATE, current: "<b>1</b>" }), null);
  assert.equal(await read({ ...UPDATE, check: "sometimes" }), null);
  assert.equal((await read({ ...UPDATE, result: "exploded" }))?.result, null);
  assert.equal((await read({ ...UPDATE, runsIn: "a spaceship" }))?.runsIn, "direct");
  // A command is one plain line, or it is not shown.
  assert.equal((await read({ ...UPDATE, start: "node x\nrm -rf /" }))?.start, null);
  assert.equal((await read({ ...UPDATE, start: "x".repeat(500) }))?.start, null);
  assert.equal(
    (await read({ ...UPDATE, runsIn: "try", start: "node dist/try/server.mjs start" }))?.start,
    "node dist/try/server.mjs start",
  );
});

test("the links are the page's own: the address is fixed, and only the number is put in", async () => {
  assert.equal(
    UPDATE_LINKS.release("0.2.0"),
    "https://github.com/raiz-toff/ItSyncs/releases/tag/0.2.0",
  );
  assert.match(
    UPDATE_LINKS.guide,
    /^https:\/\/github\.com\/raiz-toff\/ItSyncs\/blob\/main\/docs\//,
  );
  // A link the server names is not used at all.
  const facts = await read({ ...UPDATE, releasePage: "https://evil.example/" });
  assert.doesNotMatch(JSON.stringify(facts), /evil/);
});

test("Check now, the switch and hiding the notice are each one call", async () => {
  const { c, asked } = client(signedIn(UPDATE));
  await c.refresh();
  assert.deepEqual(await c.act({ kind: "check-for-update" }), { kind: "done" });
  assert.deepEqual(await c.act({ kind: "set-update-check", on: false }), { kind: "done" });
  assert.deepEqual(await c.act({ kind: "dismiss-update", target: "0.2.0" }), { kind: "done" });
  assert.deepEqual(await c.act({ kind: "show-update", target: "0.2.0" }), { kind: "done" });
  assert.deepEqual(asked, [
    { url: "api/admin/update-check", body: {} },
    { url: "api/admin/update-switch", body: { on: false } },
    { url: "api/admin/update-dismiss", body: { version: "0.2.0", dismissed: true } },
    { url: "api/admin/update-dismiss", body: { version: "0.2.0", dismissed: false } },
  ]);
  const soon = client({
    ...signedIn(UPDATE),
    "api/admin/update-check": [200, { kind: "refused", reason: "too-soon" }],
  });
  assert.deepEqual(await soon.c.act({ kind: "check-for-update" }), {
    kind: "refused",
    reason: "too-soon",
  });
});

test("signed out and at the first start, the page takes the command the server names", async () => {
  const out = client({
    healthz: [200, {}],
    "api/admin/status": [401, { error: "signed-out" }],
    "api/admin/session": [
      200,
      {
        state: "signed-out",
        secure: true,
        runsIn: "try",
        resetCommand: "node dist/try/server.mjs reset-code --port 8081",
        withData: true,
      },
    ],
  });
  await out.c.refresh();
  assert.deepEqual(out.c.getSnapshot().reset, {
    command: "node dist/try/server.mjs reset-code --port 8081",
    runsIn: "try",
    withData: true,
  });
  // An older server names none, and a command that is not one plain line is not taken.
  for (const session of [
    { state: "signed-out", secure: true },
    { state: "signed-out", secure: true, runsIn: "try", resetCommand: "a\nb" },
    { state: "signed-out", secure: true, runsIn: "moon", resetCommand: "itsyncs reset-code" },
  ]) {
    const older = client({
      healthz: [200, {}],
      "api/admin/status": [401, {}],
      "api/admin/session": [200, session],
    });
    await older.c.refresh();
    assert.equal(older.c.getSnapshot().phase, "signed-out");
    assert.equal(older.c.getSnapshot().reset, undefined);
  }
  const first = client({
    healthz: [200, {}],
    "api/admin/status": [401, {}],
    "api/admin/session": [
      200,
      { state: "first-start", command: "itsyncs setup-code", runsIn: "direct", secure: true },
    ],
  });
  await first.c.refresh();
  assert.deepEqual(first.c.getSnapshot().firstStart, {
    command: "itsyncs setup-code",
    secure: true,
    address: null,
    runsIn: "direct",
    withData: false,
  });
});

// What is drawn

const overview = (name: string): string =>
  renderToStaticMarkup(<App client={new FakeAdminClient(scene(name).snapshot)} />).replaceAll(
    "<!-- -->",
    "",
  );

const settings = (name: string): string =>
  renderToStaticMarkup(
    <AppProvider client={new FakeAdminClient(scene(name).snapshot)}>
      <UpdateSettings />
    </AppProvider>,
  ).replaceAll("<!-- -->", "");

test("the Overview tells a newer version once, with two links, and it can be hidden", () => {
  const html = overview("update available");
  assert.match(html, /ItSyncs 0\.2\.0 is available\. You have 0\.1\.0\./);
  assert.match(
    html,
    /<a href="https:\/\/github\.com\/raiz-toff\/ItSyncs\/releases\/tag\/0\.2\.0" target="_blank" rel="noopener noreferrer"[^>]*>What is new<span class="sr-only"> \(opens GitHub in a new tab\)<\/span><\/a>/,
  );
  assert.match(html, /<button type="button"[^>]*>How to update<\/button>/);
  assert.match(html, /aria-label="Hide this notice until the next version"/);
  // It is information: the page's first sentence and "Needs attention" do not change with it.
  assert.match(html, /<h1[^>]*>Nothing needs attention\./);
  assert.doesNotMatch(html, /aria-label="Needs attention"/);
});

test("no notice when there is nothing newer, when it was hidden, and when the check is off", () => {
  for (const name of [
    "fine",
    "update, hidden",
    "update, nobody reached",
    "update, not checked yet",
    "update check off",
    "update check off by setting",
  ]) {
    assert.doesNotMatch(overview(name), /data-update-notice|is available/, name);
  }
  // A check that reached nobody does not take away what an earlier one found.
  assert.match(overview("update, GitHub not reached"), /ItSyncs 0\.2\.0 is available/);
});

test("Settings says where the server stands, when it was checked, and how it went", () => {
  const fine = settings("fine");
  assert.match(fine, /<h2[^>]*>New versions<\/h2>/);
  assert.match(fine, /ItSyncs is up to date\. You have 0\.1\.0\./);
  assert.match(fine, /Last checked: <time[^>]*>5 hours ago/);
  assert.match(fine, />Check now<\/button>/);
  assert.match(fine, /role="switch" aria-checked="true"/);
  assert.doesNotMatch(fine, /Could not reach|What is new/);

  const newer = settings("update, hidden");
  assert.match(
    newer,
    /ItSyncs 0\.2\.0 is available\. You have 0\.1\.0\./,
    "hidden on the Overview only",
  );
  assert.match(newer, /What is new/);
  assert.match(newer, /How to update/);

  const quiet = settings("update, nobody reached");
  assert.match(quiet, /You have ItSyncs 0\.1\.0\./);
  assert.match(
    quiet,
    /Could not reach GitHub\. This is normal for a server without internet access\. Sync is not affected\./,
  );
  assert.doesNotMatch(quiet, /data-tone="attention"|role="alert"/);

  assert.match(settings("update, not checked yet"), /Not checked yet\./);
});

test("Settings with the check off says so, and offers no check", () => {
  const off = settings("update check off");
  assert.match(off, /Update check is off\. You have ItSyncs 0\.1\.0\./);
  assert.match(off, /role="switch" aria-checked="false"/);
  assert.doesNotMatch(off, />Check now<|Last checked|is available/);

  const locked = settings("update check off by setting");
  assert.match(locked, /Update check is off\. You have ItSyncs 0\.1\.0\./);
  assert.match(locked, /so this page can&#x27;t turn it on/);
  assert.match(locked, /Details for support/);
  assert.match(locked, /ITSYNCS_UPDATE_CHECK=no/);
  assert.doesNotMatch(locked, /role="switch"|>Check now</);
});

test("Settings always says what is sent, and that nothing updates by itself", () => {
  for (const name of ["fine", "update available", "update check off"]) {
    const html = settings(name);
    assert.ok(html.includes(UPDATES.about.replaceAll("'", "&#x27;")), name);
  }
});

test("a server that tells nothing about updates gets no part of Settings for them", () => {
  assert.doesNotMatch(settings("little known"), /New versions|GitHub/);
  assert.doesNotMatch(overview("little known"), /data-update-notice/);
});

test("the line under a command fits how the server was started", () => {
  assert.match(commandHelp("docker", false), /another name than itsyncs/);
  assert.match(
    commandHelp("try", false),
    /^Run it in the folder of ItSyncs, in a second window\.$/,
  );
  assert.match(commandHelp("try", true), /add the same --data here\.$/);
  assert.match(commandHelp("direct", false), /node packages\/server-app\/dist\/src\/cli\.js/);
  assert.equal(commandHelp("docker", true), commandHelp("docker", false));
});

test("a plugin is older than the server only when both are versions and its number is smaller", () => {
  assert.equal(olderThan("0.1.0", "0.2.0"), true);
  assert.equal(olderThan("0.9.0", "0.10.0"), true);
  assert.equal(olderThan("1.0.0", "1.0.1"), true);
  assert.equal(olderThan("0.2.0", "0.2.0"), false);
  assert.equal(olderThan("0.3.0", "0.2.0"), false);
  for (const odd of ["Not known", "cli", "", "0.1", "0.1.0-test", null]) {
    assert.equal(olderThan(odd, "0.2.0"), false, String(odd));
    assert.equal(olderThan("0.1.0", odd), false, String(odd));
  }
});

// The backup command

test("the command of a backup is read from the server: one plain line, with how the server runs", async () => {
  const read = async (backup: unknown) => {
    const answers = signedIn(UPDATE);
    const { c } = client({
      ...answers,
      "api/admin/settings": [
        200,
        { version: "0.1.0", ...(backup === undefined ? {} : { backup }) },
      ],
    });
    await c.refresh();
    return c.getSnapshot().facts?.settings.backup;
  };
  const tried = { command: "node dist/try/server.mjs backup --port 8081", runsIn: "try" };
  assert.deepEqual(await read({ ...tried, withData: true }), { ...tried, withData: true });
  assert.deepEqual(await read({ command: "itsyncs backup", runsIn: "direct", withData: false }), {
    command: "itsyncs backup",
    runsIn: "direct",
    withData: false,
  });
  // An older server names none, and what is no plain line or no known way is not shown.
  assert.equal(await read(undefined), null);
  assert.equal(await read({ command: "itsyncs backup\nrm -rf /", runsIn: "direct" }), null);
  assert.equal(await read({ command: "itsyncs backup", runsIn: "a spaceship" }), null);
  assert.equal(await read("itsyncs backup"), null);
});

const health = (name: string): string =>
  renderToStaticMarkup(
    <AppProvider client={new FakeAdminClient(scene(name).snapshot)}>
      <Health />
    </AppProvider>,
  )
    .replaceAll("<!-- -->", "")
    .replaceAll("&#x27;", "'");

test("Health and backup tells the backup command that fits the server, and never to stop the server", () => {
  for (const [name, command, help] of [
    ["fine", "docker exec itsyncs itsyncs backup", /another name than itsyncs/],
    ["update available", "docker exec itsyncs itsyncs backup", /another name than itsyncs/],
    ["update, in a try", "node dist/try/server.mjs backup --port 8081", /add the same --data here/],
    ["update, started directly", "itsyncs backup", /node packages\/server-app\/dist\/src\/cli\.js/],
  ] as const) {
    const html = health(name);
    assert.match(
      html,
      /The admin page can't make a backup on this server\. You make one with a command/,
      name,
    );
    assert.match(html, /The server keeps running while the backup is made/, name);
    assert.doesNotMatch(
      html,
      /Stop the server|while the server is stopped|docker stop|docker cp -a/,
      name,
    );
    // The command stands under "Details for support", as every raw name does.
    const details = /<details[\s\S]*?<\/details>/.exec(html)?.[0] ?? "";
    assert.match(details, /Details for support/, name);
    assert.ok(details.includes(`>${command}</li>`), `${name}: ${command}`);
    assert.match(details, help, name);
    assert.ok(!html.replace(details, "").includes(command), `${name}: only under the details`);
    if (!command.startsWith("docker")) assert.doesNotMatch(html, /docker/i, name);
  }
});
