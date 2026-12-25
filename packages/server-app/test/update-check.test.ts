/**
 * The check for a newer version (spec 011), against a stand-in for GitHub on this machine: what is
 * sent, what each answer means, when it is asked, and that nothing is asked while it is off.
 */
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { type TestContext, test } from "node:test";
import { Logger } from "#src/log.js";
import {
  askLatest,
  compareVersions,
  DAY_MS,
  DAY_SPREAD_MS,
  isNewer,
  LATEST_RELEASE_URL,
  MAX_ANSWER_BYTES,
  NOW_GAP_MS,
  NOW_PER_HOUR,
  NotAnswered,
  nodeTransport,
  parseVersion,
  REQUEST_HEADERS,
  readAnswer,
  releasePage,
  START_SPREAD_MS,
  START_WAIT_MS,
  type Timers,
  type Transport,
  UpdateCheck,
  type UpdateCheckOptions,
} from "#src/update-check.js";

// A stand-in for GitHub

interface Asked {
  readonly method: string;
  readonly url: string;
  /** Every header line as it came, names in small letters. */
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

type Answer = (request: http.IncomingMessage, response: http.ServerResponse) => void;

interface FakeGitHub {
  readonly url: string;
  readonly origin: string;
  readonly asked: Asked[];
  answer: Answer;
}

const json =
  (status: number, value: unknown): Answer =>
  (_, response) => {
    response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
    response.end(JSON.stringify(value));
  };

/** What GitHub tells of a release, with the fields this server never reads too. */
const release = (tag: string, over: Record<string, unknown> = {}): Answer =>
  json(200, {
    tag_name: tag,
    name: "<img src=x onerror=alert(1)>",
    body: "<script>alert(1)</script> [a link](javascript:alert(1))",
    html_url: "https://evil.example/releases/1",
    draft: false,
    prerelease: false,
    ...over,
  });

async function fakeGitHub(t: TestContext, answer: Answer = release("0.2.0")): Promise<FakeGitHub> {
  const asked: Asked[] = [];
  const fake: FakeGitHub = { url: "", origin: "", asked, answer };
  const server = http.createServer((request, response) => {
    const headers: Record<string, string> = {};
    for (let at = 0; at < request.rawHeaders.length; at += 2) {
      headers[(request.rawHeaders[at] ?? "").toLowerCase()] = request.rawHeaders[at + 1] ?? "";
    }
    const parts: Buffer[] = [];
    request.on("data", (part: Buffer) => parts.push(part));
    request.on("end", () => {
      asked.push({
        method: request.method ?? "",
        url: request.url ?? "",
        headers,
        body: Buffer.concat(parts).toString(),
      });
      fake.answer(request, response);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  Object.assign(fake, {
    origin: `http://127.0.0.1:${port}`,
    url: `http://127.0.0.1:${port}/repos/raiz-toff/ItSyncs/releases/latest`,
  });
  return fake;
}

// A clock and a timer that the test moves

class Hands implements Timers {
  now = Date.UTC(2026, 11, 3, 12);
  /** The one timer that is set, as the time it rings at. */
  ringsAt: number | null = null;
  #run: (() => void) | null = null;
  set(run: () => void, ms: number): unknown {
    this.#run = run;
    this.ringsAt = this.now + ms;
    return run;
  }
  clear(): void {
    this.#run = null;
    this.ringsAt = null;
  }
  /** Moves the clock to the timer's time and lets it ring. False: no timer is set. */
  async ring(check: UpdateCheck): Promise<boolean> {
    if (this.#run === null || this.ringsAt === null) return false;
    const run = this.#run;
    this.now = this.ringsAt;
    this.clear();
    run();
    await settled(check);
    return true;
  }
}

async function settled(check: UpdateCheck): Promise<void> {
  for (let i = 0; i < 3; i += 1) {
    await check.idle();
    await new Promise((resolve) => setImmediate(resolve));
  }
}

class Kept {
  readonly values = new Map<string, string>();
  setting(name: string): string | null {
    return this.values.get(name) ?? null;
  }
  setSetting(name: string, value: string | null): void {
    if (value === null) this.values.delete(name);
    else this.values.set(name, value);
  }
}

interface Made {
  readonly check: UpdateCheck;
  readonly hands: Hands;
  readonly kept: Kept;
  readonly lines: { level: string; code: string; result?: string; status?: number }[];
}

function make(
  fake: FakeGitHub | null,
  over: Partial<UpdateCheckOptions> & { hands?: Hands; kept?: Kept; spread?: number } = {},
): Made {
  const hands = over.hands ?? new Hands();
  const kept = over.kept ?? new Kept();
  const lines: Made["lines"] = [];
  const log = new Logger(
    "debug",
    (line) => lines.push(JSON.parse(line)),
    () => hands.now,
  );
  const check = new UpdateCheck({
    current: "0.1.0",
    allowed: true,
    records: kept,
    hasAdmin: () => true,
    log,
    nowMs: () => hands.now,
    url: fake?.url ?? null,
    timers: hands,
    random: () => over.spread ?? 0.5,
    ...over,
  });
  return { check, hands, kept, lines };
}

// Versions

test("a version is three numbers, with or without a v, and nothing else", () => {
  assert.deepEqual(parseVersion("0.1.0"), { major: 0, minor: 1, patch: 0 });
  assert.deepEqual(parseVersion("v1.20.3"), { major: 1, minor: 20, patch: 3 });
  for (const text of [
    "1.0.0-rc.1",
    "1.0.0-beta",
    "1.0.0+build.5",
    "1.0",
    "1",
    "1.0.0.0",
    "01.0.0",
    "1.0.0 ",
    " 1.0.0",
    "V1.0.0",
    "vv1.0.0",
    "release-1.0.0",
    "1.0.x",
    "latest",
    "",
    "1.0.0\n",
    "<b>1.0.0</b>",
    "9999999.0.0",
    `1.0.${"0".repeat(60)}`,
    null,
    undefined,
    100,
    ["1.0.0"],
  ]) {
    assert.equal(parseVersion(text), null, JSON.stringify(text));
  }
});

test("versions are compared as numbers, part by part", () => {
  const order = ["0.1.0", "0.1.1", "0.2.0", "0.10.0", "1.0.0", "1.0.10", "2.0.0"];
  for (let a = 0; a < order.length; a += 1) {
    for (let b = 0; b < order.length; b += 1) {
      const [x, y] = [parseVersion(order[a]), parseVersion(order[b])];
      assert.ok(x !== null && y !== null);
      assert.equal(Math.sign(compareVersions(x, y)), Math.sign(a - b), `${order[a]} ${order[b]}`);
      assert.equal(isNewer(order[a] ?? null, order[b] ?? ""), a > b);
    }
  }
  assert.equal(isNewer("v0.2.0", "0.1.0"), true);
  assert.equal(isNewer("0.2.0-rc.1", "0.1.0"), false, "a pre-release is no version to tell");
  assert.equal(isNewer("0.2.0", "not a version"), false);
  assert.equal(isNewer(null, "0.1.0"), false);
});

test("the link to a release is built here, from the fixed address and our own reading", () => {
  assert.equal(releasePage("0.2.0"), "https://github.com/raiz-toff/ItSyncs/releases/tag/0.2.0");
  assert.equal(releasePage("v0.2.0"), "https://github.com/raiz-toff/ItSyncs/releases/tag/0.2.0");
  assert.equal(releasePage("0.2.0/../../evil"), null);
  assert.equal(releasePage(null), null);
});

// What is sent

test("the request names GitHub's public API and the one repository", () => {
  assert.equal(
    LATEST_RELEASE_URL,
    "https://api.github.com/repos/raiz-toff/ItSyncs/releases/latest",
  );
});

test("exactly these lines are sent, and nothing about this server", async (t) => {
  const fake = await fakeGitHub(t);
  const { check } = make(fake, { current: "0.1.0" });
  assert.equal(await check.checkNow(), "checked");
  assert.equal(fake.asked.length, 1);
  const [asked] = fake.asked;
  assert.equal(asked?.method, "GET");
  assert.equal(asked?.url, "/repos/raiz-toff/ItSyncs/releases/latest");
  assert.equal(asked?.body, "");
  assert.deepEqual(asked?.headers, {
    "user-agent": "ItSyncs",
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    connection: "close",
    host: new URL(fake.url).host,
  });
  // Nothing of the running version, in a header or in the address.
  assert.doesNotMatch(JSON.stringify(asked), /0\.1\.0/);
  assert.deepEqual(Object.keys(REQUEST_HEADERS), [
    "User-Agent",
    "Accept",
    "X-GitHub-Api-Version",
    "Connection",
  ]);
});

// What each answer means

async function found(t: TestContext, answer: Answer, current = "0.1.0") {
  const fake = await fakeGitHub(t, answer);
  const made = make(fake, { current });
  assert.equal(await made.check.checkNow(), "checked");
  return { ...made, fake, view: made.check.view() };
}

test("a newer release is told, with its number and the link we built", async (t) => {
  const { view, lines } = await found(t, release("0.2.0"));
  assert.equal(view.result, "newer");
  assert.equal(view.latest, "0.2.0");
  assert.equal(view.current, "0.1.0");
  assert.equal(view.releasePage, "https://github.com/raiz-toff/ItSyncs/releases/tag/0.2.0");
  assert.equal(view.dismissed, false);
  // Nothing GitHub wrote is passed on: not its name, its notes or its link.
  assert.doesNotMatch(JSON.stringify(view), /img|script|evil|javascript/);
  assert.deepEqual(
    lines.map(({ level, code, result }) => [level, code, result]),
    [["info", "update-check", "newer"]],
  );
});

test("a tag with a v in front is the same version", async (t) => {
  const { view } = await found(t, release("v0.2.0"));
  assert.deepEqual([view.result, view.latest], ["newer", "0.2.0"]);
});

test("the same version is up to date", async (t) => {
  const { view } = await found(t, release("0.1.0"));
  assert.deepEqual([view.result, view.latest, view.releasePage], ["current", null, null]);
});

test("an older release is up to date", async (t) => {
  const { view } = await found(t, release("0.0.9"), "0.1.0");
  assert.deepEqual([view.result, view.latest], ["current", null]);
});

test("a pre-release is ignored, by its mark and by its tag", async (t) => {
  const marked = await found(t, release("0.2.0", { prerelease: true }));
  assert.deepEqual([marked.view.result, marked.view.latest], ["current", null]);
  const tagged = await found(t, release("0.2.0-rc.1"));
  assert.deepEqual([tagged.view.result, tagged.view.latest], ["current", null]);
});

test("a draft is ignored", async (t) => {
  const { view } = await found(t, release("0.2.0", { draft: true }));
  assert.deepEqual([view.result, view.latest], ["current", null]);
});

test("a tag that is no version is ignored", async (t) => {
  for (const tag of ["nightly", "", 5, null, "0.2", "<b>9.9.9</b>"]) {
    const { view } = await found(t, release(tag as string));
    assert.deepEqual([view.result, view.latest], ["current", null], JSON.stringify(tag));
  }
});

test("a repository with no release yet answers 404, and that is up to date", async (t) => {
  // What GitHub answers today for the repository, word for word.
  const { view, lines } = await found(
    t,
    json(404, {
      message: "Not Found",
      documentation_url: "https://docs.github.com/rest/releases/releases#get-the-latest-release",
      status: "404",
    }),
  );
  assert.deepEqual([view.result, view.latest], ["current", null]);
  assert.deepEqual(
    lines.map(({ level, result }) => [level, result]),
    [["info", "no-release"]],
  );
});

const notReached: readonly (readonly [string, Answer, string])[] = [
  [
    "JSON that is cut off",
    (_, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end('{"tag_name": "0.2.0", "dra');
    },
    "not-json",
  ],
  [
    "a page in place of JSON",
    (_, response) => {
      response.writeHead(200, { "content-type": "text/html" });
      response.end("<!doctype html><html><body>Sign in to the hotel's network</body></html>");
    },
    "not-json",
  ],
  ["JSON that is a list", json(200, [{ tag_name: "0.2.0" }]), "not-json"],
  ["JSON that is a text", json(200, "0.2.0"), "not-json"],
  [
    "bytes that are no text",
    (_, response) => {
      response.writeHead(200);
      response.end(Buffer.from([0xff, 0xfe, 0x00, 0x7b]));
    },
    "not-json",
  ],
  [
    "the rate limit, as 403",
    (_, response) => {
      response.writeHead(403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1796359364" });
      response.end(JSON.stringify({ message: "API rate limit exceeded for 203.0.113.5." }));
    },
    "rate-limited",
  ],
  ["the rate limit, as 429", json(429, { message: "too many" }), "rate-limited"],
  ["GitHub being down", json(503, { message: "unavailable" }), "status"],
  ["an answer with no content", json(204, null), "status"],
  [
    "a redirect to nowhere",
    (_, response) => {
      response.writeHead(302);
      response.end();
    },
    "redirect",
  ],
  [
    "a connection that is cut",
    (request) => {
      request.socket.destroy();
    },
    "no-answer",
  ],
];

for (const [name, answer, why] of notReached) {
  test(`${name}: GitHub was not reached, calmly`, async (t) => {
    const { view, lines, kept } = await found(t, answer);
    assert.equal(view.result, "not-reached");
    assert.equal(view.latest, null);
    assert.ok(view.checkedAt !== null);
    assert.deepEqual(
      lines.map(({ level, code, result }) => [level, code, result]),
      [["info", "update-check", why]],
      "one line, and never a warning or an error",
    );
    assert.ok(kept.values.has("update-state"), "kept, so a restart does not ask again today");
  });
}

test("a check that did not reach GitHub keeps the newer version found before", async (t) => {
  const fake = await fakeGitHub(t, release("0.2.0"));
  const { check, hands } = make(fake);
  await check.checkNow();
  hands.now += 2 * NOW_GAP_MS;
  fake.answer = json(503, {});
  await check.checkNow();
  const view = check.view();
  assert.deepEqual([view.result, view.latest], ["not-reached", "0.2.0"]);
  hands.now += 2 * NOW_GAP_MS;
  fake.answer = json(404, {});
  await check.checkNow();
  assert.deepEqual([check.view().result, check.view().latest], ["current", null]);
});

test("nobody answers at all: not reached, and nothing is thrown", async () => {
  // An ephemeral port that just closed, so every OS refuses at once instead of dropping packets.
  const closed = http.createServer();
  await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
  const { port } = closed.address() as AddressInfo;
  await new Promise<void>((resolve) => closed.close(() => resolve()));
  const { check, lines } = make(null, { url: `http://127.0.0.1:${port}/latest` });
  assert.equal(await check.checkNow(), "checked");
  assert.equal(check.view().result, "not-reached");
  assert.deepEqual(
    lines.map(({ level, result }) => [level, result]),
    [["info", "no-answer"]],
  );
});

// Time and size

test("an answer that does not come ends the wait", async (t) => {
  const fake = await fakeGitHub(t, () => {});
  const started = Date.now();
  await assert.rejects(
    nodeTransport(new URL(fake.url), REQUEST_HEADERS, { timeoutMs: 150, maxBytes: 1000 }),
    (cause) => cause instanceof NotAnswered && cause.why === "timeout",
  );
  assert.ok(Date.now() - started < 2_000);
  // A body that begins and never ends is a wait too.
  fake.answer = (_, response) => {
    response.writeHead(200);
    response.write('{"tag_name":');
  };
  await assert.rejects(
    nodeTransport(new URL(fake.url), REQUEST_HEADERS, { timeoutMs: 150, maxBytes: 1000 }),
    (cause) => cause instanceof NotAnswered && cause.why === "timeout",
  );
});

test("a wait that ended is told as not reached", async () => {
  const never: Transport = () => Promise.reject(new NotAnswered("timeout"));
  assert.deepEqual(await askLatest(never, new URL(LATEST_RELEASE_URL)), {
    kind: "not-reached",
    why: "timeout",
  });
  const broken: Transport = () => Promise.reject(new Error("anything"));
  assert.deepEqual(await askLatest(broken, new URL(LATEST_RELEASE_URL)), {
    kind: "not-reached",
    why: "no-answer",
  });
});

test("a huge answer is read up to its limit and no further", async (t) => {
  let written = 0;
  const fake = await fakeGitHub(t, (_, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    const piece = Buffer.alloc(64 * 1024, 0x20);
    const more = (): void => {
      // It would never end by itself.
      while (!response.destroyed && response.write(piece)) written += piece.length;
      if (!response.destroyed) response.once("drain", more);
    };
    response.on("error", () => {});
    more();
  });
  const { check } = make(fake);
  await check.checkNow();
  assert.equal(check.view().result, "not-reached");
  assert.ok(written < MAX_ANSWER_BYTES + 16 * 1024 * 1024, `${written} bytes were written`);
  await assert.rejects(
    nodeTransport(new URL(fake.url), REQUEST_HEADERS, { timeoutMs: 5_000, maxBytes: 100_000 }),
    (cause) => cause instanceof NotAnswered && cause.why === "too-large",
  );
});

// Redirects

test("a redirect to another host is not followed: that host hears nothing", async (t) => {
  const other = await fakeGitHub(t, release("9.9.9"));
  const fake = await fakeGitHub(t, (_, response) => {
    response.writeHead(302, {
      location: `${other.origin}/repos/raiz-toff/ItSyncs/releases/latest`,
    });
    response.end();
  });
  const { check, lines } = make(fake);
  await check.checkNow();
  assert.equal(other.asked.length, 0);
  assert.equal(fake.asked.length, 1);
  assert.deepEqual([check.view().result, check.view().latest], ["not-reached", null]);
  assert.deepEqual(
    lines.map(({ level, result }) => [level, result]),
    [["info", "redirect"]],
  );
});

test("a redirect is not followed to another port, to plain HTTP, or to a name that looks alike", async () => {
  const base = new URL(LATEST_RELEASE_URL);
  for (const location of [
    "http://api.github.com/repos/raiz-toff/ItSyncs/releases/latest",
    "https://api.github.com:8443/latest",
    "https://api.github.com.evil.example/latest",
    "https://github.com/raiz-toff/ItSyncs/releases/latest",
    "https://evil.example/?api.github.com",
    "//evil.example/latest",
    "https://api.github.com@evil.example/latest",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "",
  ]) {
    const asked: string[] = [];
    const transport: Transport = (url) => {
      asked.push(url.href);
      return Promise.resolve({ status: 301, location, body: new Uint8Array() });
    };
    const said = await askLatest(transport, base);
    assert.deepEqual(said, { kind: "not-reached", why: "redirect" }, location);
    assert.deepEqual(asked, [base.href], location);
  }
});

test("a redirect that stays at GitHub's API is followed, a few times and not for ever", async (t) => {
  // As GitHub answers for a repository that was renamed.
  const fake = await fakeGitHub(t, (request, response) => {
    if (request.url === "/repositories/1/releases/latest")
      return release("0.3.0")(request, response);
    response.writeHead(301, { location: "/repositories/1/releases/latest" });
    response.end();
  });
  const { check } = make(fake);
  await check.checkNow();
  assert.deepEqual([check.view().result, check.view().latest], ["newer", "0.3.0"]);
  assert.equal(fake.asked.length, 2);
  // The same lines go to the second address, and nothing more.
  assert.deepEqual(Object.keys(fake.asked[1]?.headers ?? {}).sort(), [
    "accept",
    "connection",
    "host",
    "user-agent",
    "x-github-api-version",
  ]);
  const asked: string[] = [];
  const round: Transport = (url) => {
    asked.push(url.href);
    return Promise.resolve({ status: 302, location: "/again", body: new Uint8Array() });
  };
  assert.deepEqual(await askLatest(round, new URL(LATEST_RELEASE_URL)), {
    kind: "not-reached",
    why: "redirect",
  });
  assert.equal(asked.length, 4);
});

test("what an answer says is read by its status first", () => {
  const body = new TextEncoder().encode(JSON.stringify({ tag_name: "0.2.0" }));
  assert.deepEqual(readAnswer({ status: 200, location: null, body }), {
    kind: "release",
    version: "0.2.0",
  });
  assert.deepEqual(readAnswer({ status: 404, location: null, body }), { kind: "none" });
  assert.deepEqual(readAnswer({ status: 500, location: null, body }), {
    kind: "not-reached",
    why: "status",
    status: 500,
  });
});

// When

test("after a start the first check waits, with a random spread, and asks nothing before", async (t) => {
  const fake = await fakeGitHub(t);
  for (const [spread, wait] of [
    [0, START_WAIT_MS],
    [0.5, START_WAIT_MS + START_SPREAD_MS / 2],
    [0.999, START_WAIT_MS + 0.999 * START_SPREAD_MS],
  ] as const) {
    const { check, hands } = make(fake, { spread });
    const started = hands.now;
    check.start();
    assert.equal(hands.ringsAt, started + wait);
    assert.equal(fake.asked.length, 0, "nothing is asked at the start itself");
    check.stop();
    assert.equal(hands.ringsAt, null);
  }
  assert.ok(START_WAIT_MS >= 10_000 && START_SPREAD_MS >= 60_000);
});

test("once a day at most: the timer asks once, and next a day and a little later", async (t) => {
  const fake = await fakeGitHub(t);
  const { check, hands } = make(fake, { spread: 0.25 });
  check.start();
  assert.equal(await hands.ring(check), true);
  assert.equal(fake.asked.length, 1);
  const first = hands.now;
  assert.equal(hands.ringsAt, first + DAY_MS + 0.25 * DAY_SPREAD_MS);
  for (let day = 2; day <= 5; day += 1) {
    const before = hands.now;
    assert.equal(await hands.ring(check), true);
    assert.equal(fake.asked.length, day);
    assert.ok(hands.now - before >= DAY_MS, "never two within a day");
  }
});

test("a restart within the day asks nothing again, and waits out the rest of the day", async (t) => {
  const fake = await fakeGitHub(t);
  const first = make(fake);
  first.check.start();
  await first.hands.ring(first.check);
  assert.equal(fake.asked.length, 1);
  const checkedAt = first.hands.now;
  first.check.stop();

  // Three hours later the server starts again, on the same admin data.
  const hands = new Hands();
  hands.now = checkedAt + 3 * 60 * 60_000;
  const second = make(fake, { hands, kept: first.kept, spread: 0 });
  assert.deepEqual(
    [second.check.view().result, second.check.view().latest],
    ["newer", "0.2.0"],
    "the answer is there without a request",
  );
  second.check.start();
  assert.equal(hands.ringsAt, checkedAt + DAY_MS);
  assert.equal(fake.asked.length, 1);
  await hands.ring(second.check);
  assert.equal(fake.asked.length, 2);
});

test("a start more than a day after the last check asks shortly after the start", async (t) => {
  const fake = await fakeGitHub(t);
  const first = make(fake);
  await first.check.checkNow();
  const hands = new Hands();
  hands.now = first.hands.now + 3 * DAY_MS;
  const second = make(fake, { hands, kept: first.kept, spread: 0 });
  second.check.start();
  assert.equal(hands.ringsAt, hands.now + START_WAIT_MS);
});

test("a clock that went back does not put the check off", async (t) => {
  const fake = await fakeGitHub(t);
  const first = make(fake);
  await first.check.checkNow();
  const hands = new Hands();
  hands.now = first.hands.now - 400 * DAY_MS;
  const second = make(fake, { hands, kept: first.kept, spread: 0 });
  second.check.start();
  assert.equal(hands.ringsAt, hands.now + START_WAIT_MS);
  await hands.ring(second.check);
  assert.equal(fake.asked.length, 2);
});

test("a failed check is not tried again before the next day", async (t) => {
  const fake = await fakeGitHub(t, json(503, {}));
  const { check, hands } = make(fake, { spread: 0 });
  check.start();
  await hands.ring(check);
  assert.equal(fake.asked.length, 1);
  assert.equal(hands.ringsAt, hands.now + DAY_MS);
});

test("Check now asks at once, then not again for a minute, and not often in an hour", async (t) => {
  const fake = await fakeGitHub(t);
  const { check, hands } = make(fake);
  assert.equal(await check.checkNow(), "checked");
  assert.equal(await check.checkNow(), "too-soon");
  hands.now += NOW_GAP_MS - 1;
  assert.equal(await check.checkNow(), "too-soon");
  assert.equal(fake.asked.length, 1);
  for (let n = 2; n <= NOW_PER_HOUR; n += 1) {
    hands.now += NOW_GAP_MS;
    assert.equal(await check.checkNow(), "checked", `${n}`);
  }
  hands.now += NOW_GAP_MS;
  assert.equal(await check.checkNow(), "too-soon", "the hour's count is used up");
  assert.equal(fake.asked.length, NOW_PER_HOUR);
  hands.now += 60 * 60_000;
  assert.equal(await check.checkNow(), "checked");
});

test("Check now moves the day: the timer does not ask again within it", async (t) => {
  const fake = await fakeGitHub(t);
  const { check, hands } = make(fake, { spread: 0 });
  check.start();
  hands.now += 5_000;
  await check.checkNow();
  assert.equal(fake.asked.length, 1);
  assert.equal(hands.ringsAt, hands.now + DAY_MS);
});

test("two that ask at the same moment share one request", async (t) => {
  const fake = await fakeGitHub(t);
  const { check } = make(fake);
  const said = await Promise.all([check.checkNow(), check.checkNow(), check.checkNow()]);
  assert.deepEqual(said, ["checked", "checked", "checked"]);
  assert.equal(fake.asked.length, 1);
});

test("nothing is asked while there is no admin, and not at once when there is one", async (t) => {
  const fake = await fakeGitHub(t);
  let admin = false;
  const { check, hands } = make(fake, { hasAdmin: () => admin, spread: 0 });
  check.start();
  for (let i = 0; i < 5; i += 1) assert.equal(await hands.ring(check), true);
  assert.equal(fake.asked.length, 0);
  admin = true;
  // The owner has just finished the first start, which says that the check exists.
  await hands.ring(check);
  assert.equal(fake.asked.length, 0);
  assert.equal(hands.ringsAt, hands.now + START_WAIT_MS);
  await hands.ring(check);
  assert.equal(fake.asked.length, 1);
});

// The switch

test("turned off by the setting: no request, no timer, whatever is pressed", async (t) => {
  const fake = await fakeGitHub(t);
  const { check, hands, lines } = make(fake, { allowed: false });
  check.start();
  assert.equal(hands.ringsAt, null);
  assert.equal(await check.checkNow(), "off");
  assert.equal(await check.turn(true), "off-by-setting");
  assert.equal(await check.checkNow(), "off");
  assert.equal(await hands.ring(check), false);
  assert.deepEqual(check.view(), {
    current: "0.1.0",
    check: "off-by-setting",
    checkedAt: null,
    result: null,
    latest: null,
    releasePage: null,
    dismissed: false,
  });
  assert.equal(fake.asked.length, 0);
  assert.deepEqual(lines, []);
});

test("turned off on the page: the timer ends, nothing is asked, and nothing old is shown", async (t) => {
  const fake = await fakeGitHub(t);
  const { check, hands, kept } = make(fake);
  check.start();
  await hands.ring(check);
  assert.equal(fake.asked.length, 1);
  assert.equal(check.view().latest, "0.2.0");

  assert.equal(await check.turn(false), "done");
  assert.equal(hands.ringsAt, null, "no timer waits");
  assert.equal(kept.values.get("update-check"), "off");
  assert.equal(await check.checkNow(), "off");
  const view = check.view();
  assert.deepEqual(
    [view.check, view.result, view.latest, view.checkedAt],
    ["off", null, null, null],
  );
  hands.now += 30 * DAY_MS;
  assert.equal(await hands.ring(check), false);
  assert.equal(fake.asked.length, 1, "not one request while it is off");

  // The switch holds over a restart, with no request at the start.
  const again = make(fake, { kept, hands: new Hands() });
  again.check.start();
  assert.equal(again.hands.ringsAt, null);
  assert.equal(again.check.view().check, "off");
  assert.equal(fake.asked.length, 1);
});

test("turned on again on the page: it asks at once and sets its timer", async (t) => {
  const fake = await fakeGitHub(t);
  const { check, hands } = make(fake, { spread: 0 });
  check.start();
  await check.turn(false);
  hands.now += 10 * DAY_MS;
  assert.equal(await check.turn(true), "done");
  assert.equal(fake.asked.length, 1);
  assert.deepEqual([check.view().check, check.view().latest], ["on", "0.2.0"]);
  assert.equal(hands.ringsAt, hands.now + DAY_MS);
  assert.equal(await check.turn(true), "done", "on already");
  assert.equal(fake.asked.length, 1);
});

test("turned off while an answer is on its way: the answer is not kept", async (t) => {
  let answerNow: () => void = () => {};
  const fake = await fakeGitHub(t, (request, response) => {
    answerNow = () => release("0.2.0")(request, response);
  });
  const { check, kept } = make(fake);
  const asking = check.checkNow();
  while (fake.asked.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
  await check.turn(false);
  answerNow();
  await asking;
  assert.equal(kept.values.has("update-state"), false);
  assert.equal(check.view().latest, null);
});

test("a stop ends a request that is under way, and nothing is kept after it", async (t) => {
  const fake = await fakeGitHub(t, () => {});
  const { check, kept, hands } = make(fake);
  check.start();
  const asking = check.checkNow();
  while (fake.asked.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
  const started = Date.now();
  check.stop();
  await asking;
  assert.ok(Date.now() - started < 2_000, "it does not wait for the answer");
  assert.equal(kept.values.has("update-state"), false);
  assert.equal(hands.ringsAt, null);
  assert.equal(await check.checkNow(), "off");
});

// Dismissal

test("the notice is hidden for one version, and comes back for the next", async (t) => {
  const fake = await fakeGitHub(t, release("0.2.0"));
  const { check, hands, kept } = make(fake);
  await check.checkNow();
  assert.equal(check.dismiss("0.3.0", true), false, "only the version that is shown");
  assert.equal(check.dismiss("0.2.0", true), true);
  assert.equal(check.view().dismissed, true);
  assert.equal(check.view().latest, "0.2.0", "Settings goes on showing it");

  // Over a restart.
  const again = make(fake, { kept, hands });
  assert.equal(again.check.view().dismissed, true);

  // Shown again by the owner.
  assert.equal(check.dismiss("0.2.0", false), true);
  assert.equal(check.view().dismissed, false);
  check.dismiss("0.2.0", true);

  // The next version.
  fake.answer = release("0.3.0");
  hands.now += 2 * NOW_GAP_MS;
  await check.checkNow();
  assert.deepEqual([check.view().latest, check.view().dismissed], ["0.3.0", false]);
});

test("nothing can be dismissed while no newer version is known", async (t) => {
  const fake = await fakeGitHub(t, release("0.1.0"));
  const { check } = make(fake);
  await check.checkNow();
  for (const version of ["0.1.0", "0.2.0", "", null, 5]) {
    assert.equal(check.dismiss(version, true), false);
  }
});

test("after the server itself was updated, the notice is gone without a request", async (t) => {
  const fake = await fakeGitHub(t, release("0.2.0"));
  const before = make(fake, { current: "0.1.0" });
  await before.check.checkNow();
  before.check.dismiss("0.2.0", true);
  const after = make(fake, { current: "0.2.0", kept: before.kept, hands: before.hands });
  const view = after.check.view();
  assert.deepEqual(
    [view.current, view.result, view.latest, view.dismissed],
    ["0.2.0", "current", null, false],
  );
  assert.equal(fake.asked.length, 1);
});

test("admin data that holds something else is read as nothing, and never as a version", () => {
  for (const text of [
    "",
    "null",
    "[]",
    "{",
    '{"checkedAtMs":"now"}',
    '{"checkedAtMs":1e300,"reached":true,"latest":"0.2.0"}',
  ]) {
    const kept = new Kept();
    kept.values.set("update-state", text);
    const { check } = make(null, { kept });
    assert.deepEqual([check.view().result, check.view().latest], [null, null], text);
  }
  const kept = new Kept();
  kept.values.set(
    "update-state",
    JSON.stringify({ checkedAtMs: 1, reached: true, latest: "<script>9.9.9</script>" }),
  );
  const { check } = make(null, { kept });
  assert.deepEqual([check.view().result, check.view().latest], ["current", null]);
});

test("when the admin data cannot be read as the timer rings, nothing is thrown and it rings again in a day", async (t) => {
  const fake = await fakeGitHub(t);
  const kept = new Kept();
  let broken = false;
  const records = {
    setting: (name: string): string | null => {
      if (broken) throw new Error("the database is busy");
      return kept.setting(name);
    },
    setSetting: (name: string, value: string | null): void => kept.setSetting(name, value),
  };
  const { check, hands, lines } = make(fake, { records, spread: 0 });
  check.start();
  broken = true;
  assert.equal(await hands.ring(check), true);
  assert.equal(fake.asked.length, 0);
  assert.equal(hands.ringsAt, hands.now + DAY_MS);
  assert.deepEqual(
    lines.map(({ level, code, result }) => [level, code, result]),
    [["info", "update-check", "not-done"]],
  );
  broken = false;
  await hands.ring(check);
  assert.equal(fake.asked.length, 1);
});
