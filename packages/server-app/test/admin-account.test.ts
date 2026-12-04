/** The admin's account over real HTTP: the first start, guessing, sessions, and other sites. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { test } from "node:test";
import { SESSION_PER_MINUTE, SETUP_PER_MINUTE } from "#src/admin/api.js";
import {
  CHECKS_WAITING,
  PASSWORD_MAX_BYTES,
  Passwords,
  passwordProblem,
} from "#src/admin/passwords.js";
import {
  ABSOLUTE_MS,
  GRACE_MS,
  IDLE_MS,
  MOST_SESSIONS,
  ROTATE_MS,
  SECURE_COOKIE,
} from "#src/admin/sessions.js";
import { SETUP_LIFETIME_MS } from "#src/admin/setup-code.js";
import {
  ACCOUNT_PER_MINUTE,
  FREE_TRIES,
  LONGEST_WAIT_MS,
  LoginThrottle,
} from "#src/admin/throttle.js";
import { askControl } from "#src/control.js";
import { ANONYMOUS_IN_FLIGHT, SMALL_BODY_BYTES } from "#src/http/limits.js";
import {
  type AdminApp,
  AdminBrowser,
  CHEAP,
  cookieHeader,
  PASSWORD,
  raw,
  startAdmin,
  startFresh,
} from "./support/admin.js";
import { startApp, until } from "./support/app.js";
import { openOn } from "./support/disk.js";

const PROXY = { ITSYNCS_TRUSTED_PROXIES: "127.0.0.1" };
const through = (address: string, proto = "https"): Record<string, string> => ({
  host: "notes.example.com",
  "x-forwarded-for": address,
  "x-forwarded-proto": proto,
});
const stateOf = async (browser: AdminBrowser): Promise<unknown> =>
  (await browser.get("session")).body.state;

function clock(): { now: () => number; ahead: (ms: number) => void } {
  let extra = 0;
  return {
    now: () => Date.now() + extra,
    ahead: (ms) => {
      extra += ms;
    },
  };
}

/** Everything the server wrote, to look for what must not be there. */
const logged = (app: AdminApp): string => app.lines.join("");

test("the first start: the code is in the log once, makes one admin, and is then dead", async (t) => {
  const app = await startFresh(t);
  const { browser } = app;
  const code = app.app.admin?.setupCode() ?? "";
  assert.match(code, /^(?:[2-9A-HJKMNP-Z]{4}-){3}[2-9A-HJKMNP-Z]{4}$/, "16 of 31 letters: 79 bits");
  assert.equal(logged(app).split(code).length, 2);
  const told = await askControl(app.config.controlSocket, "GET", "/setup-code");
  assert.equal((told.body as { code: string }).code, code);

  const first = await browser.get("session");
  assert.deepEqual(first.body, {
    state: "first-start",
    command: "itsyncs setup-code",
    runsIn: "direct",
    withData: false,
    secure: true,
    address: null,
  });
  assert.equal((await browser.get("status")).status, 401);
  assert.equal((await browser.get("status")).body.error, "first-start");
  assert.equal((await browser.signIn()).body.error, "first-start");

  assert.equal((await browser.post("setup-check", { code: "WRONG" })).body.error, "wrong");
  assert.equal((await browser.post("setup-check", { code: 5 })).body.error, "wrong");
  const typed = code.replaceAll("-", " ").toLowerCase();
  const checked = await browser.post("setup-check", { code: typed });
  assert.equal(checked.status, 200);
  assert.equal(checked.headers["set-cookie"], undefined, "no cookie before there is an admin");
  assert.equal(
    (await browser.post("setup", { code, password: "short" })).body.error,
    "password-short",
  );
  const made = await browser.post("setup", { code, password: PASSWORD });
  assert.equal(made.status, 200);
  assert.equal(await stateOf(browser), "signed-in");

  assert.equal(app.app.admin?.setupCode(), null);
  assert.equal((await askControl(app.config.controlSocket, "GET", "/setup-code")).status, 404);
  const again = new AdminBrowser(app.url);
  assert.equal(
    (await again.post("setup", { code, password: "another password" })).body.error,
    "already-used",
  );
  assert.equal((await again.post("setup-check", { code })).body.error, "already-used");
  assert.ok(!logged(app).includes(PASSWORD));
});

