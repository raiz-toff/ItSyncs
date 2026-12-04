/**
 * Where the time of a CPU profile goes: the functions with the most time of their own, and the
 * project's functions with the most time including what they call.
 *
 *   node tools/bench/top-costs.mjs <file.cpuprofile> [--top 25] [--callers <function name>]
 *
 * With `--long`, the longest stretches without a pause (long tasks), and the project functions in each.
 * With `--callers`, the project functions that called the named function, by its time below them.
 */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { top: { type: "string", default: "25" }, callers: { type: "string" }, long: { type: "boolean" } },
});
const top = Number(values.top);

for (const file of positionals) {
  const profile = JSON.parse(readFileSync(file, "utf8"));
  const nodes = new Map(profile.nodes.map((node) => [node.id, node]));
  const parent = new Map();
  for (const node of profile.nodes) for (const child of node.children ?? []) parent.set(child, node.id);
  const deltas = profile.timeDeltas;
  const self = new Map();
  for (let i = 0; i < profile.samples.length; i++) {
    const id = profile.samples[i];
    self.set(id, (self.get(id) ?? 0) + (deltas[i] ?? 0) / 1000);
  }
  const short = (url) =>
    url
      .replace(/^file:\/\/\//, "")
      .replace(/.*\/(packages|tools)\//, "$1/")
      .replace(/^node:/, "node:");
  const keyOf = (node) => {
    const { functionName, url, lineNumber } = node.callFrame;
    return `${functionName || "(anonymous)"}  ${short(url)}:${lineNumber + 1}`;
  };
  const selfBy = new Map();
  const totalBy = new Map();
  let all = 0;
  for (const [id, ms] of self) {
    all += ms;
    const node = nodes.get(id);
    const key = keyOf(node);
    selfBy.set(key, (selfBy.get(key) ?? 0) + ms);
    // Inclusive time: once for each function on the stack, however deep it recurses.
    const seen = new Set();
    for (let at = id; at !== undefined; at = parent.get(at)) {
      const k = keyOf(nodes.get(at));
      if (seen.has(k)) continue;
      seen.add(k);
      totalBy.set(k, (totalBy.get(k) ?? 0) + ms);
    }
  }
  if (values.long) {
    const idleIds = new Set(profile.nodes.filter((n) => n.callFrame.functionName === "(idle)").map((n) => n.id));
    const spans = [];
    let span = null;
    for (let i = 0; i < profile.samples.length; i++) {
      const id = profile.samples[i];
      const ms = (deltas[i + 1] ?? deltas[i] ?? 0) / 1000;
      if (idleIds.has(id)) {
        if (span !== null) spans.push(span);
        span = null;
        continue;
      }
      span ??= { ms: 0, by: new Map() };
      span.ms += ms;
      const seen = new Set();
      for (let at = id; at !== undefined; at = parent.get(at)) {
        const k = keyOf(nodes.get(at));
        if (seen.has(k) || !/(packages|tools)\//.test(k)) continue;
        seen.add(k);
        span.by.set(k, (span.by.get(k) ?? 0) + ms);
      }
    }
    if (span !== null) spans.push(span);
    console.log(`\n${file}: longest stretches without a pause`);
    for (const one of spans.sort((a, b) => b.ms - a.ms).slice(0, 5)) {
      console.log(`  ${one.ms.toFixed(0)} ms`);
      // The deepest project functions that hold most of it.
      for (const [k, v] of [...one.by].sort((a, b) => b[1] - a[1]).slice(0, top)) {
        console.log(`    ${v.toFixed(0).padStart(6)} ms  ${k}`);
      }
    }
    continue;
  }
  if (values.callers !== undefined) {
    const by = new Map();
    for (const [id, ms] of self) {
      let at = id;
      while (at !== undefined && nodes.get(at).callFrame.functionName !== values.callers) at = parent.get(at);
      if (at === undefined) continue;
      for (let up = parent.get(at); up !== undefined; up = parent.get(up)) {
        const k = keyOf(nodes.get(up));
        if (!/(packages|tools)\//.test(k)) continue;
        by.set(k, (by.get(k) ?? 0) + ms);
        break;
      }
    }
    console.log(`\n${file}: callers of ${values.callers}`);
    for (const [k, v] of [...by].sort((x, y) => y[1] - x[1]).slice(0, top)) {
      console.log(`  ${(v / 1000).toFixed(2).padStart(8)} s  ${k}`);
    }
    continue;
  }
  const idle = [...selfBy].filter(([k]) => /^\((idle|program|garbage collector)\)/.test(k));
  console.log(`\n${file}\n  sampled ${(all / 1000).toFixed(1)} s; ${idle.map(([k, v]) => `${k.split(" ")[0]} ${(v / 1000).toFixed(1)} s`).join(", ")}`);
  const busy = all - idle.filter(([k]) => k.startsWith("(idle)")).reduce((s, [, v]) => s + v, 0);
  console.log(`  busy ${(busy / 1000).toFixed(1)} s\n  self time:`);
  for (const [k, v] of [...selfBy].sort((x, y) => y[1] - x[1]).slice(0, top)) {
    console.log(`  ${(v / 1000).toFixed(2).padStart(8)} s ${((100 * v) / busy).toFixed(1).padStart(5)}%  ${k}`);
  }
  console.log("  with what they call (project code):");
  const ours = [...totalBy].filter(([k]) => /(packages|tools)\//.test(k));
  for (const [k, v] of ours.sort((x, y) => y[1] - x[1]).slice(0, top)) {
    console.log(`  ${(v / 1000).toFixed(2).padStart(8)} s ${((100 * v) / busy).toFixed(1).padStart(5)}%  ${k}`);
  }
}
