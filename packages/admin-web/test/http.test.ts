/** The client of the real server: what it asks for, and that it claims nothing it was not told. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { HttpAdminClient } from "#src/data/http.js";

const BASE = "https://home.example.net/some/path/";
type Answers = Readonly<Record<string, readonly [status: number, body: unknown]>>;

function client(answers: Answers): {
  readonly c: HttpAdminClient;
  readonly asked: { url: string; init: RequestInit | undefined }[];
} {
  const asked: { url: string; init: RequestInit | undefined }[] = [];
  const c = new HttpAdminClient(BASE, async (url, init) => {
    asked.push({ url, init });
    const found = answers[url.slice(BASE.length)];
    if (found === undefined) return new Response('{"error":"no-such-route"}', { status: 404 });
    return new Response(JSON.stringify(found[1]), { status: found[0] });
  });
  return { c, asked };
}

const UP: Answers = { healthz: [200, { status: "ok" }] };
const ALL: Answers = {
  ...UP,
  "api/admin/status": [
    200,
    {
      phase: "serving",
      vaults: ["notes"],
      devicesSuspended: false,
      contents: [{ vault: "notes", files: 12, contentBytes: 3400, pendingPlainChanges: 0 }],
    },
  ],
  "api/admin/devices": [
    200,
    {
      devices: [
        {
          device: "d1",
          vault: "notes",
          name: "Phone",
          platform: "phone",
          pairedAtMs: 1,
          removed: false,
        },
        {
          device: "d2",
          vault: "notes",
          name: "Gone",
          platform: "laptop",
          pairedAtMs: 1,
          removed: true,
        },
      ],
    },
  ],
  "api/admin/attention": [
    200,
    {
      holds: [{ holdId: "h1", vaultId: "notes", deviceId: "d1", state: "pending", path: "a.md" }],
      findings: [
        {
          findingId: "f1",
          vaultId: "notes",
          category: "missing",
          state: "flagged",
          path: "b.md",
          foundAt: 5,
        },
        {
          findingId: "f2",
          vaultId: "notes",
          category: "from-later",
          state: "flagged",
          path: "c.md",
        },
      ],
      alerts: [{ id: 3, at: "2026-11-29T13:00:00.000Z", kind: "quota", vault: "notes" }],
    },
  ],
  "api/admin/owner-action": [200, { kind: "done" }],
  "api/admin/remove-device": [200, { removed: "d1" }],
  "api/admin/pair": [
    200,
    {
      code: "x".repeat(64),
      shortCode: "K7M49QXT",
      link: "obsidian://itsyncs?x",
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    },
  ],
};

test("today's server has a health check and no admin data, and the page says just that", async () => {
  const { c, asked } = client(UP);
  assert.equal(c.getSnapshot().phase, "loading");
  await c.refresh();
  assert.equal(c.getSnapshot().phase, "not-offered");
  assert.equal(c.getSnapshot().facts, null);
  assert.ok(
    asked.every((a) => a.url.startsWith(BASE)),
    "everything stays under the page's path",
  );
});

test("no answer, and a server that stops, are no data", async () => {
  const { c } = client({ healthz: [503, { status: "stopping" }] });
  await c.refresh();
  assert.deepEqual([c.getSnapshot().phase, c.getSnapshot().offline], ["failed", true]);
  const none = new HttpAdminClient(BASE, () => Promise.reject(new Error("no route")));
  await none.refresh();
  assert.equal(none.getSnapshot().phase, "failed");
  assert.deepEqual(await none.act({ kind: "restore-hold", target: "h1" }), { kind: "no-answer" });
  assert.deepEqual(await none.pair("notes"), { kind: "no-answer" });
});

test("the control calls become facts, and what they do not tell is not claimed", async () => {
  const { c } = client(ALL);
  await c.refresh();
  const { facts, phase } = c.getSnapshot();
  assert.equal(phase, "ready");
  assert.ok(facts !== null);
  assert.equal(facts.deviceStateKnown, false);
  assert.deepEqual(
    [facts.conflicts, facts.undoPoints, facts.activity, facts.backup],
    [null, null, null, null],
  );
  assert.deepEqual(
    facts.server.devices.map((d) => d.name),
    ["Phone"],
  );
  assert.deepEqual(
    facts.server.holds.map((h) => [h.holdId, h.deviceName, h.path]),
    [["h1", "Phone", "a.md"]],
  );
  assert.deepEqual(
    facts.server.findings.map((f) => f.findingId),
    ["f1"],
  );
  assert.deepEqual(
    facts.server.alerts.map((a) => [a.id, a.kind]),
    [["3", "quota"]],
  );
  assert.deepEqual(
    facts.server.vaults.map((v) => [v.name, v.files, v.bytesLimit, v.deletesWaiting]),
    [["notes", 12, null, 1]],
  );
  assert.equal(facts.server.devices[0]?.state.lag, null);
});

test("an action is sent once, as JSON, with the cookie of this site and a header no form can send", async () => {
  const { c, asked } = client(ALL);
  assert.deepEqual(await c.act({ kind: "accept-hold", target: "h1" }), { kind: "done" });
  const [first] = asked;
  assert.equal(first?.url, `${BASE}api/admin/owner-action`);
  assert.deepEqual(JSON.parse(String(first?.init?.body)), { action: "accept-hold", target: "h1" });
  assert.equal(first?.init?.credentials, "same-origin");
  assert.equal(first?.init?.redirect, "error");
  const headers = first?.init?.headers as Record<string, string>;
  assert.equal(headers["content-type"], "application/json");
  assert.equal(headers["x-requested-with"], "itsyncs-admin");
});

test("a refusal keeps its reason, and an answer that can't be read is none", async () => {
  const refused = client({
    ...ALL,
    "api/admin/owner-action": [200, { kind: "refused", reason: "not-pending" }],
  });
  assert.deepEqual(await refused.c.act({ kind: "accept-hold", target: "h1" }), {
    kind: "refused",
    reason: "not-pending",
  });
  const odd = client({ ...ALL, "api/admin/owner-action": [502, "<html>"] });
  assert.deepEqual(await odd.c.act({ kind: "accept-hold", target: "h1" }), { kind: "no-answer" });
});

test("what the server has no call for is not sent", async () => {
  const { c, asked } = client(ALL);
  // A backup and an export are done only by a server that says it does them.
  for (const kind of ["backup-now", "export-vault", "create-vault", "keep-conflict"] as const) {
    assert.equal(c.offers(kind), false, kind);
  }
  assert.deepEqual(await c.act({ kind: "backup-now" }), {
    kind: "refused",
    reason: "not-implemented",
  });
  assert.deepEqual(await c.act({ kind: "export-vault", target: "x" }), {
    kind: "refused",
    reason: "not-implemented",
  });
  assert.deepEqual(await c.keepConflict("x", "file"), { kind: "refused", reason: "base-required" });
  assert.equal(asked.length, 0);
});

test("a pairing code is made for the vault, and its time is counted from the answer", async () => {
  const { c } = client(ALL);
  const answer = await c.pair("notes");
  assert.equal(answer.kind, "made");
  if (answer.kind !== "made") return;
  assert.equal(answer.pairing.shortCode, "K7M49QXT");
  assert.ok([9, 10].includes(answer.pairing.worksForMinutes ?? 0));
  const full = client({ ...ALL, "api/admin/pair": [429, { error: "too-many-open-codes" }] });
  assert.deepEqual(await full.c.pair("notes"), { kind: "refused", reason: "too-many-open-codes" });
});

test("a delete or a restore names what the page showed, and an answer that changed nothing is no success", async () => {
  const attention = {
    holds: [],
    findings: [
      {
        findingId: "f1",
        vaultId: "notes",
        category: "missing",
        state: "flagged",
        path: "b.md",
        latest: "r9",
        foundAt: 5,
      },
      { findingId: "f2", vaultId: "notes", category: "missing", state: "flagged", path: "c.md" },
    ],
    alerts: [],
  };
  const of = (outcome: string) =>
    client({
      ...ALL,
      "api/admin/attention": [200, attention],
      "api/admin/web-delete": [200, { kind: "done", outcome }],
    });
  const before = of("committed");
  assert.deepEqual(await before.c.act({ kind: "web-delete", target: "f1" }), {
    kind: "refused",
    reason: "base-required",
  });
  assert.equal(before.asked.length, 0);
  for (const [outcome, kind] of [
    ["committed", "done"],
    ["delete-held", "done"],
    ["stale", "refused"],
    ["base-unknown", "refused"],
  ] as const) {
    const { c, asked } = of(outcome);
    await c.refresh();
    assert.equal((await c.act({ kind: "web-delete", target: "f1" })).kind, kind, outcome);
    const sent = asked.find((one) => one.url.endsWith("web-delete"));
    assert.deepEqual(JSON.parse(String(sent?.init?.body)), {
      vault: "notes",
      path: "b.md",
      base: "r9",
    });
    // A finding whose file has no version to name is not asked for.
    assert.equal((await c.act({ kind: "web-delete", target: "f2" })).kind, "refused");
  }
});

test("a version is text, or says why not, and nothing else is taken for one", async () => {
  const of = (body: unknown) => client({ ...UP, "api/admin/version?revision=r%2F1": [200, body] });
  const about = { path: "a.md", size: 3, revision: "r/1" };
  assert.deepEqual(await of({ ...about, kind: "text", text: "abc" }).c.version("r/1"), {
    kind: "ok",
    value: { path: "a.md", sizeBytes: 3, kind: "text", text: "abc" },
  });
  const binary = await of({ ...about, kind: "binary", text: "never" }).c.version("r/1");
  assert.equal(binary.kind === "ok" ? binary.value.text : "", null);
  for (const odd of [{ ...about, kind: "html", text: "x" }, { ...about, kind: "text" }, []]) {
    assert.equal((await of(odd).c.version("r/1")).kind, "no-answer");
  }
});

test("the admin's data is gone on the server, and the page says so", async () => {
  for (const error of ["admin-data-missing", "admin-data-unusable"]) {
    const { c } = client({ ...UP, "api/admin/status": [503, { error }] });
    await c.refresh();
    assert.equal(c.getSnapshot().phase, "locked");
  }
  const { c } = client({ ...UP, "api/admin/status": [503, { error: "starting" }] });
  await c.refresh();
  assert.equal(c.getSnapshot().phase, "failed");
});

test("a change is asked for cheaply, and everything is loaded again only when the mark is another", async () => {
  let mark = "a-1";
  let rows: unknown[] = [];
  const asked: string[] = [];
  const answer = (route: string): unknown => {
    if (route === "api/admin/changes") return { mark };
    if (route === "api/admin/devices") return { devices: rows, next: null };
    return ALL[route]?.[1] ?? {};
  };
  const c = new HttpAdminClient(BASE, async (url) => {
    const route = url.slice(BASE.length);
    asked.push(route);
    return new Response(JSON.stringify(answer(route)), { status: 200 });
  });
  await c.refresh();
  assert.deepEqual(c.getSnapshot().facts?.server.devices, []);
  asked.length = 0;
  await c.check();
  assert.deepEqual(asked, ["api/admin/changes"], "the same mark: nothing more is asked");
  // A device pairs. It has said nothing yet, and it is a Windows computer.
  rows = [
    {
      device: "d9",
      vault: "notes",
      name: "Windows computer 2",
      platform: "windows",
      pluginVersion: "0.4.2",
      pairedAtMs: 7,
      removed: false,
      suspended: false,
      state: null,
      connectedAgainAs: null,
    },
    {
      device: "d8",
      vault: "notes",
      name: "Windows computer",
      platform: "windows",
      pluginVersion: "0.4.1",
      pairedAtMs: 3,
      removed: false,
      suspended: false,
      state: null,
      connectedAgainAs: { device: "d9", name: "Windows computer 2" },
    },
  ];
  mark = "a-2";
  await c.check();
  const [fresh, older] = c.getSnapshot().facts?.server.devices ?? [];
  assert.deepEqual(
    [fresh?.name, fresh?.kind, fresh?.platform, fresh?.pluginVersion, fresh?.connectedAt],
    ["Windows computer 2", "desktop", "windows", "0.4.2", 7],
  );
  assert.equal(fresh?.state.lastContactAt, null);
  assert.equal(fresh?.connectedAgainAs, null);
  assert.equal(older?.connectedAgainAs, "Windows computer 2");
});

test("a server without the mark is asked once, and then only by the slow timer", async () => {
  const { c, asked } = client(ALL);
  await c.refresh();
  const before = asked.length;
  await c.check();
  await c.check();
  assert.equal(asked.length - before, 1);
});

/** A server that answers by a rule, and keeps what it was asked with. */
function ruled(rule: (path: string, init: RequestInit | undefined) => readonly [number, unknown]): {
  readonly c: HttpAdminClient;
  readonly sent: { path: string; token: string | null }[];
} {
  const sent: { path: string; token: string | null }[] = [];
  const c = new HttpAdminClient(BASE, async (url, init) => {
    const path = url.slice(BASE.length);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    sent.push({ path, token: headers["x-csrf-token"] ?? null });
    const [status, body] = rule(path, init);
    return new Response(JSON.stringify(body), {
      status,
      headers: status === 200 && path === "api/admin/status" ? { "x-csrf-token": "token-1" } : {},
    });
  });
  return { c, sent };
}

