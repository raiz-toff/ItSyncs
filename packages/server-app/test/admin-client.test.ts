/** The page's own client against this server: the contract, from both sides. */
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { codeAt, STEP_MS, stepOf } from "#src/admin/authenticator.js";
import { askControl } from "#src/control.js";
import { DELETES_PER_DAY, RecordedAlerts } from "#src/standins.js";
import { type AdminApp, CHEAP, PASSWORD, startFresh } from "./support/admin.js";
import { startApp } from "./support/app.js";
import { openOn, plainFiles } from "./support/disk.js";
import { deleteOperation, RawDevice } from "./support/raw-device.js";
import { SoftPasskey } from "./support/soft-passkey.js";

interface Answer {
  readonly kind: "done" | "refused" | "no-answer";
  readonly reason?: string;
}
interface Read<T> {
  readonly kind: "ok" | "no-answer" | "not-offered";
  readonly value?: T;
}
interface Entry {
  readonly kind: string;
  readonly revision: string | null;
  readonly current: boolean;
  readonly contentKept: boolean | null;
}
/** What is used of `AdminClient`. The page is for a browser, and has the types of one. */
interface Client {
  getSnapshot(): {
    readonly phase: string;
    // biome-ignore lint/suspicious/noExplicitAny: the page's facts, read here as a test reads JSON
    readonly facts: any;
    readonly firstStart: { readonly command: string; readonly secure: boolean } | null;
  };
  refresh(): Promise<void>;
  offers(kind: string): boolean;
  act(command: Record<string, unknown>): Promise<Answer>;
  files(
    find: string,
    after: string | null,
  ): Promise<
    Read<{
      readonly files: readonly { readonly id: string; readonly path: string }[];
      readonly next: string | null;
    }>
  >;
  history(
    id: string,
    after: string | null,
  ): Promise<
    Read<{ readonly facts: { readonly entries: readonly Entry[] }; readonly next: string | null }>
  >;
  version(revision: string): Promise<Read<{ readonly kind: string; readonly text: string | null }>>;
  conflictContents(
    id: string,
  ): Promise<Read<Record<"server" | "copy", { readonly text: string | null }>>>;
  signOut(everywhere: boolean): Promise<Answer>;
  changePassword(current: string, password: string): Promise<Answer>;
  pair(vault: string): Promise<{
    readonly kind: string;
    readonly pairing?: { readonly id: string; readonly shortCode: string; readonly link: string };
  }>;
  pairState(id: string): Promise<Read<{ readonly kind: string; readonly deviceName?: string }>>;
  setServerAddress(
    address: string | null,
    proof: { readonly password: string | null; readonly second: unknown },
  ): Promise<Answer>;
  signIn(password: string): Promise<Answer>;
  checkCode(code: string): Promise<{ readonly kind: string; readonly problem?: string }>;
  selfTest(address: string): Promise<Read<{ readonly reached: boolean }>>;
  createAdmin(password: string): Promise<Answer>;
  newRecoveryCodes(password: string | null): Promise<{
    readonly kind: string;
    readonly reason?: string;
    readonly codes?: readonly string[];
  }>;
  confirmRecoveryCodes(code: string): Promise<Answer>;
  recover(code: string, password: string): Promise<Answer>;
  resetWithServerCode(code: string, password: string): Promise<Answer>;
}
type ClientClass = new (
  base: string,
  fetcher: (url: string, init?: RequestInit) => Promise<Response>,
) => Client;

const file = new URL("../../../admin-web/dist/src/data/http.js", import.meta.url).href;
const { HttpAdminClient } = (await import(file)) as { HttpAdminClient: ClientClass };

/** A browser's fetch: its cookies, its origin, and what it asked for. */
function browserFetch(url: string) {
  let cookie: string | null = null;
  const asked: string[] = [];
  return {
    asked,
    forget: () => {
      cookie = null;
    },
    fetch: async (to: string, init: RequestInit = {}): Promise<Response> => {
      asked.push(`${init.method ?? "GET"} ${to.slice(url.length)}`);
      const answer = await fetch(to, {
        ...init,
        headers: {
          ...(init.headers as Record<string, string>),
          ...(cookie === null ? {} : { cookie }),
          ...(init.method === "POST" ? { origin: new URL(url).origin } : {}),
        },
      });
      for (const line of answer.headers.getSetCookie()) {
        const pair = line.split(";")[0] ?? "";
        cookie = pair.endsWith("=") ? null : pair;
      }
      return answer;
    },
  };
}

function open(url: string): { client: Client; asked: string[]; forget: () => void } {
  const browser = browserFetch(url);
  return {
    client: new HttpAdminClient(`${url}/`, browser.fetch),
    asked: browser.asked,
    forget: browser.forget,
  };
}

async function ready(app: AdminApp) {
  const page = open(app.url);
  await page.client.refresh();
  assert.equal(page.client.getSnapshot().phase, "first-start");
  await page.client.checkCode(app.app.admin?.setupCode() ?? "");
  assert.equal((await page.client.createAdmin(PASSWORD)).kind, "done");
  const codes = await savedCodes(page.client);
  await page.client.signIn("");
  assert.equal(page.client.getSnapshot().phase, "ready");
  return { ...page, codes };
}

