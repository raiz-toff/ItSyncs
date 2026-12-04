/**
 * Getting back in over real HTTP: recovery codes, a forgotten password, the code a command on the
 * server's machine makes, tries that get slower whichever way is tried, and the password asked again.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { CODE_ALPHABET, randomCode, typedCode } from "#src/admin/code-text.js";
import { RECOVERY_CODES } from "#src/admin/recovery-codes.js";
import { SERVER_CODE_LIFETIME_MS, ServerCode } from "#src/admin/server-code.js";
import { FRESH_MS } from "#src/admin/sessions.js";
import { FREE_TRIES, LONGEST_WAIT_MS } from "#src/admin/throttle.js";
import { askControl } from "#src/control.js";
import {
  type AdminApp,
  AdminBrowser,
  CHEAP,
  PASSWORD,
  type RawAnswer,
  startAdmin,
  startFresh,
} from "./support/admin.js";
import { startApp } from "./support/app.js";
import { openOn } from "./support/disk.js";
import { RawDevice } from "./support/raw-device.js";

const NEXT = "the password after it";
const CODE = /^(?:[2-9A-HJKMNP-Z]{4}-){4}[2-9A-HJKMNP-Z]{4}$/;
const PROXY = { ITSYNCS_TRUSTED_PROXIES: "127.0.0.1" };
const through = (address: string): Record<string, string> => ({
  host: "notes.example.com",
  "x-forwarded-for": address,
  "x-forwarded-proto": "https",
});

function clock(): { now: () => number; ahead: (ms: number) => void } {
  let extra = 0;
  return {
    now: () => Date.now() + extra,
    ahead: (ms) => {
      extra += ms;
    },
  };
}

const logged = (app: AdminApp): string => app.lines.join("");
const codesOf = (answer: RawAnswer): string[] => answer.body.codes as string[];
const account = async (browser: AdminBrowser): Promise<unknown> =>
  (await browser.get("account")).body.recoveryCodes;

/** A new set, typed back as the page does. */
async function savedCodes(browser: AdminBrowser): Promise<string[]> {
  const made = await browser.post("recovery-codes");
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const codes = codesOf(made);
  assert.equal((await browser.post("recovery-codes-saved", { code: codes[0] })).status, 200);
  return codes;
}

async function serverCode(app: AdminApp): Promise<string> {
  const made = await askControl(app.config.controlSocket, "POST", "/reset-code");
  assert.equal(made.status, 200);
  return (made.body as { code: string }).code;
}

const alerts = async (browser: AdminBrowser): Promise<Record<string, unknown>[]> =>
  (await browser.get("alerts")).body.rows as Record<string, unknown>[];

test("a code is easy to type: groups of four, no letter taken for another, any case, spaces or dashes", () => {
  assert.equal(CODE_ALPHABET.length, 31);
  assert.doesNotMatch(CODE_ALPHABET, /[01ILO]/);
  for (let i = 0; i < 200; i++) assert.match(randomCode(5), CODE);
  // 20 characters of 31: more than 80 bits.
  assert.ok(20 * Math.log2(CODE_ALPHABET.length) >= 80);
  assert.equal(new Set(Array.from({ length: 500 }, () => randomCode(5))).size, 500);
  assert.equal(typedCode(" abcd efgh-JKMN\tpqrs--tuvw "), "ABCDEFGHJKMNPQRSTUVW");
  for (const none of ["", " - ", 5, null, undefined, "x".repeat(101)]) {
    assert.equal(typedCode(none), null);
  }
});

