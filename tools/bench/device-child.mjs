/**
 * One benchmark device in a process of its own, as each Obsidian window is. The parent asks over the
 * IPC channel: {id, cmd, ...}; each answer is {id, ok, value} or {id, ok: false, error}.
 *
 *   init {name, root, url, paired}   scan   start   unload   kill   reset
 *   synced {quietMs, files}          resolves once the device says "synced" and lists `files` files
 *   stats                            the wire, memory, CPU, long tasks, hashes and store calls since reset
 */
import { performance } from "node:perf_hooks";
import { BenchDevice, LongTasks } from "./device.mjs";

let device = null;
let long = new LongTasks();
let cpu = process.cpuUsage();
let peakRss = 0;
let peakHeap = 0;
setInterval(() => {
  const m = process.memoryUsage();
  peakRss = Math.max(peakRss, m.rss);
  peakHeap = Math.max(peakHeap, m.heapUsed);
}, 250).unref();

const wallOf = (at) => Date.now() - (performance.now() - at);

const commands = {
  init({ name, root, url, paired }) {
    device = new BenchDevice({ name, root, url, paired });
  },
  scan: () => device.scan(),
  start() {
    device.start();
  },
  unload: () => device.unload(),
  kill() {
    device.kill();
  },
  exit() {
    setImmediate(() => process.exit(0));
  },
  reset() {
    device.wire.reset();
    device.hashCalls = 0;
    device.hashBytes = 0;
    device.hashMs = 0;
    device.storeCalls = {};
    device.notices.clear();
    peakRss = 0;
    peakHeap = 0;
    cpu = process.cpuUsage();
    long.stop();
    long = new LongTasks();
    long.start();
  },
  async synced({ quietMs = 1500, files = null, timeoutMs = 3600_000 }) {
    const began = performance.now();
    for (;;) {
      const at = await device.synced({ since: 0, quietMs, timeoutMs });
      const listed = device.io.listedFiles();
      if (files === null || listed === files || device.endedAs !== "synced") {
        return { at: wallOf(at), endedAs: device.endedAs, listed };
      }
      if (performance.now() - began > timeoutMs) return { at: Date.now(), endedAs: "timeout", listed };
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  },
  stats() {
    const used = process.cpuUsage(cpu);
    return {
      wire: { ...device.wire },
      peakRssMb: peakRss / 1e6,
      peakHeapMb: peakHeap / 1e6,
      cpuSeconds: (used.user + used.system) / 1e6,
      ...long.stop(),
      hashCalls: device.hashCalls,
      hashMb: device.hashBytes / 1e6,
      hashMs: Math.round(device.hashMs),
      storeCalls: device.storeCalls,
      storeMb: device.disk.usage / 1e6,
      vaultCalls: Object.fromEntries(device.io.calls),
      notices: Object.fromEntries(device.notices),
      state: device.state,
      listed: device.io.listedFiles(),
    };
  },
};

process.on("message", async ({ id, cmd, ...rest }) => {
  try {
    const value = await commands[cmd](rest);
    process.send({ id, ok: true, value: value ?? null });
  } catch (error) {
    process.send({ id, ok: false, error: String(error?.stack ?? error) });
  }
});
process.on("disconnect", () => process.exit(0));
