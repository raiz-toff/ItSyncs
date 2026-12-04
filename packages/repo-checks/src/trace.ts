import { readFileSync } from "node:fs";
import path from "node:path";
import { exists, relPath, walk } from "./fs-util.js";
import { CheckError, type Violation } from "./report.js";
import { importSpecifiers, parse } from "./scanner/rules.js";

export interface SpecSource {
  /** Spec file, relative to the repository root. */
  file: string;
  /** Pattern for a scenario line. Group 1 holds the digits. */
  pattern: RegExp;
  /** Prefix that goes before the digits, such as `SP`. */
  prefix: string;
}

export interface TraceConfig {
  specs: SpecSource[];
  /** Directory scanned for `scenario('SP-NNN', ...)` declarations. */
  scenarioDir: string;
  /**
   * Further directories scanned the same way when they exist: scenarios too slow for the scenario
   * suite, which run on their own and report in a JUnit file of their own (SP-059).
   */
  slowScenarioDirs?: readonly string[];
}

export const DEFAULT_TRACE_CONFIG: TraceConfig = {
  specs: [
    { file: "specs/001-sync-protocol/spec.md", pattern: /^- \*\*SP-(\d{3})\*\*/, prefix: "SP" },
  ],
  scenarioDir: "packages/scenarios/test",
  slowScenarioDirs: ["packages/scenarios/test-slow"],
};

export interface TraceCounts {
  inSpec: number;
  declared: number;
  passed: number;
  /** Slow scenarios declared and not run, because their report was absent. Absent when none. */
  notRun?: readonly string[];
}

export interface TraceResult {
  violations: Violation[];
  counts: TraceCounts;
}

export function formatCounts(c: TraceCounts): string {
  const line = `trace: ${c.inSpec} in spec, ${c.declared} declared, ${c.passed} passed`;
  const notRun = c.notRun ?? [];
  return notRun.length === 0
    ? line
    : `${line}, ${notRun.length} not run (slow, no report: ${notRun.join(", ")})`;
}

/** Where the check reads its results. */
export interface TraceReports {
  /** The scenario suite's JUnit reports. Each must exist. */
  readonly junit: readonly string[];
  /**
   * The slow scenarios' JUnit report. Read when it exists. When it does not, a scenario declared
   * only in a slow directory counts as declared and not run, unless `requireAll` is set.
   */
  readonly slowJunit?: string;
  /** Every scenario must have passed: the slow report must exist and hold every slow scenario. */
  readonly requireAll?: boolean;
}

function specIds(root: string, config: TraceConfig): Map<string, string> {
  const ids = new Map<string, string>();
  for (const s of config.specs) {
    const file = path.join(root, s.file);
    if (!exists(file)) throw new CheckError(`spec file ${s.file} is missing`);
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const m = s.pattern.exec(line);
      if (m) ids.set(`${s.prefix}-${m[1]}`, s.file);
    }
  }
  return ids;
}

interface Declaration {
  id: string;
  file: string;
  line: number;
  /** Declared in a slow scenario directory. */
  slow: boolean;
}

function scanScenarioFiles(
  root: string,
  config: TraceConfig,
): { decls: Declaration[]; violations: Violation[] } {
  const dir = path.join(root, config.scenarioDir);
  if (!exists(dir)) throw new CheckError(`scenario directory ${config.scenarioDir} is missing`);
  const dirs = [
    dir,
    ...(config.slowScenarioDirs ?? []).map((slow) => path.join(root, slow)).filter(exists),
  ];
  const decls: Declaration[] = [];
  const violations: Violation[] = [];
  const files = dirs.flatMap((scanned, index) =>
    walk(scanned, {
      skipDirs: ["node_modules", "dist"],
      match: (n) => /\.(?:[cm]?ts|[cm]?js)$/.test(n),
    }).map((file) => ({ file, slow: index > 0 })),
  );
  for (const { file, slow } of files) {
    const rel = relPath(root, file);
    const { sig } = parse(readFileSync(file, "utf8"));
    for (const s of importSpecifiers(sig)) {
      if (s.value === "node:test" || s.value === "node:test/reporters") {
        violations.push({
          file: `${rel}:${s.line}`,
          rule: "T5",
          reason: `scenario files must not import ${s.value}`,
        });
      }
    }
    for (let i = 0; i < sig.length; i++) {
      const t = sig[i];
      if (t?.kind !== "ident") continue;
      if (t.value === "skip" || t.value === "todo" || t.value === "only") {
        violations.push({
          file: `${rel}:${t.line}`,
          rule: "T5",
          reason: `scenario files must not use ${t.value}`,
        });
      }
      const prev = sig[i - 1];
      const isMember = prev?.kind === "punct" && (prev.value === "." || prev.value === "?.");
      if (
        t.value === "scenario" &&
        !isMember &&
        sig[i + 1]?.value === "(" &&
        sig[i + 1]?.kind === "punct"
      ) {
        const arg = sig[i + 2];
        if (arg?.kind === "string") decls.push({ id: arg.value, file: rel, line: arg.line, slow });
        else {
          violations.push({
            file: `${rel}:${t.line}`,
            rule: "T4",
            reason:
              "the scenario ID must be a string literal, so the check can read it without running the code",
          });
        }
      }
    }
  }
  return { decls, violations };
}

