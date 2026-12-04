import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { toSeq, utf8Encode, type VaultPath } from "@obsidockd/protocol";
import {
  enabledFaultPlan,
  faultPlanOf,
  faultSetupFromPlan,
  replayFaultCatalogue,
} from "#src/faults/catalogue.js";
import { messageDelayFault } from "#src/faults/network-faults.js";
import { FaultRegistryError } from "#src/faults/registry.js";
import { SERVER_NODE } from "#src/network.js";
import { kernelFaultCatalogue, planProfile, profileFaultSetup } from "#src/profiles.js";
import {
  decodeSchedule,
  encodeSchedule,
  type FailureFingerprint,
  fingerprintOf,
  KERNEL_VERSION,
  labelDecision,
  labelDecisions,
  parseRegressionSchedule,
  parseRegressionSeeds,
  parseRegressions,
  plannedSeeds,
  REGRESSIONS_FOLDER,
  ReplayError,
  regressionScheduleText,
  regressionSeedOf,
  replay,
  runRegressions,
} from "#src/replay.js";
import {
  type RunConfig,
  type RunResult,
  runScripted,
  ScriptedRun,
  type ScriptedRunOptions,
  type ScriptedSchedule,
  type ScriptedStep,
} from "#src/run.js";

/** The sim-kernel package, from `dist/test`. */
const PACKAGE_DIR = fileURLToPath(new URL("../../", import.meta.url));

/** Reads a regression folder as the command line does. */
function loadRegressions(dir: string) {
  const scheduleDir = join(dir, "schedules");
  return parseRegressions({
    seeds: readFileSync(join(dir, "seeds.json"), "utf8"),
    schedules: readdirSync(scheduleDir).map((file) => ({
      file,
      text: readFileSync(join(scheduleDir, file), "utf8"),
    })),
  });
}

const PATH = "notes/a.md" as VaultPath;
const OTHER = "notes/b.md" as VaultPath;

const save = (path: VaultPath, text: string, device = "A"): ScriptedStep => ({
  kind: "save",
  device,
  path,
  content: utf8Encode(text),
  derived: "local",
});
const SETTLE: ScriptedStep = { kind: "settle" };

/** A synced file, then a second save lost from the vault before it is sent: INV-7. */
const LOSING_STEPS: readonly ScriptedStep[] = [
  save(PATH, "first"),
  SETTLE,
  save(OTHER, "second"),
  { kind: "evict", device: "A", path: OTHER },
];

/** Every message is delayed by 5 to 40 ms while the run is in chaos. */
const DELAY_PLAN = enabledFaultPlan([
  {
    id: "message-delay",
    options: { odds: { numerator: 1, denominator: 1 }, minMs: 5, maxMs: 40 },
  },
]);

function runSteps(steps: readonly ScriptedStep[], options: ScriptedRunOptions = {}) {
  const run = new ScriptedRun(options);
  for (const step of steps) run.apply(step);
  return { run, result: run.finish() };
}

function failingRun(options: ScriptedRunOptions = {}) {
  const { run, result } = runSteps(LOSING_STEPS, options);
  assert.equal(result.status, "failed");
  assert.ok(result.decisionLog);
  return { run, result, log: result.decisionLog };
}

describe("FailureFingerprint", () => {
  test("names the first violation, the seed, the profile and the trace digest", () => {
    const { result } = failingRun({ seed: 7 });
    const fingerprint = fingerprintOf(result);
    assert.ok(fingerprint);
    const first = result.violations[0];
    assert.ok(first);
    assert.deepEqual(fingerprint, {
      seed: 7,
      profile: "scripted",
      invariant: "INV-7",
      step: first.step,
      traceDigest: result.traceDigest,
      kernelVersion: KERNEL_VERSION,
    });
    assert.deepEqual(fingerprintOf(result, { planted: "skip-journal-entry" }), {
      ...fingerprint,
      planted: "skip-journal-entry",
    });
  });

  test("a run that violated nothing has none", () => {
    assert.equal(fingerprintOf(runScripted({ steps: [save(PATH, "x"), SETTLE] })), null);
    const unfired = runScripted({
      steps: [{ kind: "arm-crash", node: SERVER_NODE, point: "S2-content-stored" }, SETTLE],
    });
    assert.equal(unfired.status, "failed");
    assert.equal(fingerprintOf(unfired), null);
  });

  test("picks the violation with the lowest step", () => {
    const { result } = failingRun();
    const late = { invariant: "INV-1" as const, step: 1_000_000, message: "late" };
    const early = result.violations[0];
    assert.ok(early);
    const fingerprint = fingerprintOf({ ...result, violations: [late, early] });
    assert.equal(fingerprint?.invariant, early.invariant);
    assert.equal(fingerprint?.step, early.step);
  });
});

