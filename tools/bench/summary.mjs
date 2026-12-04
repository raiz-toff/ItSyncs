/**
 * The results of benchmark runs as one Markdown table, for docs/PERFORMANCE.md.
 *
 *   node tools/bench/summary.mjs <results.json>...
 */
import { readFileSync } from "node:fs";

const f = (n, digits = 0) => (n === undefined || n === null ? "" : Number(n).toFixed(digits));
const rows = [
  "| Files | MB | Step | Time (s) | Files/s | MB/s | Requests | Wire MB (up / down) | Device peak MB | Server peak MB | Device CPU s | Server CPU s | SQL writes | fsyncs | Long tasks (longest ms) | Server data MB | Device store MB |",
  "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|",
];
for (const file of process.argv.slice(2)) {
  const run = JSON.parse(readFileSync(file, "utf8"));
  for (const s of run.steps) {
    rows.push(
      `| ${run.vault.files} | ${f(run.vault.mb)} | ${s.name} | ${f(s.seconds, 1)} | ${f(s.filesPerSecond, 1)} | ${f(s.mbPerSecond, 1)} | ${s.wire.requests} | ${f(s.wire.socketMbIn, 1)} / ${f(s.wire.socketMbOut, 1)} | ${f(s.device.peakRssMb)} | ${f(s.server.peakRssMb)} | ${f(s.device.cpuSeconds, 1)} | ${f(s.server.cpuSeconds, 1)} | ${s.server.sqlWrites} | ${s.server.fsyncs} | ${s.device.longTasks} (${s.device.longestTaskMs}) | ${f(s.server.dataMb)} | ${s.device.storeMb.map((m) => f(m, 1)).join(", ")} |`,
    );
    if (s.check !== undefined && !s.check.same) rows.push(`| | | ${s.name}: NOT THE SAME FILES (${s.check.files} files, ${f(s.check.mb)} MB) | |`);
  }
  if (run.restartCheck !== undefined && !run.restartCheck.same) {
    rows.push(`| | | download-killed: NOT THE SAME FILES (${run.restartCheck.files} files) | |`);
  }
}
console.log(rows.join("\n"));
