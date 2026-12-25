import assert from "node:assert/strict";
import { test } from "node:test";
import { FakeBrowser, FakeDisk } from "@obsidockd/plugin-store/testing";
import { sha256ContentHash, type VaultPath } from "@obsidockd/protocol";
import { type CoreStatus, statusModel } from "@obsidockd/ui";
import { fakeFacts } from "@obsidockd/ui/testing";
import {
  ACTIVITY_KEY,
  ActivityBook,
  askServer,
  bufferOf,
  codeReadable,
  conflictPairs,
  DEVICE_KEY,
  type DeviceRecord,
  DeviceRecords,
  folderFacts,
  hashMemory,
  historyFacts,
  inFolder,
  isoTime,
  isSkippable,
  LOG_KEY,
  LOG_LINES,
  LogBook,
  type PairingPorts,
  PREFERENCES_KEY,
  PreferenceStore,
  pairWith,
  parseAddress,
  parseLink,
  parseLinkText,
  restoreOff,
  safety,
  stalledStatus,
  staysHere,
  vaultFolders,
  withFolder,
  withoutFolder,
} from "#src/index.js";

class Storage {
  readonly kept = new Map<string, string>();
  loadLocalStorage(key: string): unknown {
    return JSON.parse(this.kept.get(key) ?? "null") as unknown;
  }
  saveLocalStorage(key: string, value: unknown): void {
    if (value === null) this.kept.delete(key);
    else this.kept.set(key, JSON.stringify(value));
  }
}

const RECORD: DeviceRecord = {
  version: 1,
  storeId: "0123456789abcdef",
  address: "https://example.org",
  vault: "notes",
  device: "device-1",
  token: "secret-token",
  deviceName: "Laptop",
  pairedAtMs: 1,
  testServer: false,
  consent: false,
  firstSyncDone: false,
  chunkSize: 524288,
};

test("an address is HTTPS, or plain HTTP to this computer alone", () => {
  const good = (typed: string): string => {
    const answer = parseAddress(typed);
    return answer.ok ? answer.address : `! ${answer.problem}`;
  };
  assert.equal(good("notes.example.com"), "https://notes.example.com");
  assert.equal(good(" HTTPS://Notes.Example.com:8443/ "), "https://notes.example.com:8443");
  assert.equal(good("https://example.com/sync/me/"), "https://example.com/sync/me");
  assert.equal(good("http://localhost:8080"), "http://localhost:8080");
  assert.equal(good("http://127.0.0.1:8080"), "http://127.0.0.1:8080");
  assert.equal(good("http://[::1]:8080"), "http://[::1]:8080");
  for (const typed of [
    "http://notes.example.com",
    "http://192.168.1.4:8080",
    "http://localhost.example.com",
    "http://127.0.0.1.example.com",
  ]) {
    assert.equal(good(typed), "! not-secure", typed);
  }
  for (const typed of [
    "",
    "ftp://example.com",
    "https://user:pass@example.com",
    "https://example.com?x=1",
    "https://example.com#a",
    "javascript:alert(1)",
    "https://exa mple.com",
  ]) {
    assert.equal(good(typed), "! not-found", typed);
  }
});

test("a link and a code are read strictly", () => {
  const code = "a".repeat(64);
  assert.deepEqual(parseLink({ action: "itsyncs", server: "https://a.example", code }), {
    address: "https://a.example",
    code,
  });
  assert.equal(parseLink({ server: "https://a.example" }), null);
  assert.equal(parseLink({ server: "https://a.example", code: "short" }), null);
  assert.equal(parseLink({ server: "https://a.example", code: "bad\ncode bad" }), null);
  assert.equal(codeReadable("K7M4 9QXT"), true);
  assert.equal(codeReadable("k7m4-9qxt"), true);
  assert.equal(codeReadable("K7M4"), false);
  assert.deepEqual(
    parseLinkText(
      `obsidian://itsyncs?server=${encodeURIComponent("https://notes.tail1234.ts.net")}&code=${code}`,
    ),
    { address: "https://notes.tail1234.ts.net", code },
  );
  assert.deepEqual(parseLinkText(`https://notes.tail1234.ts.net/?code=${code}`), {
    address: "https://notes.tail1234.ts.net",
    code,
  });
  assert.equal(parseLinkText("https://notes.tail1234.ts.net"), null);
});