describe("replay (SP-210)", () => {
  test("a scripted failure replays from its decision log to the same invariant, step and trace", () => {
    const { result, log } = failingRun();
    const fingerprint = fingerprintOf(result);
    assert.ok(fingerprint);
    const replayed = replay(fingerprint, { decisionLog: log });
    assert.deepEqual(replayed.mismatches, []);
    assert.equal(replayed.reproduced, true);
    assert.deepEqual(replayed.observed, fingerprint);
    assert.equal(replayed.result.finalStateDigest, result.finalStateDigest);
  });

  test("a replay that differs says how", () => {
    const { result, log } = failingRun();
    const fingerprint = fingerprintOf(result);
    assert.ok(fingerprint);
    const wrong: FailureFingerprint = {
      ...fingerprint,
      invariant: "INV-3",
      step: fingerprint.step + 1,
      traceDigest: "0".repeat(64),
    };
    const replayed = replay(wrong, { decisionLog: log });
    assert.equal(replayed.reproduced, false);
    assert.deepEqual(replayed.mismatches, [
      "first violated INV-7, not INV-3",
      `first violation at step ${fingerprint.step}, not step ${fingerprint.step + 1}`,
      `trace digest ${result.traceDigest}, not ${"0".repeat(64)}`,
    ]);
    const fixed = replay(fingerprint, {
      decisionLog: { ...log, steps: log.steps.slice(0, -1) },
    });
    assert.equal(fixed.reproduced, false);
    assert.equal(fixed.observed, null);
    assert.equal(fixed.mismatches[0], "violated nothing, where INV-7 was expected");
  });

  test("a scripted fingerprint needs its decision log, and another kernel version is refused", () => {
    const { result } = failingRun();
    const fingerprint = fingerprintOf(result);
    assert.ok(fingerprint);
    assert.throws(() => replay(fingerprint), ReplayError);
    assert.throws(
      () => replay({ ...fingerprint, kernelVersion: KERNEL_VERSION + 1 }),
      /kernel version 2/,
    );
  });

  test("a seed's fingerprint reruns its seed and profile through the seed runner", () => {
    const { result } = failingRun();
    const seedResult: RunResult = { ...result, seed: 41, profile: "mixed" };
    const fingerprint = fingerprintOf(seedResult, { planted: "skip-journal-entry" });
    assert.ok(fingerprint);
    const configs: RunConfig[] = [];
    const replayed = replay(fingerprint, {
      runSeed: (config) => {
        configs.push(config);
        return seedResult;
      },
    });
    assert.deepEqual(configs, [{ seed: 41, profile: "mixed", planted: "skip-journal-entry" }]);
    assert.equal(replayed.reproduced, true);
    assert.throws(() => replay(fingerprint), /seed 41 needs a seed runner or its decision log/);
  });
});