/** A new set, typed back as the page's step does. */
async function savedCodes(client: Client): Promise<readonly string[]> {
  const made = await client.newRecoveryCodes(null);
  assert.equal(made.kind, "made", made.reason);
  const codes = made.codes ?? [];
  assert.deepEqual(await client.confirmRecoveryCodes(codes[0] ?? ""), { kind: "done" });
  return codes;
}

test("the first start, step by step, then a sign-in from another browser", async (t) => {
  const app = await startFresh(t);
  const { client } = open(app.url);
  await client.refresh();
  assert.deepEqual(client.getSnapshot().firstStart, {
    command: "itsyncs setup-code",
    secure: true,
    address: null,
    runsIn: "direct",
    withData: false,
  });
  assert.deepEqual(await client.checkCode("nonsense"), { kind: "problem", problem: "wrong" });
  const code = app.app.admin?.setupCode() ?? "";
  assert.deepEqual(await client.checkCode(code), { kind: "ok" });
  assert.equal((await client.selfTest("https://elsewhere.example")).value?.reached, false);
  assert.equal((await client.selfTest(app.url)).value?.reached, true);
  assert.equal((await client.createAdmin(PASSWORD)).kind, "done");
  // The last step, a device, needs the vaults, and the steps go on until it is done.
  assert.equal(client.getSnapshot().phase, "first-start");
  assert.deepEqual(
    client.getSnapshot().facts.server.vaults.map((v: { id: string }) => v.id),
    ["notes", "other"],
  );
  await client.refresh();
  assert.equal(client.getSnapshot().phase, "first-start");
  assert.equal((await client.pair("notes")).kind, "made");
  // The step after the password: ten codes, and one of them typed back.
  // This page was opened at 127.0.0.1, where no browser takes a passkey.
  const passkeys = {
    here: false,
    address: `http://localhost:${new URL(app.url).port}`,
    proved: false,
    most: 20,
    list: [],
  };
  assert.deepEqual(client.getSnapshot().facts.account, {
    codesLeft: 0,
    codesTotal: 10,
    codesSaved: false,
    authenticator: { on: false, since: null, proved: false },
    passkeys,
  });
  const made = await client.newRecoveryCodes(null);
  assert.equal(made.codes?.length, 10);
  assert.deepEqual(await client.confirmRecoveryCodes("not one of them"), {
    kind: "refused",
    reason: "wrong-code",
  });
  assert.deepEqual(await client.confirmRecoveryCodes(made.codes?.[4] ?? ""), { kind: "done" });
  assert.equal(client.getSnapshot().phase, "first-start", "the steps go on");
  await client.signIn("");
  assert.equal(client.getSnapshot().phase, "ready");
  assert.deepEqual(client.getSnapshot().facts.account, {
    codesLeft: 10,
    codesTotal: 10,
    codesSaved: true,
    authenticator: { on: false, since: null, proved: false },
    passkeys,
  });

  const other = open(app.url);
  await other.client.refresh();
  assert.equal(other.client.getSnapshot().phase, "signed-out");
  assert.deepEqual(await other.client.signIn("not the password"), {
    kind: "refused",
    reason: "wrong-password",
  });
  assert.equal((await other.client.signIn(PASSWORD)).kind, "done");
  assert.equal(other.client.getSnapshot().phase, "ready");
  other.forget();
  await other.client.refresh();
  assert.equal(other.client.getSnapshot().phase, "signed-out");
  assert.equal(other.client.getSnapshot().facts, null);
});

test("over plain HTTP the page is told so, and sends no code", async (t) => {
  const app = await startFresh(t, {
    env: { ITSYNCS_TRUSTED_PROXIES: "127.0.0.1", ITSYNCS_ALLOW_PLAIN_HTTP: "yes" },
  });
  const { client, asked } = open(app.url);
  await client.refresh();
  assert.equal(client.getSnapshot().phase, "first-start");
  assert.equal(client.getSnapshot().firstStart?.secure, false);
  assert.deepEqual(await client.checkCode(app.app.admin?.setupCode() ?? ""), { kind: "ok" });
  assert.ok(asked.every((one) => one.startsWith("GET ")));
  assert.deepEqual(await client.createAdmin(PASSWORD), {
    kind: "refused",
    reason: "https-required",
  });
});

