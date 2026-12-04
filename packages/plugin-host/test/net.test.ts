/** The HTTP client and the hint socket. */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type CapabilitiesRequest,
  type EpochId,
  encodeCapabilitiesResponse,
  encodeHint,
  encodeResponse,
  type Hint,
  type PullRequest,
  type Response,
  toByteSize,
  toCounter,
  toSafeCount,
  toSeq,
} from "@obsidockd/protocol";
import { HttpSyncClient, type HttpSyncClientOptions } from "#src/net/client.js";
import { HintChannel, LONGEST_WAIT_MS } from "#src/net/hints.js";
import { fetchHttp, type HttpAnswer, type HttpPort, requestUrlHttp } from "#src/net/http.js";
import { FakeClock, FakeSockets, RecordingLog, seededRandom } from "#src/testing/index.js";
import { idle } from "./support.js";

const EPOCH = "11111111-1111-4111-8111-111111111111" as EpochId;
const TOKEN = "secret-token";

const PULL = {
  version: 1,
  kind: "pull",
  vault: "vault-1",
  epoch: null,
  nonce: { lineage: null, counter: toCounter(9_007_199_254_740_993n) },
  cursor: null,
  seen: null,
  report: {
    queueLength: toSafeCount(0),
    blockedCount: toSafeCount(0),
    heldCount: toSafeCount(0),
    missingCount: toSafeCount(0),
    lastErrorCode: null,
    protocolVersion: 1,
    softwareVersion: "0.0.0",
  },
} as unknown as PullRequest;

const CAPABILITIES: CapabilitiesRequest = { kind: "capabilities", version: 1 };