describe("a run with faults replays (FR-112)", () => {
  test("the decision log carries the fault plan, and the replay rebuilds it", () => {
    const { run, result, log } = failingRun({ faults: faultSetupFromPlan(DELAY_PLAN) });
    assert.ok(run.driver.streams.stream("fault:message-delay").draws > 0, "the fault acted");
    assert.deepEqual(log.faults, DELAY_PLAN);
    const replayed = runScripted(log);
    assert.equal(replayed.traceDigest, result.traceDigest);
    assert.equal(replayed.finalStateDigest, result.finalStateDigest);
    assert.deepEqual(replayed.violations, result.violations);
    // Without its faults the same steps make another run, so the plan is what made it replay.
    const { faults: _dropped, ...withoutFaults } = log;
    assert.notEqual(runScripted(withoutFaults).traceDigest, result.traceDigest);
  });

  test("a fingerprint of a run with faults replays, also through a written schedule", () => {
    const { result, log } = failingRun({ faults: faultSetupFromPlan(DELAY_PLAN), seed: 9 });
    const fingerprint = fingerprintOf(result);
    assert.ok(fingerprint);
    const written = decodeSchedule(JSON.parse(JSON.stringify(encodeSchedule(log))));
    const replayed = replay(fingerprint, { decisionLog: written });
    assert.deepEqual(replayed.mismatches, []);
  });

  test("a passing run's schedule with faults replays too", () => {
    const { run, result } = runSteps([save(PATH, "only"), SETTLE], {
      faults: faultSetupFromPlan(DELAY_PLAN),
    });
    assert.equal(result.status, "passed");
    const replayed = runScripted(run.schedule());
    assert.equal(replayed.traceDigest, result.traceDigest);
  });

  test("enabled faults built without a plan are recorded as unrecorded, and their replay refused", () => {
    const { log } = failingRun({
      faults: { registrations: [messageDelayFault()], enabled: ["message-delay"] },
    });
    assert.deepEqual(log.faults, {
      types: [{ id: "message-delay" }],
      enabled: ["message-delay"],
      unrecorded: true,
    });
    assert.throws(() => runScripted(log), FaultRegistryError);
    // Registered but disabled types change nothing (SP-221), so the log records nothing.
    const quiet = failingRun({ faults: { registrations: [messageDelayFault()] } });
    assert.equal(quiet.log.faults, undefined);
    assert.equal(faultPlanOf(undefined), undefined);
  });

  test("a profile's fault setup carries its plan, which rebuilds the same registrations", () => {
    const plan = planProfile(70, "restore");
    const catalogue = replayFaultCatalogue();
    const { setup } = profileFaultSetup(plan, catalogue);
    assert.ok(setup.plan);
    const rebuilt = faultSetupFromPlan(setup.plan, catalogue);
    assert.deepEqual(
      rebuilt.registrations.map((registration) => registration.id),
      setup.registrations.map((registration) => registration.id),
    );
    assert.deepEqual(rebuilt.enabled, setup.enabled);
    assert.ok((setup.enabled ?? []).includes("restore-older-journal"));
    const kernelOnly = profileFaultSetup(plan, kernelFaultCatalogue());
    assert.deepEqual(
      kernelOnly.setup.plan?.types.map((type) => type.id),
      [...kernelFaultCatalogue().keys()],
    );
  });

  test("a plan naming a type no catalogue builds is refused", () => {
    assert.throws(
      () => faultSetupFromPlan(enabledFaultPlan([{ id: "no-such-fault" }])),
      /no catalogue factory builds fault no-such-fault/,
    );
    assert.throws(
      () =>
        faultSetupFromPlan(
          enabledFaultPlan([{ id: "message-loss" }]),
          new Map([["message-loss", () => messageDelayFault()]]),
        ),
      /builds fault message-delay/,
    );
  });

  test("the replay catalogue builds every fault type the kernel registers", () => {
    const catalogue = replayFaultCatalogue();
    for (const [id, factory] of catalogue) assert.equal(factory().id, id);
    assert.equal(catalogue.size, 16);
  });
});

describe("decisions labelled by protocol meaning", () => {
  test("each step says what it means, never which effect it was", () => {
    assert.equal(
      labelDecision({
        kind: "network-fault",
        selector: { kind: "push", from: "A", nth: 2 },
        fault: { kind: "drop" },
      }),
      "drop the 2nd push from A",
    );
    assert.equal(
      labelDecision({
        kind: "network-fault",
        selector: { kind: "push-result", to: "B", channel: "response" },
        fault: { kind: "delay", byMs: 30 },
      }),
      "delay the 1st push-result to B on the response channel by 30 ms",
    );
    assert.equal(
      labelDecision({ kind: "arm-crash", node: SERVER_NODE, point: "S4-committed" }),
      `crash ${SERVER_NODE} at S4-committed (Commit flushed, plain file not applied)`,
    );
    assert.equal(
      labelDecision({
        kind: "arm-crash",
        node: "A",
        point: "D2-recorded",
        at: { phase: "effect-performed", kind: "commit", occurrence: 3 },
        outbound: "drop",
      }),
      "crash A at D2-recorded (Operation recorded, counter not recorded) on effect-performed of commit (3rd), sent messages drop",
    );
    assert.equal(
      labelDecision(save(PATH, "hello")),
      "A saves notes/a.md (5 bytes, continuing its local content)",
    );
    assert.equal(
      labelDecision({
        kind: "settle-until",
        condition: { kind: "wire", event: "response-arrived", device: "B", message: "pull" },
      }),
      "run until the 1st pull has reached B",
    );
    assert.equal(
      labelDecision({ kind: "rollback-server", toSeq: toSeq(4n) }),
      "the server comes back from an older store at journal head 4",
    );
    assert.equal(labelDecision({ kind: "advance", ms: 11 }), "let 11 ms pass");
  });

  test("a decision log labels every step in order", () => {
    assert.deepEqual(labelDecisions({ steps: LOSING_STEPS }), [
      "A saves notes/a.md (5 bytes, continuing its local content)",
      "run until nothing more can happen",
      "A saves notes/b.md (6 bytes, continuing its local content)",
      "notes/b.md disappears from A with no vault event",
    ]);
  });
});

