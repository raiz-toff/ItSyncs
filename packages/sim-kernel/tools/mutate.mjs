/**
 * Mutation check over the harness's own safety code (review finding R3-M11).
 *
 * Mutates the compiled `ghost/`, `invariants/`, `observe.js` and `truth.js` one change at a time,
 * runs the kernel and scenario-helper tests against each mutant in a private copy of the build, and
 * prints every mutant no test noticed. A survivor must be killed by a new test, or be listed with a
 * reason in `tools/mutation-equivalents.json`. It exits non-zero on any unlisted survivor.
 *
 * A mutant is killed only when the test run exits non-zero by itself. A run that reaches the time
 * limit is a timeout: it is not counted as killed, it never makes a listed equivalent stale, and any
 * timeout makes the check exit non-zero, because a slow suite on a loaded machine would otherwise
 * pass every mutant off as killed. The limit is a multiple of the unmutated suite's own time.
 *
 * Run from the repository root, after `npm run build`:
 *
 *   npm run sim:mutate                          everything, on all cores but one
 *   npm run sim:mutate -- --only ghost/         only files whose path contains this text
 *   npm run sim:mutate -- --workers 4           a chosen number of workers
 *   npm run sim:mutate -- --json out.json       also writes every mutant's result to a file
 *   npm run sim:mutate -- --retry out.json      tries again only what survived or timed out there
 *   npm run sim:mutate -- --timeout-factor 8    a mutant's limit as a multiple of the baseline time
 *   npm run sim:mutate -- --timeout-ms 400000   a fixed limit for each mutant instead
 *
 * Uses Node built-ins only and is not part of CI.
 */
