/** The live-update socket: login, hints, back-pressure, and the ways it ends. */
import assert from "node:assert/strict";
import { connect } from "node:net";
import { type TestContext, test } from "node:test";
import { CLOSE } from "#src/live.js";
import { post, type RunningApp, type StartOptions, startApp, until } from "./support/app.js";
import { RawDevice } from "./support/raw-device.js";

interface Client {
  readonly socket: WebSocket;
  readonly messages: Record<string, unknown>[];
  code: number | null;
}

async function open(app: RunningApp, login: unknown): Promise<Client> {
  const socket = new WebSocket(`${app.url.replace("http", "ws")}/sync/live`);
  const client: Client = { socket, messages: [], code: null };
  socket.addEventListener("message", ({ data }) => {
    client.messages.push(JSON.parse(String(data)) as Record<string, unknown>);
  });
  socket.addEventListener("close", ({ code }) => {
    client.code = code;
  });
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve());
    socket.addEventListener("error", () => reject(new Error("refused")));
  });
  if (login !== undefined) {
    socket.send(
      login instanceof Uint8Array
        ? login
        : typeof login === "string"
          ? login
          : JSON.stringify(login),
    );
  }
  return client;
}

async function joined(t: TestContext, options: StartOptions = {}) {
  const app = await startApp(t, options);
  const device = new RawDevice(app.url, app.issue());
  await device.join();
  const login = { token: device.paired.token, vault: device.paired.vault };
  return { app, device, login };
}

const ended = (client: Client): Promise<void> => until(() => client.code !== null, "it ended");

test("a hint names the vault, the epoch and the head, and nothing else", async (t) => {
  const { app, device, login } = await joined(t);
  const client = await open(app, login);
  await until(() => app.app.live.count() === 1, "the socket is open");
  const { response } = await device.create("a.md", "a\n");
  await until(() => client.messages.length === 1, "the hint came");
  assert.deepEqual(client.messages[0], {
    kind: "hint",
    vault: "notes",
    epoch: device.epoch?.epoch,
    head: response.seen.seq.toString(),
  });
  client.socket.close();
  await until(() => app.app.live.count() === 0, "the socket is gone");
});

test("a login that is wrong in any way ends the socket and opens nothing", async (t) => {
  const { app, device, login } = await joined(t);
  const wrong: unknown[] = [
    "",
    "{",
    "[]",
    {},
    { token: login.token },
    { vault: login.vault },
    { ...login, token: `${login.token}x` },
    { ...login, vault: "other" },
    { ...login, extra: 1 },
    { token: [login.token], vault: login.vault },
  ];
  for (const one of wrong) {
    const client = await open(app, one);
    await ended(client);
    assert.equal(client.code, CLOSE.notAuthorized, JSON.stringify(one));
  }
  const binary = await open(app, new TextEncoder().encode(JSON.stringify(login)));
  await ended(binary);
  assert.equal(binary.code, CLOSE.unexpected);
  const large = await open(app, "x".repeat(5_000));
  await ended(large);
  app.storage.tokens.revoke(device.paired.device);
  const revoked = await open(app, login);
  await ended(revoked);
  assert.equal(revoked.code, CLOSE.notAuthorized);
  assert.equal(app.app.live.count(), 0);
});

test("a socket that does not log in is closed", async (t) => {
  const { app } = await joined(t, { loginTimeoutMs: 50 });
  const client = await open(app, undefined);
  await ended(client);
  assert.equal(client.code, CLOSE.loginTimeout);
});

test("anything after the login ends the socket", async (t) => {
  const { app, login } = await joined(t);
  const client = await open(app, login);
  await until(() => app.app.live.count() === 1, "open");
  client.socket.send("pull");
  await ended(client);
  assert.equal(client.code, CLOSE.unexpected);
  await until(() => app.app.live.count() === 0, "gone");
  // Two messages at once: the second must not slip in while the first is checked.
  const eager = await open(app, undefined);
  eager.socket.send(JSON.stringify(login));
  eager.socket.send(JSON.stringify(login));
  await ended(eager);
  await until(() => app.app.live.count() === 0, "gone again");
});

test("a new socket for a device replaces its old one", async (t) => {
  const { app, device, login } = await joined(t);
  const old = await open(app, login);
  await until(() => app.app.live.count() === 1, "the first is open");
  const fresh = await open(app, login);
  await ended(old);
  assert.equal(old.code, CLOSE.replaced);
  assert.equal(app.app.live.count(), 1);
  await device.create("a.md", "a\n");
  await until(() => fresh.messages.length > 0, "the new one has the hint");
  assert.equal(old.messages.length, 0);
});

test("a login under way when its device is removed opens nothing", async (t) => {
  const { app, device, login } = await joined(t);
  // The token still reads as valid, as it would in the moment before the removal.
  app.app.live.endDevice(device.paired.device);
  const client = await open(app, login);
  await ended(client);
  assert.equal(client.code, CLOSE.notAuthorized);
  assert.equal(app.app.live.count(), 0);
});

test("a hint reaches only sockets of its own vault", async (t) => {
  const { app, device } = await joined(t);
  const other = new RawDevice(app.url, app.issue("other"));
  await other.join();
  const client = await open(app, { token: other.paired.token, vault: "other" });
  await until(() => app.app.live.count() === 1, "open");
  await device.create("a.md", "a\n");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(client.messages.length, 0);
});