function ports(answer: () => Promise<{ status: number; text: string }>, online = true) {
  const sent: { url: string; headers: Record<string, string>; body: string }[] = [];
  const timers: (() => void)[] = [];
  const made: PairingPorts = {
    request: (wanted) => {
      sent.push(wanted);
      return answer();
    },
    online: () => online,
    setTimer: (run) => timers.push(run),
    clearTimer: () => {},
  };
  return { ports: made, sent, timers };
}

const ASK = {
  address: "https://example.org",
  code: " K7M4 9QXT ",
  deviceName: "Laptop",
  platform: "linux",
  pluginVersion: "1",
};

test("pairing says what went wrong, and takes only a whole answer", async () => {
  const says = async (status: number, body: unknown): Promise<string> => {
    const text = typeof body === "string" ? body : JSON.stringify(body);
    const answer = await pairWith(ports(async () => ({ status, text })).ports, ASK);
    return answer.ok ? "paired" : `${answer.problem} ${answer.code}`;
  };
  const good = { device: "device-1", vault: "notes", token: "itsyncs_abc" };
  assert.equal(await says(200, good), "paired");
  assert.equal(await says(200, { ...good, token: "" }), "not-our-server unreadable");
  assert.equal(await says(200, { ...good, token: "two\nlines" }), "not-our-server unreadable");
  assert.equal(await says(200, "<html>"), "not-our-server unreadable");
  assert.equal(await says(403, { error: "code-invalid" }), "code-wrong code-invalid");
  assert.equal(await says(403, { error: "code-used" }), "code-used code-used");
  assert.equal(await says(403, { error: "https-required" }), "not-secure https-required");
  assert.equal(await says(429, { error: "rate-limited" }), "rate-limited rate-limited");
  assert.equal(await says(503, { error: "setup-first" }), "setup-first setup-first");
  assert.equal(await says(403, { error: "code-expired" }), "code-expired code-expired");
  assert.equal(await says(503, { error: "starting" }), "server-paused starting");
  assert.equal(await says(404, { error: "toString" }), "not-our-server status-404");
  assert.equal(await says(404, "not found"), "not-our-server status-404");
  assert.equal(await says(502, "bad gateway"), "server-paused status-502");
  const failing = async (message: string, online = true): Promise<string> => {
    const { ports: made } = ports(() => Promise.reject(new Error(message)), online);
    const answer = await pairWith(made, ASK);
    return answer.ok ? "paired" : answer.problem;
  };
  assert.equal(await failing("net::ERR_CERT_AUTHORITY_INVALID"), "certificate");
  assert.equal(await failing("net::ERR_CONNECTION_REFUSED"), "not-found");
  assert.equal(await failing("net::ERR_CONNECTION_REFUSED", false), "no-network");
  const capacitorRejection = async (rejected: unknown): Promise<string> => {
    const { ports: made } = ports(() => Promise.reject(rejected), true);
    const answer = await pairWith(made, ASK);
    return answer.ok ? "paired" : answer.problem;
  };
  assert.equal(
    await capacitorRejection({
      message: "javax.net.ssl.SSLHandshakeException: PKIX path building failed",
    }),
    "certificate",
  );
  assert.equal(await capacitorRejection("SSL handshake aborted"), "certificate");
});

test("the code is in the body alone, and a server that never answers is given up", async () => {
  const { ports: made, sent, timers } = ports(() => new Promise(() => {}));
  const waiting = pairWith(made, ASK);
  await Promise.resolve();
  assert.equal(sent[0]?.url, "https://example.org/pair");
  assert.deepEqual(sent[0]?.headers, {});
  assert.equal((JSON.parse(sent[0]?.body ?? "{}") as { code: string }).code, "K7M4 9QXT");
  timers[0]?.();
  assert.deepEqual(await waiting, { ok: false, problem: "not-found", code: "no-answer" });
});

