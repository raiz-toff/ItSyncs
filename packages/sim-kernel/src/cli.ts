/**
 * The kernel's command line (simulation-kernel section 1, FR-113):
 *
 * | Command | Purpose |
 * |---|---|
 * | `sim run` | Seeds 0 to N-1 of the recorded budget, then the regression seeds and schedules |
 * | `sim run --seeds N` | Exit 2 when N is below the recorded budget (SP-220) |
 * | `sim run --partial` | The full budget, reporting the coverage floor without enforcing it, and skipping and listing seeds whose profile does not exist yet (every profile exists today, so nothing is skipped) |
 * | `sim run --partial --user-choices` | The same, with every seed under the opt-in `user-choices` profile: the seed's own profile, and its users also answer choices at random points of the devices' work |
 * | `sim replay --seed N --profile P [--trace file]` | One seed again, optionally writing its full trace |
 * | `sim matrix [--groups G]` | The crash-point matrix, filtered to the named groups |
 * | `sim golden --check` / `--write` | Compare or record the trace digests of the golden seeds |
 *
 * Exit codes: 0 when everything passed; 1 when a run, check or floor failed; 2 for a command that
 * cannot run as given, including a seed count below the budget; 3 when the command's machinery is
 * not built yet.
 *
 * `sim run` writes `sim-report.json` with a digest of the kernel and core sources and each seed's
 * wall time, so the cost estimate in section 10 can be replaced by a measurement. On failure it
 * prints each fingerprint and its replay command, and writes `sim-failures/<seed>.json` and the
 * run's decision log as a regression schedule, `sim-failures/<seed>.schedule.json`.
 *
 * `--max-actions K` ends each seed's chaos phase after K workload actions. It shortens a run for
 * development, so it is accepted only with `--partial`, and such a run never counts as final.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { checkCoverageFloor, sumCoverage } from "./coverage.js";
import { CRASH_POINT_GROUPS, type CrashPointGroup } from "./crash-points.js";
import { runPlantedCommand } from "./planted/command.js";
import {
  CHOICE_PROFILE,
  IMPLEMENTED_PROFILES,
  ProfileNotImplementedError,
  profileForSeed,
} from "./profiles.js";
import {
  fingerprintOf,
  KERNEL_VERSION,
  parseRegressions,
  plannedSeeds,
  REGRESSIONS_FOLDER,
  type RegressionSuite,
  regressionScheduleText,
  runRegressions,
} from "./replay.js";
import { PLANTED_FAULT_IDS, type PlantedFaultId, type ProfileId } from "./run.js";
import { type RandomRunOptions, runSeedOnce, runSeedReport } from "./run-seed.js";
import type { TraceValue } from "./trace.js";
import { runPool, type WorkerOutcome, type WorkerTask } from "./worker.js";

export const EXIT_PASSED = 0;
export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;
export const EXIT_NOT_BUILT = 3;

/** The workers `sim run` starts by default (section 10 estimates 4). */
export const DEFAULT_WORKERS = 4;

/** How many seeds the golden digests cover (K10). */
export const GOLDEN_SEEDS = 20;

/** Where the command reads and writes, and how it reports. Tests replace any part. */
export interface CliEnvironment {
  /** The sim-kernel package folder: `seed-budget.json`, `regressions/` and `golden/`. */
  readonly packageDir: string;
  /** The `packages` folder whose sources the report's digest covers. */
  readonly sourceRoot: string;
  /** Where `sim-report.json` and `sim-failures/` are written. */
  readonly cwd: string;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  /** Extra options for every random run. Tests only; the command line never sets these. */
  readonly runOptions?: RandomRunOptions;
  /** Loads `runCrashMatrix`, or null when it is not built. */
  readonly loadMatrix?: () => Promise<CrashMatrixRunner | null>;
  /** How many seeds `sim golden` covers. */
  readonly goldenSeeds?: number;
  /**
   * Profiles to treat as not built yet, so a test can reach the skip path now that every profile
   * of the seed table exists. Tests only; the command line never sets this.
   */
  readonly unavailableProfiles?: readonly string[];
}

/** Thrown for a command that cannot run as given. */
class UsageError extends Error {
  override readonly name = "UsageError";
}