test("two who finish the first start at once: one of them is the admin", async (t) => {
  const app = await startFresh(t);
  const code = app.app.admin?.setupCode();
  const answers = await Promise.all(
    ["first password!", "second password!"].map((password) =>
      new AdminBrowser(app.url).post("setup", { code, password }),
    ),
  );
  assert.deepEqual(answers.map((answer) => answer.status).sort(), [200, 409]);
});

test("the code ends after 30 minutes, and a restart makes a new one only while there is no admin", async (t) => {
  const time = clock();
  const app = await startFresh(t, { nowMs: time.now });
  const code = app.app.admin?.setupCode() ?? "";
  time.ahead(SETUP_LIFETIME_MS);
  assert.equal(app.app.admin?.setupCode(), null);
  assert.equal((await app.browser.post("setup-check", { code })).body.error, "expired");
  await app.stop();
  const again = await startApp(t, { storage: openOn(app.directory), scryptCost: CHEAP });
  const fresh = again.app.admin?.setupCode() ?? "";
  assert.notEqual(fresh, code);
  const browser = new AdminBrowser(again.url);
  assert.equal((await browser.post("setup", { code, password: PASSWORD })).body.error, "wrong");
  assert.equal((await browser.post("setup", { code: fresh, password: PASSWORD })).status, 200);
  await again.stop();
  const third = await startApp(t, { storage: openOn(app.directory), scryptCost: CHEAP });
  assert.equal(third.app.admin?.setupCode(), null);
  assert.ok(!third.lines.join("").includes("setup-code"));
  assert.equal((await new AdminBrowser(third.url).signIn()).status, 200);
});

test("the setup code cannot be guessed fast", async (t) => {
  const app = await startFresh(t);
  const answers = [];
  for (let i = 0; i < SETUP_PER_MINUTE + 3; i++) {
    answers.push((await app.browser.post("setup-check", { code: `CODE-${i}` })).body.error);
  }
  assert.deepEqual(answers.slice(0, SETUP_PER_MINUTE), Array(SETUP_PER_MINUTE).fill("wrong"));
  assert.deepEqual(answers.slice(SETUP_PER_MINUTE), Array(3).fill("too-many-tries"));
  const right = { code: app.app.admin?.setupCode(), password: PASSWORD };
  assert.equal((await app.browser.post("setup", right)).status, 429);
});

test("nothing secret is taken over plain HTTP from the network", async (t) => {
  const app = await startFresh(t, {
    env: {
      ...PROXY,
      ITSYNCS_ALLOW_PLAIN_HTTP: "yes",
      ITSYNCS_PUBLIC_URL: "https://notes.example.com",
    },
  });
  const code = app.app.admin?.setupCode();
  const plain = new AdminBrowser(app.url, through("203.0.113.7", "http"));
  const open = await plain.get("session");
  assert.equal(open.status, 200);
  assert.equal(open.body.secure, false);
  for (const [route, body] of [
    ["setup-check", { code }],
    ["setup", { code, password: PASSWORD }],
    ["sign-in", { password: PASSWORD }],
    ["password", { current: PASSWORD, password: PASSWORD }],
  ] as const) {
    const answer = await plain.post(route, body);
    assert.deepEqual([answer.status, answer.body.error], [403, "https-required"], route);
  }
  // A cookie that travelled over plain HTTP opens nothing either.
  const safe = new AdminBrowser(app.url, through("203.0.113.7"));
  assert.equal((await safe.post("setup", { code, password: PASSWORD })).status, 200);
  plain.cookie = safe.cookie;
  assert.equal((await plain.get("status")).body.error, "https-required");
  assert.equal((await plain.get("session")).body.state, "signed-out");
  // A header nobody trusted put there is no HTTPS.
  const bare = await startFresh(t);
  const lying = new AdminBrowser(bare.url, through("203.0.113.7"));
  assert.equal((await lying.get("status")).body.error, "https-required");
});