const decodeEntities = (s: string): string =>
  s
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&#39;", "'")
    .replaceAll("&amp;", "&");

type Outcome = "passed" | "failed" | "skipped";

function readJunit(file: string): { name: string; outcome: Outcome }[] {
  if (!exists(file)) throw new CheckError(`JUnit report ${file} is missing`);
  const xml = readFileSync(file, "utf8");
  if (!/<testsuites?\b/.test(xml)) throw new CheckError(`${file} is not a JUnit report`);
  const cases: { name: string; outcome: Outcome }[] = [];
  const re = /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g;
  for (let m = re.exec(xml); m; m = re.exec(xml)) {
    const name = /\bname="([^"]*)"/.exec(m[1] ?? "");
    if (!name) continue;
    const body = m[2] ?? "";
    const outcome: Outcome = /<skipped\b/.test(body)
      ? "skipped"
      : /<(?:failure|error)\b/.test(body)
        ? "failed"
        : "passed";
    cases.push({ name: decodeEntities(name[1] as string), outcome });
  }
  return cases;
}

/**
 * Checks the trace. `reports` is the scenario suite's JUnit report, several read as one, or the
 * suite's reports with the slow scenarios' report (SP-059), which may be absent (`TraceReports`).
 */
export function checkTrace(
  root: string,
  reports: string | readonly string[] | TraceReports,
  config: TraceConfig = DEFAULT_TRACE_CONFIG,
): TraceResult {
  const given: TraceReports =
    typeof reports === "string"
      ? { junit: [reports] }
      : "junit" in reports
        ? (reports as TraceReports)
        : { junit: reports as readonly string[] };
  const violations: Violation[] = [];
  const spec = specIds(root, config);
  const { decls, violations: scanViolations } = scanScenarioFiles(root, config);
  violations.push(...scanViolations);

  const declaredBy = new Map<string, Declaration[]>();
  for (const d of decls) declaredBy.set(d.id, [...(declaredBy.get(d.id) ?? []), d]);

  for (const [id, specFile] of spec) {
    if (!declaredBy.has(id)) {
      violations.push({
        file: specFile,
        rule: "T1",
        reason: `${id} has no scenario('${id}', ...) declaration in ${[config.scenarioDir, ...(config.slowScenarioDirs ?? [])].join(" or ")}`,
      });
    }
  }
  for (const [id, list] of declaredBy) {
    const first = list[0] as Declaration;
    if (!spec.has(id)) {
      violations.push({
        file: `${first.file}:${first.line}`,
        rule: "T2",
        reason: `${id} is declared but is not in the spec`,
      });
    }
    if (list.length > 1) {
      violations.push({
        file: `${first.file}:${first.line}`,
        rule: "T3",
        reason: `${id} is declared ${list.length} times (${list.map((d) => `${d.file}:${d.line}`).join(", ")})`,
      });
    }
  }

  const slowRead =
    given.slowJunit !== undefined && (given.requireAll === true || exists(given.slowJunit));
  const read = [...given.junit, ...(slowRead ? [given.slowJunit as string] : [])];
  const junit = read.flatMap((report) => readJunit(report));
  const jfile = read.map((report) => relPath(root, path.resolve(report))).join(", ");
  // Without the slow report, a scenario declared only in a slow directory was not run.
  const slowOnly = new Set(
    [...declaredBy].filter(([, list]) => list.every((d) => d.slow)).map(([id]) => id),
  );
  const mayBeUnrun = !slowRead && given.requireAll !== true;
  const notRun: string[] = [];
  const byId = new Map<string, Outcome[]>();
  const idPattern = /^([A-Z]+-\d{3}): /;
  for (const c of junit) {
    const m = idPattern.exec(c.name);
    if (m) byId.set(m[1] as string, [...(byId.get(m[1] as string) ?? []), c.outcome]);
  }
  let passed = 0;
  for (const id of spec.keys()) {
    const outcomes = byId.get(id) ?? [];
    if (outcomes.length === 0 && mayBeUnrun && slowOnly.has(id)) {
      notRun.push(id);
    } else if (outcomes.length !== 1) {
      violations.push({
        file: jfile,
        rule: "T6",
        reason: `${id} has ${outcomes.length} test cases in the report, expected exactly 1`,
      });
    } else if (outcomes[0] !== "passed") {
      violations.push({ file: jfile, rule: "T7", reason: `${id} did not pass (${outcomes[0]})` });
    } else passed++;
  }
  for (const id of byId.keys()) {
    if (!spec.has(id))
      violations.push({
        file: jfile,
        rule: "T6",
        reason: `the report has a test case for ${id}, which is not in the spec`,
      });
  }
  return {
    violations,
    counts: {
      inSpec: spec.size,
      declared: declaredBy.size,
      passed,
      ...(notRun.length > 0 ? { notRun } : {}),
    },
  };
}