type Command = (args: readonly string[], env: CliEnvironment) => Promise<number>;

/** The subcommands. */
const COMMANDS: Readonly<Record<string, Command>> = {
  run: runCommand,
  replay: replayCommand,
  matrix: matrixCommand,
  golden: goldenCommand,
  planted: plantedCommand,
};

const USAGE = [
  "usage: sim <command> [options]",
  "  run [--seeds N] [--partial] [--user-choices] [--max-actions K] [--workers W] [--seed-timeout S] [--report FILE] [--failures DIR]",
  "  replay --seed N --profile P [--trace FILE] [--max-actions K]",
  "  matrix [--groups S,B,D,P,C,V]",
  "  golden --check | --write [--max-actions K] [--workers W] [--seed-timeout S]",
  "  planted [--seeds N] [--max-actions K] [--workers W] [--seed-timeout S] [--fault ID]",
].join("\n");

function defaultEnvironment(): CliEnvironment {
  const here = dirname(fileURLToPath(import.meta.url));
  const packageDir = resolve(here, "..", "..");
  return {
    packageDir,
    sourceRoot: resolve(packageDir, ".."),
    cwd: process.cwd(),
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
  };
}

/** Runs one command line and returns its exit code. */
export async function main(
  argv: readonly string[],
  overrides: Partial<CliEnvironment> = {},
): Promise<number> {
  const env: CliEnvironment = { ...defaultEnvironment(), ...overrides };
  const [name, ...args] = argv;
  const command = name === undefined ? undefined : COMMANDS[name];
  if (command === undefined) {
    env.err(name === undefined ? USAGE : `sim: unknown command "${name}"\n${USAGE}`);
    return EXIT_USAGE;
  }
  try {
    return await command(args, env);
  } catch (error) {
    if (
      error instanceof UsageError ||
      (error as { code?: string }).code?.startsWith("ERR_PARSE_ARGS")
    ) {
      env.err(`sim ${name}: ${(error as Error).message}`);
      return EXIT_USAGE;
    }
    throw error;
  }
}

// Argument helpers.

type OptionSpec = Record<string, { type: "string" | "boolean" }>;

function parse(args: readonly string[], options: OptionSpec) {
  return parseArgs({ args: [...args], options, strict: true, allowPositionals: false })
    .values as Record<string, string | boolean | undefined>;
}

function count(value: string | boolean | undefined, flag: string, min = 0): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !/^[0-9]+$/.test(value)) {
    throw new UsageError(`${flag} needs a whole number, not "${String(value)}"`);
  }
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < min) throw new UsageError(`${flag} must be at least ${min}`);
  return n;
}

/** `--seed-timeout S`: the wall-clock seconds one seed may take before it counts as failed. */
function seedTimeout(value: string | boolean | undefined): { taskTimeoutMs?: number } {
  const seconds = count(value, "--seed-timeout", 1);
  return seconds === undefined ? {} : { taskTimeoutMs: seconds * 1000 };
}

function unavailableProfiles(env: CliEnvironment): { unavailableProfiles?: readonly string[] } {
  const list = env.unavailableProfiles;
  return list === undefined || list.length === 0 ? {} : { unavailableProfiles: list };
}

function text(value: string | boolean | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

// Files.

/** Reads `seed-budget.json` (section 8). */
export function readSeedBudget(packageDir: string): number {
  const file = join(packageDir, "seed-budget.json");
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new UsageError(`cannot read ${file}: ${(error as Error).message}`);
  }
  const seeds = (data as { seeds?: unknown } | null)?.seeds;
  if (typeof seeds !== "number" || !Number.isSafeInteger(seeds) || seeds <= 0) {
    throw new UsageError(`${file} must record a positive whole number of seeds`);
  }
  return seeds;
}

function readRegressions(packageDir: string): RegressionSuite {
  const folder = join(packageDir, REGRESSIONS_FOLDER);
  const seedsFile = join(folder, "seeds.json");
  const schedulesDir = join(folder, "schedules");
  const seeds = existsSync(seedsFile) ? readFileSync(seedsFile, "utf8") : "[]";
  const schedules = existsSync(schedulesDir)
    ? readdirSync(schedulesDir)
        .filter((file) => file.endsWith(".json"))
        .map((file) => ({ file, text: readFileSync(join(schedulesDir, file), "utf8") }))
    : [];
  return parseRegressions({ seeds, schedules });
}