test("everything the page shows, from a server with something in it", async (t) => {
  const app = await startFresh(t);
  const { client } = await ready(app);
  const made = await client.pair("notes");
  assert.equal((await client.pairState(made.pairing?.id ?? "")).value?.kind, "waiting");
  const paired = await fetch(`${app.url}/pair`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      code: made.pairing?.shortCode,
      deviceName: "Phone",
      platform: "phone",
      pluginVersion: "1",
    }),
  });
  const a = new RawDevice(app.url, (await paired.json()) as RawDevice["paired"]);
  assert.deepEqual((await client.pairState(made.pairing?.id ?? "")).value, {
    kind: "connected",
    deviceName: "Phone",
    progress: null,
  });
  await a.join();
  await a.create("a.md", "one");
  const b = new RawDevice(app.url, await app.pair());
  await b.join();
  await b.create("a.md", "two");
  const { records } = app.storage;
  assert.ok(records);
  new RecordedAlerts({ warn: () => {} } as never, records).alert({ kind: "quota", vault: "notes" });
  await client.refresh();
  const { facts } = client.getSnapshot();
  assert.equal(facts.deviceStateKnown, true);
  const phone = facts.server.devices.find((d: { name: string }) => d.name === "Phone");
  assert.equal(phone.kind, "phone");
  assert.equal(typeof phone.state.lastContactAt, "number");
  assert.equal(phone.state.report.softwareVersion, "test");
  assert.equal(phone.suspended, false);
  assert.equal(facts.conflicts.length, 1);
  assert.equal(facts.conflicts[0].path, "a.md");
  assert.deepEqual(facts.undoPoints, []);
  assert.deepEqual(facts.activity.map((one: { kind: string }) => one.kind).sort(), [
    "conflict-copy",
    "create",
  ]);
  // Each change names the device it came from.
  const created = facts.activity.find((one: { kind: string }) => one.kind === "create");
  assert.equal(created.by, "Phone");
  assert.equal(facts.server.alerts[0].kind, "quota");
  assert.equal(facts.settings.deletesInOneDay, DELETES_PER_DAY);
  assert.equal(facts.server.vaults[0].files, 2);
  assert.equal(typeof facts.server.vaults[0].lastChangeAt, "number");
  // The disk and the secure connection: a check the server never makes is not listed (spec 007).
  assert.equal(facts.server.checks.length, 2);

  const done = async (command: Record<string, unknown>): Promise<void> => {
    assert.ok(client.offers(String(command.kind)));
    assert.deepEqual(await client.act(command), { kind: "done" }, String(command.kind));
  };
  await done({ kind: "rename-device", target: phone.state.device, name: "Old phone" });
  const [alert] = facts.server.alerts;
  await done({ kind: "dismiss-alert", target: alert.id });
  assert.deepEqual(client.getSnapshot().facts.server.alerts, []);
  await done({ kind: "bring-alert-back", target: alert.id });
  assert.equal(client.getSnapshot().facts.server.alerts.length, 1);
  await done({ kind: "set-default-set", set: "warm-paper" });
  assert.equal(client.getSnapshot().facts.settings.defaultSet, "warm-paper");
  await done({ kind: "remove-device", target: phone.state.device });
  assert.equal(client.getSnapshot().facts.server.devices.length, 1);
  for (const kind of ["keep-both"]) {
    assert.equal(client.offers(kind), false, kind);
  }
  // A server with a data folder makes backups, exports, vaults, and address updates for the page.
  for (const kind of [
    "backup-now",
    "export-vault",
    "create-vault",
    "rename-vault",
    "server-address",
  ]) {
    assert.equal(client.offers(kind), true, kind);
  }
  await done({ kind: "create-vault", name: "Work Notes" });
  assert.ok(
    client
      .getSnapshot()
      .facts.server.vaults.some(
        (v: { id: string; name: string }) => v.id === "work-notes" && v.name === "Work Notes",
      ),
  );
  await done({ kind: "rename-vault", target: "work-notes", name: "Team Notes" });
  assert.ok(
    client
      .getSnapshot()
      .facts.server.vaults.some(
        (v: { id: string; name: string }) => v.id === "work-notes" && v.name === "Team Notes",
      ),
  );
  assert.deepEqual(
    await client.setServerAddress("https://notes.tail1234.ts.net", {
      password: null,
      second: null,
    }),
    { kind: "done" },
  );
  assert.equal(client.getSnapshot().facts.settings.address, "https://notes.tail1234.ts.net");
  const pairedAfterAddress = await client.pair("work-notes");
  assert.equal(pairedAfterAddress.kind, "made");
  assert.match(pairedAfterAddress.pairing?.link ?? "", /notes\.tail1234\.ts\.net/);
});