test("the cookie over HTTPS is Secure, HttpOnly, Strict and of this host alone", async (t) => {
  const app = await startFresh(t, { env: PROXY });
  const browser = new AdminBrowser(app.url, through("203.0.113.7"));
  const code = app.app.admin?.setupCode();
  const made = await browser.post("setup", { code, password: PASSWORD });
  const [cookie = ""] = made.headers["set-cookie"] ?? [];
  assert.match(cookie, new RegExp(`^${SECURE_COOKIE}=[A-Za-z0-9_-]{43};`));
  for (const part of ["Path=/", "HttpOnly", "SameSite=Strict", "Secure"]) {
    assert.ok(cookie.split("; ").includes(part), part);
  }
  assert.doesNotMatch(cookie, /domain/i);
  assert.equal(made.headers["strict-transport-security"], "max-age=31536000");
  assert.equal(made.headers["cache-control"], "no-store");
  // What is kept is not what opens the session.
  const secret = cookie.slice(cookie.indexOf("=") + 1, cookie.indexOf(";"));
  await app.stop();
  for (const file of ["admin.sqlite", "admin.sqlite-wal"]) {
    let bytes = Buffer.alloc(0);
    try {
      bytes = readFileSync(path.join(app.directory, "db", file));
    } catch {
      // The log is gone after a clean end.
    }
    assert.ok(!bytes.includes(secret), file);
    assert.ok(!bytes.includes(PASSWORD), file);
  }
  assert.ok(!logged(app).includes(secret));
});

test("a wrong password is refused, and a right one signs in", async (t) => {
  const app = await startAdmin(t);
  const other = new AdminBrowser(app.url);
  assert.equal(await stateOf(other), "signed-out");
  for (const password of ["", 5, null, "x".repeat(5000)]) {
    assert.equal((await other.post("sign-in", { password })).body.error, "malformed");
  }
  assert.equal((await other.signIn(`${PASSWORD}!`)).body.error, "wrong-password");
  assert.equal(other.cookie, null);
  assert.equal((await other.signIn()).status, 200);
  assert.equal((await other.get("status")).status, 200);
  const lines = logged(app);
  assert.ok(lines.includes('"admin-password-refused"') && lines.includes('"admin-signed-in"'));
  assert.ok(!lines.includes(PASSWORD));
});

test("a password is the same however its letters were written, and never cut off", async () => {
  const passwords = new Passwords(CHEAP);
  const kept = (await passwords.hash("café café café")) ?? "";
  assert.match(kept, /^scrypt\$1024\$8\$1\$/);
  assert.equal(await passwords.matches("café café café", kept), true);
  assert.equal(await passwords.matches("café café cafe", kept), false);
  assert.notEqual(kept, await passwords.hash("café café café"), "salted");
  assert.equal(passwordProblem("12345678901"), "password-short");
  assert.equal(passwordProblem("123456789012"), null);
  assert.equal(passwordProblem("\u{1f511}".repeat(6)), "password-short");
  assert.equal(passwordProblem("x".repeat(1025)), "password-long");
  // What was kept with another cost still opens.
  assert.equal(
    await new Passwords({ N: 2 ** 11, r: 8, p: 1 }).matches("café café café", kept),
    true,
  );
});

test("only a few checks wait, and they run one after another", async () => {
  const passwords = new Passwords(CHEAP);
  const all = Array.from({ length: CHECKS_WAITING + 5 }, () => passwords.hash("a long password"));
  assert.equal(all.filter((one) => one === null).length, 5);
  await passwords.idle();
  assert.ok(passwords.hash("a long password") !== null);
  await passwords.idle();
});