test("a pairing names the device this vault was before, and only when there was one", async () => {
  const sentWith = async (
    ask: Parameters<typeof pairWith>[1],
  ): Promise<Record<string, unknown>> => {
    const { ports: made, sent } = ports(async () => ({ status: 403, text: "{}" }));
    await pairWith(made, ask);
    return JSON.parse(sent[0]?.body ?? "{}") as Record<string, unknown>;
  };
  assert.equal((await sentWith({ ...ASK, replaces: "device-1" })).replaces, "device-1");
  assert.equal("replaces" in (await sentWith(ASK)), false);
  assert.equal("replaces" in (await sentWith({ ...ASK, replaces: null })), false);
  const named = async (body: Record<string, unknown>): Promise<string | null> => {
    const text = JSON.stringify({
      device: "device-2",
      vault: "notes",
      token: "itsyncs_a",
      ...body,
    });
    const answer = await pairWith(ports(async () => ({ status: 200, text })).ports, ASK);
    return answer.ok ? answer.name : "refused";
  };
  assert.equal(await named({ name: "Laptop 2" }), "Laptop 2", "the server's name is kept");
  assert.equal(await named({}), null, "an older server names none");
  assert.equal(await named({ name: " " }), null);
});

test("the server is asked what it can do before any code is sent", async () => {
  const body = {
    version: 1,
    epoch: "11111111-1111-4111-8111-111111111111",
    currentVersion: 1,
    previousVersion: null,
    chunkSize: 524288,
    singleHost: true,
  };
  const ask = async (value: unknown) =>
    askServer(
      ports(async () => ({ status: 200, text: JSON.stringify(value) })).ports,
      "https://example.org",
    );
  assert.deepEqual(await ask(body), { ok: true, protocolVersion: 1, chunkSize: 524288 });
  const newer = await ask({ ...body, currentVersion: 9, previousVersion: 8 });
  assert.equal(newer.ok ? "" : newer.problem, "version");
  const other = await ask({ hello: "world" });
  assert.equal(other.ok ? "" : other.problem, "not-our-server");
});

test("the record of a pairing is whole or it is none, and goes when it is forgotten", () => {
  const storage = new Storage();
  const records = new DeviceRecords(storage);
  assert.equal(records.load(), null);
  records.save(RECORD);
  assert.deepEqual(records.load(), RECORD);
  for (const key of ["token", "storeId", "address", "vault", "device"] as const) {
    storage.saveLocalStorage(DEVICE_KEY, { ...RECORD, [key]: "" });
    assert.equal(records.load(), null, key);
  }
  storage.saveLocalStorage(DEVICE_KEY, { ...RECORD, consent: "yes" });
  assert.equal(records.load()?.consent, false, "only a true is a word of the owner");
  records.save(RECORD);
  records.forget();
  assert.equal(storage.kept.has(DEVICE_KEY), false);
  const full = { loadLocalStorage: () => null, saveLocalStorage: () => {} };
  assert.throws(() => new DeviceRecords(full).save(RECORD));
});

test("the log has codes and numbers, a limit, and takes nothing else from its storage", () => {
  const storage = new Storage();
  let now = Date.UTC(2026, 1, 28, 23, 59, 59);
  const later: (() => void)[] = [];
  const options = { storage, nowMs: () => now, later: (run: () => void) => later.push(run) };
  const book = new LogBook(options);
  book.write("plugin-loaded");
  book.write("echo-dropped");
  book.write("echo-dropped");
  book.write("disk-full", { vault: true, waitMs: 60_000 });
  assert.equal(later.length, 1, "one save for many lines");
  later[0]?.();
  assert.equal(
    book.text(),
    "2026-02-28T23:59:59Z plugin-loaded\n2026-02-28T23:59:59Z echo-dropped times=2\n2026-02-28T23:59:59Z disk-full vault=true waitMs=60000",
  );
  assert.equal(new LogBook(options).text(), book.text());
  for (let i = 0; i < LOG_LINES + 50; i++) book.write("sweep", { files: i });
  assert.equal(book.lines().length, LOG_LINES);
  storage.saveLocalStorage(LOG_KEY, [
    { at: 1, code: "plugin-loaded" },
    { at: 1, code: "a token: secret" },
    { at: 1, code: "sweep", fields: { path: "notes/a.md" } },
    "text",
  ]);
  assert.equal(new LogBook(options).lines().length, 1);
  for (const ms of [0, 951_782_399_000, 951_782_400_000, 1_709_164_800_000, 4_102_444_799_000]) {
    assert.equal(isoTime(ms), new Date(ms).toISOString().replace(".000Z", "Z"));
  }
  now++;
});