test("held deletes, more than one page of them, and a version put back", async (t) => {
  const app = await startFresh(t);
  const { client } = await ready(app);
  const a = new RawDevice(app.url, await app.pair());
  await a.join();
  const total = DELETES_PER_DAY + 205;
  const made = [];
  for (let i = 0; i < total; i++) {
    const { result } = await a.create(`f${i}.md`, `text ${i}`);
    assert.ok(result?.file && result.revision);
    made.push(deleteOperation(result.file, result.revision));
  }
  for (let i = 0; i < total; i += 100) await a.push(made.slice(i, i + 100));
  await client.refresh();
  const { holds } = client.getSnapshot().facts.server;
  assert.equal(holds.length, 205, "every one, so a decision is about all of them");
  assert.equal(new Set(holds.map((h: { holdId: string }) => h.holdId)).size, 205);
  const [one, two] = holds;
  assert.deepEqual(await client.act({ kind: "accept-hold", target: one.holdId }), { kind: "done" });
  assert.deepEqual(await client.act({ kind: "restore-hold", target: two.holdId }), {
    kind: "done",
  });
  assert.equal(client.getSnapshot().facts.server.holds.length, 203);
  assert.ok(!plainFiles(app.directory).has(one.path) && plainFiles(app.directory).has(two.path));
  assert.equal(
    (await client.act({ kind: "accept-hold", target: two.holdId })).reason,
    "not-pending",
  );

  // Back from the recycle bin, as the history showed it.
  const found = await client.files(one.path, null);
  const [gone] = (found.value?.files ?? []).filter((row) => row.path === one.path);
  assert.ok(gone);
  assert.equal(
    (await client.act({ kind: "restore-version", target: "nothing" })).reason,
    "base-required",
  );
  const history = await client.history(gone.id, null);
  const kept = history.value?.facts.entries.find((entry) => entry.kind === "create");
  assert.deepEqual([kept?.contentKept, kept?.current], [true, false]);
  assert.deepEqual(await client.act({ kind: "restore-version", target: kept?.revision }), {
    kind: "done",
  });
  assert.ok(plainFiles(app.directory).has(one.path));
  assert.equal((await client.history(gone.id, null)).value?.facts.entries[0]?.kind, "restore");

  // The whole vault, at the head this page has shown.
  const at = Date.now();
  const restored = await client.act({ kind: "restore-vault", target: "notes", to: at });
  assert.deepEqual(restored, { kind: "done" });
  await client.refresh();
  const [point] = client.getSnapshot().facts.undoPoints;
  assert.equal(point.vaultName, "notes");
});

test("a session that ended, and a token of an earlier page, are put right by the client", async (t) => {
  const app = await startFresh(t);
  const page = await ready(app);
  await app.stop();
  await page.client.refresh();
  assert.equal(page.client.getSnapshot().phase, "ready", "what was loaded before stays");
  const again = await startApp(t, { storage: openOn(app.directory), scryptCost: CHEAP });
  const other = open(again.url);
  await other.client.signIn(PASSWORD);
  // A page opened with the cookie alone has no token yet. The first change gets one and goes on.
  const browser = browserFetch(again.url);
  const first = new HttpAdminClient(`${again.url}/`, browser.fetch);
  await first.signIn(PASSWORD);
  const second = new HttpAdminClient(`${again.url}/`, browser.fetch);
  assert.deepEqual(await second.act({ kind: "set-default-set", set: "fog-lamp" }), {
    kind: "done",
  });
  browser.forget();
  const refused = await second.act({ kind: "set-default-set", set: null });
  assert.equal(refused.kind, "refused");
  assert.equal(second.getSnapshot().phase, "signed-out");
});

test("what versions hold, a conflict's two texts, and a delete from a finding", async (t) => {
  const app = await startFresh(t);
  const { client } = await ready(app);
  const a = new RawDevice(app.url, await app.pair());
  await a.join();
  const b = new RawDevice(app.url, await app.pair());
  await b.join();
  await a.create("same.md", "from a");
  await b.create("same.md", "from b");
  await client.refresh();
  const [conflict] = client.getSnapshot().facts.conflicts;
  const contents = await client.conflictContents(conflict.id);
  assert.deepEqual([contents.value?.server.text, contents.value?.copy.text], ["from a", "from b"]);
  const [file] = (await client.files("SAME.MD", null)).value?.files ?? [];
  const history = await client.history(file?.id ?? "", null);
  const [entry] = history.value?.facts.entries ?? [];
  assert.equal((await client.version(entry?.revision ?? "")).value?.text, "from a");
  await app.stop();
  rmSync(path.join(app.directory, "vaults", "notes", "same.md"));
  const again = await startApp(t, { storage: openOn(app.directory), scryptCost: CHEAP });
  const page = open(again.url);
  await page.client.signIn(PASSWORD);
  const [finding] = page.client.getSnapshot().facts.server.findings;
  assert.equal(finding.category, "missing");
  assert.equal(page.client.offers("web-delete"), true);
  assert.equal(page.client.offers("restore-file"), true);
  const restore = { kind: "restore-file", target: finding.findingId };
  assert.deepEqual(await page.client.act(restore), { kind: "done" });
  assert.deepEqual(page.client.getSnapshot().facts.server.findings, []);
  assert.ok(plainFiles(app.directory).has("same.md"));
  assert.deepEqual(await page.client.act(restore), { kind: "refused", reason: "base-required" });
});

test("a missing file is deleted instead", async (t) => {
  const app = await startFresh(t);
  const { client } = await ready(app);
  const a = new RawDevice(app.url, await app.pair());
  await a.join();
  await a.create("same.md", "from a");
  await client.refresh();
  await app.stop();
  rmSync(path.join(app.directory, "vaults", "notes", "same.md"));
  const again = await startApp(t, { storage: openOn(app.directory), scryptCost: CHEAP });
  const page = open(again.url);
  await page.client.signIn(PASSWORD);
  const [finding] = page.client.getSnapshot().facts.server.findings;
  assert.deepEqual(await page.client.act({ kind: "web-delete", target: finding.findingId }), {
    kind: "done",
  });
  assert.deepEqual(page.client.getSnapshot().facts.server.findings, []);
});

