/**
 * The authenticator app over real HTTP: its codes, turning it on, signing in with it, the ways back
 * in when it or the password is lost, turning it off, and a clock that is wrong.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import {
  base32,
  codeAt,
  FAR_STEPS,
  findSteps,
  SETUP_MS,
  STEP_MS,
  setupOf,
  stepOf,
  typedDigits,
} from "#src/admin/authenticator.js";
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
const PROXY = { ITSYNCS_TRUSTED_PROXIES: "127.0.0.1" };
const through = (address: string): Record<string, string> => ({
  host: "notes.example.com",
  "x-forwarded-for": address,
  "x-forwarded-proto": "https",
});

/** A clock that stands still, so a test says which 30 seconds it is in. */
function clock(): { now: () => number; ahead: (ms: number) => void } {
  let now = Date.UTC(2026, 11, 3, 12, 0, 7);
  return {
    now: () => now,
    ahead: (ms) => {
      now += ms;
    },
  };
}
type Clock = ReturnType<typeof clock>;

/** Written apart from the server's own, as an app would read the key. */
function secretOf(key: string): Buffer {
  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const letter of key) bits += letters.indexOf(letter).toString(2).padStart(5, "0");
  const bytes = bits.match(/.{8}/g) ?? [];
  return Buffer.from(bytes.map((byte) => Number.parseInt(byte, 2)));
}

/** What the app shows, `steps` half-minutes from now. */
const shown = (key: string, time: Clock, steps = 0): string =>
  codeAt(secretOf(key), stepOf(time.now()) + steps);

/** Six digits that are the code of no time the server looks at. */
function wrong(key: string, time: Clock, n = 0): string {
  for (let guess = 111_111 + n * 7919; ; guess++) {
    const code = String(guess % 1_000_000).padStart(6, "0");
    if (findSteps(secretOf(key), code, time.now(), true).kind === "none") return code;
  }
}

/** Refused as a code of another app is: wrong, or by chance one of another time. */
function assertNoCode(answer: RawAnswer): void {
  assert.equal(answer.status, 403);
  assert.ok(["wrong-code", "other-time"].includes(`${answer.body.error}`));
}

const said = (answer: RawAnswer): unknown[] => [answer.status, answer.body.error];
const logged = (app: AdminApp): string => app.lines.join("");
const account = async (browser: AdminBrowser): Promise<Record<string, unknown>> =>
  (await browser.get("account")).body.authenticator as Record<string, unknown>;
const codesLeft = async (browser: AdminBrowser): Promise<unknown> =>
  ((await browser.get("account")).body.recoveryCodes as Record<string, unknown>).left;
const alerts = async (browser: AdminBrowser): Promise<Record<string, unknown>[]> =>
  (await browser.get("alerts")).body.rows as Record<string, unknown>[];

async function savedCodes(browser: AdminBrowser): Promise<string[]> {
  const made = await browser.post("recovery-codes");
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const codes = made.body.codes as string[];
  assert.equal((await browser.post("recovery-codes-saved", { code: codes[0] })).status, 200);
  return codes;
}

/** Turns the authenticator on as the page does, and goes on to the next half-minute. */
async function turnOn(browser: AdminBrowser, time: Clock): Promise<string> {
  const setup = await browser.post("authenticator-setup");
  assert.equal(setup.status, 200, JSON.stringify(setup.body));
  const key = setup.body.key as string;
  const on = await browser.post("authenticator-on", { authenticator: shown(key, time) });
  assert.equal(on.status, 200, JSON.stringify(on.body));
  time.ahead(STEP_MS);
  return key;
}

interface Ready {
  readonly app: AdminApp;
  readonly time: Clock;
  readonly browser: AdminBrowser;
  readonly codes: string[];
  readonly key: string;
}

/** A server whose owner saved recovery codes and turned the authenticator on. */
async function withAuthenticator(
  t: Parameters<typeof startAdmin>[0],
  env: Record<string, string> = {},
): Promise<Ready> {
  const time = clock();
  const app = await startAdmin(t, { nowMs: time.now, env });
  const { browser } = app;
  const codes = await savedCodes(browser);
  const key = await turnOn(browser, time);
  return { app, time, browser, codes, key };
}

