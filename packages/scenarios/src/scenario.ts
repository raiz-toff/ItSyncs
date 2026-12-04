/**
 * The `scenario()` helper: the only way to declare a scenario test (repo-checks rules T1 to T9).
 *
 * A scenario passes only when its own assertions pass and the rules below hold. Each rule is judged
 * from what the world recorded and from the kernel's run result, never from anything the test body
 * reports about itself.
 *
 * - T8: the body made at least one `world.expect` assertion, and a world action came before the
 *   first of them. SP-212 and SP-220 read the simulation report, so the order rule spares them.
 * - T9: the run ended with no violation the body did not declare, and every declared violation
 *   really occurred.
 *
 * After the body the run is healed and settled, then every invariant is asserted, so a scenario
 * cannot avoid a quiescence check by stopping early. A declared violation that has already occurred
 * ends the run where it stands.
 */
import { test } from "node:test";
import type { RunResult, ViolationKind } from "@obsidockd/sim-kernel";
import { World, type WorldOptions, type WorldRecord } from "./world.js";

type Digit = "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9";

/** A scenario ID. The type accepts a literal only, which is what the trace check can read (T4). */
export type ScenarioId = `SP-${Digit}${Digit}${Digit}`;

export type ScenarioBody = (world: World) => void;

/** These scenarios read `sim-report.json`, so they have no world action to run first (rule T8). */
export const REPORT_BACKED_SCENARIOS: readonly string[] = ["SP-212", "SP-220"];

export type ScenarioProblemCode =
  | "no-assertion"
  | "assertion-before-action"
  | "unfinished-assertion"
  | "failed-assertion"
  | "undeclared-violation"
  | "declared-violation-missing"
  | "unfired-script"
  | "async-body"
  | "part-failed"
  | "part-misuse";

export interface ScenarioProblem {
  readonly code: ScenarioProblemCode;
  /** The part this problem belongs to, for a scenario with parts. */
  readonly part: string | null;
  readonly message: string;
}

/** Why a scenario failed. A scenario's own failed assertion surfaces as itself instead. */
export class ScenarioFailure extends Error {
  override readonly name = "ScenarioFailure";
  readonly scenario: string;
  readonly problems: readonly ScenarioProblem[];

  constructor(scenario: string, problems: readonly ScenarioProblem[]) {
    const lines = problems.map(
      (problem) =>
        `${problem.part === null ? "" : `[part ${problem.part}] `}${problem.code}: ${problem.message}`,
    );
    super(`${scenario} failed:\n${lines.join("\n")}`);
    this.scenario = scenario;
    this.problems = problems;
  }
}

export interface ScenarioPartReport {
  readonly name: string;
  readonly result: RunResult;
}

export interface ScenarioReport {
  readonly id: string;
  /** The run of a scenario without parts, or null when the scenario ran parts. */
  readonly result: RunResult | null;
  readonly parts: readonly ScenarioPartReport[];
}

export interface RunScenarioOptions {
  /**
   * Options for every world this scenario creates. Used by the helper's own tests. Every world
   * starts from the spec's baseline unless these set `baseline: false` (simulation-kernel 11).
   */
  readonly world?: Omit<WorldOptions, "runPart">;
}

export function assertScenarioId(id: string): asserts id is ScenarioId {
  if (!/^SP-[0-9]{3}$/.test(id)) {
    throw new RangeError(`"${id}" is not a scenario ID of the form SP-NNN`);
  }
}