test("guessing from one address: a growing wait, also for tries sent at once", async (t) => {
  const time = clock();
  const app = await startFresh(t, { env: PROXY, nowMs: time.now });
  const owner = new AdminBrowser(app.url, through("198.51.100.1"));
  const code = app.app.admin?.setupCode();
  await owner.post("setup", { code, password: PASSWORD });
  const thief = new AdminBrowser(app.url, through("203.0.113.7"));
  const answers = await Promise.all(
    Array.from({ length: 30 }, (_, i) => thief.signIn(`guess number ${i}`)),
  );
  const count = (status: number): number => answers.filter((a) => a.status === status).length;
  assert.equal(count(403), FREE_TRIES, "these were checked");
  // A few find the line of checks full, the others must wait. None of them was checked.
  assert.equal(count(429) + count(503), 30 - FREE_TRIES);
  assert.ok(count(429) > 0);
  const now = await thief.signIn();
  assert.equal(now.status, 429, "the right password must wait too");
  assert.ok(Number(now.headers["retry-after"]) >= 1);
  // Another address is not kept out by it.
  assert.equal((await new AdminBrowser(app.url, through("198.51.100.1")).signIn()).status, 200);
  time.ahead(LONGEST_WAIT_MS);
  assert.equal((await thief.signIn("wrong again and again")).status, 403);
  assert.equal((await thief.signIn()).status, 429);
});

test("guessing from many addresses: the account has a limit, and the owner's own address is free of it", () => {
  let now = 0;
  const throttle = new LoginThrottle(() => now);
  assert.equal(throttle.take("owner"), 0);
  throttle.succeeded("owner");
  let checked = 0;
  for (let i = 0; i < 500; i++) if (throttle.take(`a${i}`) === 0) checked++;
  assert.ok(checked <= ACCOUNT_PER_MINUTE, `${checked}`);
  assert.equal(throttle.take("owner"), 0);
  // Over a whole day, with every address new.
  checked = 0;
  for (let minute = 0; minute < 24 * 60; minute++) {
    now += 60_000;
    for (let i = 0; i < 40; i++) if (throttle.take(`b${minute}-${i}`) === 0) checked++;
  }
  assert.ok(checked <= ACCOUNT_PER_MINUTE * 24 * 60 + ACCOUNT_PER_MINUTE, `${checked}`);
  // One address over a day: one try in 15 minutes, and a few.
  checked = 0;
  for (let second = 0; second < 24 * 60 * 60; second++) {
    now += 1000;
    if (throttle.take("thief") === 0) checked++;
  }
  assert.ok(checked < 120, `${checked}`);
});

test("a cookie somebody planted before the sign-in is worth nothing after it", async (t) => {
  const app = await startAdmin(t);
  const planted = cookieHeader("A".repeat(43), false);
  const victim = new AdminBrowser(app.url);
  victim.cookie = planted;
  assert.equal((await victim.get("status")).status, 401);
  victim.cookie = planted;
  await victim.mustSignIn();
  assert.notEqual(victim.cookie, planted);
  assert.equal(
    (await raw(`${app.url}/api/admin/status`, { headers: { cookie: planted } })).status,
    401,
  );

  // Nor does a session of the thief's own become the owner's.
  const thief = await new AdminBrowser(app.url).mustSignIn();
  const theirs = thief.cookie;
  victim.cookie = theirs;
  await victim.mustSignIn();
  assert.notEqual(victim.cookie, theirs);
  thief.cookie = theirs;
  assert.equal(
    (await thief.get("status")).status,
    401,
    "signing in ended the session it came with",
  );

  // Two cookies of the name: nobody can say whose the second is.
  const twice = `${victim.cookie}; ${planted}`;
  assert.equal(
    (await raw(`${app.url}/api/admin/status`, { headers: { cookie: twice } })).status,
    401,
  );
});

test("a session ends when it is not used, and after a week in any case", async (t) => {
  const time = clock();
  const app = await startAdmin(t, { nowMs: time.now });
  const { browser } = app;
  time.ahead(IDLE_MS - 1000);
  assert.equal((await browser.get("status")).status, 200);
  time.ahead(IDLE_MS + 1000);
  assert.equal((await browser.get("status")).status, 401);

  await browser.mustSignIn();
  let alive = 0;
  for (; alive < 100; alive++) {
    time.ahead(IDLE_MS / 2);
    if ((await browser.get("status")).status !== 200) break;
  }
  assert.ok(alive * (IDLE_MS / 2) < ABSOLUTE_MS, `${alive}`);
});

