/**
 * The benchmark of a first sync of a big vault (task T262, SP-059, SP-149, FR-055, FR-075).
 *
 *   node tools/bench/bench.mjs --files 10000 --work <folder> [--phases all] [--scale 1]
 *        [--profile] [--keep]
 *
 * It makes the vault once (kept in <work>/vaults), starts the real server with its data in a new
 * folder below <work>/runs, pairs two devices and measures, each on its own:
 *   upload      the first upload of the whole vault from device A
 *   download    the first download of it to device B, an empty vault
 *   again       a second start of A and of B with nothing changed: the time until "synced"
 *   edit        one small edit of one note on A: the time until B has it, and what it cost
 *   restart     on a second server: the upload killed half way and started again, then the same
 *               for a download
 * Run it with `node --expose-gc` for memory that is live, not only the peak with garbage.
 * The results go to <work>/results/<files>-<time>.json and are printed as one table.
 * `--profile` writes CPU profiles of the device (this process) and of the server for the upload,
 * download and second start; read them with tools/bench/top-costs.mjs.
 * `--server-from <run folder> --phases download` measures a download again from the server an earlier
 * run filled, without a new upload.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { tmpdir } from "node:os";
import path from "node:path";
import { Session } from "node:inspector/promises";
import { parseArgs } from "node:util";
import { BenchDevice, LongTasks } from "./device.mjs";
import { makeVault } from "./make-vault.mjs";
import { BenchServer, folderBytes } from "./server.mjs";

const { values } = parseArgs({
  options: {
    files: { type: "string" },
    work: { type: "string", default: path.join(tmpdir(), "itsyncs-bench") },
    phases: { type: "string", default: "upload,download,again,edit,restart" },
    scale: { type: "string", default: "1" },
    seed: { type: "string", default: "1" },
    profile: { type: "boolean", default: false },
    "server-from": { type: "string" },
  },
});
if (values.files === undefined) {
  console.error("Use: node tools/bench/bench.mjs --files <count> [--work <folder>] [--phases ...]");
  process.exit(1);
}
const files = Number(values.files);
const scale = Number(values.scale);
const phases = new Set(values.phases.split(","));
const work = path.resolve(values.work);
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const runDir = path.join(work, "runs", `${files}-${stamp}`);
const profiles = path.join(runDir, "profiles");
mkdirSync(profiles, { recursive: true });
mkdirSync(path.join(work, "results"), { recursive: true });

const say = (line) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${line}`);

// The vault, made once for each size, seed and scale.
const source = path.join(work, "vaults", `v${files}-s${values.seed}-x${scale}`);
if (!existsSync(path.join(source, ".itsyncs-bench-vault"))) {
  say(`making the vault ${source}`);
  const made = makeVault(source, { files, seed: Number(values.seed), scale, log: say });
  say(`made ${made.files} files, ${(made.bytes / 1e6).toFixed(0)} MB in ${made.ms} ms`);
}

/** The device process: memory sampled every 250 ms, and CPU time. */
class Sampler {
  #timer = null;
  peakRss = 0;
  peakHeap = 0;
  #cpu = null;

  start() {
    this.peakRss = 0;
    this.peakHeap = 0;
    this.#cpu = process.cpuUsage();
    const sample = () => {
      const m = process.memoryUsage();
      this.peakRss = Math.max(this.peakRss, m.rss);
      this.peakHeap = Math.max(this.peakHeap, m.heapUsed);
    };
    sample();
    this.#timer = setInterval(sample, 250);
  }