test("the activity record outlives the app and has a limit", () => {
  const storage = new Storage();
  const options = { storage, nowMs: () => 5, later: (run: () => void) => run() };
  const book = new ActivityBook(options);
  for (let i = 0; i < 300; i++) book.add({ code: "sent", path: `${i}.md` });
  assert.equal(book.events().length, 200);
  assert.equal(book.events()[0]?.path, "299.md");
  assert.deepEqual(new ActivityBook(options).events(), book.events());
  storage.saveLocalStorage(ACTIVITY_KEY, [{ id: 1 }, null, { id: "a", code: "sent", atMs: 1 }]);
  assert.equal(new ActivityBook(options).events().length, 1);
});

test("what stays on this device, and a buffer that is no larger than its bytes", () => {
  for (const path of [
    ".obsidian/app.json",
    "a/.hidden/b.md",
    ".trash/x.md",
    "ITSYNCS-TEST-VAULT.md",
  ]) {
    assert.equal(staysHere(path as VaultPath), true, path);
  }
  for (const path of ["a.md", "a/b.md", "sub/ITSYNCS-TEST-VAULT.md"]) {
    assert.equal(staysHere(path as VaultPath), false, path);
  }
  // What a system or an office program writes by itself is nobody's note.
  for (const path of [
    "Thumbs.db",
    "pictures/thumbs.DB",
    "desktop.ini",
    "work/~$Report.docx",
    "$RECYCLE.BIN/x",
    ".DS_Store",
    ".git/config",
    ".stfolder/x",
  ]) {
    assert.equal(staysHere(path as VaultPath), true, path);
  }
  for (const path of ["Thumbs.db.md", "my desktop.ini notes.md", "a~$b.md", "obsidian/x.md"]) {
    assert.equal(staysHere(path as VaultPath), false, path);
  }
  // A settings folder the person named otherwise stays whole, and the usual name is then a folder.
  assert.equal(staysHere("config/app.json" as VaultPath, "config"), true);
  assert.equal(staysHere("config" as VaultPath, "config"), true);
  assert.equal(staysHere("configuration/a.md" as VaultPath, "config"), false);
  assert.equal(staysHere("config/app.json" as VaultPath), false);
  assert.equal(isSkippable("config/snippets", "config"), false);
  assert.equal(isSkippable("Thumbs.db"), false);
  assert.equal(isSkippable("notes"), true);
  const part = new Uint8Array([1, 2, 3, 4]).subarray(1, 3);
  assert.deepEqual([...new Uint8Array(bufferOf(part))], [2, 3]);
});

test("remembered hashes outlive the app, and no database is no harm", async () => {
  const memory = hashMemory(null, "0123456789abcdef");
  await memory.save([]);
  assert.deepEqual(await memory.load(), []);
  const disk = new FakeDisk();
  const entry = { path: "a.md" as VaultPath, size: 1, mtime: 2, hash: "sha256:0" as never };
  await hashMemory(new FakeBrowser(disk), "0123456789abcdef").save([entry]);
  assert.deepEqual(await hashMemory(new FakeBrowser(disk), "0123456789abcdef").load(), [entry]);
  assert.deepEqual(await hashMemory(new FakeBrowser(disk), "fedcba9876543210").load(), []);
});

test("skipped folders: kept outside the vault, kept on a new pairing, and never a half rule", () => {
  const storage = new Storage();
  const preferences = new PreferenceStore(storage);
  assert.deepEqual(preferences.get().skippedFolders, []);
  preferences.setKept({ skippedFolders: ["archive"] });
  assert.deepEqual(new PreferenceStore(storage).get().skippedFolders, ["archive"]);
  const lost = {
    loadLocalStorage: () => null,
    saveLocalStorage: () => undefined,
  };
  const forgetful = new PreferenceStore(lost);
  assert.throws(() => forgetful.setKept({ skippedFolders: ["archive"] }));
  assert.deepEqual(forgetful.get().skippedFolders, [], "what was not kept is not used");
});