test("the secret changes by itself, and requests sent at once or answers that were lost end nothing", async (t) => {
  const time = clock();
  const app = await startAdmin(t, { nowMs: time.now });
  const { browser } = app;
  const old = browser.cookie;
  time.ahead(ROTATE_MS);
  const both = await Promise.all([browser.get("status"), browser.get("devices")]);
  assert.deepEqual(
    both.map((answer) => answer.status),
    [200, 200],
  );
  const fresh = browser.cookie;
  assert.notEqual(fresh, old);
  const asWas = (cookie: string | null) =>
    raw(`${app.url}/api/admin/status`, { headers: { cookie: cookie ?? "" } });
  assert.equal((await asWas(old)).status, 200, "the new one was not used yet");
  assert.equal((await asWas(fresh)).status, 200);
  time.ahead(GRACE_MS);
  assert.equal((await asWas(old)).status, 401, "now it was");
  assert.equal((await asWas(fresh)).status, 200);
  // The token of the page stays, so nothing in hand is lost.
  assert.equal((await browser.post("default-set", { set: null })).status, 200);

  // The answer with the new secret never came: the old one gives another.
  time.ahead(ROTATE_MS);
  const lost = await asWas(browser.cookie);
  assert.ok(lost.headers["set-cookie"]);
  time.ahead(GRACE_MS * 2);
  assert.equal((await browser.get("status")).status, 200);
  assert.equal((await browser.get("status")).status, 200);
});

test("signing out ends this session, everywhere ends all, and a new password ends the others", async (t) => {
  const app = await startAdmin(t);
  const { browser } = app;
  const second = await new AdminBrowser(app.url).mustSignIn();
  const { cookie } = second;
  assert.equal((await second.post("sign-out")).status, 200);
  assert.equal(second.cookie, null);
  second.cookie = cookie;
  assert.equal((await second.get("status")).status, 401);
  assert.equal((await browser.get("status")).status, 200);

  await second.mustSignIn();
  const changed = await browser.post("password", { current: "not it at all", password: PASSWORD });
  assert.equal(changed.body.error, "wrong-password");
  const fresh = "a wholly new password";
  assert.equal(
    (await browser.post("password", { current: PASSWORD, password: "tiny" })).body.error,
    "password-short",
  );
  assert.equal(
    (await browser.post("password", { current: PASSWORD, password: fresh })).status,
    200,
  );
  assert.equal((await browser.get("status")).status, 200, "whoever changed it stays");
  assert.equal((await second.get("status")).status, 401);
  assert.equal((await second.signIn()).body.error, "wrong-password");
  await second.mustSignIn(fresh);
  assert.equal((await second.post("sign-out-everywhere")).status, 200);
  assert.equal((await browser.get("status")).status, 401);
});

test("there are never more than a few sessions, and the oldest go", async (t) => {
  const app = await startAdmin(t);
  const all: AdminBrowser[] = [];
  for (let i = 0; i < MOST_SESSIONS + 2; i++)
    all.push(await new AdminBrowser(app.url).mustSignIn());
  let alive = 0;
  for (const one of all) if ((await one.get("session")).body.state === "signed-in") alive++;
  assert.equal(alive, MOST_SESSIONS);
  assert.equal(await stateOf(all.at(-1) as AdminBrowser), "signed-in");
});

test("a session survives a restart of the server, and not a restore", async (t) => {
  const app = await startAdmin(t);
  const { cookie } = app.browser;
  await app.stop();
  const again = await startApp(t, { storage: openOn(app.directory), scryptCost: CHEAP });
  const browser = new AdminBrowser(again.url);
  browser.cookie = cookie;
  assert.equal((await browser.get("status")).status, 200);
  // As after a restore: the epoch is another one.
  const { driver } = again.app;
  const epoch = driver.epoch();
  driver.epoch = () => "6d5f7a30-0d3a-4c5b-8e7f-1a2b3c4d5e6f" as ReturnType<typeof driver.epoch>;
  assert.equal((await browser.get("status")).status, 401);
  driver.epoch = () => epoch;
  browser.cookie = cookie;
  assert.equal((await browser.get("status")).status, 401, "it stays ended");
});