describe("writing schedules", () => {
  test("bytes, non-UTF-8 bytes and big integers survive JSON", () => {
    const schedule: ScriptedSchedule = {
      seed: 3,
      steps: [
        save(PATH, "text"),
        {
          kind: "save",
          device: "A",
          path: OTHER,
          content: new Uint8Array([0xff, 0, 7]),
          derived: "none",
        },
        { kind: "rollback-server", toSeq: toSeq(2n ** 62n) },
        { kind: "settle-until", condition: { kind: "journal-head", seq: 5n } },
      ],
    };
    const data = encodeSchedule(schedule);
    const text = JSON.stringify(data);
    assert.match(text, /"\$utf8":"text"/);
    assert.match(text, /"\$bytes":"ff0007"/);
    assert.match(text, /"\$bigint":"4611686018427387904"/);
    assert.deepEqual(decodeSchedule(JSON.parse(text)), schedule);
  });

  test("anything that is not plain data is refused", () => {
    const where = () => true;
    assert.throws(
      () =>
        encodeSchedule({
          steps: [],
          faults: { types: [{ id: "flush-delay", options: { where } }], enabled: [] },
        }),
      /not plain data/,
    );
    assert.throws(
      () =>
        encodeSchedule({
          steps: [
            { kind: "seed", target: { double: "auth" }, method: "m", args: [{ $bigint: "1" }] },
          ],
        }),
      /reserves/,
    );
    assert.throws(() => encodeSchedule({ steps: [{ kind: "advance", ms: Number.NaN }] }), /NaN/);
    assert.throws(() => decodeSchedule({ seed: 1 }), /list of steps/);
    assert.throws(() => decodeSchedule({ steps: [{ $bigint: "1.5" }] }), /no integer/);
  });
});