test("more files and versions than one page", async (t) => {
  const app = await startFresh(t);
  const { client } = await ready(app);
  const a = new RawDevice(app.url, await app.pair());
  await a.join();
  for (let i = 0; i < 230; i++) await a.create(`Ärger ${String(i).padStart(3, "0")}.md`, "x");
  const first = await client.files("ÄRGER", null);
  assert.equal(first.value?.files.length, 200);
  const second = await client.files("ärger", first.value?.next ?? "");
  assert.equal(second.value?.files.length, 30);
  assert.equal(second.value?.next, null);
  const all = [...(first.value?.files ?? []), ...(second.value?.files ?? [])];
  assert.equal(new Set(all.map((row) => row.id)).size, 230);
});

test("signing out here, everywhere, and another password", async (t) => {
  const app = await startFresh(t);
  const { client } = await ready(app);
  const other = open(app.url);
  await other.client.signIn(PASSWORD);
  assert.deepEqual(await client.changePassword("wrong password", "a new password"), {
    kind: "refused",
    reason: "wrong-password",
  });
  assert.deepEqual(await client.changePassword(PASSWORD, "a new password"), { kind: "done" });
  await client.refresh();
  assert.equal(client.getSnapshot().phase, "ready");
  await other.client.refresh();
  assert.equal(other.client.getSnapshot().phase, "signed-out");
  await other.client.signIn("a new password");
  assert.deepEqual(await client.signOut(false), { kind: "done" });
  assert.equal(client.getSnapshot().phase, "signed-out");
  await other.client.refresh();
  assert.equal(other.client.getSnapshot().phase, "ready");
  await client.signIn("a new password");
  assert.deepEqual(await client.signOut(true), { kind: "done" });
  await other.client.refresh();
  assert.equal(other.client.getSnapshot().phase, "signed-out");
});

test("an admin without saved codes is shown the step at the next sign-in, and no other page before it", async (t) => {
  const app = await startFresh(t);
  const first = open(app.url);
  await first.client.refresh();
  await first.client.checkCode(app.app.admin?.setupCode() ?? "");
  assert.equal((await first.client.createAdmin(PASSWORD)).kind, "done");
  // The first start was left before its codes were saved.
  const { client } = open(app.url);
  assert.equal((await client.signIn(PASSWORD)).kind, "done");
  assert.equal(client.getSnapshot().phase, "save-codes");
  await client.refresh();
  assert.equal(client.getSnapshot().phase, "save-codes", "it stays until one is typed back");
  const made = await client.newRecoveryCodes(null);
  assert.equal(made.kind, "made");
  await client.refresh();
  assert.equal(client.getSnapshot().phase, "save-codes");
  assert.equal(client.getSnapshot().facts.account.codesLeft, 10);
  assert.deepEqual(await client.confirmRecoveryCodes(made.codes?.[9] ?? ""), { kind: "done" });
  assert.equal(client.getSnapshot().phase, "ready");
  // Shown once: the next sign-in goes straight in.
  const later = open(app.url);
  await later.client.signIn(PASSWORD);
  assert.equal(later.client.getSnapshot().phase, "ready");
});

test("a new set from Settings asks for the password when it was given a while ago", async (t) => {
  let extra = 0;
  const app = await startFresh(t, { nowMs: () => Date.now() + extra });
  const { client, codes } = await ready(app);
  extra = 6 * 60 * 1000;
  assert.deepEqual(await client.newRecoveryCodes(null), {
    kind: "refused",
    reason: "reauth-needed",
  });
  assert.deepEqual(await client.newRecoveryCodes("not the password"), {
    kind: "refused",
    reason: "wrong-password",
  });
  const made = await client.newRecoveryCodes(PASSWORD);
  assert.equal(made.kind, "made");
  assert.ok(made.codes?.every((code) => !codes.includes(code)));
  await client.refresh();
  assert.equal(client.getSnapshot().phase, "save-codes", "until one of the new ones is typed back");
  assert.deepEqual(await client.confirmRecoveryCodes(codes[0] ?? ""), {
    kind: "refused",
    reason: "wrong-code",
  });
  assert.deepEqual(await client.confirmRecoveryCodes(made.codes?.[0] ?? ""), { kind: "done" });
  assert.equal(client.getSnapshot().phase, "ready");
});