test("a change of another site is refused before anything is read", async (t) => {
  const app = await startAdmin(t);
  const { browser } = app;
  const change = async (
    headers: Record<string, string | undefined>,
    body = JSON.stringify({ set: "fog-lamp" }),
  ) => {
    const all: Record<string, string | undefined> = {
      cookie: browser.cookie ?? "",
      "content-type": "application/json",
      "x-requested-with": "itsyncs-admin",
      "x-csrf-token": browser.csrf ?? "",
      origin: app.url,
      "sec-fetch-site": "same-origin",
      ...headers,
    };
    const sent = Object.entries(all).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    );
    const answer = await raw(`${app.url}/api/admin/default-set`, {
      method: "POST",
      headers: Object.fromEntries(sent),
      body,
    });
    return [answer.status, answer.body.error];
  };
  assert.deepEqual(await change({}), [200, undefined]);
  for (const origin of [
    "https://evil.example",
    "null",
    "http://localhost:1",
    app.url.replace("http:", "https:"),
    app.url.replace("127.0.0.1", "127.0.0.1.evil.example"),
    `${app.url}.evil.example`,
    undefined,
  ]) {
    assert.deepEqual(await change({ origin }), [403, "cross-site"], `${origin}`);
  }
  for (const site of ["cross-site", "same-site", "none"]) {
    assert.deepEqual(await change({ "sec-fetch-site": site }), [403, "cross-site"], site);
  }
  assert.deepEqual(await change({ "x-requested-with": undefined }), [403, "cross-site"]);
  assert.deepEqual(await change({ "x-csrf-token": undefined }), [403, "csrf"]);
  assert.deepEqual(await change({ "x-csrf-token": "" }), [403, "csrf"]);
  const other = await new AdminBrowser(app.url).mustSignIn();
  assert.deepEqual(await change({ "x-csrf-token": other.csrf ?? "" }), [403, "csrf"]);
  for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data"]) {
    assert.deepEqual(await change({ "content-type": type }), [415, "not-json-type"]);
  }
  // A sign-in of another site is one of those changes too.
  const foreign = await other.post(
    "sign-in",
    { password: PASSWORD },
    { origin: "https://evil.example" },
  );
  assert.equal(foreign.body.error, "cross-site");
  // A read of another site neither.
  const read = await raw(`${app.url}/api/admin/status`, {
    headers: { cookie: browser.cookie ?? "", "sec-fetch-site": "cross-site" },
  });
  assert.equal(read.status, 403);
  const answers = await raw(`${app.url}/api/admin/status`, {
    headers: { cookie: browser.cookie ?? "", origin: app.url },
  });
  assert.equal(answers.status, 200);
  assert.equal(answers.headers["access-control-allow-origin"], undefined);
  const preflight = await raw(`${app.url}/api/admin/default-set`, {
    method: "OPTIONS",
    headers: { origin: "https://evil.example", "access-control-request-method": "POST" },
  });
  assert.equal(preflight.status, 405);
  assert.equal(preflight.headers["access-control-allow-origin"], undefined);
});

test("the origin behind a proxy: the host it passes on, the one it names, or the public address", async (t) => {
  const app = await startFresh(t, {
    env: { ...PROXY, ITSYNCS_PUBLIC_URL: "https://public.example.com/notes/" },
  });
  const check = async (headers: Record<string, string>, origin: string) => {
    const browser = new AdminBrowser(app.url, { ...through("203.0.113.7"), ...headers });
    return (await browser.post("setup-check", { code: 1 }, { origin })).body.error;
  };
  assert.equal(await check({}, "https://notes.example.com"), "wrong");
  assert.equal(
    await check({ host: "notes.example.com:443" }, "https://notes.example.com"),
    "wrong",
  );
  assert.equal(await check({ host: "up:8080" }, "https://public.example.com"), "wrong");
  const named = { host: "up:8080", "x-forwarded-host": "other.example.com" };
  assert.equal(await check(named, "https://other.example.com"), "wrong");
  assert.equal(await check({}, "http://notes.example.com"), "cross-site");
  assert.equal(await check({ host: "up:8080" }, "https://notes.example.com"), "cross-site");
});

