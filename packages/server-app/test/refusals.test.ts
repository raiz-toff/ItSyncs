/** What a wrong, repeated, huge or hostile request meets, and that it changes nothing. */
import assert from "node:assert/strict";
import http from "node:http";
import { connect } from "node:net";
import { test } from "node:test";
import { REQUEST_KINDS } from "@obsidockd/protocol";
import type { InMemoryServerStore } from "@obsidockd/server-core/testing";
import {
  ANONYMOUS_IN_FLIGHT_PER_ADDRESS,
  ANONYMOUS_PER_MINUTE,
  ANONYMOUS_SEQUENCED_BODY_BYTES,
  SEQUENCED_BODY_BYTES,
} from "#src/http/limits.js";
import { post, postRaw, startApp, until } from "./support/app.js";
import {
  createOperation,
  deleteOperation,
  newOperationId,
  RawDevice,
} from "./support/raw-device.js";

test("a body that is not strict JSON never reaches the machine", async (t) => {
  const app = await startApp(t);
  const { token } = await app.pair();
  const url = `${app.url}/sync/report`;
  const deep = `{"kind":"report","x":${"[".repeat(2_000)}${"]".repeat(2_000)}}`;
  const bodies: [string | Uint8Array, string][] = [
    ["", "not-json"],
    ["{", "not-json"],
    ["\uFEFF{}", "not-json"],
    ['{"kind":"report",}', "not-json"],
    ["[]", "not-an-object"],
    ["null", "not-an-object"],
    ['"report"', "not-an-object"],
    [new Uint8Array([0x7b, 0xff, 0x7d]), "not-utf8"],
    [deep, "too-deep"],
    ['{"kind":"pull"}', "kind-differs"],
    ["{}", "kind-differs"],
  ];
  for (const [body, error] of bodies) {
    const answer = await postRaw(url, body, { token });
    assert.deepEqual([answer.status, answer.body.error], [400, error]);
  }
  for (const type of ["text/plain", "application/x-www-form-urlencoded", "application/json; a=b"]) {
    const answer = await post(url, {}, { token, headers: { "content-type": type } });
    assert.equal(answer.status, 415, type);
  }
  const packed = await post(url, {}, { token, headers: { "content-encoding": "gzip" } });
  assert.equal(packed.status, 415);
});

test("only the known routes and methods answer", async (t) => {
  const app = await startApp(t);
  for (const route of [
    "/",
    "/sync",
    "/sync/",
    "/sync/unknown",
    "/sync/hint",
    "/sync/report/",
    "/sync/report?x=1",

    "/api/admin/status",
    "/devices",
    "/owner-action",
    "/pair/",
  ]) {
    const answer = await post(`${app.url}`.concat(route), {});
    assert.equal(answer.status, 404, route);
  }
  for (const kind of REQUEST_KINDS) {
    const answer = await fetch(`${app.url}/sync/${kind}`);
    assert.equal(answer.status, 405);
    assert.equal(answer.headers.get("allow"), "POST");
    await answer.body?.cancel();
  }
});

test("an oversized body is refused before it is read, and one that lies about its size while it is", async (t) => {
  const app = await startApp(t);
  const { token } = await app.pair();
  const declared = await new Promise<number>((resolve, reject) => {
    const request = http.request(`${app.url}/sync/push`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": SEQUENCED_BODY_BYTES + 1,
        authorization: `Bearer ${token}`,
        expect: "100-continue",
      },
    });
    request.on("continue", () => reject(new Error("the server asked for the body")));
    request.on("response", (response) => {
      resolve(response.statusCode ?? 0);
      request.destroy();
    });
    request.on("error", reject);
    request.flushHeaders();
  });
  assert.equal(declared, 413);

  const streamed = await new Promise<number>((resolve, reject) => {
    const request = http.request(`${app.url}/sync/upload-chunk`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "transfer-encoding": "chunked",
        authorization: `Bearer ${token}`,
      },
    });
    request.on("response", (response) => {
      resolve(response.statusCode ?? 0);
      request.destroy();
    });
    request.on("error", reject);
    for (let i = 0; i < 2; i++) request.write(Buffer.alloc(512 * 1024, 0x20));
    request.write(Buffer.alloc(128 * 1024, 0x20));
  });
  assert.equal(streamed, 413);
  // The server still answers, on a new connection.
  assert.equal((await fetch(`${app.url}/healthz`)).status, 200);
});

