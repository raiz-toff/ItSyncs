/**
 * The benchmark of many small notes that appear while sync is paused (a test of 0.1.0 with 5,000 notes).
 *
 *   node --expose-gc tools/bench/paused.mjs --files 5000 --work <folder> [--label base] [--profile]
 *
 * Two devices and the real server, each in a process of its own, as two Obsidian windows and a server
 * on one laptop. Both devices sync an empty vault first. Then device A's plugin stops (the pause),
 * N notes of one line each are written into its vault, and it starts again (Resume). Measured from
 * that moment: each phase on device A (this process), the server, and device B (which stays live
 * and downloads), and the whole until B holds every note with the same bytes.
 *
 * Phases, as device A's requests show them:
 *   prepare    Resume until the first push leaves: scan, read, hash, the device's own store
 *   push       the first push leaves until A says "synced": offers, uploads, commits
 *     offers   (old protocol) the pushes answered `content-missing`, until the first upload
 *     upload   the first upload request until the last one's answer
 *     commit   after the last upload until "synced"
 *   download   B's first download until B says "synced" with every note
 *   total      Resume until both are done
 * The result goes to <work>/results/paused-<files>-<label>-<time>.json and one line per phase is printed.
 */
import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { Session } from "node:inspector/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { BenchDevice, LongTasks } from "./device.mjs";
import { BenchServer, folderBytes } from "./server.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const { values } = parseArgs({
  options: {
    files: { type: "string" },
    work: { type: "string" },
    label: { type: "string", default: "run" },
    profile: { type: "boolean", default: false },
    "per-folder": { type: "string", default: "250" },
  },
});
if (values.files === undefined || values.work === undefined) {
  console.error("Use: node tools/bench/paused.mjs --files <count> --work <folder> [--label <name>] [--profile]");
  process.exit(1);
}
const files = Number(values.files);
const work = path.resolve(values.work);
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const runDir = path.join(work, "runs", `paused-${files}-${values.label}-${stamp}`);
const profiles = path.join(runDir, "profiles");
mkdirSync(profiles, { recursive: true });
mkdirSync(path.join(work, "results"), { recursive: true });
const say = (line) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${line}`);

/** A device in a child process, asked over IPC. */
class RemoteDevice {
  #child;
  #next = 1;
  #waiting = new Map();

  constructor() {
    this.#child = fork(path.join(HERE, "device-child.mjs"), [], {
      execArgv: values.profile
        ? ["--expose-gc", "--cpu-prof", `--cpu-prof-dir=${path.join(profiles, "device-b")}`]
        : ["--expose-gc"],
      env: { ...process.env, NODE_NO_WARNINGS: "1" },
    });
    this.#child.on("message", ({ id, ok, value, error }) => {
      const waiting = this.#waiting.get(id);
      this.#waiting.delete(id);
      if (ok) waiting?.resolve(value);
      else waiting?.reject(new Error(error));
    });
  }

  ask(cmd, rest = {}) {
    const id = this.#next++;
    return new Promise((resolve, reject) => {
      this.#waiting.set(id, { resolve, reject });
      this.#child.send({ id, cmd, ...rest });
    });
  }

  /** Ends the process by itself, so that its profile is written. */
  async end() {
    const gone = new Promise((resolve) => this.#child.once("exit", resolve));
    this.#child.send({ id: 0, cmd: "exit" });
    const late = setTimeout(() => this.#child.kill(), 10_000);
    await gone;
    clearTimeout(late);
  }
}

/** Every file below a folder, by path, with the SHA-256 of its bytes. Names starting with a dot are skipped. */
function contents(root) {
  const out = new Map();
  const walk = (rel) => {
    for (const entry of readdirSync(path.join(root, rel), { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const child = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(child);
      else out.set(child, createHash("sha256").update(readFileSync(path.join(root, child))).digest("hex"));
    }
  };
  walk("");
  return out;
}

const server = new BenchServer(path.join(runDir, "server"));
await server.start({ profileDir: values.profile ? profiles : null });
say(`server at ${server.url}, data in ${server.data}`);
const rootA = path.join(runDir, "device-a");
const rootB = path.join(runDir, "device-b");
const a = new BenchDevice({ name: "Device A", root: rootA, url: server.url, paired: await server.pair("Device A") });
const b = new RemoteDevice();
let failed = null;
const result = { files, label: values.label, runDir, startedAt: new Date().toISOString() };
try {
  await b.ask("init", { name: "Device B", root: rootB, url: server.url, paired: await server.pair("Device B") });

  // Both devices sync their empty vaults: the first sync of each.
  a.scan();
  a.start();
  await a.synced({ since: 0, quietMs: 1500 });
  await b.ask("scan");
  await b.ask("start");
  await b.ask("synced", { quietMs: 1500 });
  say("both devices are synced and empty");

  // The pause: A's plugin stops. The notes appear in its vault.
  await a.unload();
  const perFolder = Number(values["per-folder"]);
  let bytes = 0;
  const made = performance.now();
  for (let i = 0; i < files; i++) {
    const folder = path.join(rootA, "notes", `part-${String(Math.floor(i / perFolder)).padStart(3, "0")}`);
    if (i % perFolder === 0) mkdirSync(folder, { recursive: true });
    const text = `Note ${i + 1}: one line that was written while sync was paused, number ${(i * 2654435761) % 1000003}.\n`;
    bytes += Buffer.byteLength(text);
    writeFileSync(path.join(folder, `note-${String(i + 1).padStart(5, "0")}.md`), text);
  }
  say(`${files} notes written (${bytes} bytes) in ${Math.round(performance.now() - made)} ms`);
  await new Promise((resolve) => setTimeout(resolve, 2500));

  // Resume.
  a.wire.reset();
  a.hashCalls = 0;
  a.hashBytes = 0;
  a.hashMs = 0;
  a.storeCalls = {};
  await b.ask("reset");
  globalThis.gc?.();
  let peakRss = 0;
  let peakHeap = 0;
  const sampler = setInterval(() => {
    const m = process.memoryUsage();
    peakRss = Math.max(peakRss, m.rss);
    peakHeap = Math.max(peakHeap, m.heapUsed);
  }, 250);
  const long = new LongTasks();
  let inspector = null;
  if (values.profile) {
    inspector = new Session();
    inspector.connect();
    await inspector.post("Profiler.enable");
    await inspector.post("Profiler.setSamplingInterval", { interval: 500 });
    await inspector.post("Profiler.start");
  }
  const before = server.last();
  const cpu = process.cpuUsage();
  long.start();
  const t0 = Date.now();
  const p0 = performance.now();
  const wallOf = (at) => t0 + (at - p0);
  const scanBegan = performance.now();
  a.scan();
  const scanMs = performance.now() - scanBegan;
  a.start();
  const bDone = b.ask("synced", { quietMs: 2000, files });
  const aSyncedAt = wallOf(await a.synced({ since: p0, quietMs: 2000 }));
  const aCpu = process.cpuUsage(cpu);
  const aLong = long.stop();
  if (inspector !== null) {
    const { profile } = await inspector.post("Profiler.stop");
    writeFileSync(path.join(profiles, "device-a.cpuprofile"), JSON.stringify(profile));
    inspector.disconnect();
  }
  say(`A is ${a.endedAs} after ${((aSyncedAt - t0) / 1000).toFixed(1)} s`);
  const bEnd = await bDone;
  clearInterval(sampler);
  say(`B is ${bEnd.endedAs} with ${bEnd.listed} files after ${((bEnd.at - t0) / 1000).toFixed(1)} s`);
  const bStats = await b.ask("stats");
  await new Promise((resolve) => setTimeout(resolve, 600));
  const after = server.last();
  const window = server.probe(t0, Date.now());
  const delta = (key) => (after?.[key] ?? 0) - (before?.[key] ?? 0);
  const routes = {};
  for (const [route, count] of Object.entries(after?.routes ?? {})) {
    const n = count - (before?.routes?.[route] ?? 0);
    if (n > 0) routes[route] = n;
  }

  // The same bytes on both sides.
  const inA = contents(rootA);
  const inB = contents(rootB);
  let same = inA.size === inB.size && inA.size === files;
  for (const [name, hash] of inA) if (inB.get(name) !== hash) same = false;

  const sA = a.wire.spans;
  const sB = bStats.wire.spans;
  const sec = (from, to) => (from === undefined || to === undefined || to === 0 ? null : (to - from) / 1000);
  const firstPush = sA.push?.first;
  const upFirst = Math.min(sA["upload-status"]?.first ?? Infinity, sA["upload-chunk"]?.first ?? Infinity);
  const upLast = Math.max(sA["upload-status"]?.last ?? 0, sA["upload-chunk"]?.last ?? 0);
  const uploads = Number.isFinite(upFirst);
  const totalEnd = Math.max(aSyncedAt, bEnd.at);
  result.phases = {
    prepare: sec(t0, firstPush),
    push: sec(firstPush, aSyncedAt),
    offers: uploads ? sec(firstPush, upFirst) : null,
    upload: uploads ? sec(upFirst, upLast) : null,
    commit: uploads ? sec(upLast, aSyncedAt) : null,
    download: sec(sB.download?.first ?? sB["download-many"]?.first, bEnd.at),
    bWaited: sec(t0, sB.download?.first ?? sB["download-many"]?.first),
    total: sec(t0, totalEnd),
  };
  result.same = same;
  result.endedAs = { a: a.endedAs, b: bEnd.endedAs };
  result.scanSeconds = scanMs / 1000;
  result.deviceA = {
    requests: a.wire.requests,
    kinds: a.wire.kinds,
    spans: sA,
    sentMb: a.wire.sent / 1e6,
    receivedMb: a.wire.received / 1e6,
    peakRssMb: peakRss / 1e6,
    peakHeapMb: peakHeap / 1e6,
    cpuSeconds: (aCpu.user + aCpu.system) / 1e6,
    ...aLong,
    hashCalls: a.hashCalls,
    hashMb: a.hashBytes / 1e6,
    hashMs: Math.round(a.hashMs),
    storeCalls: a.storeCalls,
    storeMb: a.disk.usage / 1e6,
    vaultCalls: Object.fromEntries(a.io.calls),
    notices: Object.fromEntries(a.notices),
  };
  result.deviceB = {
    requests: bStats.wire.requests,
    kinds: bStats.wire.kinds,
    spans: sB,
    sentMb: bStats.wire.sent / 1e6,
    receivedMb: bStats.wire.received / 1e6,
    ...Object.fromEntries(Object.entries(bStats).filter(([k]) => k !== "wire")),
  };
  result.server = {
    peakRssMb: Math.max(0, ...window.map((p) => p.rss)) / 1e6,
    cpuSeconds: delta("cpuMs") / 1000,
    requests: delta("requests"),
    routes,
    sqlStatements: delta("statements"),
    sqlWrites: delta("writes"),
    transactions: delta("transactions"),
    fsyncs: delta("fsyncs"),
    socketMbIn: delta("bytesIn") / 1e6,
    socketMbOut: delta("bytesOut") / 1e6,
    dataMb: folderBytes(server.data) / 1e6,
  };
} catch (error) {
  failed = error;
  console.error(error);
} finally {
  await a.unload().catch(() => {});
  await b.ask("unload").catch(() => {});
  await b.end();
  await server.stop();
}
// The plain copy of the vault on the server, once it has stopped: every note is there with its bytes.
if (failed === null) {
  const plain = contents(path.join(server.data, "vaults", "notes"));
  const inA = contents(rootA);
  let plainSame = plain.size === inA.size;
  for (const [name, hash] of inA) if (plain.get(name) !== hash) plainSame = false;
  result.plainCopySame = plainSame;
  result.plainCopyFiles = plain.size;
}
const out = path.join(work, "results", `paused-${files}-${values.label}-${stamp}.json`);
writeFileSync(out, JSON.stringify(result, null, 2));
say(`results: ${out}`);
if (failed === null) {
  const f = (n) => (n === null ? "-" : n.toFixed(1));
  const { phases: p, deviceA: A, deviceB: B, server: S } = result;
  console.log(
    `${values.label} ${files}: total ${f(p.total)} s | prepare ${f(p.prepare)} | push ${f(p.push)} ` +
      `(offers ${f(p.offers)}, upload ${f(p.upload)}, commit ${f(p.commit)}) | download ${f(p.download)} | same ${result.same} plain ${result.plainCopySame}`,
  );
  console.log(
    `  A: ${A.requests} requests ${JSON.stringify(A.kinds)}, ${A.peakRssMb.toFixed(0)} MB, cpu ${A.cpuSeconds.toFixed(1)} s, ` +
      `long tasks ${A.longTasks} (max ${A.longestTaskMs} ms), store ${JSON.stringify(A.storeCalls)}`,
  );
  console.log(
    `  B: ${B.requests} requests ${JSON.stringify(B.kinds)}, ${B.peakRssMb.toFixed(0)} MB, cpu ${B.cpuSeconds.toFixed(1)} s, ` +
      `long tasks ${B.longTasks} (max ${B.longestTaskMs} ms), store ${JSON.stringify(B.storeCalls)}`,
  );
  console.log(
    `  server: ${S.requests} requests, ${S.peakRssMb.toFixed(0)} MB, cpu ${S.cpuSeconds.toFixed(1)} s, ` +
      `${S.transactions} transactions, ${S.fsyncs} fsyncs, ${S.sqlWrites} SQL writes`,
  );
}
process.exit(failed === null ? 0 : 1);
