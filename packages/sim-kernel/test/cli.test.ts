import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  type CliEnvironment,
  EXIT_FAILED,
  EXIT_NOT_BUILT,
  EXIT_PASSED,
  EXIT_USAGE,
  main,
  readSeedBudget,
  sourceDigest,
} from "#src/cli.js";
import { KERNEL_VERSION } from "#src/replay.js";

const here = dirname(fileURLToPath(import.meta.url));
const kernelDir = resolve(here, "..", "..");
const cliPath = join(kernelDir, "dist", "src", "cli.js");
const sourceRoot = resolve(kernelDir, "..");

const scratch = mkdtempSync(join(tmpdir(), "sim-cli-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

let folders = 0;

/** A package folder with its own seed budget and regressions, and a folder to run in. */
function workspace(budget: number, regressionSeeds: unknown[] = []) {
  const root = join(scratch, `w${++folders}`);
  const packageDir = join(root, "pkg");
  const cwd = join(root, "cwd");
  mkdirSync(join(packageDir, "regressions", "schedules"), { recursive: true });
  mkdirSync(join(packageDir, "golden"), { recursive: true });
  mkdirSync(cwd, { recursive: true });
  writeFileSync(
    join(packageDir, "seed-budget.json"),
    JSON.stringify({ seeds: budget, lastChangedBy: "test" }),
  );
  writeFileSync(join(packageDir, "regressions", "seeds.json"), JSON.stringify(regressionSeeds));
  writeFileSync(join(packageDir, "golden", "trace-digests.json"), "{}\n");
  return { packageDir, cwd };
}

function environment(
  dirs: { packageDir: string; cwd: string },
  extra: Partial<CliEnvironment> = {},
) {
  const out: string[] = [];
  const err: string[] = [];
  const env: Partial<CliEnvironment> = {
    ...dirs,
    sourceRoot,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    ...extra,
  };
  return { env, out, err };
}

function report(cwd: string): Record<string, unknown> & {
  seeds: { seed: number; status: string; ms: number; source: string; profile: string }[];
  skipped: { seed: number; profile: string }[];
  totals: Record<string, number>;
  coverage: { enforced: boolean; met: boolean; counts: Record<string, number> };
} {
  return JSON.parse(readFileSync(join(cwd, "sim-report.json"), "utf8"));
}

describe("sim run arguments", () => {
  test("fails with exit 2 when --seeds is below the recorded budget, and runs nothing", async () => {
    const dirs = workspace(5);
    const { env, err } = environment(dirs);
    assert.equal(await main(["run", "--seeds", "4"], env), EXIT_USAGE);
    assert.match(err.join("\n"), /below the recorded budget of 5/);
    assert.equal(existsSync(join(dirs.cwd, "sim-report.json")), false);
  });

  test("the recorded budget is read from seed-budget.json", () => {
    assert.equal(readSeedBudget(kernelDir), 1000);
    const dirs = workspace(7);
    assert.equal(readSeedBudget(dirs.packageDir), 7);
  });

  test("a budget that is not a positive whole number cannot run", async () => {
    const dirs = workspace(1);
    writeFileSync(join(dirs.packageDir, "seed-budget.json"), JSON.stringify({ seeds: 0 }));
    const { env } = environment(dirs);
    assert.equal(await main(["run", "--partial"], env), EXIT_USAGE);
  });

  test("--max-actions is accepted only with --partial", async () => {
    const dirs = workspace(1);
    const { env, err } = environment(dirs);
    assert.equal(await main(["run", "--max-actions", "2"], env), EXIT_USAGE);
    assert.match(err.join("\n"), /only with --partial/);
  });

  test("an unknown option, a bad number and an unknown command exit 2", async () => {
    const dirs = workspace(1);
    const { env } = environment(dirs);
    assert.equal(await main(["run", "--bogus"], env), EXIT_USAGE);
    assert.equal(await main(["run", "--seeds", "ten"], env), EXIT_USAGE);
    assert.equal(await main(["run", "--partial", "--workers", "0"], env), EXIT_USAGE);
    assert.equal(await main(["nonsense"], env), EXIT_USAGE);
    assert.equal(await main([], env), EXIT_USAGE);
  });

  test("the built command line refuses fewer seeds than the repository's budget", () => {
    const run = spawnSync(process.execPath, [cliPath, "run", "--seeds", "999"], {
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.equal(run.status, EXIT_USAGE);
    assert.match(run.stderr, /below the recorded budget of 1000/);
  });
});

describe("sim run --partial", () => {
  test("runs every seed of the budget, seed 9 as mixed-version, and skips nothing", async () => {
    const dirs = workspace(10);
    const { env } = environment(dirs);
    const code = await main(["run", "--partial", "--max-actions", "2", "--workers", "2"], env);
    const r = report(dirs.cwd);
    assert.deepEqual(r.skipped, []);
    assert.deepEqual(
      r.seeds.map((s) => s.seed),
      [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
    );
    const nine = r.seeds.find((s) => s.seed === 9);
    assert.equal(nine?.profile, "mixed-version");
    assert.equal(nine?.status, "passed");
    const failed = r.seeds.filter((s) => s.status === "failed").length;
    assert.equal(code, failed === 0 ? EXIT_PASSED : EXIT_FAILED);
  });

  test("runs the budget on workers, skips and lists seeds with no profile yet, and reports times", async () => {
    // Every profile exists now, so the test marks mixed-version (seeds ending in 9) as not built.
    const dirs = workspace(10, [
      { seed: 3, profile: "mixed", invariant: "INV-1", kernelVersion: KERNEL_VERSION },
    ]);
    const { env, out } = environment(dirs, { unavailableProfiles: ["mixed-version"] });
    const code = await main(["run", "--partial", "--max-actions", "2", "--workers", "2"], env);
    const r = report(dirs.cwd);
    assert.equal(r.kind, "sim-run");
    assert.equal(r.partial, true);
    assert.equal(r.final, false);
    assert.equal(r.maxActions, 2);
    assert.deepEqual(r.budget, { recorded: 10, seeds: 10 });
    assert.match(String(r.sourceDigest), /^[0-9a-f]{64}$/);
    assert.equal(r.sourceDigest, sourceDigest(sourceRoot));
    assert.deepEqual(
      r.skipped.map((s) => [s.seed, s.profile]),
      [[9, "mixed-version"]],
    );
    // Nine budget seeds and the regression seed ran, in plan order, each with its time.
    assert.deepEqual(
      r.seeds.map((s) => [s.seed, s.source]),
      [
        [0, "budget"],
        [1, "budget"],
        [2, "budget"],
        [3, "budget"],
        [4, "budget"],
        [5, "budget"],
        [6, "budget"],
        [7, "budget"],
        [8, "budget"],
        [3, "regression"],
      ],
    );
    for (const seed of r.seeds) assert.ok(seed.ms > 0, `seed ${seed.seed} has a time`);
    assert.equal(r.totals.ran, 10);
    assert.equal(r.totals.skipped, 1);
    // The floor is reported and not enforced, so only failed seeds fail a partial run.
    assert.equal(r.coverage.enforced, false);
    assert.equal(r.coverage.met, false);
    assert.ok((r.coverage.counts["outcome:committed"] ?? 0) > 0);
    const failed = r.seeds.filter((s) => s.status === "failed").length;
    assert.equal(code, failed === 0 ? EXIT_PASSED : EXIT_FAILED);
    assert.equal(r.passed, failed === 0);
    assert.match(out.join("\n"), /skipped seed 9 \(mixed-version\)/);
  });
});

describe("sim run", () => {
  test("a full run fails on a skipped profile and enforces the coverage floor", async () => {
    const dirs = workspace(10);
    const { env, err } = environment(dirs, {
      runOptions: { maxActions: 1 },
      unavailableProfiles: ["mixed-version"],
    });
    assert.equal(await main(["run", "--workers", "2"], env), EXIT_FAILED);
    const r = report(dirs.cwd);
    assert.equal(r.final, true);
    assert.equal(r.coverage.enforced, true);
    assert.equal(r.coverage.met, false);
    assert.equal(r.passed, false);
    assert.match(err.join("\n"), /profile does not exist yet fails a full run/);
    assert.deepEqual(
      r.skipped.map((s) => s.seed),
      [9],
    );
  });

  test("a failed seed prints its fingerprint and replay command and writes sim-failures", async () => {
    const dirs = workspace(1);
    // A step cap far too small for heal and settle makes seed 0 fail with no-quiescence.
    const { env, err } = environment(dirs, { runOptions: { maxActions: 1, stepCap: 5 } });
    assert.equal(await main(["run", "--partial", "--workers", "1"], env), EXIT_FAILED);
    const text = err.join("\n");
    assert.match(text, /seed 0 \(mixed\) failed/);
    assert.match(text, /"invariant": "no-quiescence"|"invariant":"no-quiescence"/);
    assert.match(text, /npm run sim:replay -- --seed 0 --profile mixed/);
    const failure = JSON.parse(readFileSync(join(dirs.cwd, "sim-failures", "0.json"), "utf8"));
    assert.equal(failure.fingerprint.seed, 0);
    assert.equal(failure.fingerprint.invariant, "no-quiescence");
    assert.equal(failure.fingerprint.kernelVersion, KERNEL_VERSION);
    const schedule = JSON.parse(
      readFileSync(join(dirs.cwd, "sim-failures", "0.schedule.json"), "utf8"),
    );
    assert.equal(schedule.invariant, "no-quiescence");
    assert.ok(schedule.labels.length > 0);
    assert.equal(report(dirs.cwd).totals.failed, 1);
  });
});

describe("sim replay", () => {
  test("replays one seed and writes its full trace", async () => {
    const dirs = workspace(1);
    const { env, out } = environment(dirs);
    const code = await main(
      ["replay", "--seed", "0", "--profile", "mixed", "--max-actions", "1", "--trace", "t.json"],
      env,
    );
    assert.equal(code, EXIT_PASSED);
    const trace = JSON.parse(readFileSync(join(dirs.cwd, "t.json"), "utf8"));
    assert.equal(trace.seed, 0);
    assert.ok(trace.events.length > 0);
    assert.match(out.join("\n"), new RegExp(`trace ${trace.traceDigest}`));
  });

  test("needs a seed and a known profile, and refuses a profile that does not exist yet", async () => {
    const dirs = workspace(1);
    const { env } = environment(dirs);
    assert.equal(await main(["replay", "--profile", "mixed"], env), EXIT_USAGE);
    assert.equal(await main(["replay", "--seed", "0"], env), EXIT_USAGE);
    assert.equal(await main(["replay", "--seed", "0", "--profile", "nope"], env), EXIT_USAGE);
    const unbuilt = environment(dirs, { unavailableProfiles: ["mixed-version"] });
    assert.equal(
      await main(["replay", "--seed", "9", "--profile", "mixed-version"], unbuilt.env),
      EXIT_USAGE,
    );
    assert.match(unbuilt.err.join("\n"), /profile mixed-version does not exist yet/);
  });

  test("replays seed 9 under mixed-version", async () => {
    const dirs = workspace(1);
    const { env, out } = environment(dirs);
    assert.equal(
      await main(
        ["replay", "--seed", "9", "--profile", "mixed-version", "--max-actions", "2"],
        env,
      ),
      EXIT_PASSED,
    );
    assert.match(out.join("\n"), /seed 9 \(mixed-version\) passed/);
  });
});

describe("sim matrix", () => {
  test("fails with exit 3 when runCrashMatrix is not built", async () => {
    const dirs = workspace(1);
    const { env, err } = environment(dirs, { loadMatrix: async () => null });
    assert.equal(await main(["matrix"], env), EXIT_NOT_BUILT);
    assert.equal(await main(["matrix", "--groups", "S,B"], env), EXIT_NOT_BUILT);
    assert.match(err.join("\n"), /matrix is not built yet/);
  });

  test("checks --groups before anything runs", async () => {
    const dirs = workspace(1);
    let called = false;
    const { env } = environment(dirs, {
      loadMatrix: async () => () => {
        called = true;
        return { passed: true };
      },
    });
    assert.equal(await main(["matrix", "--groups", "S,Q"], env), EXIT_USAGE);
    assert.equal(await main(["matrix", "--groups", ""], env), EXIT_USAGE);
    assert.equal(await main(["matrix", "--groups", "S,,B"], env), EXIT_USAGE);
    assert.equal(called, false);
    const run = spawnSync(process.execPath, [cliPath, "matrix", "--groups", "X"], {
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.equal(run.status, EXIT_USAGE);
  });

  test("passes the named groups to runCrashMatrix, or none for the unfiltered run", async () => {
    const dirs = workspace(1);
    const seen: unknown[] = [];
    const results = [{ passed: true }, { status: "failed" }];
    const { env } = environment(dirs, {
      loadMatrix: async () => (options) => {
        seen.push(options);
        return results.shift();
      },
    });
    assert.equal(await main(["matrix", "--groups", "S,B,D,P,C"], env), EXIT_PASSED);
    assert.equal(await main(["matrix"], env), EXIT_FAILED);
    assert.deepEqual(seen, [{ groups: ["S", "B", "D", "P", "C"] }, undefined]);
  });
});

describe("sim golden", () => {
  test("--check fails while no digests are recorded", async () => {
    const dirs = workspace(1);
    const { env, err } = environment(dirs);
    assert.equal(await main(["golden", "--check"], env), EXIT_FAILED);
    assert.match(err.join("\n"), /records no digests yet/);
  });

  test("--check matches what --write recorded, and names a seed whose digest changed", async () => {
    const dirs = workspace(1);
    const { env, err } = environment(dirs, { goldenSeeds: 10 });
    assert.equal(
      await main(["golden", "--write", "--max-actions", "1", "--workers", "2"], env),
      EXIT_PASSED,
    );
    const path = join(dirs.packageDir, "golden", "trace-digests.json");
    const file = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(file.kernelVersion, KERNEL_VERSION);
    assert.equal(file.maxActions, 1);
    assert.deepEqual(file.skipped, []);
    assert.equal(Object.keys(file.digests).length, 10);
    assert.match(file.digests["9"], /^[0-9a-f]{64}$/);
    assert.equal(await main(["golden", "--check", "--workers", "2"], env), EXIT_PASSED);

    file.digests["4"] = "0".repeat(64);
    writeFileSync(path, JSON.stringify(file));
    assert.equal(await main(["golden", "--check", "--workers", "2"], env), EXIT_FAILED);
    assert.match(err.join("\n"), /seed 4: recorded 0{64}/);
  });

  test("--write lists seeds whose profile does not exist yet and records no digest for them", async () => {
    const dirs = workspace(1);
    const { env } = environment(dirs, {
      goldenSeeds: 10,
      unavailableProfiles: ["mixed-version"],
    });
    assert.equal(
      await main(["golden", "--write", "--max-actions", "1", "--workers", "2"], env),
      EXIT_PASSED,
    );
    const file = JSON.parse(
      readFileSync(join(dirs.packageDir, "golden", "trace-digests.json"), "utf8"),
    );
    assert.deepEqual(file.skipped, [9]);
    assert.equal(Object.keys(file.digests).length, 9);
    assert.equal(file.digests["9"], undefined);
  });

  test("needs exactly one of --check and --write", async () => {
    const dirs = workspace(1);
    const { env } = environment(dirs);
    assert.equal(await main(["golden"], env), EXIT_USAGE);
    assert.equal(await main(["golden", "--check", "--write"], env), EXIT_USAGE);
    assert.equal(await main(["golden", "--check", "--max-actions", "1"], env), EXIT_USAGE);
  });
});

test("sim planted refuses a fault the contract does not name (T253)", async () => {
  const dirs = workspace(1);
  const { env, err } = environment(dirs);
  assert.equal(await main(["planted", "--fault", "no-such-fault"], env), EXIT_USAGE);
  assert.match(err.join("\n"), /no planted fault/);
});

test("--seed-timeout ends a seed that runs too long, fails the run and keeps going", async () => {
  // Seed 0 with its whole workload takes minutes, far past the limit.
  const dirs = workspace(2);
  const { env, err } = environment(dirs);
  const code = await main(["run", "--partial", "--seed-timeout", "1", "--workers", "1"], env);
  assert.equal(code, EXIT_FAILED);
  const r = report(dirs.cwd) as ReturnType<typeof report> & {
    timedOut: { seed: number; limitMs: number }[];
  };
  const zero = r.timedOut.find((t) => t.seed === 0);
  assert.equal(zero?.limitMs, 1000);
  assert.equal(r.seeds.length + r.timedOut.length, 2);
  assert.equal(r.passed, false);
  assert.match(err.join("\n"), /seed 0 \(mixed\) timed out after 1 s/);
});
