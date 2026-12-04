import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import {
  type CiGit,
  checkDco,
  ciRangeFromEnv,
  evaluateCommits,
  parseLog,
  resolveCiRange,
} from "#src/dco.js";
import { CheckError } from "#src/report.js";
import { FIXTURES, gitIn, newRepo, writeIn } from "./helpers.js";

interface Op {
  op: "commit" | "tag" | "checkout" | "merge";
  name?: string;
  email?: string;
  message?: string;
  branch?: string;
  create?: boolean;
}
interface Case {
  description: string;
  range: string;
  ops: Op[];
  violations: { rule: string; subject: string }[];
}

function build(c: Case): { repo: string; hashes: Map<string, string> } {
  const repo = newRepo();
  const hashes = new Map<string, string>();
  for (const op of c.ops) {
    const who = { name: op.name ?? "Test", email: op.email ?? "test@example.test" };
    if (op.op === "commit") {
      gitIn(repo, ["commit", "--allow-empty", "-q", "-F", "-"], who, `${op.message}\n`);
      hashes.set(
        (op.message as string).split("\n")[0] as string,
        gitIn(repo, ["rev-parse", "HEAD"]),
      );
    } else if (op.op === "tag") {
      gitIn(repo, ["tag", op.name as string]);
    } else if (op.op === "checkout") {
      gitIn(
        repo,
        op.create
          ? ["checkout", "-q", "-b", op.branch as string]
          : ["checkout", "-q", op.branch as string],
      );
    } else {
      gitIn(repo, ["merge", "--no-ff", "-q", "-m", op.message as string, op.branch as string], who);
      hashes.set(
        (op.message as string).split("\n")[0] as string,
        gitIn(repo, ["rev-parse", "HEAD"]),
      );
    }
  }
  return { repo, hashes };
}

const cases = readdirSync(path.join(FIXTURES, "dco"))
  .filter((f) => f.endsWith(".json"))
  .sort();

for (const file of cases) {
  const c = JSON.parse(readFileSync(path.join(FIXTURES, "dco", file), "utf8")) as Case;
  test(`${file.replace(/\.json$/, "")}: ${c.description}`, () => {
    const { repo, hashes } = build(c);
    const violations = checkDco(repo, [c.range]);
    assert.deepEqual(
      violations.map((v) => v.rule),
      c.violations.map((v) => v.rule),
      JSON.stringify(violations),
    );
    c.violations.forEach((expected, i) => {
      const hash = hashes.get(expected.subject) as string;
      assert.ok(hash, `no commit with subject ${expected.subject}`);
      // D3: the output names the commit and how to fix it.
      assert.ok(violations[i]?.reason.includes(hash), `the reason names ${hash}`);
      assert.match(violations[i]?.reason ?? "", /--signoff/);
    });
  });
}

test("the fixtures cover both passing and failing sets", () => {
  assert.ok(cases.some((c) => c.startsWith("pass-")));
  assert.ok(cases.filter((c) => c.startsWith("fail-")).length >= 6);
});

test("the check never changes the repository", () => {
  const { repo } = build(
    JSON.parse(readFileSync(path.join(FIXTURES, "dco", "fail-unsigned.json"), "utf8")) as Case,
  );
  writeIn(repo, "untracked.txt", "x");
  const before =
    gitIn(repo, ["status", "--porcelain", "--ignored"]) +
    gitIn(repo, ["rev-parse", "HEAD"]) +
    gitIn(repo, ["reflog"]);
  checkDco(repo, ["HEAD"]);
  const after =
    gitIn(repo, ["status", "--porcelain", "--ignored"]) +
    gitIn(repo, ["rev-parse", "HEAD"]) +
    gitIn(repo, ["reflog"]);
  assert.equal(after, before);
});

test("a bad range means the check cannot run, and an option-like range is refused", () => {
  const { repo } = build(
    JSON.parse(readFileSync(path.join(FIXTURES, "dco", "pass-signed.json"), "utf8")) as Case,
  );
  assert.throws(() => checkDco(repo, ["nosuchref..HEAD"]), CheckError);
  assert.throws(() => checkDco(repo, ["--all"]), CheckError);
});