test("ten codes are made, shown once, kept only as hashes, and typing one back uses none up", async (t) => {
  const app = await startAdmin(t);
  const { browser } = app;
  assert.deepEqual(await account(browser), { left: 0, total: RECOVERY_CODES, saved: false });
  const codes = codesOf(await browser.post("recovery-codes"));
  assert.equal(codes.length, 10);
  assert.equal(new Set(codes).size, 10);
  for (const code of codes) assert.match(code, CODE);
  assert.deepEqual(await account(browser), { left: 10, total: 10, saved: false });

  for (const wrong of ["", 7, "ABCD-EFGH-JKMN-PQRS-TUVW", `${codes[0]}2`]) {
    const answer = await browser.post("recovery-codes-saved", { code: wrong });
    assert.deepEqual([answer.status, answer.body.error], [403, "wrong-code"]);
  }
  assert.deepEqual(await account(browser), { left: 10, total: 10, saved: false });
  const typed = (codes[3] ?? "").toLowerCase().replaceAll("-", "  ");
  assert.equal((await browser.post("recovery-codes-saved", { code: typed })).status, 200);
  assert.deepEqual(await account(browser), { left: 10, total: 10, saved: true });

  // What is kept and what is logged is no code.
  assert.ok(codes.every((code) => !logged(app).includes(code)));
  await app.stop();
  for (const file of ["admin.sqlite", "admin.sqlite-wal"]) {
    let bytes = Buffer.alloc(0);
    try {
      bytes = readFileSync(path.join(app.directory, "db", file));
    } catch {
      // The log is gone after a clean end.
    }
    for (const code of codes) {
      assert.ok(!bytes.includes(code), file);
      assert.ok(!bytes.includes(code.replaceAll("-", "")), file);
    }
  }
});

test("a new set ends the old one, and is not saved until one of it is typed back", async (t) => {
  const app = await startAdmin(t);
  const { browser } = app;
  const old = await savedCodes(browser);
  const fresh = codesOf(await browser.post("recovery-codes"));
  assert.ok(fresh.every((code) => !old.includes(code)));
  assert.deepEqual(await account(browser), { left: 10, total: 10, saved: false });
  const answer = await browser.post("recovery-codes-saved", { code: old[0] });
  assert.equal(answer.body.error, "wrong-code", "an old code is no code any more");
  const stranger = new AdminBrowser(app.url);
  const tried = await stranger.post("recover", { code: old[1], password: NEXT });
  assert.deepEqual([tried.status, tried.body.error], [403, "wrong-code"]);
  assert.equal((await stranger.signIn()).status, 200, "the password stayed");
});

test("a new set needs the password again when it was given more than five minutes ago", async (t) => {
  const time = clock();
  const app = await startAdmin(t, { nowMs: time.now });
  const { browser } = app;
  time.ahead(FRESH_MS - 1000);
  assert.equal((await browser.post("recovery-codes")).status, 200);
  time.ahead(1000);
  const late = await browser.post("recovery-codes");
  assert.deepEqual([late.status, late.body.error], [403, "reauth-needed"]);
  assert.deepEqual(
    await account(browser),
    { left: 10, total: 10, saved: false },
    "nothing changed",
  );
  const wrong = await browser.post("reauth", { password: "not the password" });
  assert.deepEqual([wrong.status, wrong.body.error], [403, "wrong-password"]);
  assert.equal((await browser.post("recovery-codes")).body.error, "reauth-needed");
  assert.equal((await browser.post("reauth", { password: PASSWORD })).status, 200);
  assert.equal((await browser.post("recovery-codes")).status, 200);
  // The proof is this session's alone.
  const other = await new AdminBrowser(app.url).mustSignIn();
  time.ahead(FRESH_MS);
  assert.equal((await browser.post("reauth", { password: PASSWORD })).status, 200);
  assert.equal((await other.post("recovery-codes")).body.error, "reauth-needed");
  // Nobody proves anything without a session.
  const stranger = new AdminBrowser(app.url);
  assert.equal((await stranger.post("reauth", { password: PASSWORD })).status, 401);
  assert.equal((await stranger.post("recovery-codes")).status, 401);
  assert.equal((await stranger.get("account")).status, 401);
  // A clock that went back is no proof either.
  time.ahead(-2 * FRESH_MS);
  assert.equal((await browser.post("recovery-codes")).body.error, "reauth-needed");
  assert.ok(!logged(app).includes(PASSWORD));
});

test("a session from before the password was ever asked again must give it first", async (t) => {
  const app = await startAdmin(t);
  const { browser } = app;
  const { cookie } = browser;
  await app.stop();
  const again = await startApp(t, { storage: openOn(app.directory), scryptCost: CHEAP });
  const kept = new AdminBrowser(again.url);
  kept.cookie = cookie;
  assert.equal((await kept.get("status")).status, 200);
  // As a file of the version before leaves it.
  again.storage.admin?.records.proveSession(1, 0);
  assert.equal((await kept.post("recovery-codes")).body.error, "reauth-needed");
  assert.equal((await kept.post("reauth", { password: PASSWORD })).status, 200);
  assert.equal((await kept.post("recovery-codes")).status, 200);
});

