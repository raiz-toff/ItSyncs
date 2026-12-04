/** Pairing codes, device tokens and the control socket. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { EpochId } from "@obsidockd/protocol";
import { createHarness } from "@obsidockd/protocol/testing";
import { type AuthPortSubject, runAuthPortConformance } from "@obsidockd/server-core/testing";
import { askControl } from "#src/control.js";
import { PAIR_PER_MINUTE } from "#src/http/limits.js";
import { deepLink, ownerActionOf } from "#src/owner-calls.js";
import { CODE_LIFETIME_MS, PairingCodes, WRONG_TRIES } from "#src/pairing.js";
import { DeviceTokens } from "#src/tokens.js";
import { controlPath, post, startApp, until } from "./support/app.js";
import { dataDirectory } from "./support/disk.js";
import { RawDevice } from "./support/raw-device.js";

const EPOCH = "6d5f7a30-0d3a-4c5b-8e7f-1a2b3c4d5e6f" as EpochId;
const about = { deviceName: "my phone", platform: "ios", pluginVersion: "0.1.0" };

test("the tokens pass the AuthPort kit", async () => {
  interface Subject extends AuthPortSubject {
    readonly tokens: DeviceTokens;
    readonly seen: string[];
    readonly epochs: Map<string, EpochId>;
    readonly issued: Map<string, string>;
  }
  const over = (
    tokens: DeviceTokens,
    seen: string[],
    epochs: Map<string, EpochId>,
    issued: Map<string, string>,
  ): Subject => ({
    tokens,
    seen,
    epochs,
    issued,
    auth: {
      authenticate: (token, vault) => {
        const answer = tokens.authenticate(token, vault);
        if (answer.kind === "valid") seen.push(answer.device);
        return answer;
      },
      bindLineage: (device, lineage) => tokens.bindLineage(device, lineage),
    },
    issueUnder: (device, epoch) => void epochs.set(device, epoch),
    tokenFor: (device, vault) => {
      const token = tokens.issue(
        { device, vault, name: "", platform: "", pluginVersion: "", pairedAtMs: 0 },
        epochs.get(device) ?? EPOCH,
      );
      issued.set(token, device);
      return token;
    },
    revoke: (token) => void tokens.revoke(issued.get(token) ?? ""),
    boundLineages: (device) => tokens.boundLineages(device),
    recordedDevices: () => seen,
  });
  const report = await runAuthPortConformance(
    createHarness<AuthPortSubject>({
      make: () => over(new DeviceTokens(), [], new Map(), new Map()),
      // Durability belongs to the store that will hold the rows. The rows themselves are the same.
      reopen: (subject) => {
        const { tokens, seen, epochs, issued } = subject as Subject;
        return over(tokens, seen, epochs, issued);
      },
    }),
  );
  assert.equal(report.cases.length, 7);
});

test("no row or listing holds a token", () => {
  const tokens = new DeviceTokens();
  const facts = {
    device: "d",
    vault: "notes",
    name: "n",
    platform: "p",
    pluginVersion: "1",
    pairedAtMs: 1,
  };
  const token = tokens.issue(facts, EPOCH);
  assert.match(token, /^itsyncs_[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(tokens.list(), [{ ...facts, removed: false }]);
  assert.throws(() => tokens.issue(facts, EPOCH));
  assert.equal(tokens.revoke("d"), true);
  assert.equal(tokens.revoke("d"), false);
  assert.equal(tokens.identify(token), null);
});

test("a code works once, in either form, and within its time", () => {
  let now = 0;
  const codes = new PairingCodes(() => now);
  const first = codes.create("notes", "my phone");
  assert.ok(first);
  assert.match(first.longCode, /^[0-9a-f]{64}$/);
  assert.match(first.shortCode, /^[2-9A-HJKMNP-Z]{8}$/);
  const typed = `${first.shortCode.slice(0, 4)}-${first.shortCode.slice(4)}`.toLowerCase();
  assert.deepEqual(codes.redeem(typed), {
    kind: "ok",
    vault: "notes",
    deviceName: "my phone",
    replaces: null,
  });
  for (const again of [first.shortCode, first.longCode]) {
    assert.deepEqual(codes.redeem(again), { kind: "refused", reason: "code-used" });
  }
  const second = codes.create("notes", null);
  assert.ok(second);
  now += CODE_LIFETIME_MS;
  assert.deepEqual(codes.redeem(second.longCode), { kind: "refused", reason: "code-invalid" });
});

test("wrong codes end the short form and never the long one", () => {
  const codes = new PairingCodes();
  const pairing = codes.create("notes", null);
  assert.ok(pairing);
  for (let i = 0; i < WRONG_TRIES; i++) assert.equal(codes.redeem("WRONGCODE").kind, "refused");
  assert.equal(codes.redeem(pairing.shortCode).kind, "refused");
  assert.equal(codes.redeem(pairing.longCode).kind, "ok");
});

test("the number of open codes is bounded", () => {
  const codes = new PairingCodes();
  for (let i = 0; i < 20; i++) assert.ok(codes.create("notes", null));
  assert.equal(codes.create("notes", null), null);
});

test("a device pairs over HTTP, and a wrong, used or malformed request does not", async (t) => {
  const app = await startApp(t);
  const pairing = app.app.codes.create("notes", "owner's name for it");
  assert.ok(pairing);
  const ok = await post(`${app.url}/pair`, { code: pairing.shortCode, ...about });
  assert.equal(ok.status, 200);
  assert.deepEqual(Object.keys(ok.body).sort(), ["device", "name", "token", "vault"]);
  assert.equal(ok.body.name, "owner's name for it", "the device is told the name it has");
  assert.equal(ok.headers.get("cache-control"), "no-store");
  assert.equal(ok.headers.get("content-encoding"), null);
  assert.equal(app.storage.tokens.list()[0]?.name, "owner's name for it");
  const used = await post(`${app.url}/pair`, { code: pairing.longCode, ...about });
  assert.deepEqual([used.status, used.body.error], [403, "code-used"]);
  const wrong = await post(`${app.url}/pair`, { code: "WRONGCODE", ...about });
  assert.deepEqual([wrong.status, wrong.body.error], [403, "code-invalid"]);
  const malformed = await post(`${app.url}/pair`, {
    code: pairing.longCode,
    ...about,
    deviceName: "a\nb",
  });
  assert.equal(malformed.status, 400);
  assert.equal((await fetch(`${app.url}/pair`)).status, 405);
  const device = new RawDevice(app.url, ok.body as never);
  await device.join();
});

test("pairing attempts are limited for each address", async (t) => {
  const app = await startApp(t);
  const statuses: number[] = [];
  for (let i = 0; i < PAIR_PER_MINUTE + 2; i++) {
    statuses.push((await post(`${app.url}/pair`, { code: `WRONGCODE${i}`, ...about })).status);
  }
  assert.deepEqual(statuses, [...Array(PAIR_PER_MINUTE).fill(403), 429, 429]);
});

test("the control socket pairs, lists and removes devices, and takes owner actions", async (t) => {
  const app = await startApp(t, { env: { ITSYNCS_PUBLIC_URL: "https://notes.example.com" } });
  const ask = (route: string, body?: unknown) =>
    askControl(app.config.controlSocket, body === undefined ? "GET" : "POST", route, body);
  if (process.platform !== "win32") {
    assert.equal((await stat(app.config.controlSocket)).mode & 0o777, 0o600);
  }
  assert.deepEqual((await ask("/status")).body, {
    phase: "serving",
    waiting: 0,
    vaults: ["notes", "other"],
  });
  for (const body of [
    { vault: "unknown" },
    { vault: "../x" },
    { vault: "notes", device: "a\nb" },
    { vault: "notes", server: "javascript:alert(1)" },
    {},
  ]) {
    assert.equal((await ask("/pair", body)).status, 400, JSON.stringify(body));
  }
  const made = (await ask("/pair", { vault: "notes", device: "my phone" })).body as {
    code: string;
    link: string;
  };
  const link = new URL(made.link);
  assert.equal(link.protocol, "obsidian:");
  assert.equal(link.searchParams.get("server"), "https://notes.example.com");
  assert.equal(link.searchParams.get("code"), made.code);
  const paired = await post(`${app.url}/pair`, { code: made.code, ...about });
  const device = new RawDevice(app.url, paired.body as never);
  await device.join();
  const { devices } = (await ask("/devices")).body as { devices: { device: string }[] };
  assert.deepEqual(
    devices.map((row) => row.device),
    [device.paired.device],
  );
  assert.ok(!JSON.stringify(devices).includes(device.paired.token));

  const { result } = await device.create("a.md", "a\n");
  await device.push([
    {
      kind: "delete",
      operationId: "BBBBBBBBBBBBBBBBBBBBBA",
      envelope: null,
      file: result?.file,
      base: result?.revision,
      movedOutOfSyncedSet: false,
    } as never,
  ]);
  const restored = await ask("/owner-action", {
    action: "restore-file",
    vault: "notes",
    target: result?.revision?.revision,
  });
  // Without the revision the owner saw, the core refuses (FR-038).
  assert.equal((restored.body as { kind: string }).kind, "refused");
  const later = await ask("/owner-action", { action: "decide-later", vault: "notes", target: "x" });
  assert.equal(later.status, 200);
  assert.equal((await ask("/owner-action", { action: "drop-everything" })).status, 400);
  assert.equal((await ask("/nothing", {})).status, 404);

  assert.equal((await ask("/remove-device", { device: "unknown" })).status, 404);
  assert.equal((await ask("/remove-device", { device: device.paired.device })).status, 200);
  const late = await device.send(device.body("report", {}));
  assert.equal(device.read(late, "rejection").code, "not-authorized");
});

test("an owner action is read strictly", () => {
  const read = (fields: Record<string, unknown>) =>
    ownerActionOf({ action: "restore-vault", vault: "notes", ...fields });
  assert.equal(read({ target: "5", head: "7" })?.head, 7n);
  assert.equal(read({ head: 7 }), null);
  assert.equal(read({ head: "-1" }), null);
  assert.equal(read({ base: "not a revision" }), null);
  assert.equal(read({ vault: "../x" }), null);
  assert.equal(
    deepLink("https://a", "b&c"),
    "obsidian://itsyncs?server=https%3A%2F%2Fa&code=b%26c",
  );
});

test("the command line serves, pairs, exchanges and removes", async (t) => {
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const socket = controlPath();
  const env = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.startsWith("ITSYNCS_")),
    ),
    ITSYNCS_CONTROL_SOCKET: socket,
    ITSYNCS_WITHOUT_ADMIN: "yes",
    ITSYNCS_DATA_DIR: dataDirectory(),
    ITSYNCS_LISTEN: "127.0.0.1:0",
  };
  const server = spawn(process.execPath, [cli, "serve"], { env });
  t.after(() => server.kill("SIGKILL"));
  let output = "";
  server.stdout.on("data", (chunk) => {
    output += String(chunk);
  });
  await until(() => output.includes('"code":"listening"'), "it listens");
  const line = output.split("\n").find((text) => text.includes('"code":"listening"')) ?? "";
  const { port } = JSON.parse(line) as { port: number };
  const run = (args: string[], more: Record<string, string> = {}, input = "") =>
    new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
      const child = spawn(process.execPath, [cli, ...args], { env: { ...env, ...more } });
      let out = "";
      let err = "";
      child.stdout.on("data", (chunk) => {
        out += String(chunk);
      });
      child.stderr.on("data", (chunk) => {
        err += String(chunk);
      });
      child.on("close", (code) => resolve({ code, out, err }));
      child.stdin.end(input);
    });
  const url = `http://127.0.0.1:${port}`;
  assert.equal((await run(["health"], { ITSYNCS_LISTEN: `127.0.0.1:${port}` })).code, 0);
  assert.equal((await run(["health"], { ITSYNCS_LISTEN: "127.0.0.1:1" })).code, 1);
  const made = await run(["pair", "--vault", "notes", "--server", url]);
  assert.equal(made.code, 0);
  const code = /^code: +(\S+)$/m.exec(made.out)?.[1] ?? "";
  const exchanged = await run(
    ["exchange", "--server", url, "--code", "-", "--device", "laptop"],
    {},
    `${code}\n`,
  );
  assert.equal(exchanged.code, 0, exchanged.err);
  const field = (name: string): string =>
    new RegExp(`^${name}: +(\\S+)$`, "m").exec(exchanged.out)?.[1] ?? "";
  const device = new RawDevice(url, {
    device: field("device"),
    vault: field("vault"),
    token: field("token"),
  });
  await device.join();
  const again = await run(["exchange", "--server", url, "--code", code, "--device", "x"]);
  assert.equal(again.code, 1);
  assert.match(again.err, /code-used/);
  assert.match((await run(["devices"])).out, /laptop/);
  assert.equal((await run(["remove-device", "--device", device.paired.device])).code, 0);
  const late = await device.send(device.body("report", {}));
  assert.equal(device.read(late, "rejection").code, "not-authorized");
  assert.equal((await run(["nonsense"])).code, 64);
  assert.equal((await run(["pair"])).code, 64);
  assert.equal((await run(["status"], { ITSYNCS_UNKNOWN: "x" })).code, 64);
  assert.ok(!output.includes(device.paired.token) && !output.includes(code));
  if (process.platform !== "win32") {
    const exited = new Promise((resolve) => server.once("exit", resolve));
    server.kill("SIGTERM");
    assert.equal(await exited, 0);
    assert.match(output, /"code":"stopped"/);
  }
});