function isThenable(value: unknown): boolean {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

/** Rule T8, judged from what the world recorded. */
function assertionProblems(
  record: WorldRecord,
  reportBacked: boolean,
  part: string | null,
): ScenarioProblem[] {
  const problems: ScenarioProblem[] = [];
  if (record.assertions === 0) {
    problems.push({
      code: "no-assertion",
      part,
      message: "the scenario made no world.expect assertion",
    });
  }
  if (record.assertedBeforeAction && !reportBacked) {
    problems.push({
      code: "assertion-before-action",
      part,
      message: "a world.expect assertion ran before any world action",
    });
  }
  if (record.openExpectations > 0) {
    problems.push({
      code: "unfinished-assertion",
      part,
      message: `${record.openExpectations} world.expect call(s) were never finished with a matcher`,
    });
  }
  for (const message of record.failedAssertions) {
    problems.push({ code: "failed-assertion", part, message });
  }
  return problems;
}

/** Rule T9, judged from the kernel's run result. */
function violationProblems(
  result: RunResult,
  declared: ReadonlySet<ViolationKind>,
  part: string | null,
): ScenarioProblem[] {
  const problems: ScenarioProblem[] = [];
  for (const violation of result.violations) {
    if (declared.has(violation.invariant)) continue;
    problems.push({
      code: "undeclared-violation",
      part,
      message: `${violation.invariant} at step ${violation.step}: ${violation.message}`,
    });
  }
  for (const invariant of declared) {
    if (result.violations.some((violation) => violation.invariant === invariant)) continue;
    problems.push({
      code: "declared-violation-missing",
      part,
      message: `the scenario declared ${invariant}, but the run did not violate it`,
    });
  }
  return problems;
}

/** Judges one finished body: the world it ran in, then the run that body left behind. */
function judgeWorld(
  world: World,
  reportBacked: boolean,
  part: string | null,
): { readonly problems: readonly ScenarioProblem[]; readonly result: RunResult } {
  const problems = assertionProblems(world.record, reportBacked, part);
  const result = world.finish();
  for (const unfired of result.unfiredScript) {
    problems.push({ code: "unfired-script", part, message: unfired });
  }
  problems.push(...violationProblems(result, world.record.declared, part));
  return { problems, result };
}

function asyncBodyProblem(part: string | null): ScenarioProblem {
  return {
    code: "async-body",
    part,
    message: "a scenario body must be synchronous, because the kernel never awaits (rule K2)",
  };
}

/**
 * Runs a scenario body and applies every rule. Throws a `ScenarioFailure` when a rule fails, and
 * lets a failed assertion or any other error from the body through unchanged.
 */
export function runScenario(
  id: string,
  body: ScenarioBody,
  options: RunScenarioOptions = {},
): ScenarioReport {
  assertScenarioId(id);
  const reportBacked = REPORT_BACKED_SCENARIOS.includes(id);
  const problems: ScenarioProblem[] = [];
  const parts: ScenarioPartReport[] = [];
  const names = new Set<string>();

  const runPart = (name: string, partBody: ScenarioBody): void => {
    if (name.length === 0 || names.has(name)) {
      problems.push({
        code: "part-misuse",
        part: name,
        message: "each part needs a name of its own",
      });
      return;
    }
    names.add(name);
    const world = new World({
      baseline: true,
      ...options.world,
      runPart: () => {
        throw new RangeError("a part cannot contain another part");
      },
    });
    try {
      if (isThenable(partBody(world) as unknown)) problems.push(asyncBodyProblem(name));
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      problems.push({ code: "part-failed", part: name, message });
      return;
    }
    const judged = judgeWorld(world, reportBacked, name);
    problems.push(...judged.problems);
    parts.push({ name, result: judged.result });
  };

  const world = new World({ baseline: true, ...options.world, runPart });
  if (isThenable(body(world) as unknown)) problems.push(asyncBodyProblem(null));

  let result: RunResult | null = null;
  if (names.size === 0 && problems.every((problem) => problem.code !== "part-misuse")) {
    const judged = judgeWorld(world, reportBacked, null);
    problems.push(...judged.problems);
    result = judged.result;
  } else if (world.record.touched) {
    problems.push({
      code: "part-misuse",
      part: null,
      message: "a scenario with parts does all its work inside its parts",
    });
  }

  if (problems.length > 0) throw new ScenarioFailure(id, problems);
  return { id, result, parts };
}

/**
 * Declares one scenario test, named `<id>: <title>`. The ID must be a string literal, because the
 * trace check reads it from the source without running the code (rule T4). `options` sets up every
 * world the scenario creates, such as the merges its merge doubles are scripted to return.
 */
export function scenario(
  id: ScenarioId,
  title: string,
  body: ScenarioBody,
  options: RunScenarioOptions = {},
): void {
  assertScenarioId(id);
  test(`${id}: ${title}`, () => {
    runScenario(id, body, options);
  });
}