test("every read takes 401 and 403 alike for nobody signed in, and a refused change is no sign-out", async () => {
  let refuse: string | null = null;
  const { c, sent } = ruled((path, init) => {
    if (path === "api/admin/session") return [200, { state: "signed-out" }];
    if (init?.method === "POST") return [403, { error: "reauth-needed" }];
    if (refuse !== null && path.startsWith(refuse)) return [403, { error: "https-required" }];
    return ALL[path] ?? [404, { error: "no-such-route" }];
  });
  // A list that is refused in the middle of loading.
  for (const route of ["api/admin/status", "api/admin/devices", "api/admin/attention"]) {
    refuse = route;
    await c.refresh();
    assert.equal(c.getSnapshot().phase, "signed-out", route);
    refuse = null;
    await c.refresh();
    assert.equal(c.getSnapshot().phase, "ready", route);
  }
  // A change that is refused with 403 keeps its reason, and the page stays where it is.
  assert.deepEqual(await c.act({ kind: "dismiss-alert", target: "1" }), {
    kind: "refused",
    reason: "reauth-needed",
  });
  assert.equal(c.getSnapshot().phase, "ready");
  assert.equal(sent.at(-1)?.token, "token-1");
  // A single read that is refused while the page is open.
  refuse = "api/admin/files";
  assert.deepEqual(await c.files("", null), { kind: "no-answer" });
  assert.equal(c.getSnapshot().phase, "signed-out");
});

test("the token of a session that ended is not sent with the next sign-in", async () => {
  let ended = false;
  const { c, sent } = ruled((path) => {
    if (path === "api/admin/session") return [200, { state: ended ? "signed-out" : "signed-in" }];
    if (path === "api/admin/sign-in") return [403, { error: "wrong-password" }];
    if (ended && path !== "healthz") return [401, { error: "signed-out" }];
    return ALL[path] ?? [404, { error: "no-such-route" }];
  });
  await c.refresh();
  assert.equal(c.getSnapshot().phase, "ready");
  ended = true;
  await c.refresh();
  assert.equal(c.getSnapshot().phase, "signed-out");
  await c.signIn("a password");
  const signIn = sent.find((one) => one.path === "api/admin/sign-in");
  assert.deepEqual(signIn, { path: "api/admin/sign-in", token: null });
});