test("the codes are those of RFC 4226 and RFC 6238", () => {
  const secret = Buffer.from("12345678901234567890", "ascii");
  // RFC 4226, appendix D.
  const counted = [
    "755224",
    "287082",
    "359152",
    "969429",
    "338314",
    "254676",
    "287922",
    "162583",
    "399871",
    "520489",
  ];
  counted.forEach((code, count) => {
    assert.equal(codeAt(secret, count), code, `count ${count}`);
  });
  // RFC 6238, appendix B: the seconds, and the code of 8 digits with SHA-1, SHA-256 and SHA-512.
  const timed: readonly (readonly [number, string, string, string])[] = [
    [59, "94287082", "46119246", "90693936"],
    [1111111109, "07081804", "68084774", "25091201"],
    [1111111111, "14050471", "67062674", "99943326"],
    [1234567890, "89005924", "91819424", "93441116"],
    [2000000000, "69279037", "90698825", "38618901"],
    [20000000000, "65353130", "77737706", "47863826"],
  ];
  const secret256 = Buffer.from("12345678901234567890123456789012", "ascii");
  const secret512 = Buffer.from(`${"1234567890".repeat(6)}1234`, "ascii");
  for (const [seconds, sha1, sha256, sha512] of timed) {
    const step = stepOf(seconds * 1000);
    assert.equal(step, Math.floor(seconds / 30));
    assert.equal(codeAt(secret, step, 8), sha1, `${seconds}`);
    assert.equal(codeAt(secret256, step, 8, "sha256"), sha256, `${seconds}`);
    assert.equal(codeAt(secret512, step, 8, "sha512"), sha512, `${seconds}`);
    // What the server asks for: the last six of them.
    assert.equal(codeAt(secret, step), sha1.slice(2), `${seconds}`);
  }
});