test("a socket that answers no ping is dropped", async (t) => {
  const { app, login } = await joined(t, { pingIntervalMs: 60 });
  const { port } = new URL(app.url);
  // A client that completes the upgrade and the login, and then never reads or answers.
  const raw = connect(Number(port), "127.0.0.1");
  t.after(() => raw.destroy());
  raw.on("error", () => {});
  raw.write(
    [
      "GET /sync/live HTTP/1.1",
      "host: localhost",
      "connection: Upgrade",
      "upgrade: websocket",
      "sec-websocket-version: 13",
      `sec-websocket-key: ${Buffer.alloc(16).toString("base64")}`,
      "",
      "",
    ].join("\r\n"),
  );
  await new Promise((resolve) => raw.once("data", resolve));
  const text = Buffer.from(JSON.stringify(login));
  const header =
    text.length < 126
      ? Buffer.from([0x81, 0x80 | text.length, 0, 0, 0, 0])
      : Buffer.from([0x81, 0x80 | 126, text.length >> 8, text.length & 255, 0, 0, 0, 0]);
  raw.write(Buffer.concat([header, text]));
  await until(() => app.app.live.count() === 1, "open");
  await until(() => app.app.live.count() === 0, "dropped");
  // A client that does answer stays.
  const client = await open(app, login);
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(client.code, null);
  assert.equal(app.app.live.count(), 1);
});

test("a busy socket is sent only the newest head", async (t) => {
  const { app, device, login } = await joined(t);
  const client = await open(app, login);
  await until(() => app.app.live.count() === 1, "open");
  const epoch = device.epoch?.epoch as never;
  const hint = (head: bigint) => ({ kind: "hint", vault: "notes", epoch, head }) as never;
  // All in one turn of the event loop, so the first is still being sent when the rest come.
  for (let head = 1n; head <= 1_000n; head++) {
    app.app.live.deliver(`live:${device.paired.device}`, hint(head));
  }
  await until(() => client.messages.at(-1)?.head === "1000", "the newest came");
  assert.ok(client.messages.length < 10, `${client.messages.length} frames`);
});

test("other paths, and plain requests to the live path, are refused", async (t) => {
  const { app, login } = await joined(t);
  const bad = new WebSocket(`${app.url.replace("http", "ws")}/sync/live?token=${login.token}`);
  await new Promise((resolve) => bad.addEventListener("error", resolve));
  const answer = await fetch(`${app.url}/sync/live`);
  assert.equal(answer.status, 404);
  await answer.body?.cancel();
});

test("a stop closes the sockets and says why", async (t) => {
  const { app, login } = await joined(t);
  const client = await open(app, login);
  await until(() => app.app.live.count() === 1, "open");
  await app.stop();
  await ended(client);
  assert.equal(client.code, CLOSE.stopping);
});

/** The first line of the answer to a request that asks for the live-update socket. */
async function upgradeAnswer(app: RunningApp, headers: readonly string[]): Promise<string> {
  const { port } = new URL(app.url);
  const raw = connect(Number(port), "127.0.0.1");
  raw.on("error", () => {});
  try {
    raw.write(
      [
        "GET /sync/live HTTP/1.1",
        "host: localhost",
        "connection: Upgrade",
        "upgrade: websocket",
        "sec-websocket-version: 13",
        `sec-websocket-key: ${Buffer.alloc(16).toString("base64")}`,
        ...headers,
        "",
        "",
      ].join("\r\n"),
    );
    const data = await new Promise<Buffer>((resolve, reject) => {
      raw.once("data", resolve);
      raw.once("close", () => reject(new Error("closed without an answer")));
    });
    return data.toString("latin1").split("\r\n")[0] ?? "";
  } finally {
    raw.destroy();
  }
}

test("behind a trusted proxy the live socket opens for wss as for https, and plain ws is refused", async (t) => {
  // Traefik says wss for a WebSocket that came over HTTPS, and ws for one over plain HTTP.
  const app = await startApp(t, { env: { ITSYNCS_TRUSTED_PROXIES: "127.0.0.1/32" } });
  const OPENED = "HTTP/1.1 101 Switching Protocols";
  const REFUSED = "HTTP/1.1 403 Forbidden";
  assert.equal(await upgradeAnswer(app, ["x-forwarded-proto: https"]), OPENED);
  assert.equal(await upgradeAnswer(app, ["x-forwarded-proto: wss"]), OPENED);
  assert.equal(await upgradeAnswer(app, ["x-forwarded-proto: ws"]), REFUSED);
  assert.equal(await upgradeAnswer(app, ["x-forwarded-proto: http"]), REFUSED);
  assert.equal(await upgradeAnswer(app, []), REFUSED);
  // A route is no WebSocket: wss says nothing there, as before.
  const route = await post(
    `${app.url}/sync/capabilities`,
    { kind: "capabilities", version: 1 },
    { headers: { "x-forwarded-proto": "wss" } },
  );
  assert.deepEqual([route.status, route.body.error], [403, "https-required"]);
  await until(() => app.app.live.count() === 0, "the sockets are gone");
});

test("a peer that is not a trusted proxy is not believed when it says wss", async (t) => {
  // No proxy is trusted. This machine's own request is taken, until a forwarded line says that it
  // crossed a network: then it is plain HTTP, whatever the line claims.
  const app = await startApp(t);
  assert.equal(await upgradeAnswer(app, []), "HTTP/1.1 101 Switching Protocols");
  for (const proto of ["wss", "ws", "https"]) {
    assert.equal(
      await upgradeAnswer(app, [`x-forwarded-proto: ${proto}`]),
      "HTTP/1.1 403 Forbidden",
      proto,
    );
  }
  await until(() => app.app.live.count() === 0, "the sockets are gone");
});
