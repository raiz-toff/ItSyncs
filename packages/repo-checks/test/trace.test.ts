import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { CheckError } from "#src/report.js";
import { checkTrace, DEFAULT_TRACE_CONFIG, formatCounts } from "#src/trace.js";
import { assertFails, assertPasses, materialise } from "./helpers.js";

function run(name: string) {
  const root = materialise("trace", name);
  return checkTrace(root, path.join(root, "junit.xml"));
}

test("every scenario declared once with a literal ID, no skip, todo or only, and one passing test case passes", () => {
  const r = run("pass");
  assertPasses(r.violations);
  assert.deepEqual(r.counts, { inSpec: 2, declared: 2, passed: 2 });
  assert.equal(formatCounts(r.counts), "trace: 2 in spec, 2 declared, 2 passed");
});

test("T1 rejects a scenario in the spec that has no declaration", () => {
  assertFails(run("fail-t1-undeclared").violations, ["T1"], "SP-002");
});

test("T2 rejects a declaration that names no scenario in the spec", () => {
  assertFails(run("fail-t2-unknown").violations, ["T2"], "SP-009");
});

test("T3 rejects an ID declared twice", () => {
  assertFails(run("fail-t3-duplicate").violations, ["T3"], "SP-001 is declared 2 times");
});

test("T4 rejects an ID that is not a string literal, including a template literal", () => {
  const r = run("fail-t4-not-literal");
  assert.deepEqual(
    r.violations.filter((v) => v.rule === "T4").length,
    2,
    JSON.stringify(r.violations),
  );
  // SP-002 is only written as a template, so it also counts as undeclared.
  assert.deepEqual([...new Set(r.violations.map((v) => v.rule))].sort(), ["T1", "T4"]);
});

test("T5 rejects an import of node:test", () => {
  assertFails(run("fail-t5-node-test-import").violations, ["T5"], "node:test");
});

test("T5 rejects skip, todo and only", () => {
  for (const word of ["skip", "todo", "only"]) {
    assertFails(run(`fail-t5-${word}`).violations, ["T5"], `must not use ${word}`);
  }
});

test("T6 rejects a missing, duplicated or unknown test case in the report", () => {
  assertFails(run("fail-t6-missing-testcase").violations, ["T6"], "SP-002 has 0 test cases");
  assertFails(run("fail-t6-duplicate-testcase").violations, ["T6"], "SP-001 has 2 test cases");
  assertFails(run("fail-t6-unknown-testcase").violations, ["T6"], "SP-009");
});

test("T7 rejects a test case that failed or was skipped", () => {
  assertFails(run("fail-t7-failed").violations, ["T7"], "failed");
  assertFails(run("fail-t7-skipped").violations, ["T7"], "skipped");
});

test("a failing run still counts what passed", () => {
  const r = run("fail-t7-failed");
  assert.deepEqual(r.counts, { inSpec: 2, declared: 2, passed: 1 });
});

test("a missing report or spec means the check cannot run", () => {
  const root = materialise("trace", "pass");
  assert.throws(() => checkTrace(root, path.join(root, "nope.xml")), CheckError);
  const empty = materialise("trace", "pass");
  assert.throws(
    () =>
      checkTrace(empty, path.join(empty, "junit.xml"), {
        specs: [{ file: "none.md", pattern: /x/, prefix: "SP" }],
        scenarioDir: "packages/scenarios/test",
      }),
    CheckError,
  );
});

test("a slow scenario declared outside the suite's directory passes with the result from its own report", () => {
  const root = materialise("trace", "pass-slow");
  const r = checkTrace(root, {
    junit: [path.join(root, "junit.xml")],
    slowJunit: path.join(root, "junit-slow.xml"),
  });
  assertPasses(r.violations);
  assert.deepEqual(r.counts, { inSpec: 3, declared: 3, passed: 3 });
  assert.equal(formatCounts(r.counts), "trace: 3 in spec, 3 declared, 3 passed");
  // With --require-all the same reports pass alike.
  const all = checkTrace(root, {
    junit: [path.join(root, "junit.xml")],
    slowJunit: path.join(root, "junit-slow.xml"),
    requireAll: true,
  });
  assertPasses(all.violations);
});

test("without the slow report a slow scenario counts as declared and not run, unless every one is required", () => {
  const root = materialise("trace", "pass-slow");
  const absent = path.join(root, "no-slow-report.xml");
  const r = checkTrace(root, { junit: [path.join(root, "junit.xml")], slowJunit: absent });
  assertPasses(r.violations);
  assert.deepEqual(r.counts, { inSpec: 3, declared: 3, passed: 2, notRun: ["SP-003"] });
  assert.equal(
    formatCounts(r.counts),
    "trace: 3 in spec, 3 declared, 2 passed, 1 not run (slow, no report: SP-003)",
  );
  // --require-all needs the slow report.
  assert.throws(
    () =>
      checkTrace(root, {
        junit: [path.join(root, "junit.xml")],
        slowJunit: absent,
        requireAll: true,
      }),
    CheckError,
  );
  // A scenario of the suite's own directory missing from its report still fails.
  const suiteMissing = checkTrace(root, {
    junit: [path.join(root, "junit-slow.xml")],
    slowJunit: absent,
  });
  assertFails(suiteMissing.violations, ["T6"], "SP-001 has 0 test cases");
});

test("a slow report that lacks a slow scenario fails it, and the suite's directory alone misses it", () => {
  const root = materialise("trace", "pass-slow");
  // The suite's report given as the slow one holds no SP-003.
  assertFails(
    checkTrace(root, {
      junit: [path.join(root, "junit.xml")],
      slowJunit: path.join(root, "junit.xml"),
    }).violations,
    ["T6"],
    "SP-",
  );
  const suiteOnly = checkTrace(
    root,
    { junit: [path.join(root, "junit.xml")], slowJunit: path.join(root, "junit-slow.xml") },
    { ...DEFAULT_TRACE_CONFIG, slowScenarioDirs: [] },
  );
  assertFails(suiteOnly.violations, ["T1"], "SP-003");
});