test("a key is typed as base32, and the link names the server", () => {
  // RFC 4648, section 10.
  const vectors: Readonly<Record<string, string>> = {
    "": "",
    f: "MY",
    fo: "MZXQ",
    foo: "MZXW6",
    foob: "MZXW6YQ",
    fooba: "MZXW6YTB",
    foobar: "MZXW6YTBOI",
  };
  for (const [plain, coded] of Object.entries(vectors)) {
    assert.equal(base32(Buffer.from(plain, "ascii")), coded);
  }
  const secret = Buffer.from("12345678901234567890", "ascii");
  const setup = setupOf(secret, "notes.example.com:8443");
  assert.equal(setup.key, "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
  assert.deepEqual(secretOf(setup.key), secret);
  assert.equal(setup.name, "notes.example.com:8443");
  assert.equal(
    setup.link,
    "otpauth://totp/ItSyncs:notes.example.com%3A8443?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=ItSyncs",
  );
  const link = new URL(setup.link);
  assert.equal(link.searchParams.get("issuer"), "ItSyncs");
  assert.equal(link.searchParams.get("secret"), setup.key);
});

test("six digits are taken with or without spaces, and nothing else is a code", () => {
  assert.equal(typedDigits("123456"), "123456");
  assert.equal(typedDigits(" 123 456 "), "123456");
  assert.equal(typedDigits("123-456"), "123456");
  assert.equal(typedDigits("000000"), "000000");
  for (const none of ["", "12345", "1234567", "12345a", "１２３４５６", 123456, null, undefined]) {
    assert.equal(typedDigits(none), null, `${none}`);
  }
  assert.equal(typedDigits(`1${" ".repeat(30)}23456`), null, "too long to be typed");
});

test("the code of now and one each side are near, further ones are of another time, the rest is none", () => {
  const secret = Buffer.from("12345678901234567890", "ascii");
  const now = 1_800_000_000_000;
  const at = (steps: number): string => codeAt(secret, stepOf(now) + steps);
  for (const steps of [-1, 0, 1]) {
    const found = findSteps(secret, at(steps), now, true);
    assert.equal(found.kind, "near");
    assert.ok(found.kind === "near" && found.steps.includes(stepOf(now) + steps));
  }
  for (const steps of [-2, 2, -40, 40, -FAR_STEPS, FAR_STEPS]) {
    assert.deepEqual(findSteps(secret, at(steps), now, true), {
      kind: "far",
      step: stepOf(now) + steps,
    });
    assert.deepEqual(findSteps(secret, at(steps), now, false), { kind: "none" }, "not asked for");
  }
  // 15 hours each side, and no further.
  assert.equal(FAR_STEPS * STEP_MS, 15 * 60 * 60 * 1000);
  const far = findSteps(secret, at(FAR_STEPS + 1), now, true);
  assert.ok(far.kind !== "far" || far.step !== stepOf(now) + FAR_STEPS + 1);
  assert.deepEqual(findSteps(secret, "12345", now, true), { kind: "none" });
  assert.deepEqual(findSteps(secret, null, now, true), { kind: "none" });
});

test("turning it on: a fresh password, a key that is shown, and nothing changes until a code of the app is typed", async (t) => {
  const time = clock();
  const app = await startAdmin(t, { nowMs: time.now });
  const { browser } = app;
  await savedCodes(browser);
  assert.deepEqual(await account(browser), { on: false, since: null, proved: false });

  // Nobody without a session, and no session whose password was given long ago.
  const stranger = new AdminBrowser(app.url);
  for (const route of ["authenticator-setup", "authenticator-on", "authenticator-off"]) {
    assert.equal((await stranger.post(route)).status, 401, route);
  }
  assert.deepEqual(said(await browser.post("authenticator-on", { authenticator: "123456" })), [
    409,
    "no-setup",
  ]);
  time.ahead(FRESH_MS);
  assert.deepEqual(said(await browser.post("authenticator-setup")), [403, "reauth-needed"]);
  assert.equal((await browser.post("reauth", { password: PASSWORD })).status, 200);

  const setup = await browser.post("authenticator-setup");
  assert.equal(setup.status, 200);
  const key = setup.body.key as string;
  assert.match(key, /^[A-Z2-7]{32}$/, "160 bits, as an app takes them");
  assert.equal(setup.body.replaces, false);
  assert.equal(setup.body.name, new URL(app.url).host, "the address the browser shows");
  const link = new URL(setup.body.link as string);
  assert.equal(link.protocol, "otpauth:");
  assert.equal(link.host, "totp");
  assert.equal(decodeURIComponent(link.pathname), `/ItSyncs:${new URL(app.url).host}`);
  assert.equal(link.searchParams.get("secret"), key);

  // Shown is not on: the password alone still signs in.
  assert.deepEqual(await account(browser), { on: false, since: null, proved: false });
  assert.equal((await new AdminBrowser(app.url).signIn()).status, 200);
  const guess = { authenticator: wrong(key, time) };
  assert.deepEqual(said(await browser.post("authenticator-on", guess)), [403, "wrong-code"]);
  for (const none of ["", "12345", 123456, null]) {
    const answer = await browser.post("authenticator-on", { authenticator: none });
    assert.deepEqual(said(answer), [403, "wrong-code"]);
  }
  assert.deepEqual(await account(browser), { on: false, since: null, proved: false });

  // The code of the app, typed as an app shows it.
  const typed = shown(key, time).replace(/^(...)/, "$1 ");
  assert.equal((await browser.post("authenticator-on", { authenticator: typed })).status, 200);
  assert.deepEqual(await account(browser), {
    on: true,
    since: new Date(time.now()).toISOString(),
    proved: true,
  });
  assert.deepEqual(said(await browser.post("authenticator-on", { authenticator: typed })), [
    409,
    "no-setup",
  ]);
  const told = (await alerts(browser)).filter((row) => row.kind === "authenticator-on");
  assert.equal(told.length, 1);
  assert.equal(told[0]?.at, new Date(time.now()).toISOString());

  // The code that turned it on is used up, and the password alone opens nothing any more.
  const next = new AdminBrowser(app.url);
  assert.deepEqual(said(await next.signIn()), [403, "authenticator-needed"]);
  assert.deepEqual(
    said(await next.post("sign-in", { password: PASSWORD, authenticator: shown(key, time) })),
    [403, "wrong-code"],
  );
  assert.equal(next.cookie, null);

  // What is logged is no key and no code.
  const lines = logged(app);
  assert.ok(lines.includes('"admin-authenticator-on"'));
  for (const secret of [key, typed, shown(key, time), PASSWORD]) {
    assert.ok(!lines.includes(secret), secret);
  }
});

test("a key that was shown waits half an hour, and a newer one takes its place", async (t) => {
  const time = clock();
  const app = await startAdmin(t, { nowMs: time.now });
  const { browser } = app;
  const first = (await browser.post("authenticator-setup")).body.key as string;
  const second = (await browser.post("authenticator-setup")).body.key as string;
  assert.notEqual(first, second);
  // Only the key that was shown last.
  assertNoCode(await browser.post("authenticator-on", { authenticator: shown(first, time) }));
  time.ahead(SETUP_MS);
  assert.equal((await browser.post("reauth", { password: PASSWORD })).status, 200);
  assert.deepEqual(
    said(await browser.post("authenticator-on", { authenticator: shown(second, time) })),
    [409, "no-setup"],
  );
  // Another session cannot finish what this one began.
  const third = (await browser.post("authenticator-setup")).body.key as string;
  const other = await new AdminBrowser(app.url).mustSignIn();
  assert.deepEqual(
    said(await other.post("authenticator-on", { authenticator: shown(third, time) })),
    [409, "no-setup"],
  );
  // The code is asked with a fresh password as well.
  time.ahead(FRESH_MS);
  assert.deepEqual(
    said(await browser.post("authenticator-on", { authenticator: shown(third, time) })),
    [403, "reauth-needed"],
  );
  assert.equal((await browser.post("reauth", { password: PASSWORD })).status, 200);
  assert.equal(
    (await browser.post("authenticator-on", { authenticator: shown(third, time) })).status,
    200,
    "the key waited while the password was typed",
  );
});

test("signing in: the password, then the code. A code works once, and none from before it", async (t) => {
  const { app, time, key } = await withAuthenticator(t);
  const device = new RawDevice(app.url, await app.pair());
  await device.join();

  // A stranger hears the same with the authenticator on as without it.
  const plain = await startAdmin(t);
  const here = await new AdminBrowser(app.url).signIn("not the password");
  const there = await new AdminBrowser(plain.url).signIn("not the password");
  assert.deepEqual(said(here), [403, "wrong-password"]);
  assert.deepEqual([here.status, here.text], [there.status, there.text]);
  const guess = { password: "not the password", authenticator: shown(key, time) };
  const guessed = await new AdminBrowser(app.url).post("sign-in", guess);
  assert.deepEqual([guessed.status, guessed.text], [there.status, there.text]);

  const browser = new AdminBrowser(app.url);
  const first = await browser.signIn();
  assert.deepEqual(said(first), [403, "authenticator-needed"]);
  assert.equal(browser.cookie, null, "the password alone begins nothing");
  assert.equal((await browser.get("status")).status, 401);

  const code = shown(key, time);
  const done = await browser.post("sign-in", { password: PASSWORD, authenticator: code });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal((await browser.get("status")).status, 200);
  assert.equal((await account(browser)).proved, true);

  // The same code again, by whoever saw it typed.
  const again = { password: PASSWORD, authenticator: code };
  assert.deepEqual(said(await new AdminBrowser(app.url).post("sign-in", again)), [
    403,
    "wrong-code",
  ]);
  // A phone that is half a minute ahead is right, and then the code of now is one from before.
  const ahead = { password: PASSWORD, authenticator: shown(key, time, 1) };
  assert.equal((await new AdminBrowser(app.url).post("sign-in", ahead)).status, 200);
  const before = { password: PASSWORD, authenticator: shown(key, time, 0) };
  assert.deepEqual(said(await new AdminBrowser(app.url).post("sign-in", before)), [
    403,
    "wrong-code",
  ]);
  time.ahead(3 * STEP_MS);
  // And one that is half a minute behind.
  const behind = { password: PASSWORD, authenticator: shown(key, time, -1) };
  assert.equal((await new AdminBrowser(app.url).post("sign-in", behind)).status, 200);
  time.ahead(STEP_MS);

  // Two at once with one code: one of them gets in.
  const both = { password: PASSWORD, authenticator: shown(key, time) };
  const answers = await Promise.all(
    [1, 2].map(() => new AdminBrowser(app.url).post("sign-in", both)),
  );
  assert.deepEqual(answers.map((answer) => answer.status).sort(), [200, 403]);

  // No device noticed any of it.
  const created = await device.create("after.md", "written with the authenticator on\n");
  assert.ok(created.result !== undefined);
  const lines = logged(app);
  assert.ok(lines.includes('"admin-authenticator-refused"'));
  assert.ok(!lines.includes(key) && !lines.includes(code));
});

test("the secret is kept by the server: it works after a restart, and a key that was only shown does not", async (t) => {
  const { app, time, browser, key } = await withAuthenticator(t);
  const pending = (await browser.post("authenticator-setup")).body.key as string;
  const { cookie, csrf } = browser;
  await app.stop();
  const again = await startApp(t, {
    storage: openOn(app.directory),
    scryptCost: CHEAP,
    nowMs: time.now,
  });
  assert.deepEqual(said(await new AdminBrowser(again.url).signIn()), [403, "authenticator-needed"]);
  const kept = new AdminBrowser(again.url);
  kept.cookie = cookie;
  kept.csrf = csrf;
  assert.equal((await kept.get("status")).status, 200);
  assert.deepEqual(
    said(await kept.post("authenticator-on", { authenticator: shown(pending, time) })),
    [409, "no-setup"],
  );
  assert.equal((await account(kept)).proved, false, "the second proof is asked again");
  assert.deepEqual(said(await kept.post("authenticator-off")), [403, "authenticator-needed"]);
  const signIn = { password: PASSWORD, authenticator: shown(key, time) };
  assert.equal((await new AdminBrowser(again.url).post("sign-in", signIn)).status, 200);
  await again.stop();
  // In the file the key is not in letters anybody could copy from a listing.
  const bytes = Buffer.concat(
    ["admin.sqlite", "admin.sqlite-wal"].map((file) => {
      try {
        return readFileSync(path.join(app.directory, "db", file));
      } catch {
        // The log is gone after a clean end.
        return Buffer.alloc(0);
      }
    }),
  );
  assert.ok(!bytes.includes(key));
  assert.ok(bytes.includes(secretOf(key)), "it is the secret itself: the server must make codes");
});

test("wrong codes slow down like wrong passwords, a try succeeds only with both, and no lock is for good", async (t) => {
  const time = clock();
  const app = await startFresh(t, { env: PROXY, nowMs: time.now });
  const owner = new AdminBrowser(app.url, through("198.51.100.1"));
  await owner.post("setup", { code: app.app.admin?.setupCode(), password: PASSWORD });
  await savedCodes(owner);
  const key = await turnOn(owner, time);

  // Somebody who has the password and guesses the code.
  const thief = new AdminBrowser(app.url, through("203.0.113.7"));
  const guess = (n: number): string => wrong(key, time, n);
  for (let i = 0; i < FREE_TRIES; i++) {
    // The password alone in between is no try that succeeded: the count goes on.
    assert.deepEqual(said(await thief.signIn()), [403, "authenticator-needed"]);
    const answer = await thief.post("sign-in", { password: PASSWORD, authenticator: guess(i) });
    assert.equal(answer.status, 403, `try ${i}`);
  }
  // From here on it waits, with what is right too.
  const right = (): Promise<RawAnswer> =>
    thief.post("sign-in", { password: PASSWORD, authenticator: shown(key, time) });
  const waits: number[] = [];
  for (let i = 0; i < 4; i++) {
    const refused = await right();
    assert.deepEqual(said(refused), [429, "rate-limited"]);
    const wait = Number(refused.headers["retry-after"]);
    waits.push(wait);
    assert.deepEqual(said(await thief.signIn()), [429, "rate-limited"]);
    time.ahead(wait * 1000);
    const answer = await thief.post("sign-in", { password: PASSWORD, authenticator: guess(i) });
    assert.deepEqual(said(answer), [403, "wrong-code"]);
  }
  assert.deepEqual(waits, [5, 10, 20, 40], "each wait is twice the one before");
  // The owner elsewhere is not kept out, and nothing was used up.
  const home = new AdminBrowser(app.url, through("198.51.100.1"));
  const signIn = { password: PASSWORD, authenticator: shown(key, time) };
  assert.equal((await home.post("sign-in", signIn)).status, 200);
  time.ahead(STEP_MS);
  // The longest wait is 15 minutes, and after it the right code opens.
  time.ahead(LONGEST_WAIT_MS);
  assert.equal((await right()).status, 200);
  time.ahead(STEP_MS);
  // With both right the count begins anew.
  for (let i = 0; i < FREE_TRIES - 1; i++) {
    const answer = await thief.post("sign-in", { password: PASSWORD, authenticator: guess(i) });
    assert.deepEqual(said(answer), [403, "wrong-code"]);
  }
  assert.equal((await right()).status, 200);
});

test("the authenticator is lost: the password and one recovery code sign in, and the app can be set up again or turned off", async (t) => {
  const { app, time, codes, key } = await withAuthenticator(t);
  const lost = new AdminBrowser(app.url);
  // A recovery code stands in for the app, never for the password.
  const noPassword = { password: "not the password", recoveryCode: codes[1] };
  assert.deepEqual(said(await lost.post("sign-in", noPassword)), [403, "wrong-password"]);
  assert.deepEqual(said(await lost.post("sign-in", { recoveryCode: codes[1] })), [
    400,
    "malformed",
  ]);
  const wrongCode = { password: PASSWORD, recoveryCode: "ABCD-EFGH-JKMN-PQRS-TUVW" };
  assert.deepEqual(said(await lost.post("sign-in", wrongCode)), [403, "wrong-code"]);
  // And not for a code of the app that is wrong.
  const two = { password: PASSWORD, authenticator: "000000", recoveryCode: codes[1] };
  assert.deepEqual(said(await lost.post("sign-in", two)), [400, "malformed"]);
  assert.equal(lost.cookie, null);
  assert.equal(await codesLeft(await signedIn(app, key, time)), 10, "no code was used up");

  const typed = (codes[1] ?? "").toLowerCase().replaceAll("-", " ");
  const done = await lost.post("sign-in", { password: PASSWORD, recoveryCode: typed });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(await codesLeft(lost), 9);
  assert.deepEqual(await account(lost), {
    on: true,
    since: (await account(lost)).since,
    proved: true,
  });
  // The same code opens nothing a second time.
  const again = { password: PASSWORD, recoveryCode: codes[1] };
  assert.deepEqual(said(await new AdminBrowser(app.url).post("sign-in", again)), [
    403,
    "wrong-code",
  ]);
  // It is still on for everybody else.
  assert.deepEqual(said(await new AdminBrowser(app.url).signIn()), [403, "authenticator-needed"]);

  // Set up again with the proof that was just given: no code is asked a second time.
  const setup = await lost.post("authenticator-setup");
  assert.equal(setup.status, 200, JSON.stringify(setup.body));
  assert.equal(setup.body.replaces, true);
  const fresh = setup.body.key as string;
  assert.notEqual(fresh, key);
  // Until the new app shows its code, the one before is the one that counts.
  assert.equal((await signedIn(app, key, time)).cookie !== null, true);
  const on = await lost.post("authenticator-on", { authenticator: shown(fresh, time) });
  assert.equal(on.status, 200, JSON.stringify(on.body));
  time.ahead(STEP_MS);
  const old = { password: PASSWORD, authenticator: shown(key, time) };
  assertNoCode(await new AdminBrowser(app.url).post("sign-in", old));
  await signedIn(app, fresh, time);
  assert.equal(await codesLeft(lost), 9, "one code for all of it");
  const kinds = (await alerts(lost)).map((row) => row.kind);
  assert.ok(kinds.includes("authenticator-replaced"));

  // Or turned off: another browser that lost it, after the proof has grown old.
  const other = new AdminBrowser(app.url);
  assert.equal(
    (await other.post("sign-in", { password: PASSWORD, recoveryCode: codes[2] })).status,
    200,
  );
  time.ahead(FRESH_MS);
  assert.deepEqual(said(await other.post("authenticator-off")), [403, "reauth-needed"]);
  assert.equal((await other.post("reauth", { password: PASSWORD })).status, 200);
  assert.deepEqual(
    said(await other.post("authenticator-off")),
    [403, "authenticator-needed"],
    "the recovery code was given too long ago",
  );
  assert.equal((await other.post("authenticator-off", { recoveryCode: codes[3] })).status, 200);
  assert.equal(await codesLeft(other), 7);
  assert.deepEqual(await account(other), { on: false, since: null, proved: false });
  assert.equal((await new AdminBrowser(app.url).signIn()).status, 200, "the password alone again");
  const lines = logged(app);
  for (const secret of [...codes, typed, key, fresh]) assert.ok(!lines.includes(secret));
});

/** Signs in with the app, and goes on to the next half-minute. */
async function signedIn(app: { url: string }, key: string, time: Clock): Promise<AdminBrowser> {
  const browser = new AdminBrowser(app.url);
  const answer = await browser.post("sign-in", {
    password: PASSWORD,
    authenticator: shown(key, time),
  });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  time.ahead(STEP_MS);
  return browser;
}

test("turning it off or replacing it in Settings: a fresh password, and the app's code or a recovery code", async (t) => {
  const { app, time, codes, key } = await withAuthenticator(t);
  const browser = await signedIn(app, key, time);
  time.ahead(FRESH_MS);
  for (const route of ["authenticator-off", "authenticator-setup"]) {
    const body = { authenticator: shown(key, time) };
    assert.deepEqual(said(await browser.post(route, body)), [403, "reauth-needed"], route);
  }
  assert.equal((await browser.post("reauth", { password: PASSWORD })).status, 200);
  // The password alone is one proof of the two.
  for (const route of ["authenticator-off", "authenticator-setup"]) {
    assert.deepEqual(said(await browser.post(route)), [403, "authenticator-needed"], route);
    const guess = { authenticator: wrong(key, time) };
    assert.deepEqual(said(await browser.post(route, guess)), [403, "wrong-code"], route);
    const none = { recoveryCode: "ABCD-EFGH-JKMN-PQRS-TUVW" };
    assert.deepEqual(said(await browser.post(route, none)), [403, "wrong-code"], route);
  }
  assert.equal((await account(browser)).on, true);
  assert.equal(await codesLeft(browser), 10);

  // Replaced with the app's code: the new key is shown, and the old app counts until the new one does.
  const setup = await browser.post("authenticator-setup", { authenticator: shown(key, time) });
  assert.equal(setup.status, 200, JSON.stringify(setup.body));
  time.ahead(STEP_MS);
  const fresh = setup.body.key as string;
  await signedIn(app, key, time);
  assert.equal(
    (await browser.post("authenticator-on", { authenticator: shown(fresh, time) })).status,
    200,
  );
  time.ahead(STEP_MS);
  await signedIn(app, fresh, time);

  // Turned off with the code of the app.
  const off = await signedIn(app, fresh, time);
  time.ahead(FRESH_MS);
  assert.equal((await off.post("reauth", { password: PASSWORD })).status, 200);
  const answer = await off.post("authenticator-off", { authenticator: shown(fresh, time) });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal((await off.post("authenticator-off")).status, 200, "off is off");
  assert.equal((await new AdminBrowser(app.url).signIn()).status, 200);
  const told = await alerts(off);
  assert.deepEqual(
    told.filter((row) => `${row.kind}`.startsWith("authenticator-")).map((row) => row.kind),
    ["authenticator-off", "authenticator-replaced", "authenticator-on"],
    "newest first",
  );
  assert.equal(told.find((row) => row.kind === "authenticator-off")?.cause, "settings");
  assert.equal(await codesLeft(off), 10);
  assert.ok(!logged(app).includes(codes[0] ?? "-"));
});

test("wrong codes in Settings count as tries too", async (t) => {
  const { app, time, key } = await withAuthenticator(t);
  const browser = await signedIn(app, key, time);
  time.ahead(FRESH_MS);
  assert.equal((await browser.post("reauth", { password: PASSWORD })).status, 200);
  for (let i = 0; i < FREE_TRIES; i++) {
    const answer = await browser.post("authenticator-off", { authenticator: "000000" });
    assert.notEqual(answer.status, 200);
  }
  const waiting = await browser.post("authenticator-off", { authenticator: shown(key, time) });
  assert.deepEqual(said(waiting), [429, "rate-limited"]);
  assert.equal((await account(browser)).on, true);
  assert.equal((await browser.get("status")).status, 200, "the session itself goes on");
});

test("a forgotten password with the authenticator on: a recovery code and the app's code, never one of them", async (t) => {
  const { app, time, browser, codes, key } = await withAuthenticator(t);
  const plain = await startAdmin(t);
  const forgot = new AdminBrowser(app.url);
  const none = "ABCD-EFGH-JKMN-PQRS-TUVW";

  // A stranger hears the same whether the authenticator is on or not, whatever is sent.
  for (const body of [
    { code: none, password: NEXT },
    { code: none, password: NEXT, authenticator: wrong(key, time) },
    { code: none, password: NEXT, authenticator: shown(key, time) },
  ]) {
    const here = await forgot.post("recover", body);
    const there = await new AdminBrowser(plain.url).post("recover", body);
    assert.deepEqual(said(here), [403, "wrong-code"]);
    assert.deepEqual([here.status, here.text], [there.status, there.text]);
  }
  time.ahead(STEP_MS);

  // The recovery code alone: the app's code is asked for, and nothing is used up or changed.
  const alone = await forgot.post("recover", { code: codes[1], password: NEXT });
  assert.deepEqual(said(alone), [403, "authenticator-needed"]);
  // The recovery code with a wrong code of the app.
  const guess = { code: codes[1], password: NEXT, authenticator: wrong(key, time) };
  assert.deepEqual(said(await forgot.post("recover", guess)), [403, "wrong-code"]);
  // Two recovery codes are no two proofs.
  const two = { code: codes[1], password: NEXT, recoveryCode: codes[2] };
  assert.deepEqual(said(await forgot.post("recover", two)), [403, "authenticator-needed"]);
  const asApp = { code: codes[1], password: NEXT, authenticator: codes[2] };
  assert.deepEqual(said(await forgot.post("recover", asApp)), [403, "wrong-code"]);
  assert.equal(forgot.cookie, null);
  assert.equal(await codesLeft(browser), 10);
  assert.equal((await browser.get("status")).status, 200);

  // After the wait that so many wrong tries bring.
  time.ahead(STEP_MS);
  const both = { code: codes[1], password: NEXT, authenticator: shown(key, time) };
  const done = await forgot.post("recover", both);
  assert.equal(done.status, 200, JSON.stringify(done.body));
  time.ahead(STEP_MS);
  assert.equal((await browser.get("status")).status, 401, "every other browser is signed out");
  assert.equal(await codesLeft(forgot), 9);
  assert.equal((await account(forgot)).on, true, "the authenticator stays on");
  const next = { password: NEXT, authenticator: shown(key, time) };
  assert.equal((await new AdminBrowser(app.url).post("sign-in", next)).status, 200);
  const old = { password: PASSWORD, authenticator: shown(key, time) };
  assert.deepEqual(said(await new AdminBrowser(app.url).post("sign-in", old)), [
    403,
    "wrong-password",
  ]);
});

test("everything is lost: the server's code sets a new password and turns the authenticator off with it", async (t) => {
  const { app, time, browser, key } = await withAuthenticator(t);
  const device = new RawDevice(app.url, await app.pair());
  await device.join();
  const pending = (await browser.post("authenticator-setup")).body.key as string;
  const made = await askControl(app.config.controlSocket, "POST", "/reset-code");
  const { code } = made.body as { code: string };
  assert.equal((await account(browser)).on, true, "making a code changes nothing");

  const stranger = new AdminBrowser(app.url);
  const done = await stranger.post("reset", { code, password: NEXT });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual(await account(stranger), { on: false, since: null, proved: false });
  assert.equal(await codesLeft(stranger), 0);
  assert.equal((await browser.get("status")).status, 401);
  assert.equal((await new AdminBrowser(app.url).signIn(NEXT)).status, 200, "the password alone");
  // Nothing of the app that was on, or of one that was being set up, is left.
  const old = { password: NEXT, authenticator: shown(key, time) };
  assert.equal((await new AdminBrowser(app.url).post("sign-in", old)).status, 200);
  assert.deepEqual(
    said(await stranger.post("authenticator-on", { authenticator: shown(pending, time) })),
    [409, "no-setup"],
  );
  const told = await alerts(stranger);
  const off = told.find((row) => row.kind === "authenticator-off");
  assert.equal(off?.cause, "server-code");
  assert.ok(told.some((row) => row.kind === "password-reset" && row.cause === "server-code"));
  // And it can be turned on again.
  await savedCodes(stranger);
  await turnOn(stranger, time);
  assert.deepEqual(said(await new AdminBrowser(app.url).signIn(NEXT)), [
    403,
    "authenticator-needed",
  ]);
  const created = await device.create("after.md", "written after the reset\n");
  assert.ok(created.result !== undefined);
});

test("a reset with a recovery code alone turns nothing off where the authenticator is off", async (t) => {
  const time = clock();
  const app = await startAdmin(t, { nowMs: time.now });
  const codes = await savedCodes(app.browser);
  const forgot = new AdminBrowser(app.url);
  // What is typed into a field that is not needed changes nothing.
  const body = { code: codes[0], password: NEXT, authenticator: "123456" };
  assert.equal((await forgot.post("recover", body)).status, 200);
  const more = { password: NEXT, authenticator: "123456", recoveryCode: codes[1] };
  assert.equal((await new AdminBrowser(app.url).post("sign-in", more)).status, 200);
  assert.equal(await codesLeft(forgot), 9, "no code was used where none was needed");
});

test("a code of another time is never accepted, and the answer says what the server's clock shows", async (t) => {
  const { app, time, browser, codes, key } = await withAuthenticator(t);
  const serverTime = (): string => new Date(time.now()).toISOString();
  const signIn = (authenticator: string): Promise<RawAnswer> =>
    new AdminBrowser(app.url).post("sign-in", { password: PASSWORD, authenticator });

  // A phone that is ten minutes behind, and one that is an hour ahead.
  for (const steps of [-20, 120, -2, 2]) {
    const answer = await signIn(shown(key, time, steps));
    assert.deepEqual(said(answer), [403, "other-time"], `${steps}`);
    assert.deepEqual(answer.body, { error: "other-time", serverTime: serverTime() });
    assert.equal(answer.headers["set-cookie"], undefined);
  }
  // Told once, the code of a time to come never opens anything, also when its time has come.
  const early = shown(key, time, 2);
  time.ahead(2 * STEP_MS);
  assert.equal(shown(key, time), early);
  assert.deepEqual(said(await signIn(early)), [403, "wrong-code"]);
  // The half-minute after it is as good as any.
  time.ahead(STEP_MS);
  assert.equal((await signIn(shown(key, time))).status, 200);
  time.ahead(STEP_MS);
  // A code of the past that was told opens nothing either: it is from before the last one.
  assert.deepEqual(said(await signIn(shown(key, time, -6))), [403, "other-time"]);

  // It counts as a wrong try like any other.
  const lines = logged(app);
  assert.ok(lines.includes('"result":"other-time"'));

  // Somebody without any proof is told nothing of it: not at the password, not with a recovery code.
  const far = shown(key, time, -20);
  const noPassword = { password: "not the password", authenticator: far };
  assert.deepEqual(said(await new AdminBrowser(app.url).post("sign-in", noPassword)), [
    403,
    "wrong-password",
  ]);
  const noCode = { code: "ABCD-EFGH-JKMN-PQRS-TUVW", password: NEXT, authenticator: far };
  assert.deepEqual(said(await new AdminBrowser(app.url).post("recover", noCode)), [
    403,
    "wrong-code",
  ]);
  // With a recovery code that is right, the forgot form says it too, and uses nothing up.
  const withCode = { code: codes[1], password: NEXT, authenticator: far };
  const told = await new AdminBrowser(app.url).post("recover", withCode);
  assert.deepEqual(told.body, { error: "other-time", serverTime: serverTime() });
  assert.equal(await codesLeft(await signedIn(app, key, time)), 10);

  // In Settings, and while an app is set up.
  const fresh = await signedIn(app, key, time);
  assert.deepEqual(
    said(await fresh.post("authenticator-off", { authenticator: shown(key, time, 40) })),
    [403, "other-time"],
  );
  const setup = (await fresh.post("authenticator-setup")).body.key as string;
  const off = await fresh.post("authenticator-on", { authenticator: shown(setup, time, -40) });
  assert.deepEqual(off.body, { error: "other-time", serverTime: serverTime() });
  assert.equal((await account(browser)).on, true);
});

test("nothing of it is taken over plain HTTP from the network", async (t) => {
  const app = await startFresh(t, { env: { ...PROXY, ITSYNCS_ALLOW_PLAIN_HTTP: "yes" } });
  const plain = new AdminBrowser(app.url, {
    ...through("203.0.113.7"),
    "x-forwarded-proto": "http",
  });
  for (const route of ["authenticator-setup", "authenticator-on", "authenticator-off"]) {
    const answer = await plain.post(route, { authenticator: "123456" });
    assert.deepEqual(said(answer), [403, "https-required"], route);
  }
});

test("behind a proxy the entry in the app is named by the address the owner types", async (t) => {
  const time = clock();
  const app = await startFresh(t, { env: PROXY, nowMs: time.now });
  const owner = new AdminBrowser(app.url, through("198.51.100.1"));
  await owner.post("setup", { code: app.app.admin?.setupCode(), password: PASSWORD });
  const setup = await owner.post("authenticator-setup");
  assert.equal(setup.body.name, "notes.example.com");
  assert.match(`${setup.body.link}`, /^otpauth:\/\/totp\/ItSyncs:notes\.example\.com\?secret=/);
});