function listFiles(dir: string, into: string[]): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) listFiles(path, into);
    else if (name.endsWith(".ts")) into.push(path);
  }
}

/** The packages whose sources decide a run's outcome. */
const DIGESTED_PACKAGES = ["protocol", "device-core", "server-core", "sim-kernel"];

/**
 * SHA-256 over every TypeScript source of the cores and the kernel, by path and content in path
 * order, so a report names exactly the code that produced it.
 */
export function sourceDigest(sourceRoot: string): string {
  const files: string[] = [];
  for (const name of DIGESTED_PACKAGES) listFiles(join(sourceRoot, name, "src"), files);
  const named = files.map((file) => ({
    file,
    name: relative(sourceRoot, file).split(sep).join("/"),
  }));
  named.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const hash = createHash("sha256");
  for (const { file, name } of named) {
    const content = readFileSync(file);
    hash.update(`${name}\n${content.length}\n`);
    hash.update(content);
  }
  return hash.digest("hex");
}

/** JSON with bigints as decimal strings and bytes as hex, for reports and traces. */
function toJson(value: unknown): string {
  return JSON.stringify(
    value,
    (_key, v: unknown) => {
      if (typeof v === "bigint") return v.toString();
      if (v instanceof Uint8Array) return { hex: Buffer.from(v).toString("hex") };
      return v;
    },
    2,
  );
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${toJson(value)}\n`);
}

function ms(value: number): number {
  return Math.round(value * 10) / 10;
}

// sim run.

interface SeedEntry {
  readonly seed: number;
  readonly profile: ProfileId;
  readonly source: "budget" | "regression";
}

async function runCommand(args: readonly string[], env: CliEnvironment): Promise<number> {
  const values = parse(args, {
    seeds: { type: "string" },
    partial: { type: "boolean" },
    "user-choices": { type: "boolean" },
    "max-actions": { type: "string" },
    workers: { type: "string" },
    report: { type: "string" },
    failures: { type: "string" },
    "seed-timeout": { type: "string" },
  });
  const budget = readSeedBudget(env.packageDir);
  const requested = count(values.seeds, "--seeds");
  if (requested !== undefined && requested < budget) {
    env.err(
      `sim run: --seeds ${requested} is below the recorded budget of ${budget} seeds in seed-budget.json (FR-113, SP-220)`,
    );
    return EXIT_USAGE;
  }
  const partial = values.partial === true;
  const maxActions = count(values["max-actions"], "--max-actions");
  if (maxActions !== undefined && !partial) {
    throw new UsageError(
      "--max-actions shortens every seed, so it is accepted only with --partial",
    );
  }
  const choices = values["user-choices"] === true;
  if (choices && !partial) {
    throw new UsageError(
      "--user-choices replaces every seed's profile, so it is accepted only with --partial",
    );
  }
  const workers = count(values.workers, "--workers", 1) ?? DEFAULT_WORKERS;
  const timeout = seedTimeout(values["seed-timeout"]);
  const seeds = requested ?? budget;
  const reportPath = resolve(env.cwd, text(values.report) ?? "sim-report.json");
  const failuresDir = resolve(env.cwd, text(values.failures) ?? "sim-failures");

  const suite = readRegressions(env.packageDir);
  const planned: SeedEntry[] = plannedSeeds(seeds, suite).map((p) => ({
    seed: p.seed,
    profile: choices ? CHOICE_PROFILE : p.profile,
    source: p.source,
  }));
  const options: RandomRunOptions = {
    ...(maxActions === undefined ? {} : { maxActions }),
    ...env.runOptions,
  };
  const unavailable = unavailableProfiles(env);
  const tasks: WorkerTask[] = planned.map((entry) => ({
    kind: "seed",
    ...entry,
    options,
    ...unavailable,
  }));
  env.out(
    `sim run: ${seeds} seeds of a budget of ${budget}, ${suite.seeds.length} regression seeds and ${suite.schedules.length} regression schedules on ${Math.min(workers, Math.max(tasks.length, 1))} workers${partial ? " (partial)" : ""}${maxActions === undefined ? "" : `, at most ${maxActions} actions a seed`}`,
  );
  const started = process.hrtime.bigint();
  const outcomes = await runPool(tasks, {
    workers,
    ...timeout,
    onOutcome: (outcome) => env.out(describeOutcome(outcome)),
  });
  const schedules = runRegressions({ seeds: [], schedules: suite.schedules });
  const wallMs = Number((process.hrtime.bigint() - started) / 1000n) / 1000;

  const seedRows = [];
  const skipped = [];
  const errors = [];
  const timedOut = [];
  const failures = [];
  for (let i = 0; i < outcomes.length; i++) {
    const outcome = outcomes[i] as WorkerOutcome;
    const entry = planned[i] as SeedEntry;
    if (outcome.kind === "skipped") {
      skipped.push({
        seed: entry.seed,
        profile: entry.profile,
        source: entry.source,
        reason: outcome.reason,
      });
      continue;
    }
    if (outcome.kind === "timeout") {
      timedOut.push({
        seed: entry.seed,
        profile: entry.profile,
        source: entry.source,
        limitMs: outcome.limitMs,
      });
      continue;
    }
    if (outcome.kind === "error") {
      errors.push({
        seed: entry.seed,
        profile: entry.profile,
        source: entry.source,
        message: outcome.message,
      });
      continue;
    }
    seedRows.push({
      seed: entry.seed,
      profile: entry.profile,
      source: entry.source,
      status: outcome.status,
      ms: ms(outcome.ms),
      steps: outcome.steps,
      actionsApplied: outcome.actionsApplied,
      traceDigest: outcome.traceDigest,
      violations: outcome.violations.map((v) => ({
        invariant: v.invariant,
        step: v.step,
        message: v.message,
      })),
      unfiredScript: outcome.unfiredScript,
    });
    if (outcome.status === "failed") failures.push({ entry, outcome });
  }

  for (const { entry, outcome } of failures) {
    if (outcome.kind !== "ran") continue;
    const fingerprint = outcome.fingerprint;
    const replay = `npm run sim:replay -- --seed ${entry.seed} --profile ${entry.profile}${maxActions === undefined ? "" : ` --max-actions ${maxActions}`}`;
    env.err(`sim run: seed ${entry.seed} (${entry.profile}) failed`);
    if (fingerprint !== null) env.err(`  fingerprint ${toJson(fingerprint).replace(/\s+/g, " ")}`);
    env.err(`  replay: ${replay}`);
    writeJson(join(failuresDir, `${entry.seed}.json`), {
      fingerprint,
      replay,
      ...(maxActions === undefined ? {} : { maxActions }),
      violations: outcome.violations,
      unfiredScript: outcome.unfiredScript,
    });
    if (outcome.decisionLog !== undefined) {
      const invariant =
        fingerprint?.invariant ?? outcome.violations[0]?.invariant ?? "no-quiescence";
      mkdirSync(failuresDir, { recursive: true });
      writeFileSync(
        join(failuresDir, `${entry.seed}.schedule.json`),
        regressionScheduleText(invariant, outcome.decisionLog),
      );
    }
  }

  const budgetCoverage = sumCoverage(
    outcomes.flatMap((outcome, i) =>
      outcome.kind === "ran" && planned[i]?.source === "budget" ? [outcome.coverage] : [],
    ),
  );
  const floor = checkCoverageFloor(budgetCoverage);
  const times = seedRows.map((row) => row.ms);
  const ranMs = times.reduce((a, b) => a + b, 0);
  const schedulesPassed = schedules.passed;
  const passed =
    failures.length === 0 &&
    errors.length === 0 &&
    timedOut.length === 0 &&
    (partial || skipped.length === 0) &&
    schedulesPassed &&
    (partial || floor.met);

  const report = {
    kind: "sim-run",
    kernelVersion: KERNEL_VERSION,
    sourceDigest: sourceDigest(env.sourceRoot),
    node: process.version,
    partial,
    final: !partial,
    maxActions: maxActions ?? null,
    workers,
    budget: { recorded: budget, seeds },
    passed,
    totals: {
      planned: planned.length,
      ran: seedRows.length,
      passed: seedRows.filter((row) => row.status === "passed").length,
      failed: failures.length,
      skipped: skipped.length,
      errors: errors.length,
      timedOut: timedOut.length,
      wallMs: ms(wallMs),
      seedMsTotal: ms(ranMs),
      seedMsMean: seedRows.length === 0 ? 0 : ms(ranMs / seedRows.length),
      seedMsMax: times.length === 0 ? 0 : Math.max(...times),
    },
    seeds: seedRows,
    skipped,
    errors,
    timedOut,
    schedules: schedules.outcomes.map((o) => ({
      name: o.name,
      status: o.status,
      reasons: o.reasons,
    })),
    coverage: {
      enforced: !partial,
      floor: floor.floor,
      met: floor.met,
      items: floor.items,
      missing: floor.missing,
      unobserved: floor.unobserved,
      counts: Object.fromEntries(
        Object.entries(budgetCoverage).sort(([a], [b]) => (a < b ? -1 : 1)),
      ),
    },
  };
  writeJson(reportPath, report);

  env.out(
    `sim run: ${report.totals.passed} passed, ${failures.length} failed, ${skipped.length} skipped, ${timedOut.length} timed out, ${errors.length} errors in ${ms(wallMs / 1000)} s; mean ${report.totals.seedMsMean} ms a seed`,
  );
  for (const entry of skipped)
    env.out(`  skipped seed ${entry.seed} (${entry.profile}): ${entry.reason}`);
  for (const entry of errors)
    env.err(`  seed ${entry.seed} (${entry.profile}) threw: ${entry.message}`);
  for (const entry of timedOut) {
    env.err(
      `  seed ${entry.seed} (${entry.profile}) timed out after ${entry.limitMs / 1000} s; replay: npm run sim:replay -- --seed ${entry.seed} --profile ${entry.profile}${maxActions === undefined ? "" : ` --max-actions ${maxActions}`}`,
    );
  }
  for (const outcome of schedules.outcomes) {
    if (outcome.status === "failed")
      env.err(`  regression ${outcome.name} failed: ${outcome.reasons.join("; ")}`);
  }
  env.out(
    `sim run: coverage floor ${floor.met ? "met" : "not met"} (${floor.missing.length} items below ${floor.floor}, ${floor.unobserved.length} not observable yet)${partial ? ", not enforced under --partial" : ""}`,
  );
  if (!partial && skipped.length > 0)
    env.err("sim run: a seed whose profile does not exist yet fails a full run");
  env.out(`sim run: report written to ${reportPath}`);
  return passed ? EXIT_PASSED : EXIT_FAILED;
}

function describeOutcome(outcome: WorkerOutcome): string {
  switch (outcome.kind) {
    case "ran":
      return `seed ${outcome.seed} (${outcome.profile}) ${outcome.status} in ${ms(outcome.ms)} ms, ${outcome.steps} steps`;
    case "skipped":
      return `seed ${outcome.seed} (${outcome.profile}) skipped: ${outcome.reason}`;
    case "timeout":
      return `seed ${outcome.seed} (${outcome.profile}) timed out after ${outcome.limitMs / 1000} s`;
    case "error":
      return `seed ${outcome.seed} (${outcome.profile}) threw`;
  }
}

// sim replay.

/** Every profile of the seed table (T234 added `mixed-version`), and the opt-in `user-choices`. */
const RANDOM_PROFILES: readonly string[] = [...IMPLEMENTED_PROFILES, CHOICE_PROFILE];

function traceJson(value: TraceValue): unknown {
  if (value instanceof Uint8Array) return { hex: Buffer.from(value).toString("hex") };
  if (Array.isArray(value)) return value.map(traceJson);
  return value;
}

async function replayCommand(args: readonly string[], env: CliEnvironment): Promise<number> {
  const values = parse(args, {
    seed: { type: "string" },
    profile: { type: "string" },
    trace: { type: "string" },
    "max-actions": { type: "string" },
  });
  const seed = count(values.seed, "--seed");
  if (seed === undefined || seed > 0xffff_ffff)
    throw new UsageError("--seed N is required, an unsigned 32-bit number");
  const profile = text(values.profile);
  if (profile === undefined) throw new UsageError("--profile P is required");
  if (!RANDOM_PROFILES.includes(profile)) {
    throw new UsageError(`--profile must be one of ${RANDOM_PROFILES.join(", ")}`);
  }
  if (profile !== profileForSeed(seed)) {
    env.err(
      `sim replay: note: seed ${seed} runs under ${profileForSeed(seed)} in sim run, replaying it under ${profile}`,
    );
  }
  const maxActions = count(values["max-actions"], "--max-actions");
  const options: RandomRunOptions = {
    ...(maxActions === undefined ? {} : { maxActions }),
    ...env.runOptions,
  };
  const config = { seed, profile: profile as ProfileId };
  if (env.unavailableProfiles?.includes(profile) === true) {
    env.err(`sim replay: ${new ProfileNotImplementedError(profile).message}`);
    return EXIT_USAGE;
  }
  let report: ReturnType<typeof runSeedReport>;
  try {
    report = runSeedReport(config, options);
  } catch (error) {
    if ((error as Error).name === "ProfileNotImplementedError") {
      env.err(`sim replay: ${(error as Error).message}`);
      return EXIT_USAGE;
    }
    throw error;
  }
  const { result } = report;
  const tracePath = text(values.trace);
  if (tracePath !== undefined) {
    // The primary run again, capturing its events. Its digest equals the replayed one (K1).
    const { run } = runSeedOnce(config, options, false, true);
    const events = run.driver.trace.events.map((event) => ({
      index: event.index,
      time: event.time,
      kind: event.kind,
      fields: event.fields.map(([key, value]) => [key, traceJson(value)]),
    }));
    const path = resolve(env.cwd, tracePath);
    writeJson(path, { seed, profile, traceDigest: result.traceDigest, events });
    env.out(`sim replay: ${events.length} trace events written to ${path}`);
  }
  env.out(
    `sim replay: seed ${seed} (${profile}) ${result.status} after ${result.steps} steps, trace ${result.traceDigest}`,
  );
  for (const violation of result.violations) {
    env.out(`  ${violation.invariant} at step ${violation.step}: ${violation.message}`);
  }
  const fingerprint = fingerprintOf(result);
  if (fingerprint !== null) env.out(`  fingerprint ${toJson(fingerprint).replace(/\s+/g, " ")}`);
  if (result.decisionLog !== undefined) {
    env.out(`  decision log: ${result.decisionLog.steps.length} steps`);
  }
  return result.status === "passed" ? EXIT_PASSED : EXIT_FAILED;
}

// sim matrix.

/** What `sim matrix` needs from `runCrashMatrix` (T188, T189), which another task builds. */
export type CrashMatrixRunner = (options?: {
  readonly groups?: readonly CrashPointGroup[];
}) => unknown;

/**
 * Loads `runCrashMatrix` from `crash-matrix.js` beside this file, or returns null when that module
 * or that export does not exist yet.
 */
async function loadCrashMatrix(): Promise<CrashMatrixRunner | null> {
  const url = new URL("./crash-matrix.js", import.meta.url);
  if (!existsSync(fileURLToPath(url))) return null;
  const module = (await import(url.href)) as { runCrashMatrix?: unknown };
  return typeof module.runCrashMatrix === "function"
    ? (module.runCrashMatrix as CrashMatrixRunner)
    : null;
}

/** Whether a matrix result passed, read from its `passed` flag or its `status`. */
function matrixPassed(result: unknown): boolean | null {
  const value = result as { passed?: unknown; status?: unknown } | null;
  if (typeof value?.passed === "boolean") return value.passed;
  if (value?.status === "passed" || value?.status === "failed") return value.status === "passed";
  return null;
}

async function matrixCommand(args: readonly string[], env: CliEnvironment): Promise<number> {
  const values = parse(args, { groups: { type: "string" } });
  let groups: CrashPointGroup[] | undefined;
  const raw = text(values.groups);
  if (values.groups !== undefined) {
    const names = (raw ?? "").split(",").map((g) => g.trim());
    if (names.length === 0 || names.some((g) => g === "")) {
      throw new UsageError(`--groups needs a list such as ${CRASH_POINT_GROUPS.join(",")}`);
    }
    for (const g of names) {
      if (!(CRASH_POINT_GROUPS as readonly string[]).includes(g)) {
        throw new UsageError(
          `unknown crash point group "${g}"; the groups are ${CRASH_POINT_GROUPS.join(", ")}`,
        );
      }
    }
    groups = [...new Set(names)] as CrashPointGroup[];
  }
  const runner = await (env.loadMatrix ?? loadCrashMatrix)();
  if (runner === null) {
    env.err(
      "sim matrix: the crash-point matrix is not built yet (runCrashMatrix in src/crash-matrix.ts, T188 and T189)",
    );
    return EXIT_NOT_BUILT;
  }
  env.out(`sim matrix: ${groups === undefined ? "every group" : `groups ${groups.join(",")}`}`);
  const result = runner(groups === undefined ? undefined : { groups });
  const passed = matrixPassed(result);
  env.out(toJson(result));
  if (passed === null) {
    env.err("sim matrix: the matrix result states neither passed nor status");
    return EXIT_FAILED;
  }
  env.out(`sim matrix: ${passed ? "passed" : "failed"}`);
  return passed ? EXIT_PASSED : EXIT_FAILED;
}

// sim golden.

/** `golden/trace-digests.json`: the trace digest of each golden seed, as recorded. */
interface GoldenFile {
  readonly kernelVersion: number;
  /** The chaos-phase action limit the digests were recorded with, or null for full runs. */
  readonly maxActions: number | null;
  readonly digests: Readonly<Record<string, string>>;
  /** Seeds whose profile did not exist when the digests were recorded. */
  readonly skipped?: readonly number[];
}

function readGolden(path: string): GoldenFile | null {
  const data = JSON.parse(readFileSync(path, "utf8")) as Partial<GoldenFile> | null;
  if (data === null || typeof data !== "object" || data.digests === undefined) return null;
  if (!Number.isInteger(data.kernelVersion)) throw new UsageError(`${path} needs a kernel version`);
  return {
    kernelVersion: data.kernelVersion as number,
    maxActions: typeof data.maxActions === "number" ? data.maxActions : null,
    digests: data.digests,
    ...(Array.isArray(data.skipped) ? { skipped: data.skipped } : {}),
  };
}

async function goldenCommand(args: readonly string[], env: CliEnvironment): Promise<number> {
  const values = parse(args, {
    check: { type: "boolean" },
    write: { type: "boolean" },
    "max-actions": { type: "string" },
    workers: { type: "string" },
    "seed-timeout": { type: "string" },
  });
  const check = values.check === true;
  const write = values.write === true;
  if (check === write) throw new UsageError("give exactly one of --check and --write");
  const workers = count(values.workers, "--workers", 1) ?? DEFAULT_WORKERS;
  const path = join(env.packageDir, "golden", "trace-digests.json");
  const seeds = env.goldenSeeds ?? GOLDEN_SEEDS;

  let recorded: GoldenFile | null = null;
  let maxActions = count(values["max-actions"], "--max-actions") ?? null;
  if (check) {
    if (values["max-actions"] !== undefined) {
      throw new UsageError("--check uses the action limit recorded in the golden file");
    }
    recorded = existsSync(path) ? readGolden(path) : null;
    if (recorded === null) {
      env.err(`sim golden: ${path} records no digests yet; record them with sim golden --write`);
      return EXIT_FAILED;
    }
    if (recorded.kernelVersion !== KERNEL_VERSION) {
      env.err(
        `sim golden: the digests were recorded by kernel version ${recorded.kernelVersion}, and this kernel is version ${KERNEL_VERSION}; record them again`,
      );
      return EXIT_FAILED;
    }
    maxActions = recorded.maxActions;
  }

  const options: RandomRunOptions = {
    ...(maxActions === null ? {} : { maxActions }),
    ...env.runOptions,
  };
  const tasks: WorkerTask[] = [];
  for (let seed = 0; seed < seeds; seed++) {
    tasks.push({
      kind: "golden",
      seed,
      profile: profileForSeed(seed),
      options,
      ...unavailableProfiles(env),
    });
  }
  const outcomes = await runPool(tasks, { workers, ...seedTimeout(values["seed-timeout"]) });
  const digests: Record<string, string> = {};
  const skipped: number[] = [];
  for (const outcome of outcomes) {
    if (outcome.kind === "ran") digests[String(outcome.seed)] = outcome.traceDigest;
    else if (outcome.kind === "skipped") skipped.push(outcome.seed);
    else if (outcome.kind === "timeout") {
      env.err(`sim golden: seed ${outcome.seed} timed out after ${outcome.limitMs / 1000} s`);
      return EXIT_FAILED;
    } else {
      env.err(`sim golden: seed ${outcome.seed} threw: ${outcome.message}`);
      return EXIT_FAILED;
    }
  }

  if (write) {
    const file: GoldenFile = { kernelVersion: KERNEL_VERSION, maxActions, digests, skipped };
    writeJson(path, file);
    env.out(
      `sim golden: ${Object.keys(digests).length} digests written to ${path}, ${skipped.length} seeds skipped`,
    );
    return EXIT_PASSED;
  }

  const golden = recorded as GoldenFile;
  const mismatches: string[] = [];
  for (const [seed, digest] of Object.entries(digests)) {
    const expected = golden.digests[seed];
    if (expected === undefined) mismatches.push(`seed ${seed} has no recorded digest`);
    else if (expected !== digest)
      mismatches.push(`seed ${seed}: recorded ${expected}, now ${digest}`);
  }
  for (const seed of Object.keys(golden.digests)) {
    if (digests[seed] === undefined) mismatches.push(`seed ${seed} was recorded and did not run`);
  }
  for (const line of mismatches) env.err(`sim golden: ${line}`);
  env.out(
    `sim golden: ${Object.keys(digests).length - mismatches.length} of ${Object.keys(digests).length} digests match${skipped.length > 0 ? `, ${skipped.length} seeds skipped` : ""}`,
  );
  return mismatches.length === 0 ? EXIT_PASSED : EXIT_FAILED;
}

// sim planted.

/**
 * Proves each planted fault is detected, by script and under the random workload (section 6).
 * Exit 0 only when every fault is detected and every invariant covered. `--seeds` and
 * `--max-actions` shorten the search for development; `--fault` (repeatable) proves only the
 * named faults.
 */
async function plantedCommand(args: readonly string[], env: CliEnvironment): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    options: {
      seeds: { type: "string" },
      "max-actions": { type: "string" },
      workers: { type: "string" },
      "seed-timeout": { type: "string" },
      fault: { type: "string", multiple: true },
    },
    strict: true,
    allowPositionals: false,
  });
  const faults = values.fault ?? [];
  for (const id of faults) {
    if (!(PLANTED_FAULT_IDS as readonly string[]).includes(id)) {
      throw new UsageError(`no planted fault "${id}"`);
    }
  }
  const seeds = count(values.seeds, "--seeds", 1);
  const maxActions = count(values["max-actions"], "--max-actions");
  const summary = await runPlantedCommand(
    {
      workers: count(values.workers, "--workers", 1) ?? DEFAULT_WORKERS,
      ...seedTimeout(values["seed-timeout"]),
      ...(seeds === undefined ? {} : { seeds }),
      ...(maxActions === undefined ? {} : { maxActions }),
      ...(faults.length === 0 ? {} : { faults: faults as PlantedFaultId[] }),
      ...(env.runOptions === undefined ? {} : { runOptions: env.runOptions }),
    },
    { out: env.out, err: env.err, runPool },
  );
  const complete =
    faults.length === 0
      ? summary.detected === summary.total && summary.covered === summary.invariants
      : summary.faults.every((report) => report.detected);
  return complete ? EXIT_PASSED : EXIT_FAILED;
}

// Entry point, when run as `node dist/src/cli.js`.

const invoked = process.argv[1];
if (invoked !== undefined && import.meta.url === pathToFileURL(resolve(invoked)).href) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(
        `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
      );
      process.exitCode = EXIT_FAILED;
    },
  );
}