  stop() {
    clearInterval(this.#timer);
    const cpu = process.cpuUsage(this.#cpu);
    return { peakRss: this.peakRss, peakHeap: this.peakHeap, cpuMs: (cpu.user + cpu.system) / 1000 };
  }
}

let inspector = null;
async function profileStart() {
  if (!values.profile) return;
  inspector = new Session();
  inspector.connect();
  await inspector.post("Profiler.enable");
  await inspector.post("Profiler.setSamplingInterval", { interval: 1000 });
  await inspector.post("Profiler.start");
}
async function profileStop(name) {
  if (inspector === null) return;
  const { profile } = await inspector.post("Profiler.stop");
  writeFileSync(path.join(profiles, `device-${name}.cpuprofile`), JSON.stringify(profile));
  inspector.disconnect();
  inspector = null;
}

/** One measured step: what the devices, the server and the wire did between its start and end. */
async function measure(name, { server, devices, count, bytes, body }) {
  say(`${name}: begins`);
  for (const device of devices) device.wire.reset();
  // With --expose-gc each step starts from live memory only, and says what stayed live after it.
  globalThis.gc?.();
  const sampler = new Sampler();
  const long = new LongTasks();
  const before = server.last();
  const callsBefore = devices.map((d) => new Map(d.io.calls));
  const wallFrom = Date.now();
  await profileStart();
  sampler.start();
  long.start();
  const began = performance.now();
  const extra = (await body()) ?? {};
  const endedAt = extra.endedAt ?? performance.now();
  const ms = endedAt - began;
  const tasks = long.stop();
  const device = sampler.stop();
  await profileStop(name);
  globalThis.gc?.();
  const liveAfter = process.memoryUsage().heapUsed;
  await new Promise((resolve) => setTimeout(resolve, 400));
  const after = server.last();
  const window = server.probe(wallFrom, Date.now());
  const serverPeak = Math.max(0, ...window.map((p) => p.rss));
  const delta = (key) => (after?.[key] ?? 0) - (before?.[key] ?? 0);
  const requests = devices.reduce((sum, d) => sum + d.wire.requests, 0);
  const kinds = {};
  for (const d of devices) for (const [k, v] of Object.entries(d.wire.kinds)) kinds[k] = (kinds[k] ?? 0) + v;
  const result = {
    name,
    files: count,
    mb: bytes / 1e6,
    seconds: ms / 1000,
    filesPerSecond: count / (ms / 1000),
    mbPerSecond: bytes / 1e6 / (ms / 1000),
    device: {
      peakRssMb: device.peakRss / 1e6,
      peakHeapMb: device.peakHeap / 1e6,
      liveHeapAfterMb: globalThis.gc === undefined ? null : liveAfter / 1e6,
      cpuSeconds: device.cpuMs / 1000,
      ...tasks,
      hashCalls: devices.reduce((s, d) => s + d.hashCalls, 0),
      storeMb: devices.map((d) => d.disk.usage / 1e6),
    },
    server: {
      peakRssMb: serverPeak / 1e6,
      cpuSeconds: delta("cpuMs") / 1000,
      requests: delta("requests"),
      sqlStatements: delta("statements"),
      sqlWrites: delta("writes"),
      transactions: delta("transactions"),
      fsyncs: delta("fsyncs"),
      dataMb: folderBytes(server.data) / 1e6,
    },
    wire: {
      requests,
      kinds,
      sentMb: devices.reduce((s, d) => s + d.wire.sent, 0) / 1e6,
      receivedMb: devices.reduce((s, d) => s + d.wire.received, 0) / 1e6,
      socketMbIn: delta("bytesIn") / 1e6,
      socketMbOut: delta("bytesOut") / 1e6,
    },
    vaultCalls: Object.fromEntries(
      devices.flatMap((d, i) =>
        [...d.io.calls].map(([k, v]) => [`${d.name.slice(-1)}.${k}`, v - (callsBefore[i].get(k) ?? 0)]),
      ),
    ),
    notices: Object.fromEntries(devices.flatMap((d) => [...d.notices])),
    endedAs: devices.map((d) => d.endedAs),
    ...extra.more,
  };
  for (const d of devices) d.notices.clear();
  for (const d of devices) {
    d.hashCalls = 0;
    d.hashBytes = 0;
    d.hashMs = 0;
  }
  say(
    `${name}: ${result.seconds.toFixed(1)} s, ${result.filesPerSecond.toFixed(1)} files/s, ` +
      `${requests} requests, server ${result.server.sqlWrites} SQL writes, ${result.server.fsyncs} fsyncs, ` +
      `${tasks.longTasks} long tasks (longest ${tasks.longestTaskMs} ms)`,
  );
  return result;
}

async function newDevice(server, name, root) {
  const paired = await server.pair(name);
  return new BenchDevice({ name, root, url: server.url, paired });
}

/** Every visible file of a folder, as a count and bytes, as Obsidian would list them. */
function visible(root) {
  const device = new BenchDevice({ name: "look", root, url: "", paired: { vault: "x", token: "x" } });
  device.io.scan();
  const list = device.io.getFiles();
  return { count: list.length, bytes: list.reduce((s, f) => s + f.stat.size, 0) };
}

const results = { files, scale, seed: Number(values.seed), source, runDir, steps: [] };
const sourceFacts = visible(source);
results.vault = { files: sourceFacts.count, mb: sourceFacts.bytes / 1e6 };
say(`vault: ${sourceFacts.count} files, ${(sourceFacts.bytes / 1e6).toFixed(0)} MB`);

// `--server-from <run folder>`: the server of an earlier run, with the vault already uploaded, so a
// download can be measured again without a new upload. Its data is used, not copied.
const server = new BenchServer(
  values["server-from"] === undefined
    ? path.join(runDir, "server")
    : path.join(path.resolve(values["server-from"]), "server"),
);
results.serverFrom = values["server-from"] ?? null;
await server.start({ profileDir: values.profile ? profiles : null });
say(`server at ${server.url}, data in ${server.data}`);
let a = null;
let b = null;
try {
  a = await newDevice(server, "Device A", source);
  b = await newDevice(server, "Device B", path.join(runDir, "device-b"));

  if (phases.has("upload")) {
    results.steps.push(
      await measure("upload", {
        server,
        devices: [a],
        count: sourceFacts.count,
        bytes: sourceFacts.bytes,
        body: async () => {
          const scan = performance.now();
          a.scan();
          const scanMs = performance.now() - scan;
          a.start();
          const endedAt = await a.synced({ quietMs: 3000 });
          return { endedAt, more: { scanSeconds: scanMs / 1000 } };
        },
      }),
    );
  }

  if (phases.has("download")) {
    results.steps.push(
      await measure("download", {
        server,
        devices: [b],
        count: sourceFacts.count,
        bytes: sourceFacts.bytes,
        body: async () => {
          b.scan();
          b.start();
          const endedAt = await b.synced({ quietMs: 3000 });
          const got = visible(path.join(runDir, "device-b"));
          return {
            endedAt,
            more: { check: { files: got.count, mb: got.bytes / 1e6, same: got.count === sourceFacts.count && got.bytes === sourceFacts.bytes } },
          };
        },
      }),
    );
  }

  if (phases.has("again")) {
    for (const device of [a, b]) {
      await device.unload();
      results.steps.push(
        await measure(`again-${device.name.slice(-1)}`, {
          server,
          devices: [device],
          count: sourceFacts.count,
          bytes: 0,
          body: async () => {
            const since = performance.now();
            device.scan();
            device.start();
            const endedAt = await device.synced({ since, quietMs: 3000 });
            return { endedAt };
          },
        }),
      );
    }
  }

  if (phases.has("edit")) {
    // A note of the vault, edited on A as the watcher sees it; B gets it through the hint.
    const note = a.io.getFiles().find((f) => f.path.endsWith(".md") && f.stat.size < 4000);
    const text = `${Date.now()} one small edit\n`;
    results.steps.push(
      await measure("edit", {
        server,
        devices: [a, b],
        count: 1,
        bytes: text.length,
        body: async () => {
          const began = performance.now();
          const old = new Uint8Array(await a.io.adapter.readBinary(note.path));
          const bytes = new Uint8Array([...old, ...new TextEncoder().encode(text)]);
          await a.io.adapter.writeBinary(note.path, bytes);
          for (;;) {
            await new Promise((resolve) => setTimeout(resolve, 20));
            const there = await b.io.adapter.readBinary(note.path).catch(() => null);
            if (there !== null && there.length === bytes.length) break;
            if (performance.now() - began > 600_000) throw new Error("the edit did not arrive");
          }
          const arrived = performance.now();
          await a.synced({ since: began, quietMs: 1500 });
          await b.synced({ since: began, quietMs: 1500 });
          return { endedAt: arrived, more: { old } };
        },
      }),
    );
    // The kept vault goes back to what it was, so the next run and the restart below see the same.
    const { old } = results.steps.at(-1);
    delete results.steps.at(-1).old;
    const back = performance.now();
    await a.io.adapter.writeBinary(note.path, old);
    await a.synced({ since: back, quietMs: 1500 });
    await b.synced({ since: back, quietMs: 1500 });
  }
} finally {
  await a?.unload().catch(() => {});
  await b?.unload().catch(() => {});
  await server.stop();
}

if (phases.has("restart")) {
  const upload = results.steps.find((s) => s.name === "upload");
  const download = results.steps.find((s) => s.name === "download");
  const second = new BenchServer(path.join(runDir, "server-restart"));
  await second.start();
  try {
    const c = await newDevice(second, "Device C", source);
    const d = await newDevice(second, "Device D", path.join(runDir, "device-d"));
    const killAfter = (step) => Math.max(2_000, ((step?.seconds ?? 20) * 1000) / 2);
    for (const [device, step, bytes] of [
      [c, upload, sourceFacts.bytes],
      [d, download, sourceFacts.bytes],
    ]) {
      results.steps.push(
        await measure(`${step?.name ?? "step"}-killed`, {
          server: second,
          devices: [device],
          count: sourceFacts.count,
          bytes,
          body: async () => {
            device.scan();
            device.start();
            const wait = killAfter(step);
            await new Promise((resolve) => setTimeout(resolve, wait));
            device.kill();
            const restarted = performance.now();
            device.start();
            const endedAt = await device.synced({ since: restarted, quietMs: 3000 });
            return { endedAt, more: { killedAfterSeconds: wait / 1000, afterRestartSeconds: (endedAt - restarted) / 1000 } };
          },
        }),
      );
    }
    const got = visible(path.join(runDir, "device-d"));
    results.restartCheck = { files: got.count, mb: got.bytes / 1e6, same: got.count === sourceFacts.count && got.bytes === sourceFacts.bytes };
    await c.unload().catch(() => {});
    await d.unload().catch(() => {});
  } finally {
    await second.stop();
  }
}

const out = path.join(work, "results", `${files}-${stamp}.json`);
writeFileSync(out, JSON.stringify(results, null, 2));
say(`results: ${out}`);
console.table(
  results.steps.map((s) => ({
    step: s.name,
    s: s.seconds.toFixed(1),
    "files/s": s.filesPerSecond.toFixed(0),
    "MB/s": s.mbPerSecond.toFixed(1),
    req: s.wire.requests,
    "dev MB": s.device.peakRssMb.toFixed(0),
    "srv MB": s.server.peakRssMb.toFixed(0),
    "dev cpu": s.device.cpuSeconds.toFixed(1),
    "srv cpu": s.server.cpuSeconds.toFixed(1),
    long: s.device.longTasks,
    "max ms": s.device.longestTaskMs,
  })),
);
process.exit(0);
