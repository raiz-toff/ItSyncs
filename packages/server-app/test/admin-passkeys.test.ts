/**
 * Passkeys over real HTTP, with signatures a passkey in software really made: adding one, signing in
 * with it alone, everything that must be refused, the proofs a change needs, a new password after a
 * passkey, and the server's code that removes them all.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { codeAt, STEP_MS, stepOf } from "#src/admin/authenticator.js";
import { CHALLENGE_MS, localPlace, MOST_PASSKEYS, publicPlace } from "#src/admin/passkeys.js";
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
import { type Algorithm, SoftPasskey, type Twist } from "./support/soft-passkey.js";

const NEXT = "the password after it";
const PUBLIC = "https://notes.example.com";
const PROXY = { ITSYNCS_TRUSTED_PROXIES: "127.0.0.1", ITSYNCS_PUBLIC_URL: PUBLIC };
const through = (address: string, host = "notes.example.com"): Record<string, string> => ({
  host,
  "x-forwarded-for": address,
  "x-forwarded-proto": "https",
});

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
type Json = Record<string, unknown>;

const said = (answer: RawAnswer): unknown[] => [answer.status, answer.body.error];
const logged = (app: AdminApp): string => app.lines.join("");
const alerts = async (browser: AdminBrowser): Promise<Json[]> =>
  (await browser.get("alerts")).body.rows as Json[];
const passkeys = async (browser: AdminBrowser): Promise<Json & { list: Json[] }> =>
  (await browser.get("account")).body.passkeys as Json & { list: Json[] };

/** Turns the authenticator app on as the page does. Answers what the app shows at any time. */
async function turnOn(owner: AdminBrowser, time: Clock): Promise<() => string> {
  const key = (await owner.post("authenticator-setup")).body.key as string;
  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const letter of key) bits += letters.indexOf(letter).toString(2).padStart(5, "0");
  const secret = Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => Number.parseInt(byte, 2)));
  const shown = (): string => codeAt(secret, stepOf(time.now()));
  const on = await owner.post("authenticator-on", { authenticator: shown() });
  assert.equal(on.status, 200, JSON.stringify(on.body));
  return shown;
}

/** A browser on the server's own machine, at the address passkeys work at there. */
const local = (app: AdminApp): AdminBrowser =>
  new AdminBrowser(app.url, { host: `localhost:${new URL(app.url).port}` });

interface Ready {
  readonly app: AdminApp;
  readonly time: Clock;
  /** Signed in with the password, at `localhost`. */
  readonly owner: AdminBrowser;
}

async function start(
  t: Parameters<typeof startAdmin>[0],
  env: Record<string, string> = {},
): Promise<Ready> {
  const time = clock();
  const app = await startAdmin(t, { nowMs: time.now, env });
  const owner = await local(app).mustSignIn();
  return { app, time, owner };
}

/** Adds a passkey as the page does: asks what the browser needs, and sends what it made. */
async function add(
  browser: AdminBrowser,
  passkey: SoftPasskey,
  name = "Laptop",
  twist: Twist = {},
): Promise<RawAnswer> {
  const setup = await browser.post("passkey-setup");
  assert.equal(setup.status, 200, JSON.stringify(setup.body));
  const made = passkey.attest(setup.body.options as Json, browser.origin, twist);
  return browser.post("passkey-add", { name, passkey: made });
}

async function mustAdd(
  browser: AdminBrowser,
  passkey: SoftPasskey,
  name?: string,
): Promise<number> {
  const added = await add(browser, passkey, name);
  assert.equal(added.status, 200, JSON.stringify(added.body));
  return added.body.id as number;
}

/** Signs in as the page does: asks for a question, and sends the passkey's answer to it. */
async function signIn(
  browser: AdminBrowser,
  passkey: SoftPasskey,
  twist: Twist = {},
): Promise<RawAnswer> {
  const asked = await browser.post("passkey-ask");
  assert.equal(asked.status, 200, JSON.stringify(asked.body));
  const answer = passkey.assert(asked.body.options as Json, browser.origin, twist);
  return browser.post("passkey-sign-in", { passkey: answer });
}

/** Shows a passkey again for a session that is there. */
async function again(browser: AdminBrowser, passkey: SoftPasskey, twist: Twist = {}) {
  const asked = await browser.post("passkey-again");
  assert.equal(asked.status, 200, JSON.stringify(asked.body));
  const answer = passkey.assert(asked.body.options as Json, browser.origin, twist);
  return browser.post("reauth", { passkey: answer });
}