test("a forgotten password: one recovery code sets a new one, signs every browser out, and tells the owner", async (t) => {
  const app = await startAdmin(t);
  const { browser } = app;
  const device = new RawDevice(app.url, await app.pair());
  await device.join();
  await device.create("before.md", "written before the reset\n");
  const codes = await savedCodes(browser);
  const second = await new AdminBrowser(app.url).mustSignIn();
  const tokens = JSON.stringify(app.storage.tokens.list());

  const forgot = new AdminBrowser(app.url);
  for (const body of [{ code: codes[0], password: "short" }, { code: codes[0] }]) {
    assert.equal((await forgot.post("recover", body)).body.error, "password-short");
  }
  const wrong = await forgot.post("recover", { code: "ABCD-EFGH-JKMN-PQRS-TUVW", password: NEXT });
  assert.deepEqual([wrong.status, wrong.body.error], [403, "wrong-code"]);
  assert.equal(forgot.cookie, null);
  assert.equal((await browser.get("status")).status, 200, "a wrong code ends nothing");

  const typed = (codes[0] ?? "").toLowerCase().replaceAll("-", " ");
  const done = await forgot.post("recover", { code: typed, password: NEXT });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal((await forgot.get("status")).status, 200, "whoever did it is signed in");
  assert.equal((await browser.get("status")).status, 401);
  assert.equal((await second.get("status")).status, 401);
  assert.equal((await new AdminBrowser(app.url).signIn()).body.error, "wrong-password");
  assert.equal((await new AdminBrowser(app.url).signIn(NEXT)).status, 200);
  assert.deepEqual(await account(forgot), { left: 9, total: 10, saved: true });

  // The code is used up, and the others still work.
  const again = await new AdminBrowser(app.url).post("recover", {
    code: codes[0],
    password: PASSWORD,
  });
  assert.deepEqual([again.status, again.body.error], [403, "wrong-code"]);
  assert.equal((await new AdminBrowser(app.url).signIn(NEXT)).status, 200);
  const other = await new AdminBrowser(app.url).post("recover", {
    code: codes[1],
    password: PASSWORD,
  });
  assert.equal(other.status, 200);
  assert.equal((await forgot.get("status")).status, 401, "signed out again");

  const told = (await alerts(await new AdminBrowser(app.url).mustSignIn())).filter(
    (row) => row.kind === "password-reset",
  );
  assert.equal(told.length, 2);
  assert.equal(told[0]?.cause, "recovery-code");
  assert.ok(Math.abs(Date.parse(String(told[0]?.at)) - Date.now()) < 60_000);

  // No device noticed any of it.
  assert.equal(JSON.stringify(app.storage.tokens.list()), tokens);
  const created = await device.create("after.md", "written after the reset\n");
  assert.ok(created.result !== undefined);
  const lines = logged(app);
  assert.ok(lines.includes('"admin-password-reset"') && lines.includes('"admin-recovery-refused"'));
  for (const secret of [...codes, typed, NEXT, PASSWORD]) assert.ok(!lines.includes(secret));
});

test("two who use the same recovery code at once: one of them gets in", async (t) => {
  const app = await startAdmin(t);
  const [code] = await savedCodes(app.browser);
  const answers = await Promise.all(
    ["the first new password", "the second new password"].map((password) =>
      new AdminBrowser(app.url).post("recover", { code, password }),
    ),
  );
  assert.deepEqual(answers.map((answer) => answer.status).sort(), [200, 403]);
  assert.deepEqual(await account(await winner(app)), { left: 9, total: 10, saved: true });
});

async function winner(app: AdminApp): Promise<AdminBrowser> {
  for (const password of ["the first new password", "the second new password"]) {
    const browser = new AdminBrowser(app.url);
    if ((await browser.signIn(password)).status === 200) return browser;
  }
  throw new Error("neither password opens");
}