test("a forgotten password: a recovery code signs in with a new one, and the alert is on the page", async (t) => {
  const app = await startFresh(t);
  const { client, codes } = await ready(app);
  const forgot = open(app.url);
  await forgot.client.refresh();
  assert.equal(forgot.client.getSnapshot().phase, "signed-out");
  assert.deepEqual(await forgot.client.recover("ABCD-EFGH-JKMN-PQRS-TUVW", "the next password"), {
    kind: "refused",
    reason: "wrong-code",
  });
  assert.deepEqual(await forgot.client.recover(codes[2] ?? "", "short"), {
    kind: "refused",
    reason: "password-short",
  });
  assert.deepEqual(await forgot.client.recover(codes[2] ?? "", "the next password"), {
    kind: "done",
  });
  const now = forgot.client.getSnapshot();
  assert.equal(now.phase, "ready");
  assert.equal(now.facts.account.codesLeft, 9);
  const [alert] = now.facts.server.alerts;
  assert.equal(alert.kind, "password-reset");
  assert.equal(alert.cause, "recovery-code");
  await client.refresh();
  assert.equal(client.getSnapshot().phase, "signed-out", "every other browser is signed out");
});

test("everything lost: the server's code sets a new password, and the page asks for new codes next", async (t) => {
  const app = await startFresh(t);
  const { client, codes } = await ready(app);
  const lost = open(app.url);
  assert.deepEqual(await lost.client.resetWithServerCode("ABCD-EFGH-JKMN-PQRS", "the next one!"), {
    kind: "refused",
    reason: "no-code",
  });
  const made = await askControl(app.config.controlSocket, "POST", "/reset-code");
  const { code } = made.body as { code: string };
  assert.deepEqual(await lost.client.resetWithServerCode(code, "the next one!"), { kind: "done" });
  assert.equal(lost.client.getSnapshot().phase, "save-codes");
  assert.equal(lost.client.getSnapshot().facts.account.codesLeft, 0);
  await client.refresh();
  assert.equal(client.getSnapshot().phase, "signed-out");
  assert.deepEqual(await client.recover(codes[0] ?? "", "yet another one"), {
    kind: "refused",
    reason: "wrong-code",
  });
  const fresh = await savedCodes(lost.client);
  assert.equal(fresh.length, 10);
  assert.equal(lost.client.getSnapshot().phase, "ready");
  assert.equal(lost.client.getSnapshot().facts.server.alerts[0].cause, "server-code");
});

/** What the page's client has for the authenticator app. */
interface Second {
  readonly kind: "authenticator" | "recovery-code";
  readonly code: string;
}
interface Proof {
  readonly password: string | null;
  readonly second: Second | null;
}
interface AppClient extends Client {
  signIn(password: string, second?: Second | null): Promise<Answer & { serverTime?: number }>;
  recover(code: string, password: string, authenticator?: string | null): Promise<Answer>;
  setUpAuthenticator(proof: Proof): Promise<{
    readonly kind: string;
    readonly reason?: string;
    readonly setup?: { readonly key: string; readonly link: string; readonly name: string };
  }>;
  turnOnAuthenticator(code: string, password: string | null): Promise<Answer>;
  turnOffAuthenticator(proof: Proof): Promise<Answer>;
  settleLostAuthenticator(): void;
}