test("where passkeys belong: the public address when it is https and a name, or localhost", () => {
  assert.equal(publicPlace(null), null);
  assert.equal(publicPlace("http://notes.example.com"), null, "not without https");
  assert.equal(publicPlace("https://192.0.2.7"), null, "no browser takes a number");
  assert.equal(publicPlace("https://[2001:db8::7]:8443"), null);
  assert.deepEqual(publicPlace("https://Notes.Example.com/notes/"), {
    rpId: "notes.example.com",
    origin: "https://notes.example.com",
  });
  assert.deepEqual(publicPlace("https://notes.example.com:8443"), {
    rpId: "notes.example.com",
    origin: "https://notes.example.com:8443",
  });
  assert.deepEqual(localPlace(8080), { rpId: "localhost", origin: "http://localhost:8080" });
});

test("adding a passkey: what the browser is asked for, and what is kept", async (t) => {
  const { app, owner, time } = await start(t);
  const port = new URL(app.url).port;
  assert.deepEqual(await passkeys(owner), {
    here: true,
    address: `http://localhost:${port}`,
    proved: false,
    most: MOST_PASSKEYS,
    list: [],
  });
  assert.equal((await local(app).get("session")).body.passkeys, true);
  // At the number in place of the name no browser takes a passkey, and the page is told so.
  const numeric = await new AdminBrowser(app.url).mustSignIn();
  assert.equal((await numeric.get("session")).body.passkeys, false);
  assert.deepEqual(
    [(await passkeys(numeric)).here, (await passkeys(numeric)).address],
    [false, `http://localhost:${port}`],
  );
  const setup = await owner.post("passkey-setup");
  const options = setup.body.options as Json;
  assert.deepEqual(options.rp, { name: "ItSyncs", id: "localhost" });
  assert.equal((options.user as Json).name, "admin");
  assert.equal(options.attestation, "none");
  assert.deepEqual(options.authenticatorSelection, {
    residentKey: "required",
    userVerification: "required",
    requireResidentKey: true,
  });
  assert.deepEqual(
    (options.pubKeyCredParams as Json[]).map((param) => param.alg),
    [-7, -257],
  );
  assert.match(`${options.challenge}`, /^[A-Za-z0-9_-]{43}$/, "32 random bytes");
  assert.deepEqual(options.excludeCredentials, []);
  assert.equal(options.timeout, CHALLENGE_MS);

  const passkey = new SoftPasskey("ES256");
  const made = passkey.attest(options, owner.origin);
  assert.deepEqual(said(await owner.post("passkey-add", { name: " ", passkey: made })), [
    400,
    "bad-passkey-name",
  ]);
  const added = await owner.post("passkey-add", { name: "  My laptop ", passkey: made });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  // The question was answered: the same answer adds nothing a second time.
  assert.deepEqual(said(await owner.post("passkey-add", { name: "Again", passkey: made })), [
    409,
    "no-setup",
  ]);
  const { list } = await passkeys(owner);
  assert.deepEqual(list, [
    {
      id: added.body.id,
      name: "My laptop",
      addedAt: new Date(time.now()).toISOString(),
      lastUsedAt: null,
      synced: true,
      securityKey: false,
      address: "localhost",
      here: true,
    },
  ]);
  // The device that has it is told so, and makes no second.
  const next = (await owner.post("passkey-setup")).body.options as Json;
  assert.deepEqual(next.excludeCredentials, [
    { id: passkey.id, type: "public-key", transports: ["internal", "hybrid"] },
  ]);
  assert.equal((next.user as Json).id, (options.user as Json).id, "the admin is called the same");
  assert.notEqual(next.challenge, options.challenge);
  // And one that ignores that is refused.
  assert.deepEqual(
    said(
      await owner.post("passkey-add", {
        name: "Twice",
        passkey: passkey.attest(next, owner.origin),
      }),
    ),
    [409, "passkey-exists"],
  );
  assert.equal((await alerts(owner)).filter((row) => row.kind === "passkey-added").length, 1);
  assert.ok(logged(app).includes('"admin-passkey-added"'));
});