test("another name for this machine is not answered, so a rebound name opens nothing", async (t) => {
  const app = await startAdmin(t);
  for (const host of ["evil.example", "evil.example:80", "127.0.0.1.evil.example"]) {
    const answer = await raw(`${app.url}/api/admin/session`, { headers: { host } });
    assert.equal(answer.status, 421, host);
  }
  const { port } = new URL(app.url);
  for (const host of [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`]) {
    assert.equal((await raw(`${app.url}/api/admin/session`, { headers: { host } })).status, 200);
  }
});

test("what is too large, too deep or no JSON is refused, and no route answers two methods", async (t) => {
  const app = await startAdmin(t);
  const { browser } = app;
  const send = async (body: string): Promise<unknown> => {
    const answer = await raw(`${app.url}/api/admin/default-set`, {
      method: "POST",
      body,
      headers: browser.headers({
        "content-type": "application/json",
        "x-requested-with": "itsyncs-admin",
        "x-csrf-token": browser.csrf ?? "",
        origin: app.url,
      }),
    });
    return answer.body.error;
  };
  assert.equal(await send(`{"set":"${"x".repeat(SMALL_BODY_BYTES)}"}`), "too-large");
  assert.equal(await send(`{"set":${"[".repeat(40)}${"]".repeat(40)}}`), "too-deep");
  assert.equal(await send("[]"), "not-an-object");
  assert.equal(await send("{"), "not-json");
  assert.equal(await send('{"set":"\\u0000"}'), "malformed");
  assert.equal(await send('{"set":"fog-lamp\\" onload=x"}'), "malformed");
  assert.equal((await browser.post("status")).status, 405);
  assert.equal((await browser.get("sign-out")).status, 405);
  assert.equal((await browser.get("nothing-here")).status, 404);
  assert.equal((await browser.get("__proto__")).status, 404);
  assert.equal((await browser.get("constructor")).status, 404);
  assert.equal((await browser.get(`files?find=${"x".repeat(3000)}`)).status, 400);
  assert.equal((await browser.get("files?find=a&find=b")).status, 400);
  assert.equal((await browser.get("files?limit=1000")).status, 400);
  assert.equal((await browser.get("files?after=%00")).status, 400);
  assert.equal((await browser.get("files?after=W10")).status, 400);
  assert.equal((await browser.get("files?vault=../etc")).status, 400);
  assert.equal((await browser.get(`files?find=${"x".repeat(7000)}`)).status, 400);
  const url = `${app.url}/api/admin/files?find=${"x".repeat(10_000)}`;
  assert.equal((await raw(url)).status, 431, "Node itself refuses it");
});

test("strangers are slowed down, and their slow bodies keep nobody out", async (t) => {
  const app = await startAdmin(t);
  const { port } = new URL(app.url);
  const slow: http.ClientRequest[] = [];
  const answers: number[] = [];
  for (let i = 0; i < 20; i++) {
    const request = http.request({
      port,
      host: "127.0.0.1",
      path: "/api/admin/sign-in",
      method: "POST",
      agent: false,
      headers: {
        "content-type": "application/json",
        "content-length": 100,
        origin: app.url,
        "x-requested-with": "itsyncs-admin",
      },
    });
    request.on("error", () => {});
    request.on("response", (response) => {
      answers.push(response.statusCode ?? 0);
      response.resume();
    });
    request.write("{");
    slow.push(request);
  }
  t.after(() => {
    for (const request of slow) request.destroy();
  });
  await until(() => answers.length >= 12, "the others are refused");
  assert.ok(answers.every((status) => status === 429));
  assert.equal((await app.browser.get("status")).status, 200);
  assert.equal((await app.browser.post("default-set", { set: null })).status, 200);

  const stranger = new AdminBrowser(app.url);
  const statuses = [];
  for (let i = 0; i < 160; i++) statuses.push((await stranger.get("status")).status);
  assert.ok(statuses.includes(429));
  assert.equal((await app.browser.get("status")).status, 200, "a session has its own measure");
  let last = 0;
  for (let i = 0; i < SESSION_PER_MINUTE * 2 && last !== 429; i++) {
    last = (await app.browser.get("session")).status;
  }
  assert.equal(last, 429);
});

/** A change whose body comes later. */
function slowPost(url: string, route: string, headers: Record<string, string>) {
  const request = http.request(`${url}/api/admin/${route}`, {
    method: "POST",
    agent: false,
    headers: { "content-type": "application/json", "content-length": 100, ...headers },
  });
  const status = new Promise<number>((resolve) => {
    request.on("error", () => resolve(0));
    request.on("response", (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
  });
  request.write("{");
  return { request, status };
}

test("strangers from many addresses together have few places too", async (t) => {
  const app = await startFresh(t, { env: PROXY });
  const owner = new AdminBrowser(app.url, through("198.51.100.1"));
  await owner.post("setup", { code: app.app.admin?.setupCode(), password: PASSWORD });
  const slow = Array.from({ length: 60 }, (_, i) => {
    const from = new AdminBrowser(app.url, through(`203.0.113.${i % 12}`));
    const headers = { "x-requested-with": "itsyncs-admin", origin: from.origin };
    return slowPost(app.url, "sign-in", from.headers(headers));
  });
  t.after(() => {
    for (const { request } of slow) request.destroy();
  });
  let refused = 0;
  for (const { status } of slow) {
    void status.then((found) => {
      if (found === 429) refused++;
    });
  }
  await until(() => refused === 60 - ANONYMOUS_IN_FLIGHT, "the others are refused");
  assert.equal((await owner.post("default-set", { set: null })).status, 200);
});

test("a change whose session ends while its body is on its way is not made", async (t) => {
  const app = await startAdmin(t);
  const { browser } = app;
  const { request, status } = slowPost(
    app.url,
    "default-set",
    browser.headers({
      "x-requested-with": "itsyncs-admin",
      "x-csrf-token": browser.csrf ?? "",
      origin: app.url,
    }),
  );
  await new Promise((resolve) => setTimeout(resolve, 100));
  await browser.post("sign-out");
  request.end(`"set":"fog-lamp"}`.padEnd(99));
  assert.equal(await status, 401);
  assert.equal(app.app.admin?.defaultSet(), null);
});

test("many at once, and a server that stops in the middle of a check", async (t) => {
  const app = await startAdmin(t, { scryptCost: { N: 2 ** 14, r: 8, p: 1 } });
  const all = await Promise.all(
    Array.from({ length: 50 }, (_, i) =>
      app.browser.get(["status", "devices", "attention", "files", "activity"][i % 5] ?? "status"),
    ),
  );
  assert.ok(all.every((answer) => answer.status === 200));
  const waiting = [
    app.browser.post("password", { current: PASSWORD, password: "the one after it" }),
    new AdminBrowser(app.url).signIn(),
    new AdminBrowser(app.url).signIn("not the right one"),
  ].map((one) =>
    one.then(
      (answer) => answer.status,
      () => 0,
    ),
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  await app.stop();
  assert.equal(app.crashes.count, 0);
  const statuses = await Promise.all(waiting);
  assert.ok(
    statuses.every((status) => [0, 200, 403, 503].includes(status)),
    `${statuses}`,
  );
  assert.ok(!logged(app).includes("admin-failed"), "nothing found its storage closed");
  // The password is one or the other, never a broken one.
  const again = await startApp(t, { storage: openOn(app.directory), scryptCost: CHEAP });
  const opens = async (password: string): Promise<boolean> =>
    (await new AdminBrowser(again.url).signIn(password)).status === 200;
  const found = [await opens(PASSWORD), await opens("the one after it")];
  assert.equal(found.filter(Boolean).length, 1);
});

test("what the page says about a password that is too long is true: 250 characters of any kind fit", () => {
  assert.equal(PASSWORD_MAX_BYTES, 1024);
  for (const sign of ["a", "é", "中", "\u{1F600}"]) {
    assert.equal(passwordProblem(sign.repeat(250)), null, sign);
  }
  assert.equal(passwordProblem("\u{1F600}".repeat(257)), "password-long");
  assert.equal(passwordProblem("a".repeat(1024)), null, "and more of the plain ones");
  assert.equal(passwordProblem("a".repeat(1025)), "password-long");
});
