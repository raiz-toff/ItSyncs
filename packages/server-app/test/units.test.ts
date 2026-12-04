/** Configuration, origins, limits, logs, the path rules and the provisional rules, each on its own. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { CryptoPort, PathPolicy, RevisionId, VaultPath } from "@obsidockd/protocol";
import {
  type ConflictCopyPathSubject,
  type CryptoPortSubject,
  createHarness,
  type PathPolicyVectors,
  runConflictCopyPathConformance,
  runCryptoPortConformance,
  runPathPolicyConformance,
} from "@obsidockd/protocol/testing";
import { ConfigError, loadConfig, parseProxies } from "#src/config.js";
import { restoreStopped } from "#src/data-commands.js";
import { BodyLease } from "#src/http/body.js";
import { addressKey, Budget, InFlight, RateLimiter } from "#src/http/limits.js";
import { bearerToken, hostName, originOf } from "#src/http/origin.js";
import { acceptsGzip } from "#src/http/reply.js";
import { errorFields, Logger } from "#src/log.js";
import { serverRules } from "#src/rules.js";
import { freshBytes, NodeCrypto } from "#src/runtime-ports.js";
import { DailyDeleteGuard, DELETES_PER_DAY } from "#src/standins.js";
import { ServedEvidence } from "./support/memory-storage.js";

interface Golden {
  readonly keys: PathPolicyVectors["keys"];
  readonly same: PathPolicyVectors["sameKey"];
  readonly accepted: readonly string[];
  readonly refused: readonly { readonly path: string; readonly reason: string }[];
  readonly ancestors: PathPolicyVectors["ancestors"];
}

const golden = JSON.parse(
  readFileSync(
    fileURLToPath(import.meta.resolve("@obsidockd/sync-rules/vectors/path-rules.json")),
    "utf8",
  ),
) as Golden;

test("the server's paths pass the path kit on the golden vectors", async () => {
  const vectors: PathPolicyVectors = {
    name: "golden",
    accepted: golden.accepted.filter((path) => path.length < 80).slice(0, 30),
    escapes: golden.refused
      .filter(({ reason }) => reason === "escapes-vault")
      .map(({ path }) => path),
    keys: golden.keys,
    sameKey: golden.same,
    ancestors: golden.ancestors,
    inSyncedSet: [
      { path: "a.md", inSet: true },
      { path: "Straße/Ärger.md", inSet: true },
      { path: "../a.md", inSet: false },
      { path: "\u200b", inSet: false },
      { path: "\ud800.md", inSet: false },
    ],
  };
  const make = (): PathPolicy => serverRules().paths;
  await runPathPolicyConformance(createHarness<PathPolicy>({ make, reopen: make }), vectors);
  const paths = make();
  assert.ok(paths.sameKey("CafÉ.md" as VaultPath, "café.md" as VaultPath));
  assert.ok(paths.sameKey("Straße.md" as VaultPath, "STRASSE.md" as VaultPath));
  assert.equal(paths.isAncestor("a" as VaultPath, "A/b" as VaultPath), true);
  for (const { path, reason } of golden.refused) {
    assert.deepEqual(paths.check(path as VaultPath), { ok: false, reason });
  }
});

test("the crypto port passes its kit", async () => {
  interface Subject extends CryptoPortSubject {
    readonly secret: Uint8Array;
    readonly port: CryptoPort;
  }
  const over = (secret: Uint8Array): Subject => ({
    secret,
    port: new NodeCrypto(secret),
    otherSecret: new NodeCrypto(freshBytes(32)),
  });
  await runCryptoPortConformance(
    createHarness<CryptoPortSubject>({
      make: () => over(freshBytes(32)),
      reopen: (subject) => over((subject as Subject).secret),
    }),
  );
  assert.throws(() => new NodeCrypto(new Uint8Array(16)));
});

test("the conflict copies' names pass their kit and stay short enough", async () => {
  const subject = (): ConflictCopyPathSubject => {
    const { paths, conflictCopyPaths } = serverRules();
    return { policy: conflictCopyPaths, paths };
  };
  await runConflictCopyPathConformance(
    createHarness<ConflictCopyPathSubject>({ make: subject, reopen: subject }),
  );
  const { paths, conflictCopyPaths: copies } = serverRules();
  const revision = "01890000-0000-7000-8000-000000000000" as RevisionId;
  const names = [`${"é".repeat(126)}.md`, `x.${"y".repeat(253)}`, "z".repeat(255)];
  for (const name of names) {
    for (const attempt of [0, 3, 7, 15]) {
      const copy = copies.candidate(`folder/${name}` as VaultPath, revision, attempt);
      assert.deepEqual(paths.check(copy), { ok: true }, name);
    }
  }
  const plain = copies.candidate("notes/plan.md" as VaultPath, revision, 0);
  assert.equal(plain, "notes/plan (conflict).md");
});

test("the delete guard counts a vault's deletes over 24 hours, and repeats its answers", () => {
  let now = 0;
  const guard = new DailyDeleteGuard(() => now);
  const ask = (n: number, device = "a", file = "f") =>
    guard.consult({
      vault: "notes",
      device,
      file: `${file}${n}`,
      base: "r",
      operationId: `o${n}`,
      movedOutOfSyncedSet: false,
    } as never);
  for (let n = 1; n <= DELETES_PER_DAY; n++) assert.equal(ask(n, n % 2 ? "a" : "b").kind, "apply");
  const held = ask(99);
  assert.equal(held.kind, "hold");
  assert.deepEqual(ask(99), held);
  // The operation ID of an allowed delete does not carry another one through.
  assert.equal(ask(1, "a", "other").kind, "hold");
  assert.equal(ask(1, "c").kind, "hold");
  now += 24 * 60 * 60 * 1000;
  assert.equal(ask(100).kind, "apply");
  assert.deepEqual(ask(99), held, "a hold waits for the owner");
});

test("a journal behind what was served is noticed at start", async () => {
  let head = 5n;
  const store = {
    loadBoot: () => ({ vaults: [{ vaultId: "notes", head, headCheck: "c" }] }) as never,
  };
  const evidence = new ServedEvidence(store);
  assert.deepEqual(await evidence.startupCheck(), { kind: "ok" });
  const served = (at: bigint, check = "c") =>
    ({ epoch: "e", vaults: [{ vault: "notes", head: at, headCheck: check }] }) as never;
  evidence.recordServed(served(5n));
  assert.deepEqual(await evidence.startupCheck(), { kind: "ok" });
  head = 4n;
  assert.deepEqual(await evidence.startupCheck(), { kind: "journal-behind" });
  head = 5n;
  evidence.recordServed(served(5n, "d"));
  assert.deepEqual(await evidence.startupCheck(), { kind: "journal-behind" });
  evidence.acceptJournal(served(5n));
  assert.deepEqual(await evidence.startupCheck(), { kind: "ok" });
});

test("the configuration has safe defaults and refuses what it cannot read", () => {
  const plain = loadConfig({});
  assert.equal(plain.port, 8080);
  assert.equal(plain.allowPlainHttp, false);
  assert.equal(plain.testServer, false);
  assert.deepEqual(plain.vaults, ["notes"]);
  assert.equal(loadConfig({ ITSYNCS_LISTEN: "[::1]:99" }).host, "::1");
  const wrong: Record<string, string>[] = [
    { ITSYNCS_LISTEN: "8080" },
    { ITSYNCS_LISTEN: "host:70000" },
    { ITSYNCS_LOG_LEVEL: "loud" },
    { ITSYNCS_VAULTS: "../x" },
    { ITSYNCS_VAULTS: "Notes" },
    { ITSYNCS_VAULTS: "a,a" },
    { ITSYNCS_VAULTS: "," },
    { ITSYNCS_TRUSTED_PROXIES: "caddy" },
    { ITSYNCS_TRUSTED_PROXIES: "10.0.0.0/33" },
    { ITSYNCS_TRUSTED_PROXIES: "10.0.0.0/8/8" },
    { ITSYNCS_ALLOW_PLAIN_HTTP: "true" },
    { ITSYNCS_PUBLIC_URL: "ftp://x" },
    { ITSYNCS_PUBLIC_URL: "https://user:pass@x" },
    { ITSYNCS_LISTENN: "x" },
  ];
  for (const env of wrong) assert.throws(() => loadConfig(env), ConfigError, JSON.stringify(env));
});

test("forwarded headers are believed only from a trusted proxy", () => {
  const trusted = parseProxies(["10.0.0.0/8", "fd00::/8"]);
  const https = { "x-forwarded-proto": "https", "x-forwarded-for": "1.2.3.4" };
  assert.deepEqual(originOf("8.8.8.8", https, trusted), { address: "8.8.8.8", secure: false });
  assert.deepEqual(originOf("10.0.0.2", https, trusted), { address: "1.2.3.4", secure: true });
  assert.deepEqual(originOf("::ffff:10.0.0.2", https, trusted), {
    address: "1.2.3.4",
    secure: true,
  });
  assert.deepEqual(originOf("fd00::1", https, trusted), { address: "1.2.3.4", secure: true });
  // What the client wrote itself stands left of what the proxy added.
  const spoofed = { "x-forwarded-proto": "https", "x-forwarded-for": "9.9.9.9, 1.2.3.4, 10.0.0.9" };
  assert.equal(originOf("10.0.0.2", spoofed, trusted).address, "1.2.3.4");
  const junk = { "x-forwarded-proto": "https", "x-forwarded-for": "1.2.3.4, junk" };
  assert.equal(originOf("10.0.0.2", junk, trusted).address, "10.0.0.2");
  for (const proto of ["http", "https, http", "", "httpsx"]) {
    assert.equal(
      originOf("10.0.0.2", { "x-forwarded-proto": proto }, trusted).secure,
      false,
      proto,
    );
  }
  assert.equal(originOf("10.0.0.2", {}, trusted).secure, false);
  assert.equal(originOf("127.0.0.1", {}, trusted).secure, true);
  assert.equal(originOf("127.0.0.1", https, trusted).secure, false);
  assert.equal(originOf(undefined, {}, trusted).secure, false);
});

test("a trusted proxy's wss counts as https on the request that opens a WebSocket, and nowhere else", () => {
  const trusted = parseProxies(["10.0.0.0/8"]);
  const opens = { connection: "Upgrade", upgrade: "websocket" };
  const secure = (peer: string, headers: Record<string, string>): boolean =>
    originOf(peer, headers, trusted).secure;
  // Traefik's words for a WebSocket, from a trusted proxy.
  assert.equal(secure("10.0.0.2", { ...opens, "x-forwarded-proto": "wss" }), true);
  assert.equal(secure("10.0.0.2", { ...opens, "x-forwarded-proto": "WSS" }), true);
  assert.equal(
    secure("10.0.0.2", {
      connection: "keep-alive, Upgrade",
      upgrade: "WebSocket",
      "x-forwarded-proto": "wss",
    }),
    true,
  );
  // ws is plain HTTP, and plain HTTP is not secure, as before.
  assert.equal(secure("10.0.0.2", { ...opens, "x-forwarded-proto": "ws" }), false);
  // The usual words are read as before, on such a request too.
  assert.equal(secure("10.0.0.2", { ...opens, "x-forwarded-proto": "https" }), true);
  assert.equal(secure("10.0.0.2", { ...opens, "x-forwarded-proto": "http" }), false);
  assert.equal(secure("10.0.0.2", { ...opens }), false);
  for (const proto of ["wss, ws", "wssx", "https, wss", ""]) {
    assert.equal(secure("10.0.0.2", { ...opens, "x-forwarded-proto": proto }), false, proto);
  }
  // On any other request wss means nothing: both lines are needed, and the word websocket.
  assert.equal(secure("10.0.0.2", { "x-forwarded-proto": "wss" }), false);
  assert.equal(secure("10.0.0.2", { upgrade: "websocket", "x-forwarded-proto": "wss" }), false);
  assert.equal(secure("10.0.0.2", { connection: "Upgrade", "x-forwarded-proto": "wss" }), false);
  assert.equal(
    secure("10.0.0.2", { connection: "Upgrade", upgrade: "h2c", "x-forwarded-proto": "wss" }),
    false,
  );
  // A peer that is not trusted is not believed, whatever it writes. From this machine itself a
  // forwarded line still means that the request crossed a network.
  assert.equal(secure("8.8.8.8", { ...opens, "x-forwarded-proto": "wss" }), false);
  assert.equal(secure("127.0.0.1", { ...opens, "x-forwarded-proto": "wss" }), false);
  assert.equal(secure("127.0.0.1", { ...opens }), true);
});

test("header values are read strictly", () => {
  assert.equal(bearerToken("bearer abc_-1"), "abc_-1");
  for (const bad of [
    undefined,
    "",
    "Bearer",
    "Bearer a b",
    "Bearer aé",
    `Bearer ${"a".repeat(257)}`,
  ]) {
    assert.equal(bearerToken(bad), null);
  }
  assert.equal(hostName("Notes.Example.com:443"), "notes.example.com");
  assert.equal(hostName("[::1]:80"), "[::1]");
  assert.equal(hostName(undefined), "");
  assert.equal(acceptsGzip("br, gzip;q=0.5"), true);
  assert.equal(acceptsGzip("gzip;q=0.000"), false);
  assert.equal(acceptsGzip("xgzip"), false);
});

test("the limits hold", () => {
  let now = 0;
  const limiter = new RateLimiter(60, () => now);
  for (let i = 0; i < 60; i++) assert.equal(limiter.take("a"), true);
  assert.equal(limiter.take("a"), false);
  assert.equal(limiter.take("b"), true);
  now += 1_000;
  assert.equal(limiter.take("a"), true);
  assert.equal(limiter.take("a"), false);
  limiter.refund("a");
  assert.equal(limiter.take("a"), true);
  // Addresses without end share one allowance once the table is full.
  const flooded = new RateLimiter(2, () => now);
  let allowed = 0;
  for (let i = 0; i < 20_000; i++) if (flooded.take(`k${i}`)) allowed++;
  assert.equal(allowed, 10_000 + 2);
  now += 60_000;
  assert.equal(flooded.take("later"), true);

  const all = new Budget(10);
  const some = new Budget(4);
  const lease = new BodyLease([all, some]);
  assert.equal(lease.take(4), true);
  assert.equal(lease.take(1), false);
  assert.equal(all.used, 4, "a refused amount is taken from no budget");
  lease.release();
  lease.release();
  assert.deepEqual([all.used, some.used], [0, 0]);

  const inFlight = new InFlight();
  assert.equal(inFlight.take("d", 1), true);
  assert.equal(inFlight.take("d", 1), false);
  inFlight.give("d");
  assert.equal(inFlight.take("d", 1), true);
});

test("an IPv6 caller is its /64", () => {
  assert.equal(addressKey("1.2.3.4"), "1.2.3.4");
  assert.equal(addressKey("2001:db8:0:1::1"), addressKey("2001:db8:0:1:ffff:1:2:3"));
  assert.notEqual(addressKey("2001:db8:0:1::1"), addressKey("2001:db8:0:2::1"));
  assert.equal(addressKey("2001:0db8::5"), "2001:db8:0:0");
  assert.equal(addressKey("::1"), "0:0:0:0");
  assert.equal(addressKey("fe80::1%eth0"), "fe80:0:0:0");
});

test("an error is logged by its class and frames, never by its message", () => {
  const lines: string[] = [];
  const log = new Logger(
    "info",
    (line) => lines.push(line),
    () => 0,
  );
  const error = new TypeError("secret\n    at secret (note.md)\n    at secret");
  log.error("failed", errorFields(error));
  log.debug("hidden");
  assert.equal(lines.length, 1);
  assert.ok(!(lines[0] as string).includes("secret"));
  const line = JSON.parse(lines[0] as string) as { error: string; frames: string[]; time: string };
  assert.equal(line.error, "TypeError");
  assert.ok(line.frames.length > 0);
  assert.equal(line.time, "1970-01-01T00:00:00.000Z");
  assert.deepEqual(errorFields("secret"), { error: "string" });
});

test("a restore that stopped says whether the backup or the target was the trouble", () => {
  const from = path.resolve("backups", "monday.tar");
  const to = path.resolve("data");
  const failed = (code: string, at: string): Error =>
    Object.assign(new Error(code), { code, path: at });

  // The backup cannot be read: nothing was written, and --replace is not the advice.
  const unreadable = String(restoreStopped(failed("EACCES", from), from, to));
  assert.match(unreadable, /^Nothing was restored: the backup .*monday\.tar cannot be read/);
  assert.match(unreadable, /Nothing was written to /);
  assert.match(unreadable, /user 10001/);
  assert.doesNotMatch(unreadable, /--replace|not usable/);
  const inFolder = String(restoreStopped(failed("EPERM", path.join(from, "db", "x")), from, to));
  assert.match(inFolder, /cannot be read by the user this command runs as \(EPERM\)/);
  const gone = String(restoreStopped(failed("EIO", from), from, to));
  assert.match(gone, /^Nothing was restored: the backup .* could not be read \(EIO\)/);
  assert.doesNotMatch(gone, /--replace/);

  // The target is the trouble: it may hold a part, so the same command with --replace is the way.
  const target = String(restoreStopped(failed("EACCES", path.join(to, "db", "x")), from, to));
  assert.match(target, /^The restore stopped: the system said EACCES\. The backup is unharmed/);
  assert.match(target, /run the same command again with --replace/);
  assert.match(
    String(restoreStopped(failed("ENOSPC", path.join(to, "blobs")), from, to)),
    /the disk is full/,
  );
  assert.equal(restoreStopped("not an error", from, to), null);
});