import { spawn, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");
const compiled = join(root, "packages", "sim-kernel", "dist", "src");
const equivalentsFile = join(here, "mutation-equivalents.json");

const TEST_GLOBS = [
  "packages/sim-kernel/dist/test/**/*.test.js",
  "packages/scenarios/dist/test-helper/**/*.test.js",
];
/** Only stops a hung baseline: the unmutated suite takes about 80 s on an idle machine. */
const BASELINE_LIMIT_MS = 30 * 60_000;
/**
 * A mutant's limit is this many times the baseline. The baseline runs alone, while the mutants run
 * one per worker at once, so each of them is slower than the baseline even when nothing hangs.
 */
const DEFAULT_TIMEOUT_FACTOR = 5;
const MIN_TIMEOUT_MS = 60_000;

/** One token swapped for another. */
const SWAPS = [
  [/===/g, "!=="],
  [/!==/g, "==="],
  [/&&/g, "||"],
  [/\|\|(?!=)/g, "&&"],
  [/(?<![=<>!-]) > (?!=)/g, " >= "],
  [/(?<![=<>!]) < (?!=)/g, " <= "],
  [/ >= /g, " > "],
  [/ <= /g, " < "],
  [/\.some\(/g, ".every("],
  [/\.every\(/g, ".some("],
  [/\breturn true\b/g, "return false"],
  [/\breturn false\b/g, "return true"],
  [/!(?=[a-zA-Z_#(])(?!=)/g, ""],
];

/** A one-line guard whose condition is replaced by `false`, so the guard never fires. */
const GUARD = /^(\s*)if \((.*)\) (continue|return\b.*|break);\s*$/;

function argument(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index < 0 ? null : (process.argv[index + 1] ?? null);
}

/** True for each offset that is code, false inside a comment, string or template text. */
function codeMask(text) {
  const mask = new Uint8Array(text.length).fill(1);
  const blank = (from, to) => mask.fill(0, from, Math.min(to, text.length));
  let i = 0;
  while (i < text.length) {
    if (text.startsWith("//", i)) {
      const end = text.indexOf("\n", i);
      const stop = end < 0 ? text.length : end;
      blank(i, stop);
      i = stop;
    } else if (text.startsWith("/*", i)) {
      const stop = text.indexOf("*/", i) + 2;
      blank(i, stop);
      i = stop;
    } else if (text[i] === '"' || text[i] === "'") {
      let j = i + 1;
      while (text[j] !== text[i]) j += text[j] === "\\" ? 2 : 1;
      blank(i, j + 1);
      i = j + 1;
    } else if (text[i] === "`") {
      let j = i + 1;
      let depth = 0;
      while (j < text.length) {
        if (text[j] === "\\") j += 2;
        else if (text.startsWith("${", j)) {
          depth += 1;
          j += 2;
        } else if (text[j] === "}" && depth > 0) {
          depth -= 1;
          j += 1;
        } else if (text[j] === "`" && depth === 0) break;
        else j += 1;
      }
      blank(i, j + 1);
      i = j + 1;
    } else {
      i += 1;
    }
  }
  return mask;
}

/** The compiled files whose logic this check covers, relative to `dist/src`. */
function targetFiles() {
  const inDir = (dir) =>
    readdirSync(join(compiled, dir))
      .filter((name) => name.endsWith(".js"))
      .map((name) => `${dir}/${name}`);
  return [...inDir("ghost"), ...inDir("invariants"), "observe.js", "truth.js"].sort();
}

function lineAt(text, offset) {
  let line = 1;
  for (let i = 0; i < offset; i += 1) if (text[i] === "\n") line += 1;
  return line;
}

/** Every mutant of one file, in source order. */
function mutantsOf(file) {
  const text = readFileSync(join(compiled, file), "utf8");
  const mask = codeMask(text);
  const found = [];
  for (const [pattern, to] of SWAPS) {
    for (const match of text.matchAll(pattern)) {
      if (mask[match.index] === 1) {
        found.push({ start: match.index, end: match.index + match[0].length, to });
      }
    }
  }
  let offset = 0;
  for (const line of text.split("\n")) {
    const guard = GUARD.exec(line);
    if (guard !== null && mask[offset + guard[1].length] === 1) {
      const start = offset + guard[1].length + 4;
      found.push({ start, end: start + guard[2].length, to: "false" });
    }
    offset += line.length + 1;
  }
  found.sort((a, b) => a.start - b.start || a.end - b.end);
  const seen = new Map();
  return found.map((mutant) => {
    const lineNumber = lineAt(text, mutant.start);
    const code = text.split("\n")[lineNumber - 1].trim();
    const from = text.slice(mutant.start, mutant.end);
    const key = `${code}\u0000${from}\u0000${mutant.to}`;
    const occurrence = seen.get(key) ?? 0;
    seen.set(key, occurrence + 1);
    return { file, line: lineNumber, code, from, to: mutant.to, occurrence, ...mutant };
  });
}

function identity(entry) {
  return `${entry.file}\u0000${entry.code}\u0000${entry.from}\u0000${entry.to}\u0000${entry.occurrence ?? 0}`;
}

/**
 * Links `target` at `path`. Windows refuses ordinary symlinks without Developer Mode or admin
 * rights, so there a folder becomes a junction, which needs neither, and a file is copied.
 */
function link(target, path) {
  if (process.platform !== "win32") return symlinkSync(target, path);
  if (statSync(target).isDirectory()) return symlinkSync(target, path, "junction");
  return cpSync(target, path);
}

/** A private copy of the build, so that workers and the checkout do not disturb each other. */
function makeTree(parent, index) {
  const tree = join(parent, `tree-${index}`);
  mkdirSync(tree, { recursive: true });
  cpSync(join(root, "package.json"), join(tree, "package.json"));
  // A test compares the crash-point catalogue with the contract's own table.
  cpSync(join(root, "specs"), join(tree, "specs"), { recursive: true });
  const packages = join(root, "packages");
  for (const name of readdirSync(packages)) {
    cpSync(join(packages, name), join(tree, "packages", name), {
      recursive: true,
      filter: (source) => {
        const within = relative(join(packages, name), source);
        if (within.split(/[\\/]/).includes("node_modules")) return false;
        return !/\.(map|tsbuildinfo)$/.test(source) && !source.endsWith(".d.ts");
      },
    });
  }
  const modules = join(tree, "node_modules");
  mkdirSync(join(modules, "@obsidockd"), { recursive: true });
  for (const name of readdirSync(join(root, "node_modules"))) {
    if (name === "@obsidockd") continue;
    link(join(root, "node_modules", name), join(modules, name));
  }
  for (const name of readdirSync(join(root, "node_modules", "@obsidockd"))) {
    link(join(tree, "packages", name), join(modules, "@obsidockd", name));
  }
  return tree;
}

/**
 * Runs the tests in `tree`: "survived" when they pass, "killed" when the run exits non-zero by
 * itself, and "timeout" when it is stopped at `limitMs`, which says nothing about the tests.
 */
function runTests(tree, limitMs) {
  return new Promise((resolve) => {
    let timedOut = false;
    const child = spawn(
      process.execPath,
      ["--test", "--test-reporter=dot", "--test-isolation=none", ...TEST_GLOBS],
      { cwd: tree, stdio: "ignore" },
    );
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, limitMs);
    // Resolve only once the child is gone, so a stopped run never overlaps the next one in this tree.
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve(timedOut ? "timeout" : code === 0 ? "survived" : "killed");
    });
  });
}

/** Tries one mutant in a worker's private tree and leaves that tree as it found it. */
async function tryMutant(tree, mutant, limitMs) {
  const path = join(tree, "packages", "sim-kernel", "dist", "src", mutant.file);
  const original = readFileSync(path, "utf8");
  writeFileSync(
    path,
    `${original.slice(0, mutant.start)}${mutant.to}${original.slice(mutant.end)}`,
  );
  const valid = spawnSync(process.execPath, ["--check", path], { stdio: "ignore" }).status === 0;
  const status = valid ? await runTests(tree, limitMs) : "invalid";
  writeFileSync(path, original);
  return status;
}

function tally(results) {
  const byFile = new Map();
  for (const { mutant, status } of results) {
    const row = byFile.get(mutant.file) ?? { killed: 0, survived: 0, timeout: 0, invalid: 0 };
    row[status] += 1;
    byFile.set(mutant.file, row);
  }
  return byFile;
}

async function main() {
  if (!existsSync(compiled)) {
    console.error("no compiled kernel found: run `npm run build` first");
    return 2;
  }
  const only = argument("only");
  const workers = Number(argument("workers") ?? Math.max(1, availableParallelism() - 1));
  const listed = existsSync(equivalentsFile)
    ? JSON.parse(readFileSync(equivalentsFile, "utf8"))
    : [];
  const equivalent = new Map(listed.map((entry) => [identity(entry), entry]));

  const files = targetFiles().filter((file) => only === null || file.includes(only));
  const retry = argument("retry");
  const earlier =
    retry === null
      ? null
      : new Set(
          JSON.parse(readFileSync(retry, "utf8"))
            .filter((entry) => entry.status === "survived" || entry.status === "timeout")
            .map(identity),
        );
  const factor = Number(argument("timeout-factor") ?? DEFAULT_TIMEOUT_FACTOR);
  const fixedLimit = argument("timeout-ms") === null ? null : Number(argument("timeout-ms"));
  if (!(factor > 0) || (fixedLimit !== null && !(fixedLimit > 0))) {
    console.error("--timeout-factor and --timeout-ms take a positive number");
    return 2;
  }
  const mutants = files
    .flatMap(mutantsOf)
    .filter((mutant) => earlier === null || earlier.has(identity(mutant)));
  const parent = mkdtempSync(join(tmpdir(), "itsyncs-mutate-"));
  const results = [];
  let limitMs = 0;
  try {
    console.log(`${mutants.length} mutants in ${files.length} files, ${workers} workers`);
    const trees = Array.from({ length: workers }, (_, index) => makeTree(parent, index));
    const started = Date.now();
    const baseline = await runTests(trees[0], BASELINE_LIMIT_MS);
    const baselineMs = Date.now() - started;
    if (baseline !== "survived") {
      console.error(`the tests do not pass on the unmutated build (${baseline})`);
      return 2;
    }
    limitMs = fixedLimit ?? Math.max(MIN_TIMEOUT_MS, Math.round(factor * baselineMs));
    console.log(
      `baseline ${(baselineMs / 1000).toFixed(1)} s, so each mutant may take ${(limitMs / 1000).toFixed(1)} s`,
    );
    let next = 0;
    let done = 0;
    await Promise.all(
      trees.map(async (tree) => {
        while (next < mutants.length) {
          const mutant = mutants[next];
          next += 1;
          const status = await tryMutant(tree, mutant, limitMs);
          results.push({ mutant, status });
          done += 1;
          if (done % 50 === 0) console.log(`  ${done}/${mutants.length}`);
        }
      }),
    );
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }

  const survivors = results.filter(({ status }) => status === "survived");
  const unlisted = survivors.filter(({ mutant }) => !equivalent.has(identity(mutant)));
  const listedSurvivors = survivors.length - unlisted.length;
  const timedOut = results.filter(({ status }) => status === "timeout");
  const counted = results.filter(({ status }) => status !== "invalid");
  const killed = results.filter(({ status }) => status === "killed").length;

  console.log("\nfile                           killed  survived  timeout  invalid");
  for (const [file, row] of [...tally(results)].sort(([a], [b]) => (a < b ? -1 : 1))) {
    console.log(
      `${file.padEnd(30)} ${String(row.killed).padStart(6)}  ${String(row.survived).padStart(8)}  ${String(row.timeout).padStart(7)}  ${String(row.invalid).padStart(7)}`,
    );
  }
  console.log(
    `\nmutants ${counted.length}, killed ${killed}, timed out ${timedOut.length}, survivors ${survivors.length} (listed as equivalent ${listedSurvivors}, unlisted ${unlisted.length})`,
  );

  const liveKeys = new Set(mutants.map(identity));
  const stale = listed.filter(
    (entry) =>
      retry === null &&
      !(only !== null && !entry.file.includes(only)) &&
      (!liveKeys.has(identity(entry)) ||
        results.some(
          // A timeout proves nothing, so only a real kill makes an entry stale.
          ({ mutant, status }) => identity(mutant) === identity(entry) && status === "killed",
        )),
  );
  for (const entry of stale) {
    console.log(
      `stale equivalent entry, no longer a survivor: ${entry.file}: ${entry.from} -> ${entry.to} | ${entry.code}`,
    );
  }

  if (unlisted.length > 0) {
    console.log("\nunlisted survivors:");
    for (const { mutant } of unlisted.sort(
      (a, b) => (a.mutant.file < b.mutant.file ? -1 : 1) || a.mutant.line - b.mutant.line,
    )) {
      console.log(
        `  ${mutant.file}:${mutant.line} [${mutant.occurrence}]  ${mutant.from} -> ${mutant.to}  | ${mutant.code}`,
      );
    }
  }

  if (timedOut.length > 0) {
    console.log(
      `\ntimed out after ${(limitMs / 1000).toFixed(1)} s, so neither killed nor survived (run again with fewer --workers, a larger --timeout-factor, or --retry on a --json file):`,
    );
    for (const { mutant } of timedOut.sort(
      (a, b) => (a.mutant.file < b.mutant.file ? -1 : 1) || a.mutant.line - b.mutant.line,
    )) {
      const mark = equivalent.has(identity(mutant)) ? " (listed as equivalent)" : "";
      console.log(
        `  ${mutant.file}:${mutant.line} [${mutant.occurrence}]  ${mutant.from} -> ${mutant.to}  | ${mutant.code}${mark}`,
      );
    }
  }

  const output = argument("json");
  if (output !== null) {
    const clean = results.map(({ mutant, status }) => {
      const { start: _s, end: _e, ...fields } = mutant;
      return { ...fields, status };
    });
    writeFileSync(output, JSON.stringify(clean, null, 1));
  }
  return unlisted.length === 0 && timedOut.length === 0 ? 0 : 1;
}

process.exitCode = await main();