test("the server's code: made by the control socket alone, good once, and it sets a new password and drops the recovery codes", async (t) => {
  const app = await startAdmin(t);
  const { browser } = app;
  const device = new RawDevice(app.url, await app.pair());
  await device.join();
  await savedCodes(browser);
  const stranger = new AdminBrowser(app.url);
  const none = await stranger.post("reset", { code: "ABCD-EFGH-JKMN-PQRS", password: NEXT });
  assert.deepEqual([none.status, none.body.error], [403, "no-code"], "none was made");
  // No page makes one, signed in or not.
  for (const route of ["reset-code", "server-code"]) {
    assert.equal((await browser.post(route)).status, 404);
  }

  const made = await askControl(app.config.controlSocket, "POST", "/reset-code");
  const { code, expiresAt } = made.body as { code: string; expiresAt: string };
  assert.match(code, /^(?:[2-9A-HJKMNP-Z]{4}-){3}[2-9A-HJKMNP-Z]{4}$/);
  const left = Date.parse(expiresAt) - Date.now();
  assert.ok(left > SERVER_CODE_LIFETIME_MS - 60_000 && left <= SERVER_CODE_LIFETIME_MS);
  assert.ok(!logged(app).includes(code), "the code is in no log");
  assert.equal((await browser.get("status")).status, 200, "making one changes nothing");

  const wrong = await stranger.post("reset", { code: "ABCD-EFGH-JKMN-PQRS", password: NEXT });
  assert.deepEqual([wrong.status, wrong.body.error], [403, "wrong-code"]);
  assert.equal(
    (await stranger.post("reset", { code, password: "short" })).body.error,
    "password-short",
  );
  const done = await stranger.post("reset", { code: code.toLowerCase(), password: NEXT });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal((await browser.get("status")).status, 401, "every other browser is signed out");
  assert.equal((await stranger.get("status")).status, 200);
  assert.deepEqual(await account(stranger), { left: 0, total: 10, saved: false });
  // Whoever did it just proved itself, so the new set is made without another question.
  assert.equal(codesOf(await stranger.post("recovery-codes")).length, 10);
  assert.equal((await new AdminBrowser(app.url).signIn()).body.error, "wrong-password");
  assert.equal((await new AdminBrowser(app.url).signIn(NEXT)).status, 200);

  const again = await new AdminBrowser(app.url).post("reset", { code, password: PASSWORD });
  assert.deepEqual([again.status, again.body.error], [403, "no-code"], "it worked once");
  const [told] = (await alerts(stranger)).filter((row) => row.kind === "password-reset");
  assert.equal(told?.cause, "server-code");
  const created = await device.create("after.md", "written after the reset\n");
  assert.ok(created.result !== undefined);
  const lines = logged(app);
  assert.ok(lines.includes('"admin-server-code-made"') && lines.includes('"admin-password-reset"'));
  assert.ok(!lines.includes(code) && !lines.includes(NEXT));
});

test("the server's code ends after 15 minutes, a new one ends the one before, and a restart ends it too", async (t) => {
  const time = clock();
  const app = await startAdmin(t, { nowMs: time.now });
  const first = await serverCode(app);
  time.ahead(SERVER_CODE_LIFETIME_MS);
  const late = await new AdminBrowser(app.url).post("reset", { code: first, password: NEXT });
  assert.deepEqual([late.status, late.body.error], [403, "no-code"]);

  const second = await serverCode(app);
  const third = await serverCode(app);
  assert.notEqual(second, third);
  const old = await new AdminBrowser(app.url).post("reset", { code: second, password: NEXT });
  assert.deepEqual([old.status, old.body.error], [403, "wrong-code"]);
  time.ahead(SERVER_CODE_LIFETIME_MS - 1000);
  await app.stop();
  const again = await startApp(t, { storage: openOn(app.directory), scryptCost: CHEAP });
  const after = await new AdminBrowser(again.url).post("reset", { code: third, password: NEXT });
  assert.deepEqual([after.status, after.body.error], [403, "no-code"]);
  assert.equal((await new AdminBrowser(again.url).signIn()).status, 200, "the password stayed");
});

test("the server's code by itself: in force for its time, once, and nothing typed is right without one", () => {
  let now = 0;
  const codes = new ServerCode(() => now);
  assert.equal(codes.check("ABCD-EFGH-JKMN-PQRS"), "none");
  const { code, untilMs } = codes.make();
  assert.equal(untilMs, SERVER_CODE_LIFETIME_MS);
  assert.equal(codes.check(""), "wrong");
  assert.equal(codes.check(null), "wrong");
  assert.equal(codes.check(code.replaceAll("-", " ").toLowerCase()), "ok");
  now = SERVER_CODE_LIFETIME_MS - 1;
  assert.equal(codes.check(code), "ok");
  now += 1;
  assert.equal(codes.check(code), "none");
  const next = codes.make();
  codes.end();
  assert.equal(codes.check(next.code), "none");
});

