import assert from "node:assert/strict";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { CheckError } from "#src/report.js";
import { checkSeedBudget } from "#src/seed-budget.js";
import { FIXTURES, gitIn, newRepo, writeIn } from "./helpers.js";

interface Case {
  description: string;
  base: Record<string, string>;
  head: Record<string, string | null>;
  violations: { rule: string }[];
}

function build(c: Case): string {
  const repo = newRepo();
  for (const [file, text] of Object.entries(c.base)) writeIn(repo, file, text);
  gitIn(repo, ["add", "-A"]);
  gitIn(repo, ["commit", "-q", "-m", "base"]);
  gitIn(repo, ["checkout", "-q", "-b", "work"]);
  for (const [file, text] of Object.entries(c.head)) {
    if (text === null) rmSync(path.join(repo, file));
    else writeIn(repo, file, text);
  }
  gitIn(repo, ["add", "-A"]);
  gitIn(repo, ["commit", "-q", "--allow-empty", "-m", "head"]);
  return repo;
}

const files = readdirSync(path.join(FIXTURES, "seed-budget"))
  .filter((f) => f.endsWith(".json"))
  .sort();

for (const file of files) {
  const c = JSON.parse(readFileSync(path.join(FIXTURES, "seed-budget", file), "utf8")) as Case;
  test(`${file.replace(/\.json$/, "")}: ${c.description}`, () => {
    const violations = checkSeedBudget(build(c), "main");
    assert.deepEqual(
      violations.map((v) => v.rule),
      c.violations.map((v) => v.rule),
      JSON.stringify(violations),
    );
  });
}

test("the fixtures cover S1, S2 and S3 failing, and passing cases", () => {
  const rules = new Set<string>();
  for (const f of files) {
    const c = JSON.parse(readFileSync(path.join(FIXTURES, "seed-budget", f), "utf8")) as Case;
    for (const v of c.violations) rules.add(v.rule);
  }
  assert.deepEqual([...rules].sort(), ["S1", "S2", "S3"]);
  assert.ok(files.some((f) => f.startsWith("pass-")));
});

test("an approval line that is added but not yet committed counts", () => {
  const c = JSON.parse(
    readFileSync(path.join(FIXTURES, "seed-budget", "fail-lowered-no-approval.json"), "utf8"),
  ) as Case;
  const repo = build(c);
  assert.equal(checkSeedBudget(repo, "main").length, 1);
  writeIn(
    repo,
    "docs/ORCHESTRATION-LOG.md",
    `${readFileSync(path.join(repo, "docs/ORCHESTRATION-LOG.md"), "utf8")}seed-budget: 1000 to 500 approved by the owner on 2026-11-18\n`,
  );
  assert.deepEqual(checkSeedBudget(repo, "main"), []);
});

test("S4: with no base (the first commit in CI), the first budget rule applies", () => {
  const c = JSON.parse(
    readFileSync(path.join(FIXTURES, "seed-budget", "pass-unchanged.json"), "utf8"),
  ) as Case;
  assert.deepEqual(checkSeedBudget(build(c), null), []);
  const small = JSON.parse(
    readFileSync(path.join(FIXTURES, "seed-budget", "fail-s3-first-budget-too-small.json"), "utf8"),
  ) as Case;
  assert.deepEqual(
    checkSeedBudget(build(small), null).map((v) => v.rule),
    ["S3"],
  );
});

test("an unresolvable base ref means the check cannot run", () => {
  const c = JSON.parse(
    readFileSync(path.join(FIXTURES, "seed-budget", "pass-unchanged.json"), "utf8"),
  ) as Case;
  assert.throws(() => checkSeedBudget(build(c), "no-such-ref"), CheckError);
  assert.throws(() => checkSeedBudget(build(c), "--all"), CheckError);
});