test("a caller with no valid token may send far less", async (t) => {
  const app = await startApp(t);
  const { token } = await app.pair();
  const url = `${app.url}/sync/report`;
  const body = JSON.stringify({
    kind: "report",
    padding: "x".repeat(ANONYMOUS_SEQUENCED_BODY_BYTES),
  });
  assert.equal((await postRaw(url, body)).status, 413);
  assert.equal((await postRaw(url, body, { token })).status, 200);
});

test("one address holds a few places of those kept for callers unknown", async (t) => {
  const app = await startApp(t);
  const held = Array.from({ length: ANONYMOUS_IN_FLIGHT_PER_ADDRESS }, () => {
    const request = http.request(`${app.url}/sync/report`, {
      method: "POST",
      headers: { "content-type": "application/json" },
    });
    request.on("error", () => {});
    request.write("{");
    return request;
  });
  t.after(() => {
    for (const request of held) request.destroy();
  });
  let status = 0;
  for (let i = 0; i < 40 && status !== 429; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    status = (await post(`${app.url}/sync/report`, { kind: "report" })).status;
  }
  assert.equal(status, 429);
  const device = new RawDevice(app.url, app.issue());
  await device.join();
});

test("a body the device asked leave to send is asked for", async (t) => {
  const app = await startApp(t);
  const body = JSON.stringify({ kind: "capabilities", version: 1 });
  const status = await new Promise<number>((resolve, reject) => {
    const request = http.request(`${app.url}/sync/capabilities`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": body.length,
        expect: "100-continue",
      },
    });
    request.on("continue", () => request.end(body));
    request.on("response", (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.on("error", reject);
    request.flushHeaders();
  });
  assert.equal(status, 200);
});

test("a missing, wrong, revoked or other vault's token is answered by the machine", async (t) => {
  const app = await startApp(t);
  const device = new RawDevice(app.url, await app.pair("notes"));
  const other = new RawDevice(app.url, await app.pair("other"));
  await device.join();
  const { token } = device.paired;
  const body = device.body("report", {});
  const altered = `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`;
  const wrong: (string | null)[] = [
    null,
    altered,
    token.slice(0, -1),
    `${token}x`,
    other.paired.token,
  ];
  for (const presented of wrong) {
    const answer = await post(`${app.url}/sync/report`, body, { token: presented });
    const rejection = device.read(answer, "rejection");
    assert.equal(rejection.code, "not-authorized");
    assert.equal(rejection.epoch, device.epoch?.epoch, "it states the epoch");
    assert.equal(rejection.signedEpoch, null);
  }
  for (const header of [
    `Basic ${token}`,
    token,
    `Bearer  ${token}`,
    "Bearer",
    `Bearer ${token},`,
  ]) {
    const answer = await post(`${app.url}/sync/report`, body, {
      headers: { authorization: header },
    });
    assert.equal(device.read(answer, "rejection").code, "not-authorized", "another header form");
  }
  // The same request with the right token is still fresh, so none of those was accepted.
  assert.equal(device.read(await device.send(body), "report-accepted").kind, "report-accepted");
  app.storage.tokens.revoke(device.paired.device);
  const late = await device.send(device.body("report", {}));
  assert.equal(device.read(late, "rejection").code, "not-authorized");
});

test("a token in the URL or the body is no login", async (t) => {
  const app = await startApp(t);
  const device = new RawDevice(app.url, await app.pair());
  await device.join();
  const body = { ...device.body("report", {}), token: device.paired.token };
  const answer = await post(`${app.url}/sync/report`, body);
  assert.equal(device.read(answer, "rejection").code, "not-authorized");
  const inUrl = await post(`${app.url}/sync/report?token=${device.paired.token}`, body);
  assert.equal(inUrl.status, 404);
});

test("two authorization headers are refused", async (t) => {
  const app = await startApp(t);
  const { token } = await app.pair();
  const { port } = new URL(app.url);
  const line = await new Promise<string>((resolve, reject) => {
    const socket = connect(Number(port), "127.0.0.1", () => {
      socket.write(
        [
          "POST /sync/report HTTP/1.1",
          "host: localhost",
          "content-type: application/json",
          "authorization: Bearer wrong",
          `authorization: Bearer ${token}`,
          "content-length: 2",
          "",
          "{}",
        ].join("\r\n"),
      );
    });
    socket.once("data", (data) => {
      resolve(data.toString().split("\r\n")[0] ?? "");
      socket.destroy();
    });
    socket.once("error", reject);
  });
  assert.match(line, /^HTTP\/1\.1 400 /);
});

