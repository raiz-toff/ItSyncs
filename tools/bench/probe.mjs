/**
 * Loaded into the server with `node --import`, for a benchmark only. Every 250 ms, and at the end, it
 * writes one JSON line to the file named by BENCH_PROBE: memory, CPU time, HTTP requests, bytes on
 * the wire, SQLite statements and transactions, and file syncs. It changes nothing the server does.
 */
import diagnostics from "node:diagnostics_channel";
import fs, { appendFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as sqlite from "node:sqlite";

const out = process.env.BENCH_PROBE;
const counts = {
  requests: 0,
  routes: {},
  bytesIn: 0,
  bytesOut: 0,
  statements: 0,
  writes: 0,
  transactions: 0,
  fsyncs: 0,
};
const sockets = new Set();
let peakRss = 0;
let peakHeap = 0;

diagnostics.subscribe("net.server.socket", ({ socket }) => {
  sockets.add(socket);
  socket.once("close", () => {
    counts.bytesIn += socket.bytesRead;
    counts.bytesOut += socket.bytesWritten;
    sockets.delete(socket);
  });
});
diagnostics.subscribe("http.server.request.start", ({ request }) => {
  counts.requests++;
  const route = (request.url ?? "").split("?")[0];
  counts.routes[route] = (counts.routes[route] ?? 0) + 1;
});

// SQLite: each statement run, the writes among them, and each transaction.
const Connection = sqlite.Database ?? sqlite.DatabaseSync;
const { prepare, exec } = Connection.prototype;
Connection.prototype.exec = function (sql) {
  if (/^\s*BEGIN/i.test(sql)) counts.transactions++;
  return exec.call(this, sql);
};
Connection.prototype.prepare = function (sql, ...rest) {
  const statement = prepare.call(this, sql, ...rest);
  const write = /^\s*(INSERT|UPDATE|DELETE|REPLACE)/i.test(sql);
  for (const name of ["run", "get", "all", "iterate"]) {
    const original = statement[name];
    if (typeof original !== "function") continue;
    statement[name] = function (...args) {
      counts.statements++;
      if (write) counts.writes++;
      return original.apply(this, args);
    };
  }
  return statement;
};

for (const name of ["fsyncSync", "fdatasyncSync"]) {
  const original = fs[name];
  fs[name] = (...args) => {
    counts.fsyncs++;
    return original(...args);
  };
}
for (const name of ["fsync", "fdatasync"]) {
  const original = fs[name];
  fs[name] = (...args) => {
    counts.fsyncs++;
    return original(...args);
  };
}
const sample = await fs.promises.open(process.execPath, "r");
const handleProto = Object.getPrototypeOf(sample);
await sample.close();
for (const name of ["sync", "datasync"]) {
  const original = handleProto[name];
  handleProto[name] = function (...args) {
    counts.fsyncs++;
    return original.apply(this, args);
  };
}
syncBuiltinESMExports();

function line() {
  const memory = process.memoryUsage();
  peakRss = Math.max(peakRss, memory.rss);
  peakHeap = Math.max(peakHeap, memory.heapUsed);
  let liveIn = 0;
  let liveOut = 0;
  for (const socket of sockets) {
    liveIn += socket.bytesRead;
    liveOut += socket.bytesWritten;
  }
  const cpu = process.cpuUsage();
  return JSON.stringify({
    t: Date.now(),
    rss: memory.rss,
    heap: memory.heapUsed,
    peakRss,
    peakHeap,
    cpuMs: (cpu.user + cpu.system) / 1000,
    ...counts,
    bytesIn: counts.bytesIn + liveIn,
    bytesOut: counts.bytesOut + liveOut,
  });
}

// Windows has no SIGTERM for another process: the benchmark asks over the IPC channel instead, so the
// server stops as it does on Ctrl+C and the profile is written.
if (process.channel !== undefined) {
  process.on("message", (message) => {
    if (message === "stop") process.emit("SIGTERM");
  });
  // The benchmark died: the server stops too, and leaves no process behind.
  process.on("disconnect", () => process.emit("SIGTERM"));
  process.channel.unref();
}

if (out !== undefined) {
  writeFileSync(out, "");
  setInterval(() => appendFileSync(out, `${line()}\n`), 250).unref();
  process.on("exit", () => appendFileSync(out, `${line()}\n`));
}