test("no code is made while there is no admin, and none after the admin's data is gone", async (t) => {
  const app = await startFresh(t);
  const refused = await askControl(app.config.controlSocket, "POST", "/reset-code");
  assert.deepEqual([refused.status, refused.body], [409, { error: "first-start" }]);
  const stranger = new AdminBrowser(app.url);
  for (const route of ["recover", "reset"]) {
    const answer = await stranger.post(route, { code: "ABCD-EFGH-JKMN-PQRS", password: NEXT });
    assert.deepEqual([answer.status, answer.body.error], [409, "first-start"], route);
  }
  const plain = await startApp(t);
  const none = await askControl(plain.config.controlSocket, "POST", "/reset-code");
  assert.deepEqual([none.status, none.body], [409, { error: "no-admin-page" }]);
});

test("wrong tries get slower together: the password, a recovery code and the server's code share one count", async (t) => {
  const time = clock();
  const app = await startFresh(t, { env: PROXY, nowMs: time.now });
  const owner = new AdminBrowser(app.url, through("198.51.100.1"));
  await owner.post("setup", { code: app.app.admin?.setupCode(), password: PASSWORD });
  const codes = await savedCodes(owner);
  const real = await serverCode(app);
  const thief = new AdminBrowser(app.url, through("203.0.113.7"));
  const wrongCode = "ABCD-EFGH-JKMN-PQRS-TUVW";
  const tries = [
    () => thief.signIn("not the password"),
    () => thief.post("recover", { code: wrongCode, password: NEXT }),
    () => thief.post("reset", { code: "ABCD-EFGH-JKMN-PQRS", password: NEXT }),
    () => thief.signIn("not the password either"),
    () => thief.post("recover", { code: wrongCode, password: NEXT }),
  ];
  assert.equal(tries.length, FREE_TRIES);
  for (const attempt of tries) assert.equal((await attempt()).status, 403);
  // From here on every way waits, with what is right too.
  for (const attempt of [
    () => thief.signIn(),
    () => thief.post("recover", { code: codes[0], password: NEXT }),
    () => thief.post("reset", { code: real, password: NEXT }),
  ]) {
    const answer = await attempt();
    assert.deepEqual([answer.status, answer.body.error], [429, "rate-limited"]);
    assert.ok(Number(answer.headers["retry-after"]) >= 1);
  }
  // Nothing was used up by a try that was never looked at, and the owner is not kept out.
  assert.equal((await owner.get("status")).status, 200);
  assert.deepEqual(await account(owner), { left: 10, total: 10, saved: true });
  assert.equal((await new AdminBrowser(app.url, through("198.51.100.1")).signIn()).status, 200);
  // No lock is for good: after the wait the right code opens.
  time.ahead(LONGEST_WAIT_MS);
  const opened = await thief.post("recover", { code: codes[0], password: NEXT });
  assert.equal(opened.status, 200);
  const lines = logged(app);
  for (const name of ["admin-recovery-refused", "admin-server-code-refused"]) {
    assert.ok(lines.includes(`"${name}"`), name);
  }
});

test("the password asked again counts as a try too", async (t) => {
  const app = await startAdmin(t);
  const { browser } = app;
  for (let i = 0; i < FREE_TRIES; i++) {
    assert.equal((await browser.post("reauth", { password: `guess ${i} of them` })).status, 403);
  }
  assert.equal((await browser.post("reauth", { password: PASSWORD })).status, 429);
  assert.equal((await browser.get("status")).status, 200, "the session itself goes on");
});

test("nothing of it is taken over plain HTTP from the network", async (t) => {
  const app = await startFresh(t, { env: { ...PROXY, ITSYNCS_ALLOW_PLAIN_HTTP: "yes" } });
  const plain = new AdminBrowser(app.url, {
    ...through("203.0.113.7"),
    "x-forwarded-proto": "http",
  });
  for (const route of ["recover", "reset", "reauth", "recovery-codes", "recovery-codes-saved"]) {
    const answer = await plain.post(route, { code: "ABCD-EFGH-JKMN-PQRS", password: NEXT });
    assert.deepEqual([answer.status, answer.body.error], [403, "https-required"], route);
  }
});