test("parseLog and evaluateCommits apply D1 and D2 to plain data", () => {
  const log =
    "\x1eaaa\x1fAda\x1fada@x.test\x1fSigned-off-by: Ada <ADA@x.test>\n\x1ebbb\x1fAda\x1fada@x.test\x1f";
  const commits = parseLog(log);
  assert.equal(commits.length, 2);
  assert.deepEqual(
    evaluateCommits(commits).map((v) => v.rule),
    ["D1"],
  );
});

// ---------------------------------------------------------------------------
// The CI range table.

const ZERO = "0000000000000000000000000000000000000000";
function fakeGit(over: Partial<CiGit> = {}): CiGit {
  return { isAncestor: () => true, refExists: () => true, mergeBase: () => "mb", ...over };
}
const push = (payload: Record<string, unknown>) => ({
  name: "push",
  payload: { ref: "refs/heads/feat", repository: { default_branch: "main" }, ...payload },
});

test("pull request: base.sha..head.sha", () => {
  const r = resolveCiRange(
    { name: "pull_request", payload: { pull_request: { base: { sha: "B" }, head: { sha: "H" } } } },
    fakeGit(),
  );
  assert.deepEqual(r, { args: ["B..H"], base: "B" });
});

test("push to an existing branch: before..after", () => {
  assert.deepEqual(resolveCiRange(push({ before: "b1", after: "a1" }), fakeGit()), {
    args: ["b1..a1"],
    base: "b1",
  });
});

test("push after a force-push, where before is not an ancestor: every commit not on the default branch", () => {
  const r = resolveCiRange(
    push({ before: "b1", after: "a1" }),
    fakeGit({ isAncestor: () => false }),
  );
  assert.deepEqual(r, { args: ["a1", "^refs/remotes/origin/main"], base: "mb" });
});

test("push with before absent: every commit not on the default branch", () => {
  const r = resolveCiRange(push({ after: "a1" }), fakeGit());
  assert.deepEqual(r.args, ["a1", "^refs/remotes/origin/main"]);
});

test("first push of a branch (before is all zeros): every commit not on the default branch", () => {
  const r = resolveCiRange(push({ before: ZERO, after: "a1" }), fakeGit());
  assert.deepEqual(r, { args: ["a1", "^refs/remotes/origin/main"], base: "mb" });
});

test("push to the default branch with no earlier commit: every commit", () => {
  const r = resolveCiRange(push({ ref: "refs/heads/main", before: ZERO, after: "a1" }), fakeGit());
  assert.deepEqual(r, { args: ["a1"], base: null });
});

test("a rewritten default branch also checks every commit", () => {
  const r = resolveCiRange(
    push({ ref: "refs/heads/main", before: "b1", after: "a1" }),
    fakeGit({ isAncestor: () => false }),
  );
  assert.deepEqual(r, { args: ["a1"], base: null });
});

test("a missing default branch ref checks every commit instead of nothing", () => {
  const r = resolveCiRange(
    push({ before: ZERO, after: "a1" }),
    fakeGit({ refExists: () => false }),
  );
  assert.deepEqual(r, { args: ["a1"], base: null });
});

test("malformed or unsupported events cannot run", () => {
  assert.throws(() => resolveCiRange({ name: "pull_request", payload: {} }, fakeGit()), CheckError);
  assert.throws(() => resolveCiRange(push({ before: "b" }), fakeGit()), CheckError);
  assert.throws(() => resolveCiRange({ name: "schedule", payload: {} }, fakeGit()), CheckError);
});

test("ciRangeFromEnv reads the event file and asks git about ancestry", () => {
  const { repo } = build(
    JSON.parse(readFileSync(path.join(FIXTURES, "dco", "pass-signed.json"), "utf8")) as Case,
  );
  const head = gitIn(repo, ["rev-parse", "HEAD"]);
  const root = gitIn(repo, ["rev-parse", "base"]);
  writeIn(
    repo,
    ".git/event.json",
    JSON.stringify({
      ref: "refs/heads/feat",
      before: root,
      after: head,
      repository: { default_branch: "main" },
    }),
  );
  const range = ciRangeFromEnv(repo, {
    GITHUB_EVENT_NAME: "push",
    GITHUB_EVENT_PATH: path.join(repo, ".git", "event.json"),
  });
  assert.deepEqual(range, { args: [`${root}..${head}`], base: root });
  assert.throws(() => ciRangeFromEnv(repo, {}), CheckError);
});