test("the authenticator app, from the page's side: turned on, asked at sign-in, lost, and turned off", async (t) => {
  let now = Date.UTC(2026, 11, 3, 12, 0, 7);
  const app = await startFresh(t, { nowMs: () => now });
  const page = await ready(app);
  const client = page.client as AppClient;
  const { codes } = page;
  const visit = (): AppClient => open(app.url).client as AppClient;
  const NONE: Proof = { password: null, second: null };
  /** What an app shows for this key. Typing it takes until the next half-minute. */
  const shown = (key: string, steps = 0): string => {
    const code = codeAt(base32Bytes(key), stepOf(now) + steps);
    if (steps === 0) now += STEP_MS;
    return code;
  };

  assert.equal(client.offers("authenticator"), true);
  assert.deepEqual(client.getSnapshot().facts.account.authenticator, {
    on: false,
    since: null,
    proved: false,
  });
  const made = await client.setUpAuthenticator(NONE);
  assert.equal(made.kind, "made", made.reason);
  const key = made.setup?.key ?? "";
  assert.equal(made.setup?.name, new URL(app.url).host);
  assert.match(made.setup?.link ?? "", /^otpauth:\/\/totp\/ItSyncs:127\.0\.0\.1%3A\d+\?secret=/);
  assert.deepEqual(await client.turnOnAuthenticator("12345", null), {
    kind: "refused",
    reason: "wrong-code",
  });
  assert.equal(client.getSnapshot().facts.account.authenticator.on, false);
  const first = shown(key);
  const since = now;
  assert.deepEqual(await client.turnOnAuthenticator(first, null), { kind: "done" });
  assert.deepEqual(client.getSnapshot().facts.account.authenticator, {
    on: true,
    since,
    proved: true,
  });
  assert.equal(client.getSnapshot().facts.server.alerts[0].kind, "authenticator-on");

  // Another browser: the password, then the code.
  const second = visit();
  assert.deepEqual(await second.signIn("not the password"), {
    kind: "refused",
    reason: "wrong-password",
  });
  assert.deepEqual(await second.signIn(PASSWORD), {
    kind: "refused",
    reason: "authenticator-needed",
  });
  await second.refresh();
  assert.equal(second.getSnapshot().phase, "signed-out");
  // A phone whose clock is ten minutes behind: the server's time comes with the refusal.
  assert.deepEqual(
    await second.signIn(PASSWORD, { kind: "authenticator", code: shown(key, -20) }),
    {
      kind: "refused",
      reason: "other-time",
      serverTime: now,
    },
  );
  const typed = { kind: "authenticator", code: shown(key) } as const;
  assert.deepEqual(await second.signIn(PASSWORD, typed), { kind: "done" });
  assert.equal(second.getSnapshot().phase, "ready");
  assert.deepEqual(await visit().signIn(PASSWORD, typed), {
    kind: "refused",
    reason: "wrong-code",
  });

  // Without the app: a recovery code, and the page shows what to do about the app.
  const lost = visit();
  const stood = { kind: "recovery-code", code: codes[1] ?? "" } as const;
  assert.deepEqual(await lost.signIn(PASSWORD, stood), { kind: "done" });
  assert.equal(lost.getSnapshot().phase, "lost-authenticator");
  assert.equal(lost.getSnapshot().facts.account.codesLeft, 9);
  assert.equal(lost.getSnapshot().facts.account.authenticator.proved, true);
  await lost.refresh();
  assert.equal(lost.getSnapshot().phase, "lost-authenticator", "until the owner has chosen");
  // Set up again with nothing more asked, and the page goes on.
  const again = await lost.setUpAuthenticator(NONE);
  assert.equal(again.kind, "made", again.reason);
  const fresh = again.setup?.key ?? "";
  assert.deepEqual(await lost.turnOnAuthenticator(shown(fresh), null), { kind: "done" });
  assert.equal(lost.getSnapshot().phase, "lost-authenticator");
  lost.settleLostAuthenticator();
  assert.equal(lost.getSnapshot().phase, "ready");
  await lost.refresh();
  assert.equal(lost.getSnapshot().phase, "ready");
  assert.equal(lost.getSnapshot().facts.server.alerts[0].kind, "authenticator-replaced");

  // A forgotten password needs the app's code besides the recovery code.
  const forgot = visit();
  assert.deepEqual(await forgot.recover(codes[2] ?? "", "the next password"), {
    kind: "refused",
    reason: "authenticator-needed",
  });
  assert.deepEqual(await forgot.recover(codes[2] ?? "", "the next password", shown(fresh)), {
    kind: "done",
  });
  assert.equal(forgot.getSnapshot().phase, "ready");
  assert.equal(forgot.getSnapshot().facts.account.codesLeft, 8);

  // Turned off after a while: the password again, and the app's code.
  now += 6 * 60 * 1000;
  assert.deepEqual(await forgot.turnOffAuthenticator(NONE), {
    kind: "refused",
    reason: "reauth-needed",
  });
  assert.deepEqual(
    await forgot.turnOffAuthenticator({ password: "the next password", second: null }),
    {
      kind: "refused",
      reason: "authenticator-needed",
    },
  );
  const proof = { password: null, second: { kind: "authenticator", code: shown(fresh) } } as const;
  assert.deepEqual(await forgot.turnOffAuthenticator(proof), { kind: "done" });
  assert.equal(forgot.getSnapshot().facts.account.authenticator.on, false);
  const alert = forgot.getSnapshot().facts.server.alerts[0];
  assert.deepEqual([alert.kind, alert.cause], ["authenticator-off", "settings"]);
  assert.deepEqual(await visit().signIn("the next password"), { kind: "done" });
});

interface PasskeyAsked {
  readonly kind: string;
  readonly reason?: string;
  readonly options?: Record<string, unknown>;
}
interface PasskeyClient extends Client {
  askPasskey(): Promise<PasskeyAsked>;
  signInWithPasskey(passkey: unknown): Promise<Answer>;
  proveWithPasskey(passkey: unknown): Promise<Answer>;
  setUpPasskey(proof: Proof): Promise<PasskeyAsked>;
  addPasskey(passkey: unknown, name: string): Promise<Answer>;
  renamePasskey(id: string, name: string): Promise<Answer>;
  removePasskey(id: string, proof: Proof): Promise<Answer>;
  setPasswordByPasskey(password: string): Promise<Answer>;
}