describe("the regression suite", () => {
  test("the repository's suite reads and passes", () => {
    const suite = loadRegressions(join(PACKAGE_DIR, REGRESSIONS_FOLDER));
    assert.ok(Array.isArray(suite.seeds));
    const report = runRegressions(suite, { runSeed: () => assert.fail("no seed runner yet") });
    assert.equal(report.passed, true);
    for (const outcome of report.outcomes) assert.deepEqual(outcome.reasons, [], outcome.name);
  });

  test("the runner reads and runs entries from seeds.json and schedules/", () => {
    const dir = mkdtempSync(join(tmpdir(), "sim-regressions-"));
    try {
      const { result, log } = failingRun({ faults: faultSetupFromPlan(DELAY_PLAN) });
      const fingerprint = fingerprintOf({ ...result, seed: 12, profile: "crash-heavy" });
      assert.ok(fingerprint);
      writeFileSync(
        join(dir, "seeds.json"),
        JSON.stringify([regressionSeedOf(fingerprint, "lost the second save")]),
      );
      mkdirSync(join(dir, "schedules"));
      const fixedSchedule: ScriptedSchedule = {
        ...log,
        declared: [],
        steps: log.steps.slice(0, 3),
      };
      writeFileSync(
        join(dir, "schedules", "b-fixed.json"),
        regressionScheduleText("INV-7", fixedSchedule),
      );
      writeFileSync(
        join(dir, "schedules", "a-still-broken.json"),
        regressionScheduleText("INV-7", log),
      );
      writeFileSync(join(dir, "schedules", "notes.txt"), "not a schedule");

      const suite = loadRegressions(dir);
      assert.deepEqual(suite.seeds, [
        {
          seed: 12,
          profile: "crash-heavy",
          invariant: "INV-7",
          kernelVersion: KERNEL_VERSION,
          note: "lost the second save",
        },
      ]);
      assert.deepEqual(
        suite.schedules.map((entry) => entry.name),
        ["a-still-broken", "b-fixed"],
      );
      assert.deepEqual(suite.schedules[1]?.schedule, fixedSchedule);

      const ran: RunConfig[] = [];
      const report = runRegressions(suite, {
        runSeed: (config) => {
          ran.push(config);
          return runScripted({ steps: [save(PATH, "x"), SETTLE] });
        },
      });
      assert.deepEqual(ran, [{ seed: 12, profile: "crash-heavy" }]);
      assert.deepEqual(
        report.outcomes.map((outcome) => [outcome.kind, outcome.name, outcome.status]),
        [
          ["seed", "seed 12 (crash-heavy)", "passed"],
          ["schedule", "a-still-broken", "failed"],
          ["schedule", "b-fixed", "passed"],
        ],
      );
      assert.match(
        report.outcomes[1]?.reasons[0] ?? "",
        /^violated its recorded invariant INV-7 at step/,
      );
      assert.equal(report.outcomes[2]?.result?.traceDigest !== undefined, true);
      assert.equal(report.passed, false);
      assert.throws(() => runRegressions(suite), /no seed runner was given/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a schedule whose meaning changed, or from another kernel version, fails until re-recorded", () => {
    const schedule: ScriptedSchedule = { steps: [save(PATH, "x"), SETTLE] };
    const file = JSON.parse(regressionScheduleText("INV-7", schedule));
    const relabelled = parseRegressionSchedule(
      "relabelled",
      JSON.stringify({ ...file, labels: ["A saves something else", file.labels[1]] }),
    );
    const shorter = parseRegressionSchedule(
      "shorter",
      JSON.stringify({ ...file, labels: [file.labels[0]] }),
    );
    const old = parseRegressionSchedule(
      "old",
      JSON.stringify({ ...file, kernelVersion: KERNEL_VERSION - 1 }),
    );
    const report = runRegressions({ seeds: [], schedules: [relabelled, shorter, old] });
    assert.deepEqual(
      report.outcomes.map((outcome) => outcome.reasons),
      [
        [
          'step 0 now means "A saves notes/a.md (1 bytes, continuing its local content)", and was recorded as "A saves something else"; re-record it by review',
        ],
        [
          'step 1 now means "run until nothing more can happen", and was recorded as "nothing"; re-record it by review',
        ],
        [
          `recorded by kernel version ${KERNEL_VERSION - 1}, and this kernel is version ${KERNEL_VERSION}; re-record it by review`,
        ],
      ],
    );
    assert.ok(report.outcomes.every((outcome) => outcome.result === undefined));
  });

  test("a schedule that no longer reaches its script fails", () => {
    const schedule: ScriptedSchedule = {
      steps: [{ kind: "arm-crash", node: SERVER_NODE, point: "S2-content-stored" }, SETTLE],
    };
    const entry = parseRegressionSchedule("unreached", regressionScheduleText("INV-2", schedule));
    const [outcome] = runRegressions({ seeds: [], schedules: [entry] }).outcomes;
    assert.deepEqual(outcome?.reasons, [
      "no longer reaches its script: crash S2-content-stored on server was never reached",
    ]);
  });

  test("malformed regression files are refused", () => {
    assert.throws(() => parseRegressionSeeds("{}"), /must hold a list/);
    assert.throws(() => parseRegressionSeeds('[{"seed": -1}]'), /unsigned 32-bit seed/);
    assert.throws(
      () => parseRegressionSeeds('[{"seed": 1, "profile": "mixed", "kernelVersion": 1}]'),
      /invariant it violated/,
    );
    assert.throws(() => parseRegressionSchedule("x", "[]"), /is not an object/);
    assert.throws(
      () =>
        parseRegressionSchedule(
          "x",
          '{"invariant": "INV-1", "kernelVersion": 1, "labels": [], "schedule": {}}',
        ),
      /list of steps/,
    );
  });

  test("regression seeds run in addition to the whole budget", () => {
    const planned = plannedSeeds(3, {
      seeds: [{ seed: 1, profile: "mixed", invariant: "INV-1", kernelVersion: KERNEL_VERSION }],
      schedules: [],
    });
    assert.deepEqual(planned, [
      { seed: 0, profile: "mixed", source: "budget" },
      { seed: 1, profile: "mixed", source: "budget" },
      { seed: 2, profile: "mixed", source: "budget" },
      { seed: 1, profile: "mixed", source: "regression" },
    ]);
    assert.throws(() => plannedSeeds(-1, { seeds: [], schedules: [] }), RangeError);
  });
});