test("skipped folders: by the keys the core compares, and a folder inside one is not named twice", () => {
  assert.ok(inFolder("Archive", "archive/a.md"));
  assert.ok(inFolder("archive", "archive"));
  assert.ok(!inFolder("archive", "archived/a.md"));
  assert.deepEqual(withFolder(["archive/2024", "work"], "archive"), ["work", "archive"]);
  assert.deepEqual(withFolder(["archive"], "archive/2024"), ["archive"]);
  assert.deepEqual(withoutFolder(["archive", "work"], "archive"), ["work"]);
  assert.ok(!isSkippable(".obsidian"));
  assert.ok(isSkippable("Work/Old"));
  const facts = folderFacts(
    ["archive", "gone"],
    ["archive", "archive/2024", "notes"],
    [
      { fileId: "f1" as never, path: "archive/a.md" as VaultPath, kind: "excluded" },
      { fileId: "f2" as never, path: "archive/2024/b.md" as VaultPath, kind: "excluded" },
      { fileId: "f3" as never, path: "archive/big.mp4" as VaultPath, kind: "placeholder" },
      { fileId: "f4" as never, path: "notes/c.md" as VaultPath, kind: "excluded" },
    ],
    ["archive/x.md", "notes/y.md", "archive/2024/z.md"],
  );
  assert.deepEqual(facts, {
    archive: { notHere: 2, unsent: 2, exists: true },
    gone: { notHere: 0, unsent: 0, exists: false },
  });
  const vault = {
    getFiles: () => [{ path: "a.md", stat: { ctime: 0, mtime: 0, size: 0 } }],
    getAllLoadedFiles: () => [{ path: "/" }, { path: "a.md" }, { path: "notes" }],
  };
  assert.deepEqual(vaultFolders(vault), ["notes"]);
});

test("conflicts: the server's list where it answers, else the copies this device made and has", () => {
  const side = (file: string, path: string, hash: string) => ({
    file,
    path,
    revision: `r-${file}`,
    hash,
    size: 1,
  });
  const server = [{ copy: side("c", "a-x.md", "h2"), original: side("o", "a.md", "h1") }];
  const made = [{ path: "a.md", copyPath: "a-x.md", file: "o" }];
  assert.deepEqual(
    conflictPairs(server, made, () => true).map((p) => [p.path, p.copyPath, p.copyMadeHere]),
    [["a.md", "a-x.md", true]],
  );
  assert.deepEqual(
    conflictPairs(server, [], () => true).map((p) => p.copyMadeHere),
    [false],
    "a copy another device made is called the second copy",
  );
  const local = conflictPairs(
    null,
    [...made, ...made, { path: "b.md", copyPath: "gone.md", file: null }],
    (p) => p !== "gone.md",
  );
  assert.deepEqual(
    local.map((p) => [p.copyPath, p.server]),
    [["a-x.md", null]],
  );
});