test("what a browser made for another question, address or without the person is not added", async (t) => {
  const { owner } = await start(t);
  const twists: Twist[] = [
    { challenge: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" },
    { origin: "http://localhost:1" },
    { origin: "https://localhost" },
    { rpId: "example.com" },
    { verified: false },
    { present: false },
    { type: "webauthn.get" },
  ];
  for (const twist of twists) {
    const refused = await add(owner, new SoftPasskey(), "Laptop", twist);
    assert.deepEqual(said(refused), [403, "wrong-passkey"], JSON.stringify(twist));
  }
  for (const passkey of [null, "text", [], { id: "x" }]) {
    await owner.post("passkey-setup");
    assert.deepEqual(said(await owner.post("passkey-add", { name: "Laptop", passkey })), [
      403,
      "wrong-passkey",
    ]);
  }
  assert.deepEqual((await passkeys(owner)).list, []);
});

for (const algorithm of ["ES256", "RS256"] as Algorithm[]) {
  test(`a passkey alone signs in (${algorithm}): no password, and no code where the authenticator is on`, async (t) => {
    const { app, owner, time } = await start(t);
    const passkey = new SoftPasskey(algorithm);
    await mustAdd(owner, passkey);
    // The authenticator app is turned on as well.
    await turnOn(owner, time);
    time.ahead(STEP_MS);
    assert.deepEqual(said(await local(app).signIn()), [403, "authenticator-needed"]);

    const stranger = local(app);
    const asked = await stranger.post("passkey-ask");
    const options = asked.body.options as Json;
    assert.deepEqual(Object.keys(options).sort(), [
      "allowCredentials",
      "challenge",
      "rpId",
      "timeout",
      "userVerification",
    ]);
    assert.deepEqual(
      [options.rpId, options.userVerification, options.allowCredentials, options.timeout],
      ["localhost", "required", [], CHALLENGE_MS],
    );
    assert.match(`${options.challenge}`, /^[A-Za-z0-9_-]{43}$/);
    assert.match(
      `${asked.headers["set-cookie"]}`,
      /^itsyncs-local-ask=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=300; HttpOnly; SameSite=Strict$/,
    );
    const answer = passkey.assert(options, stranger.origin);
    const done = await stranger.post("passkey-sign-in", { passkey: answer });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal((await stranger.get("status")).status, 200, "it is in");
    const account = (await stranger.get("account")).body;
    assert.equal((account.passkeys as Json).proved, true);
    assert.equal((account.authenticator as Json).proved, true, "it is the second proof too");
    assert.equal(
      (account.passkeys as { list: Json[] }).list[0]?.lastUsedAt,
      new Date(time.now()).toISOString(),
    );
    // Both proofs are fresh, so what changes how the owner gets in asks nothing more.
    assert.equal((await stranger.post("recovery-codes")).status, 200);
    assert.equal((await stranger.post("authenticator-off")).status, 200);
    // The answer that signed in opens nothing a second time.
    assert.deepEqual(said(await local(app).post("passkey-sign-in", { passkey: answer })), [
      403,
      "passkey-expired",
    ]);
    assert.match(logged(app), /"code":"admin-signed-in".*"second":"passkey"/);
    assert.ok(!logged(app).includes(`${options.challenge}`), "no question is in the log");
  });
}

test("everything that is wrong with a passkey's answer is refused, and all of it alike", async (t) => {
  const { app, owner, time } = await start(t);
  const passkey = new SoftPasskey("ES256");
  const removed = new SoftPasskey("RS256");
  await mustAdd(owner, passkey);
  const gone = await mustAdd(owner, removed, "Old phone");
  assert.equal((await owner.post("passkey-remove", { id: gone })).status, 200);
  const port = new URL(app.url).port;
  const twists: [string, SoftPasskey, Twist][] = [
    ["another origin", passkey, { origin: "https://evil.example" }],
    ["another port", passkey, { origin: `http://localhost:${Number(port) + 1}` }],
    ["the number in place of the name", passkey, { origin: `http://127.0.0.1:${port}` }],
    ["the hash of another address", passkey, { rpId: "evil.example" }],
    ["another question", passkey, { challenge: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" }],
    ["the person was not checked", passkey, { verified: false }],
    ["nobody was there", passkey, { present: false }],
    ["made for adding, not for signing in", passkey, { type: "webauthn.create" }],
    ["signed with another key", passkey, { otherKey: true }],
    ["changed after it was signed", passkey, { tamper: true }],
    ["a passkey nobody added", new SoftPasskey("ES256"), {}],
    ["a passkey that was removed", removed, {}],
  ];
  const answers = new Set<string>();
  for (const [what, key, twist] of twists) {
    const stranger = local(app);
    const refused = await signIn(stranger, key, twist);
    assert.deepEqual(said(refused), [403, "wrong-passkey"], what);
    answers.add(refused.text);
    assert.equal((await stranger.get("status")).status, 401, what);
    // Each wrong one is a wrong try. Time goes on, so the next is not kept waiting.
    time.ahead(LONGEST_WAIT_MS + 1);
  }
  assert.equal(answers.size, 1, "one answer for all of them");
  for (const body of [{}, { passkey: null }, { passkey: "text" }, { passkey: { id: 5 } }]) {
    const stranger = local(app);
    await stranger.post("passkey-ask");
    assert.deepEqual(said(await stranger.post("passkey-sign-in", body)), [403, "wrong-passkey"]);
    time.ahead(LONGEST_WAIT_MS + 1);
  }
  // After all that the passkey still works, and nothing was written for the refused ones.
  assert.equal((await passkeys(owner)).list[0]?.lastUsedAt ?? null, null);
  assert.equal((await signIn(local(app), passkey)).status, 200);
  assert.match(logged(app), /"code":"admin-passkey-refused".*"result":"wrong"/);
});

test("a question works once, for five minutes, and only for the browser that asked", async (t) => {
  const { app, owner, time } = await start(t);
  const passkey = new SoftPasskey();
  await mustAdd(owner, passkey);
  // Replayed: the answer that was refused or taken is no answer to anything any more.
  const first = local(app);
  const asked = (await first.post("passkey-ask")).body.options as Json;
  const answer = passkey.assert(asked, first.origin);
  assert.equal((await first.post("passkey-sign-in", { passkey: answer })).status, 200);
  const replay = local(app);
  replay.cookie =
    (await local(app).post("passkey-ask")).headers["set-cookie"]?.[0]?.split(";")[0] ?? "";
  assert.deepEqual(said(await replay.post("passkey-sign-in", { passkey: answer })), [
    403,
    "wrong-passkey",
  ]);
  // Another browser's question: the answer is right, and the browser that sends it did not ask.
  const asker = local(app);
  const theirs = (await asker.post("passkey-ask")).body.options as Json;
  const stolen = passkey.assert(theirs, asker.origin);
  const thief = local(app);
  assert.deepEqual(said(await thief.post("passkey-sign-in", { passkey: stolen })), [
    403,
    "passkey-expired",
  ]);
  await thief.post("passkey-ask");
  assert.deepEqual(said(await thief.post("passkey-sign-in", { passkey: stolen })), [
    403,
    "wrong-passkey",
  ]);
  assert.equal((await asker.post("passkey-sign-in", { passkey: stolen })).status, 200);
  // Too late.
  time.ahead(LONGEST_WAIT_MS + 1);
  const slow = local(app);
  const old = (await slow.post("passkey-ask")).body.options as Json;
  time.ahead(CHALLENGE_MS);
  assert.deepEqual(
    said(await slow.post("passkey-sign-in", { passkey: passkey.assert(old, slow.origin) })),
    [403, "passkey-expired"],
  );
  // A question that waited too long guessed nothing, so it uses up no try.
  for (let i = 0; i < FREE_TRIES + 2; i++) {
    assert.deepEqual(said(await local(app).post("passkey-sign-in", { passkey: stolen })), [
      403,
      "passkey-expired",
    ]);
  }
  assert.equal((await signIn(local(app), passkey)).status, 200);
});

test("a count that goes back is refused and told to the owner, a count that stays 0 is taken", async (t) => {
  const { app, owner, time } = await start(t);
  const counting = new SoftPasskey("ES256", { counter: 10, synced: false });
  const still = new SoftPasskey("RS256");
  await mustAdd(owner, counting, "Security key");
  await mustAdd(owner, still, "Password manager");
  assert.deepEqual(
    (await passkeys(owner)).list.map((row) => row.synced),
    [false, true],
  );
  assert.equal((await signIn(local(app), counting)).status, 200);
  assert.equal(counting.counter, 11);
  for (const counter of [11, 10, 3, 0]) {
    const refused = await signIn(local(app), counting, { counter });
    assert.deepEqual(said(refused), [403, "wrong-passkey"], `count ${counter}`);
    time.ahead(LONGEST_WAIT_MS + 1);
  }
  const told = (await alerts(owner)).filter((row) => row.kind === "passkey-refused");
  assert.equal(told.length, 4, "each is under Alerts");
  assert.match(logged(app), /"code":"admin-passkey-refused".*"result":"counter"/);
  // A wrong signature with a low count is no sign of a copy: nothing is told.
  await signIn(local(app), counting, { counter: 1, otherKey: true });
  assert.equal((await alerts(owner)).filter((row) => row.kind === "passkey-refused").length, 4);
  time.ahead(LONGEST_WAIT_MS + 1);
  assert.equal((await signIn(local(app), counting)).status, 200, "the real one goes on");
  for (let i = 0; i < 3; i++) assert.equal((await signIn(local(app), still)).status, 200);
  assert.equal(still.counter, 0);
});

test("a stranger hears the same with passkeys or without, and with the authenticator on or off", async (t) => {
  const answers: string[][] = [];
  for (const [withPasskey, withApp] of [
    [false, false],
    [true, false],
    [true, true],
  ]) {
    const { app, owner, time } = await start(t);
    if (withPasskey) await mustAdd(owner, new SoftPasskey());
    if (withApp) await turnOn(owner, time);
    const stranger = local(app);
    const state = await stranger.get("session");
    const asked = await stranger.post("passkey-ask");
    const options = asked.body.options as Json;
    const refused = await stranger.post("passkey-sign-in", {
      passkey: new SoftPasskey().assert(options, stranger.origin),
    });
    answers.push([
      state.text,
      JSON.stringify({ ...options, challenge: "" }),
      `${refused.status} ${refused.text}`,
    ]);
  }
  assert.deepEqual(answers[0], answers[1]);
  assert.deepEqual(answers[1], answers[2]);
  assert.equal(answers[0]?.[2], '403 {"error":"wrong-passkey"}');
});

test("wrong passkeys slow down like wrong passwords, with the same count", async (t) => {
  const { app, owner } = await start(t);
  const passkey = new SoftPasskey();
  await mustAdd(owner, passkey);
  const stranger = local(app);
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(said(await stranger.signIn("not the password")), [403, "wrong-password"]);
  }
  for (let i = 2; i < FREE_TRIES; i++) {
    assert.deepEqual(said(await signIn(stranger, new SoftPasskey())), [403, "wrong-passkey"]);
  }
  const asked = (await stranger.post("passkey-ask")).body.options as Json;
  const waiting = await stranger.post("passkey-sign-in", {
    passkey: passkey.assert(asked, stranger.origin),
  });
  assert.deepEqual(said(waiting), [429, "rate-limited"], "the right one waits too");
  assert.ok(Number(waiting.headers["retry-after"]) > 0);
  assert.deepEqual(said(await stranger.signIn()), [429, "rate-limited"]);
});

test("adding, removing and renaming: the proofs each needs", async (t) => {
  const { app, owner, time } = await start(t);
  const passkey = new SoftPasskey();
  const id = await mustAdd(owner, passkey);
  const other = new SoftPasskey("RS256");
  // Renaming changes no way in, so it asks nothing more.
  time.ahead(FRESH_MS);
  assert.equal((await owner.post("passkey-rename", { id, name: "Work laptop" })).status, 200);
  assert.deepEqual(said(await owner.post("passkey-rename", { id, name: "" })), [
    400,
    "bad-passkey-name",
  ]);
  assert.deepEqual(said(await owner.post("passkey-rename", { id, name: "x".repeat(61) })), [
    400,
    "bad-passkey-name",
  ]);
  assert.deepEqual(said(await owner.post("passkey-rename", { id: 999, name: "Nobody" })), [
    404,
    "unknown-passkey",
  ]);
  assert.equal((await passkeys(owner)).list[0]?.name, "Work laptop");
  // The password was given more than five minutes ago.
  assert.deepEqual(said(await owner.post("passkey-setup")), [403, "reauth-needed"]);
  assert.deepEqual(said(await owner.post("passkey-remove", { id })), [403, "reauth-needed"]);
  assert.deepEqual(said(await owner.post("passkey-add", { name: "x", passkey: {} })), [
    403,
    "reauth-needed",
  ]);
  // The password again, or the passkey again: either is a fresh proof.
  assert.equal((await owner.post("reauth", { password: PASSWORD })).status, 200);
  const setup = await owner.post("passkey-setup");
  assert.equal(setup.status, 200);
  // The password was fresh when the browser was asked, and is not any more when it answers.
  time.ahead(FRESH_MS);
  const late = other.attest(setup.body.options as Json, owner.origin);
  assert.deepEqual(said(await owner.post("passkey-add", { name: "Phone", passkey: late })), [
    403,
    "reauth-needed",
  ]);
  assert.deepEqual(
    said(await owner.post("reauth", { password: PASSWORD, passkey: { id: "x" } })),
    [400, "malformed"],
    "one proof at a time",
  );
  const proved = await again(owner, passkey);
  assert.equal(proved.status, 200, JSON.stringify(proved.body));
  assert.equal((await passkeys(owner)).proved, true);
  const second = await mustAdd(owner, other, "Phone");
  assert.equal((await owner.post("passkey-remove", { id: second })).status, 200);
  assert.deepEqual(said(await owner.post("passkey-remove", { id: second })), [
    404,
    "unknown-passkey",
  ]);
  // A wrong passkey shown again is refused, and proves nothing.
  time.ahead(FRESH_MS);
  assert.deepEqual(said(await again(owner, passkey, { verified: false })), [403, "wrong-passkey"]);
  assert.deepEqual(said(await again(owner, other)), [403, "wrong-passkey"], "it was removed");
  assert.deepEqual(said(await owner.post("passkey-setup")), [403, "reauth-needed"]);
  const told = (await alerts(owner)).map((row) => [row.kind, row.cause ?? null]);
  assert.deepEqual(
    told.filter(([kind]) => `${kind}`.startsWith("passkey-")),
    [
      ["passkey-removed", "settings"],
      ["passkey-added", null],
      ["passkey-added", null],
    ],
  );
  assert.match(logged(app), /"code":"admin-passkey-removed".*"result":"settings"/);
  assert.match(logged(app), /"code":"admin-proved-again".*"second":"passkey"/);
});

test("where the authenticator app is on, a change of passkeys needs its fresh proof too", async (t) => {
  const { app, owner, time } = await start(t);
  const made = await owner.post("recovery-codes");
  const codes = made.body.codes as string[];
  const shown = await turnOn(owner, time);
  // Whoever turned it on has the app at hand: for five minutes nothing more is asked.
  const passkey = new SoftPasskey();
  const id = await mustAdd(owner, passkey);
  time.ahead(FRESH_MS);
  assert.equal((await owner.post("reauth", { password: PASSWORD })).status, 200);
  // The password alone is not enough any more.
  assert.deepEqual(said(await owner.post("passkey-setup")), [403, "authenticator-needed"]);
  assert.deepEqual(said(await owner.post("passkey-remove", { id })), [403, "authenticator-needed"]);
  assert.deepEqual(
    said(await owner.post("passkey-setup", { authenticator: "000000" })).slice(0, 1),
    [403],
  );
  const setup = await owner.post("passkey-setup", { authenticator: shown() });
  assert.equal(setup.status, 200, JSON.stringify(setup.body));
  const other = new SoftPasskey("RS256");
  const added = await owner.post("passkey-add", {
    name: "Phone",
    passkey: other.attest(setup.body.options as Json, owner.origin),
  });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  // A recovery code in place of the app, and it is used up.
  time.ahead(FRESH_MS);
  assert.equal((await owner.post("reauth", { password: PASSWORD })).status, 200);
  const remove = await owner.post("passkey-remove", { id: added.body.id, recoveryCode: codes[0] });
  assert.equal(remove.status, 200, JSON.stringify(remove.body));
  const left = ((await owner.get("account")).body.recoveryCodes as Json).left;
  assert.equal(left, 9);
  // A passkey sign-in is both proofs, so it needs neither the password nor the app's code.
  const fresh = local(app);
  assert.equal((await signIn(fresh, passkey)).status, 200);
  assert.equal((await fresh.post("passkey-remove", { id })).status, 200);
  assert.deepEqual((await passkeys(fresh)).list, []);
});

test("a forgotten password: after a passkey sign-in a new one is set without the old one", async (t) => {
  const { app, owner, time } = await start(t);
  const passkey = new SoftPasskey();
  await mustAdd(owner, passkey);
  const codes = (await owner.post("recovery-codes")).body.codes as string[];
  assert.equal(codes.length, 10);
  // Signed in with the password, however fresh: that is no passkey.
  assert.deepEqual(said(await owner.post("passkey-password", { password: NEXT })), [
    403,
    "passkey-needed",
  ]);
  const forgot = local(app);
  assert.equal((await signIn(forgot, passkey)).status, 200);
  assert.deepEqual(said(await forgot.post("passkey-password", { password: "short" })), [
    400,
    "password-short",
  ]);
  // The current password is still asked where it always was.
  assert.deepEqual(said(await forgot.post("password", { password: NEXT })), [400, "malformed"]);
  // More than five minutes after the passkey it is asked again, and showing it again is enough.
  time.ahead(FRESH_MS);
  assert.deepEqual(said(await forgot.post("passkey-password", { password: NEXT })), [
    403,
    "passkey-needed",
  ]);
  assert.equal((await again(forgot, passkey)).status, 200);
  const done = await forgot.post("passkey-password", { password: NEXT });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal((await forgot.get("status")).status, 200, "this browser has the new session");
  assert.equal((await owner.get("status")).status, 401, "every other browser is signed out");
  assert.deepEqual(said(await local(app).signIn(PASSWORD)), [403, "wrong-password"]);
  assert.equal((await local(app).signIn(NEXT)).status, 200);
  // Every other proof is as it was.
  const account = (await forgot.get("account")).body;
  assert.equal((account.recoveryCodes as Json).left, 10);
  assert.equal((account.passkeys as { list: Json[] }).list.length, 1);
  assert.equal((await signIn(local(app), passkey)).status, 200);
  const reset = (await alerts(forgot)).find((row) => row.kind === "password-reset");
  assert.equal(reset?.cause, "passkey");
  assert.match(logged(app), /"code":"admin-password-reset".*"result":"passkey"/);
  assert.ok(!logged(app).includes(NEXT));
});

test("everything is lost: the server's code removes every passkey with the same stroke", async (t) => {
  const { app, owner } = await start(t);
  const passkey = new SoftPasskey();
  await mustAdd(owner, passkey);
  await mustAdd(owner, new SoftPasskey("RS256"), "Phone");
  const pending = (await owner.post("passkey-setup")).body.options as Json;
  const made = await askControl(app.config.controlSocket, "POST", "/reset-code");
  const { code } = made.body as { code: string };
  assert.equal((await passkeys(owner)).list.length, 2, "making a code changes nothing");
  const stranger = local(app);
  const done = await stranger.post("reset", { code, password: NEXT });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual((await passkeys(stranger)).list, []);
  assert.deepEqual(said(await signIn(local(app), passkey)), [403, "wrong-passkey"]);
  // Nothing of one that was being added is left either.
  const late = new SoftPasskey().attest(pending, stranger.origin);
  assert.deepEqual(said(await stranger.post("passkey-add", { name: "Late", passkey: late })), [
    409,
    "no-setup",
  ]);
  const told = await alerts(stranger);
  assert.deepEqual(
    told.filter((row) => row.kind === "passkey-removed").map((row) => row.cause),
    ["server-code"],
  );
  assert.ok(told.some((row) => row.kind === "password-reset" && row.cause === "server-code"));
  // The password always stays a way in, and a passkey can be added again.
  assert.equal((await local(app).signIn(NEXT)).status, 200);
  await mustAdd(stranger, passkey);
  assert.equal((await signIn(local(app), passkey)).status, 200);
});

test("a server's code with no passkey tells nothing about passkeys", async (t) => {
  const { app, owner } = await start(t);
  const made = await askControl(app.config.controlSocket, "POST", "/reset-code");
  const { code } = made.body as { code: string };
  const stranger = local(app);
  assert.equal((await stranger.post("reset", { code, password: NEXT })).status, 200);
  assert.equal((await owner.get("status")).status, 401);
  assert.ok(!(await alerts(stranger)).some((row) => `${row.kind}`.startsWith("passkey-")));
});

/** A server behind a proxy, whose owner made the admin through it. */
async function startBehind(
  t: Parameters<typeof startFresh>[0],
  env: Record<string, string>,
  host = "notes.example.com",
): Promise<{ app: AdminApp; owner: AdminBrowser; time: Clock }> {
  const time = clock();
  const app = await startFresh(t, { env, nowMs: time.now });
  const owner = new AdminBrowser(app.url, through("203.0.113.9", host));
  const made = await owner.post("setup", { code: app.app.admin?.setupCode(), password: PASSWORD });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  return { app, owner, time };
}

test("behind a proxy passkeys belong to the configured address, and to nothing a request says", async (t) => {
  const { app, owner, time } = await startBehind(t, PROXY);
  assert.deepEqual(await passkeys(owner), {
    here: true,
    address: PUBLIC,
    proved: false,
    most: MOST_PASSKEYS,
    list: [],
  });
  const setup = (await owner.post("passkey-setup")).body.options as Json;
  assert.deepEqual(setup.rp, { name: "ItSyncs", id: "notes.example.com" });
  const passkey = new SoftPasskey();
  await mustAdd(owner, passkey);
  const stranger = new AdminBrowser(app.url, through("203.0.113.10"));
  assert.equal((await stranger.get("session")).body.passkeys, true);
  const asked = await stranger.post("passkey-ask");
  assert.match(
    `${asked.headers["set-cookie"]}`,
    /^__Host-itsyncs-ask=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=300; HttpOnly; SameSite=Strict; Secure$/,
  );
  assert.equal((asked.body.options as Json).rpId, "notes.example.com");
  const answer = passkey.assert(asked.body.options as Json, PUBLIC);
  assert.equal((await stranger.post("passkey-sign-in", { passkey: answer })).status, 200);

  // The same server under another name: the name in the request changes nothing.
  const other = new AdminBrowser(app.url, through("203.0.113.11", "other.example.net"));
  const state = await other.get("session");
  assert.equal(state.body.passkeys, false, "the page is told that none works at this address");
  assert.ok(!state.text.includes("notes.example.com"), "and not where one does");
  const theirs = await other.post("passkey-ask");
  assert.equal((theirs.body.options as Json).rpId, "notes.example.com");
  const phished = passkey.assert(theirs.body.options as Json, "https://other.example.net", {
    rpId: "other.example.net",
  });
  assert.deepEqual(said(await other.post("passkey-sign-in", { passkey: phished })), [
    403,
    "wrong-passkey",
  ]);

  // The same data without the proxy, opened on the machine itself: there the address is
  // `localhost`. A passkey of one address is none at the other, and the list says where each
  // belongs.
  await app.stop();
  const again = await startApp(t, {
    scryptCost: CHEAP,
    storage: openOn(app.directory),
    nowMs: time.now,
    env: { ITSYNCS_WITHOUT_ADMIN: "no", ITSYNCS_PUBLIC_URL: PUBLIC },
  });
  const port = new URL(again.url).port;
  const at = (): AdminBrowser => new AdminBrowser(again.url, { host: `localhost:${port}` });
  const here = await at().mustSignIn();
  const listed = await passkeys(here);
  assert.equal(listed.address, `http://localhost:${port}`);
  assert.deepEqual(
    listed.list.map((row) => [row.address, row.here]),
    [["notes.example.com", false]],
  );
  const mixed = at();
  const question = (await mixed.post("passkey-ask")).body.options as Json;
  assert.equal(question.rpId, "localhost");
  const moved = passkey.assert(question, mixed.origin);
  assert.deepEqual(said(await mixed.post("passkey-sign-in", { passkey: moved })), [
    403,
    "wrong-passkey",
  ]);
  // One of this address is added beside it, and each works where it belongs.
  const second = new SoftPasskey("RS256");
  await mustAdd(here, second, "This machine");
  assert.deepEqual(
    (await passkeys(here)).list.map((row) => [row.address, row.here]),
    [
      ["notes.example.com", false],
      ["localhost", true],
    ],
  );
  assert.equal((await signIn(at(), second)).status, 200);
});

test("with no public address, or one that is no https name, there are no passkeys behind a proxy", async (t) => {
  for (const address of ["", "http://notes.example.com", "https://192.0.2.7"]) {
    const host = address === "" ? "notes.example.com" : new URL(address).host;
    const env = { ...PROXY, ITSYNCS_PUBLIC_URL: address };
    const { app, owner } = await startBehind(t, env, host);
    const told = await passkeys(owner);
    assert.deepEqual([told.here, told.address], [false, null], address);
    assert.deepEqual(said(await owner.post("passkey-setup")), [409, "no-passkeys-here"]);
    assert.deepEqual(said(await owner.post("passkey-again")), [409, "no-passkeys-here"]);
    const stranger = new AdminBrowser(app.url, through("203.0.113.10", host));
    assert.equal((await stranger.get("session")).body.passkeys, false);
    assert.deepEqual(said(await stranger.post("passkey-ask")), [409, "no-passkeys-here"]);
    assert.deepEqual(said(await stranger.post("passkey-sign-in", { passkey: {} })), [
      403,
      "passkey-expired",
    ]);
  }
});

test("there are never more passkeys than the most, and before the first start there is none", async (t) => {
  const { app, owner } = await start(t);
  for (let i = 0; i < MOST_PASSKEYS; i++) await mustAdd(owner, new SoftPasskey(), `Key ${i}`);
  assert.deepEqual(said(await owner.post("passkey-setup")), [409, "too-many-passkeys"]);
  assert.equal((await passkeys(owner)).list.length, MOST_PASSKEYS);
  // The routes without a session ask for the header no form can send, like every change.
  const plain = await local(app).post("passkey-ask", {}, { "x-requested-with": "" });
  assert.deepEqual(said(plain), [403, "cross-site"]);
});