test("passkeys, from the page's side: added, signing in alone, a new password, renamed and removed", async (t) => {
  const app = await startFresh(t);
  // The address a browser on the server's own machine takes passkeys at.
  const url = `http://localhost:${new URL(app.url).port}`;
  const visit = (at = url): PasskeyClient => open(at).client as PasskeyClient;
  const NONE: Proof = { password: null, second: null };
  const client = visit();
  await client.refresh();
  await client.checkCode(app.app.admin?.setupCode() ?? "");
  assert.equal((await client.createAdmin(PASSWORD)).kind, "done");
  await savedCodes(client);
  // In the first start the page knows already whether a passkey can be offered.
  assert.equal(client.offers("passkeys"), true);
  await client.signIn("");
  assert.equal(client.getSnapshot().phase, "ready");
  assert.deepEqual(client.getSnapshot().facts.account.passkeys, {
    here: true,
    address: url,
    proved: false,
    most: 20,
    list: [],
  });

  const setup = await client.setUpPasskey(NONE);
  assert.equal(setup.kind, "asked", setup.reason);
  assert.deepEqual(setup.options?.rp, { name: "ItSyncs", id: "localhost" });
  const passkey = new SoftPasskey();
  const made = passkey.attest(setup.options ?? {}, url);
  assert.deepEqual(await client.addPasskey(made, "Laptop"), { kind: "done" });
  const [listed] = client.getSnapshot().facts.account.passkeys.list;
  assert.deepEqual(
    { ...listed, addedAt: typeof listed.addedAt },
    {
      id: listed.id,
      name: "Laptop",
      addedAt: "number",
      lastUsedAt: null,
      synced: true,
      securityKey: false,
      address: "localhost",
      here: true,
    },
  );
  assert.equal(typeof listed.id, "string");
  assert.equal(client.getSnapshot().facts.server.alerts[0].kind, "passkey-added");
  // The same answer again: the server's question was used up.
  assert.deepEqual(await client.addPasskey(made, "Again"), { kind: "refused", reason: "no-setup" });

  // Another browser signs in with it, and types nothing.
  const second = visit();
  await second.refresh();
  const signedOut = second.getSnapshot() as { phase: string; passkeysHere?: boolean };
  assert.deepEqual([signedOut.phase, signedOut.passkeysHere], ["signed-out", true]);
  assert.equal(second.offers("passkeys"), true);
  const stranger = await second.askPasskey();
  assert.equal(stranger.kind, "asked", stranger.reason);
  const guess = new SoftPasskey().assert(stranger.options ?? {}, url);
  assert.deepEqual(await second.signInWithPasskey(guess), {
    kind: "refused",
    reason: "wrong-passkey",
  });
  assert.equal(
    second.getSnapshot().phase,
    "signed-out",
    "a refused passkey signs nobody out or in",
  );
  const asked = await second.askPasskey();
  const answer = passkey.assert(asked.options ?? {}, url);
  assert.deepEqual(await second.signInWithPasskey(answer), { kind: "done" });
  assert.equal(second.getSnapshot().phase, "ready");
  const told = second.getSnapshot().facts.account.passkeys;
  assert.equal(told.proved, true);
  assert.equal(typeof told.list[0].lastUsedAt, "number");

  // A forgotten password: the passkey that just signed in allows a new one.
  assert.deepEqual(await client.setPasswordByPasskey("the next password"), {
    kind: "refused",
    reason: "passkey-needed",
  });
  assert.equal(client.getSnapshot().phase, "ready", "a refused change signs nobody out");
  assert.deepEqual(await second.setPasswordByPasskey("the next password"), { kind: "done" });
  assert.equal(second.getSnapshot().phase, "ready");
  await client.refresh();
  assert.equal(client.getSnapshot().phase, "signed-out", "every other browser is signed out");
  const reset = second.getSnapshot().facts.server.alerts[0];
  assert.deepEqual([reset.kind, reset.cause], ["password-reset", "passkey"]);
  assert.deepEqual(await visit().signIn(PASSWORD), { kind: "refused", reason: "wrong-password" });

  // Shown again for the new session, renamed, and removed.
  const again = await second.askPasskey();
  assert.equal(again.kind, "asked", again.reason);
  assert.deepEqual(await second.proveWithPasskey(passkey.assert(again.options ?? {}, url)), {
    kind: "done",
  });
  assert.deepEqual(await second.renamePasskey(listed.id, "Laptop on the desk"), { kind: "done" });
  assert.equal(second.getSnapshot().facts.account.passkeys.list[0].name, "Laptop on the desk");
  assert.deepEqual(await second.renamePasskey("999", "Nobody"), {
    kind: "refused",
    reason: "unknown-passkey",
  });
  assert.deepEqual(await second.removePasskey(listed.id, NONE), { kind: "done" });
  assert.deepEqual(second.getSnapshot().facts.account.passkeys.list, []);
  const removed = second.getSnapshot().facts.server.alerts[0];
  assert.deepEqual([removed.kind, removed.cause], ["passkey-removed", "settings"]);

  // At the number in place of the name the page is told that no passkey works there.
  const numeric = visit(app.url);
  await numeric.refresh();
  assert.equal((numeric.getSnapshot() as { passkeysHere?: boolean }).passkeysHere, false);
  assert.deepEqual(await numeric.signIn("the next password"), { kind: "done" });
  const elsewhere = numeric.getSnapshot().facts.account.passkeys;
  assert.deepEqual([elsewhere.here, elsewhere.address], [false, url]);
});

/** As an app reads the key. */
function base32Bytes(key: string): Buffer {
  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const letter of key) bits += letters.indexOf(letter).toString(2).padStart(5, "0");
  return Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => Number.parseInt(byte, 2)));
}