interface Posted {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

function client(
  answer: (posted: Posted) => Promise<HttpAnswer>,
  options: Partial<HttpSyncClientOptions> = {},
) {
  const posted: Posted[] = [];
  const log = new RecordingLog();
  const tooLarge: string[] = [];
  const turnedDown: string[] = [];
  let abandoned = 0;
  const http: HttpPort = {
    post(url, headers, body) {
      const call = { url, headers, body };
      posted.push(call);
      return {
        answer: answer(call),
        abandon: () => {
          abandoned++;
        },
      };
    },
  };
  const sync = new HttpSyncClient({
    http,
    baseUrl: "https://sync.example.test/base",
    log,
    notices: {
      tooLargeForServer: (kind) => tooLarge.push(kind),
      turnedDown: (word) => turnedDown.push(word),
    },
    maxOpenRequests: 3,
    forgetOpenRequestMs: 900_000,
    clock: options.clock ?? new FakeClock(idle),
    ...options,
  });
  return { sync, posted, log, tooLarge, turnedDown, abandoned: () => abandoned };
}

const rejection = {
  version: 1,
  kind: "rejection",
  epoch: EPOCH,
  signedEpoch: null,
  code: "not-authorized",
  requestCounter: toCounter(7n),
} as unknown as Response;

const body = (response: Response): string => JSON.stringify(encodeResponse(response));

test("a request is one POST with the token in the header and nowhere else", async () => {
  const { sync, posted } = client(async () => ({ status: 200, text: body(rejection) }));
  const answer = await sync.send(PULL, TOKEN).answer;
  assert.equal(answer?.kind, "rejection");
  const [call] = posted;
  assert.equal(call?.url, "https://sync.example.test/base/sync/pull");
  assert.deepEqual(call?.headers, { Authorization: `Bearer ${TOKEN}` });
  assert.ok(!call?.body.includes(TOKEN));
  assert.ok(call?.body.includes('"9007199254740993"'), "a counter travels as text (W2)");
});

test("a capabilities request carries no token", async () => {
  const capabilities = {
    version: 1,
    epoch: EPOCH,
    currentVersion: 1,
    previousVersion: null,
    chunkSize: toByteSize(1024),
    singleHost: true,
  } as never;
  const text = JSON.stringify(encodeCapabilitiesResponse(capabilities));
  const { sync, posted } = client(async () => ({ status: 200, text }));
  assert.deepEqual(await sync.capabilities(CAPABILITIES).answer, capabilities);
  assert.deepEqual(posted[0]?.headers, {});
});

test("a word of the server's edge is told, and nothing else of such an answer", async () => {
  const answers: HttpAnswer[] = [
    { status: 503, text: '{"error":"setup-first","message":"Set up the server first."}' },
    { status: 429, text: '{"error":"rate-limited"}' },
    { status: 503, text: '{"error":"starting"}' },
    { status: 503, text: '{"error":"__proto__"}' },
    { status: 502, text: "<html>setup-first</html>" },
    { status: 503, text: `{"error":"setup-first","pad":"${"x".repeat(5_000)}"}` },
    { status: 500, text: "null" },
  ];
  const { sync, turnedDown } = client(async () => answers.shift() as HttpAnswer);
  for (const left = answers.length; answers.length > 0; ) {
    assert.ok(left > 0);
    assert.equal(await sync.send(PULL, TOKEN).answer, null);
  }
  assert.deepEqual(turnedDown, ["setup-first", "rate-limited"]);
});

test("any status but 200, an unreadable body and a failure are no response", async () => {
  const answers: (() => Promise<HttpAnswer>)[] = [
    async () => ({ status: 500, text: body(rejection) }),
    async () => ({ status: 302, text: "" }),
    async () => ({ status: 413, text: "" }),
    async () => ({ status: 200, text: "<html>a proxy's page</html>" }),
    async () => ({ status: 200, text: "{}" }),
    async () => ({ status: 200, text: "" }),
    () => Promise.reject(new Error("offline")),
  ];
  for (const answer of answers) {
    const { sync, tooLarge, log } = client(answer);
    assert.equal(await sync.send(PULL, TOKEN).answer, null);
    assert.equal(sync.open, 0);
    const status = (await answer().catch(() => null))?.status;
    assert.deepEqual(tooLarge, status === 413 ? ["pull"] : []);
    assert.ok(!JSON.stringify(log.lines).includes("proxy"));
  }
});

test("X9-A: requests that never settle are counted, and no more than the limit are opened", async () => {
  const clock = new FakeClock(idle);
  const { sync, posted, log, abandoned } = client(() => new Promise(() => {}), { clock });
  const first = sync.send(PULL, TOKEN);
  first.abandon();
  sync.send(PULL, TOKEN);
  sync.send(PULL, TOKEN);
  assert.equal(abandoned(), 1);
  assert.equal(await sync.send(PULL, TOKEN).answer, null);
  assert.equal(posted.length, 3);
  assert.equal(log.count("too-many-open-requests"), 1);
  await clock.run(901_000);
  sync.send(PULL, TOKEN);
  assert.equal(posted.length, 4, "a request that never settles does not count for ever");
});

test("a server address with a query, credentials or a slash at the end is refused", () => {
  for (const baseUrl of [
    "https://h/",
    "https://h?x=1",
    "https://user:pw@h",
    "ftp://h",
    "h",
    "https://h#f",
  ]) {
    assert.throws(() => client(async () => ({ status: 200, text: "" }), { baseUrl }), RangeError);
  }
});

test("the requestUrl adapter asks for every status, and the fetch adapter sends no cookie", async () => {
  let asked: unknown;
  const viaRequestUrl = requestUrlHttp(async (request) => {
    asked = request;
    return { status: 404, text: "x" };
  });
  const call = viaRequestUrl.post("https://h/sync/pull", { A: "b" }, "{}");
  assert.deepEqual(await call.answer, { status: 404, text: "x" });
  assert.deepEqual(asked, {
    url: "https://h/sync/pull",
    method: "POST",
    contentType: "application/json",
    headers: { A: "b" },
    body: "{}",
    throw: false,
  });
  const throwing = requestUrlHttp(() => {
    throw new Error("no network");
  });
  await assert.rejects(throwing.post("https://h", {}, "").answer);

  let init: Record<string, unknown> = {};
  const viaFetch = fetchHttp<AbortSignal>(
    async (_url, given) => {
      init = given as unknown as Record<string, unknown>;
      return { status: 200, text: async () => "ok" };
    },
    () => new AbortController(),
  );
  const fetched = viaFetch.post("https://h", { A: "b" }, "{}");
  assert.deepEqual(await fetched.answer, { status: 200, text: "ok" });
  assert.equal(init.credentials, "omit");
  assert.equal(init.redirect, "error");
  fetched.abandon();
  assert.equal((init.signal as AbortSignal).aborted, true);
});

function channel(options: { silenceLimitMs?: number | null; token?: string | null } = {}) {
  const clock = new FakeClock(idle);
  const sockets = new FakeSockets();
  const log = new RecordingLog();
  const hints: Hint[] = [];
  let opened = 0;
  let token: string | null = options.token === undefined ? TOKEN : options.token;
  const hint = new HintChannel({
    socket: sockets.factory,
    baseUrl: "https://sync.example.test",
    vault: "vault-1",
    identity: { token: () => token },
    clock,
    random: seededRandom(1),
    log,
    silenceLimitMs: options.silenceLimitMs ?? null,
    onHint: (value) => hints.push(value),
    onOpen: () => {
      opened++;
    },
  });
  return {
    clock,
    sockets,
    log,
    hints,
    hint,
    opened: () => opened,
    setToken: (next: string | null) => {
      token = next;
    },
  };
}

const HINT: Hint = { kind: "hint", vault: "vault-1", epoch: EPOCH, head: toSeq(12n) };

test("the hint socket sends the token as its first message, never in the URL", async () => {
  const { clock, sockets, hint, hints, opened, log } = channel();
  hint.start();
  await clock.settle();
  assert.equal(sockets.last.url, "wss://sync.example.test/sync/live");
  assert.deepEqual(sockets.last.sent, []);
  sockets.last.handlers.opened();
  assert.deepEqual(sockets.last.sent, [JSON.stringify({ token: TOKEN, vault: "vault-1" })]);
  assert.equal(opened(), 1);
  sockets.last.handlers.message(JSON.stringify(encodeHint(HINT)));
  sockets.last.handlers.message("not json");
  sockets.last.handlers.message(new ArrayBuffer(2));
  sockets.last.handlers.message(JSON.stringify(encodeHint({ ...HINT, vault: "other" })));
  assert.deepEqual(hints, [HINT]);
  assert.equal(log.count("hint-unreadable"), 2);
});

test("a closed socket is opened again after a growing wait, which a steady socket ends", async () => {
  const { clock, sockets, hint } = channel();
  hint.start();
  await clock.settle();
  const waits: number[] = [];
  for (let i = 0; i < 14; i++) {
    const before = clock.nowMs();
    const count = sockets.all.length;
    sockets.last.handlers.closed();
    while (sockets.all.length === count) await clock.run(100);
    waits.push(clock.nowMs() - before);
  }
  assert.ok((waits[0] as number) <= 1_100);
  assert.ok((waits[5] as number) > (waits[0] as number) * 8);
  assert.ok(Math.max(...waits) <= LONGEST_WAIT_MS + 100);
  sockets.last.handlers.opened();
  await clock.run(40_000);
  const count = sockets.all.length;
  sockets.last.handlers.closed();
  await clock.run(1_100);
  assert.equal(sockets.all.length, count + 1);
});

test("late events of an old socket, a nudge, a refusing network and no token", async () => {
  const { clock, sockets, hint, hints, setToken, opened } = channel();
  sockets.refuses = true;
  hint.start();
  await clock.run(10_000);
  assert.equal(sockets.all.length, 0);
  sockets.refuses = false;
  hint.nudge();
  await clock.settle();
  assert.equal(sockets.all.length, 1);
  const old = sockets.last;
  old.handlers.opened();
  old.handlers.closed();
  old.handlers.closed();
  await clock.run(2_000);
  assert.equal(sockets.all.length, 2, "one close opens one socket");
  old.handlers.message(JSON.stringify(encodeHint(HINT)));
  old.handlers.opened();
  assert.deepEqual(hints, []);
  assert.equal(opened(), 1);
  setToken(null);
  sockets.last.handlers.closed();
  await clock.run(60_000);
  assert.equal(sockets.all.length, 2, "an unpaired device opens no socket");
  setToken(TOKEN);
  await clock.run(600_000);
  assert.equal(sockets.all.length, 3);
  hint.stop();
  assert.equal(sockets.last.closed, true);
  await clock.run(600_000);
  assert.equal(sockets.all.length, 3);
  assert.equal(clock.pending, 0);
});

test("X9-C: with a limit, a silent socket is opened again", async () => {
  const { clock, sockets, hint } = channel({ silenceLimitMs: 60_000 });
  hint.start();
  await clock.settle();
  sockets.last.handlers.opened();
  await clock.run(59_000);
  sockets.last.handlers.message(JSON.stringify(encodeHint(HINT)));
  await clock.run(59_000);
  assert.equal(sockets.all.length, 1);
  await clock.run(5_000);
  assert.equal(sockets.all.length, 2);
  assert.equal(sockets.all[0]?.closed, true);
});