test("a replayed or out-of-order request is rejected and applies nothing", async (t) => {
  const app = await startApp(t);
  const device = new RawDevice(app.url, await app.pair());
  await device.join();
  const hash = await device.upload(new TextEncoder().encode("once\n"));
  const push = device.body("push", { operations: [createOperation("once.md", hash, 5)] });
  const late = device.body("report", {});
  const first = device.read(await device.send(push), "push-result");
  assert.equal(first.results[0]?.outcome, "committed");
  const replayed = device.read(await device.send(push), "rejection");
  assert.equal(replayed.code, "request-duplicate");
  device.read(await device.send(late), "report-accepted");
  // The older request again, now behind a newer one, and one altered under the same counter.
  assert.equal(device.read(await device.send(push), "rejection").code, "nonce-regressed");
  const altered = { ...late, report: { ...(late.report as object), queueLength: 5 } };
  assert.equal(device.read(await device.send(altered), "rejection").code, "nonce-regressed");
  const store = app.storage.store as InMemoryServerStore;
  assert.equal(store.loadBoot().vaults.find((v) => v.vaultId === "notes")?.entryCount, 1);
});

test("an operation sent again in a new request is committed once", async (t) => {
  const app = await startApp(t);
  const device = new RawDevice(app.url, await app.pair());
  await device.join();
  const { operation, result } = await device.create("again.md", "again\n");
  const second = await device.push([operation]);
  assert.deepEqual(second.results[0]?.revision, result?.revision);
  const boot = await app.storage.store.loadBoot();
  assert.equal(boot.vaults.find((v) => v.vaultId === "notes")?.entryCount, 1);
});

test("a path that leaves the vault is rejected by the rules, whatever its spelling", async (t) => {
  const app = await startApp(t);
  const device = new RawDevice(app.url, await app.pair());
  await device.join();
  const hash = await device.upload(new TextEncoder().encode("x"));
  const paths = [
    "../up.md",
    "a/../../up.md",
    "/etc/passwd",
    "C:\\windows\\x",
    "C:x",
    "a\\..\\b",
    "a//b",
    "./a",
    "a/.",
    "a\u0000b",
    "a\nb",
    "",
    `${"a".repeat(300)}.md`,
    "long/".repeat(400),
  ];
  const response = await device.push(paths.map((path) => createOperation(path, hash, 1)));
  assert.deepEqual(
    response.results.map((result) => result.outcome),
    paths.map(() => "path-rejected"),
  );
});

test("the 21st delete of a day waits for the owner", async (t) => {
  const app = await startApp(t);
  const device = new RawDevice(app.url, await app.pair());
  await device.join();
  const hash = await device.upload(new TextEncoder().encode("x"));
  const creates = Array.from({ length: 21 }, (_, i) => createOperation(`f${i}.md`, hash, 1));
  const created = await device.push(creates);
  const deleted = await device.push(
    created.results.map((result) =>
      deleteOperation(result.file as string, result.revision as never),
    ),
  );
  const outcomes = deleted.results.map((result) => result.outcome);
  assert.deepEqual(outcomes.slice(0, 20), Array(20).fill("committed"));
  assert.equal(outcomes[20], "delete-held");
});

test("requests with no valid token are limited for each address", async (t) => {
  const app = await startApp(t);
  const statuses = await Promise.all(
    Array.from({ length: ANONYMOUS_PER_MINUTE + 10 }, (_, i) =>
      post(`${app.url}/sync/report`, { kind: "report" }, { token: `wrong${i}` }).then(
        (a) => a.status,
      ),
    ),
  );
  assert.ok(statuses.filter((status) => status === 200).length <= ANONYMOUS_PER_MINUTE);
  assert.ok(statuses.includes(429));
  // A device with a token is not affected.
  const device = new RawDevice(app.url, app.issue());
  await device.join();
});

test("plain HTTP is refused once the request crossed a network", async (t) => {
  const app = await startApp(t);
  // From this machine itself it is answered, and as soon as something forwarded it, it is not.
  for (const name of ["x-forwarded-for", "x-forwarded-proto", "forwarded", "via"]) {
    const answer = await post(
      `${app.url}/sync/capabilities`,
      { kind: "capabilities", version: 1 },
      { headers: { [name]: "https" } },
    );
    assert.deepEqual([answer.status, answer.body.error], [403, "https-required"], name);
  }
});