test("conflicts: a version is given up only while the server has exactly both", async () => {
  const bytes = new Map<string, Uint8Array>([
    ["a.md", new TextEncoder().encode("server\n")],
    ["a-x.md", new TextEncoder().encode("mine\n")],
    ["p.png", new Uint8Array([1])],
    ["p-x.png", new Uint8Array([2])],
  ]);
  const vault = {
    getFileByPath: (path: string) =>
      bytes.has(path)
        ? { path, stat: { ctime: 0, mtime: 0, size: bytes.get(path)?.length ?? 0 } }
        : null,
    readBinary: async (file: { path: string }) =>
      (bytes.get(file.path) as Uint8Array).slice().buffer,
  };
  const hash = (path: string) => sha256ContentHash(bytes.get(path) as Uint8Array) as string;
  const pair = (path: string, copyPath: string, server = true) => ({
    path,
    copyPath,
    file: "o",
    copyMadeHere: true,
    server: server
      ? {
          original: { file: "o", path, revision: "r1", hash: hash(path), size: 1 },
          copy: { file: "c", path: copyPath, revision: "r2", hash: hash(copyPath), size: 1 },
        }
      : null,
  });
  const look = { vault, unsent: [], open: [] };
  assert.deepEqual(await safety(pair("a.md", "a-x.md"), look), { whyNot: null, copyOff: null });
  assert.match(
    (await safety(pair("a.md", "a-x.md", false), look)).whyNot ?? "",
    /could not be asked/,
  );
  assert.match(
    (await safety(pair("a.md", "a-x.md"), { ...look, unsent: ["a-x.md"] })).whyNot ?? "",
    /changed on this device/,
  );
  assert.match(
    (await safety(pair("a.md", "a-x.md"), { ...look, open: ["a.md"] })).copyOff ?? "",
    /open in the editor/,
  );
  assert.match((await safety(pair("p.png", "p-x.png"), look)).copyOff ?? "", /a note's text/);
  bytes.set("a-x.md", new TextEncoder().encode("typed since\n"));
  const changed = pair("a.md", "a-x.md");
  bytes.set("a-x.md", new TextEncoder().encode("mine again\n"));
  assert.match((await safety(changed, look)).whyNot ?? "", /changed on this device/);
});

test("history: a note is put back only while the server has it as it is here", () => {
  const file = { path: "a.md", stat: { ctime: 0, mtime: 0, size: 4 } };
  const hash = sha256ContentHash(new Uint8Array([110, 111, 119, 10]));
  const here = { file, text: "now\n" };
  assert.equal(restoreOff("a.md", here, [], hash), null);
  assert.match(restoreOff("a.md", here, ["a.md"], hash) ?? "", /not on the server yet/);
  assert.match(restoreOff("a.md", here, [], "sha256:other") ?? "", /not on the server yet/);
  assert.match(restoreOff("a.md", here, [], null) ?? "", /not on the server yet/);
  assert.match(restoreOff("a.png", here, [], hash) ?? "", /only a note's text/);
  assert.match(
    restoreOff("a.md", { file: null, text: null }, [], hash) ?? "",
    /not on this device/,
  );
  const facts = historyFacts(
    { file: "f", path: "a.md", deleted: false, latest: "r2", versions: [], next: "7" },
    [
      [
        {
          revision: "r2",
          kind: "edit",
          origin: "device",
          deviceName: "Pixel 8",
          atMs: 2,
          size: 4,
          path: "a.md",
          fromPath: null,
          deleted: false,
          contentKept: true,
          current: true,
        },
        {
          revision: "r1",
          kind: "weird",
          origin: "elsewhere",
          deviceName: null,
          atMs: null,
          size: 3,
          path: "a.md",
          fromPath: "b.md",
          deleted: false,
          contentKept: false,
          current: false,
        },
      ],
    ],
    { nowMs: 10, offsetMinutes: 0 },
    "off",
  );
  assert.deepEqual(
    facts.entries.map((e) => [e.id, e.kind, e.origin, e.toPath, e.contentKept, e.deviceName]),
    [
      ["r2", "edit", "device", null, true, "Pixel 8"],
      ["r1", "edit", "device", "a.md", false, null],
    ],
  );
  assert.equal(facts.moreToLoad, true);
  assert.equal(facts.restoreOff, "off");
});

test("the device of the last pairing is kept, so a new pairing can name it, and a damaged one is none", () => {
  const storage = new Storage();
  const last = { address: "https://example.org", device: "device-1", name: "Windows computer" };
  new PreferenceStore(storage).set({ lastDevice: last });
  assert.deepEqual(new PreferenceStore(storage).get().lastDevice, last);
  storage.saveLocalStorage(PREFERENCES_KEY, { lastDevice: { ...last, device: 7 } });
  assert.equal(new PreferenceStore(storage).get().lastDevice, null);
});

test('sync that is stalled is never shown as "syncing": the items that wait are named, or that it is not confirmed', () => {
  const said = (state: CoreStatus["state"], counts: [number, number, number]): CoreStatus => ({
    state,
    detail: {
      queueLength: 0,
      blockedCount: counts[0],
      heldCount: counts[1],
      missingCount: counts[2],
      lastErrorCode: null,
      nextStep: null,
    } as CoreStatus["detail"],
  });
  const shown = (status: CoreStatus): string =>
    statusModel(fakeFacts({ status: stalledStatus(status) })).kind;
  assert.equal(shown(said("syncing", [1, 0, 0])), "needs-you");
  assert.equal(shown(said("syncing", [0, 2, 0])), "needs-you");
  assert.equal(shown(said("syncing", [0, 0, 3])), "needs-you");
  assert.equal(shown(said("syncing", [0, 0, 0])), "unconfirmed");
  const stalled = stalledStatus(said("syncing", [1, 0, 0]));
  assert.equal(stalled.state, "error");
  assert.equal(stalled.detail.lastErrorCode, "host-stalled");
  assert.equal(stalled.detail.blockedCount, 1, "the counts are the core's");
  // Only "syncing" is ever replaced: any other state is the core's own word.
  for (const state of ["synced", "offline", "error"] as const) {
    const other = said(state, [1, 0, 0]);
    assert.equal(stalledStatus(other), other);
  }
});