test("a trusted proxy's word on HTTPS is taken, and only its word", async (t) => {
  const app = await startApp(t, { env: { ITSYNCS_TRUSTED_PROXIES: "127.0.0.1/32" } });
  const ask = (headers: Record<string, string>) =>
    post(`${app.url}/sync/capabilities`, { kind: "capabilities", version: 1 }, { headers });
  assert.equal((await ask({ "x-forwarded-proto": "https" })).status, 200);
  assert.equal((await ask({ "x-forwarded-proto": "http" })).status, 403);
  assert.equal((await ask({})).status, 403);
});

test("only the configured host names are answered", async (t) => {
  const app = await startApp(t, { env: { ITSYNCS_ALLOWED_HOSTS: "notes.example.com" } });
  const answer = await post(`${app.url}/sync/capabilities`, { kind: "capabilities", version: 1 });
  assert.equal(answer.status, 421);
  assert.equal((await fetch(`${app.url}/healthz`)).status, 200);
});

/** Values that could surprise a decoder. */
const HOSTILE: readonly unknown[] = [
  null,
  true,
  -1,
  0.5,
  1e308,
  "",
  "\ud800",
  "x".repeat(10_000),
  "9223372036854775807",
  "9223372036854775808",
  [],
  {},
  [[]],
  { __proto__x: 1 },
  JSON.parse('{"__proto__":{"kind":"push"},"constructor":1,"toString":null}'),
];

type Step = string | number;

function replaced(value: unknown, path: readonly Step[], by: unknown): unknown {
  const [key, ...rest] = path;
  if (key === undefined) return by;
  const copy = (Array.isArray(value) ? [...value] : { ...(value as object) }) as Record<
    Step,
    unknown
  >;
  copy[key] = replaced(copy[key], rest, by);
  return copy;
}

/** The way to every value of a body, parents before children. */
function pathsOf(value: unknown, at: readonly Step[] = []): Step[][] {
  const here = at.length === 0 ? [] : [[...at]];
  if (typeof value !== "object" || value === null) return here;
  const keys: Step[] = Array.isArray(value) ? value.map((_, i) => i) : Object.keys(value);
  return [...here, ...keys.flatMap((key) => pathsOf((value as never)[key], [...at, key]))];
}

const TRANSFER_KINDS = ["upload-status", "upload-chunk", "download"];
const COLD = ["manifest", "offer"];

test("no body, however wrong, crashes the machine", async (t) => {
  const app = await startApp(t);
  const seed = new RawDevice(app.url, app.issue());
  await seed.join();
  const { result, hash } = await seed.create("seed.md", "x");
  const file = result?.file as string;
  const base = result?.revision;
  const content = { hash, size: 1 };
  const operation = (fields: Record<string, unknown>) => ({
    operations: [{ operationId: newOperationId(), envelope: null, ...fields }],
  });
  const samples: [string, (device: RawDevice) => Record<string, unknown>][] = [
    ["push", () => operation({ kind: "create", path: "f.md", content })],
    ["push", () => operation({ kind: "edit", file, base, content })],
    [
      "push",
      () => operation({ kind: "merge", file, base, deviceVersion: content, merged: content }),
    ],
    ["push", () => operation({ kind: "conflict-copy", file, base, content })],
    ["push", () => operation({ kind: "move", file, base, toPath: "g.md" })],
    ["push", () => operation({ kind: "folder-move", members: [{ file, base, toPath: "h/i.md" }] })],
    ["push", () => operation({ kind: "delete", file, base, movedOutOfSyncedSet: false })],
    ["pull", () => ({ memberOffset: null, pageSize: 5 })],
    ["report", () => ({})],
    ["confirm-held", () => ({ hashes: [hash] })],
    ["cold-start-begin", () => ({ coldStartId: "AwMDAwMDAwMDAwMDAwMDAw", priorLineage: null })],
    ["manifest", (device) => ({ coldStartId: device.coldStart, pageToken: null })],
    [
      "offer",
      (device) => ({
        coldStartId: device.coldStart,
        offers: [
          {
            kind: "reconcile-offer",
            operationId: newOperationId(),
            envelope: null,
            path: "p.md",
            content,
            fromQueuedOperation: false,
          },
        ],
      }),
    ],
    ["upload-status", () => ({ hash: hash.replace(/.{4}$/, "0000"), size: 10, chunkSize: 5 })],
    ["upload-chunk", () => ({ hash, index: 0, chunkHash: hash, bytes: "eA==" })],
    ["download", () => ({ source: { hash }, offset: 0, length: 10 })],
    ["download", () => ({ source: { file, current: true }, offset: 0, length: 10 })],
    ["download", () => ({ source: { revision: base }, offset: 0, length: 10 })],
  ];

  let sent = 0;
  for (const [kind, fields] of samples) {
    const device = new RawDevice(app.url, app.issue());
    if (COLD.includes(kind)) await device.begin();
    else await device.join();
    const make = (): Record<string, unknown> => {
      const envelope = TRANSFER_KINDS.includes(kind)
        ? device.transferEnvelope()
        : device.body("report", {});
      return { ...envelope, kind, ...fields(device) };
    };
    const ask = (body: unknown) =>
      post(`${app.url}/sync/${kind}`, body, { token: device.paired.token });
    for (const path of pathsOf(make())) {
      if (path[0] === "kind") continue;
      for (const value of HOSTILE) {
        const answer = await ask(replaced(make(), path, value));
        assert.ok([200, 400].includes(answer.status), `${kind} ${path} ${answer.status}`);
        sent++;
        // A begin that was accepted after all replaced the lineage, so the device starts again.
        if (answer.body.kind === "cold-start-begun") {
          device.lineage = null;
          device.cursor = null;
          await device.join();
        }
      }
    }
    // The device is still in good standing, so the requests above were judged to the last check.
    if (!TRANSFER_KINDS.includes(kind)) {
      const answer = await ask(make());
      assert.equal(answer.status, 200);
      assert.notEqual(answer.body.code, "identity-conflict", kind);
    }
  }
  assert.ok(sent > 2_000);
  assert.equal(app.crashes.count, 0);
  assert.equal(app.lines.filter((line) => line.includes('"level":"error"')).length, 0);
  assert.equal(app.app.driver.phase().kind, "serving");
});

test("a device has one sequenced request and four transfers at once", async (t) => {
  const app = await startApp(t);
  const { token } = await app.pair();
  const open = (kind: string): http.ClientRequest => {
    const request = http.request(`${app.url}/sync/${kind}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    });
    request.on("error", () => {});
    // Headers and one byte, so the server waits for the rest.
    request.write("{");
    return request;
  };
  const held = [open("report"), ...Array.from({ length: 4 }, () => open("download"))];
  let statuses: number[] = [];
  const probe = async (): Promise<boolean> => {
    const answers = await Promise.all(
      ["report", "download"].map((kind) => post(`${app.url}/sync/${kind}`, { kind }, { token })),
    );
    statuses = answers.map((answer) => answer.status);
    return statuses.every((status) => status === 429);
  };
  for (let i = 0; i < 100 && !(await probe()); i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(statuses, [429, 429]);
  for (const request of held) request.destroy();
  // A client that goes away gives its place back.
  let free = false;
  void (async () => {
    while (!free) {
      const answer = await post(`${app.url}/sync/report`, { kind: "report" }, { token });
      free = answer.status === 200;
    }
  })();
  await until(() => free, "the place is free");
});

test("the logs hold no token, code, path or content", async (t) => {
  const app = await startApp(t);
  const code = app.app.codes.create("notes", null);
  assert.ok(code);
  const paired = await post(`${app.url}/pair`, {
    code: code.longCode,
    deviceName: "Private Name",
    platform: "secret-platform",
    pluginVersion: "1",
  });
  const token = String(paired.body.token);
  const device = new RawDevice(app.url, paired.body as never);
  await device.join();
  await device.create("private-title.md", "private-content");
  await post(`${app.url}/sync/private-route?token=${token}`, {});
  await postRaw(`${app.url}/sync/report`, `{"private-json ${token}`, { token });
  await post(`${app.url}/sync/report`, { kind: "report", vault: "private-vault" });
  await post(`${app.url}/pair`, {
    code: "PRIVATE-CODE",
    deviceName: "x",
    platform: "x",
    pluginVersion: "x",
  });
  await app.stop();
  const log = app.lines.join("");
  for (const secret of [
    token,
    code.longCode,
    code.shortCode,
    "private",
    "Private",
    "PRIVATE",
    "secret",
    Buffer.from("private-content").toString("base64"),
  ]) {
    assert.ok(!log.includes(secret), `the log holds ${secret}`);
  }
  for (const line of app.lines) JSON.parse(line);
  assert.ok(log.includes('"result":"paired"'));
});
