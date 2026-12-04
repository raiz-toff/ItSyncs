import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { CheckError, type Violation } from "./report.js";

export interface CommitInfo {
  hash: string;
  authorName: string;
  authorEmail: string;
  /** Raw `Signed-off-by` trailer lines. */
  signoffs: string[];
}

const SIGNOFF = /^Signed-off-by:\s*(.+?)\s*<([^<>\s]+@[^<>\s]+)>\s*$/i;

export function git(
  root: string,
  args: readonly string[],
  allowFailure = false,
): { ok: boolean; stdout: string } {
  const r = spawnSync("git", ["-C", root, "-c", "log.showSignature=false", ...args], {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  if (r.error) throw new CheckError(`cannot run git: ${r.error.message}`);
  if (r.status !== 0 && !allowFailure) {
    throw new CheckError(`git ${args.join(" ")} failed: ${r.stderr.trim()}`);
  }
  return { ok: r.status === 0, stdout: r.stdout };
}

/** Parses the output of the log format used by `readCommits`. */
export function parseLog(output: string): CommitInfo[] {
  const commits: CommitInfo[] = [];
  for (const record of output.split("\x1e")) {
    if (record.trim() === "") continue;
    const [hash, authorName, authorEmail, trailers] = record.replace(/^\n/, "").split("\x1f");
    if (!hash || authorName === undefined || authorEmail === undefined) {
      throw new CheckError("unexpected git log output");
    }
    commits.push({
      hash: hash.trim(),
      authorName,
      authorEmail,
      signoffs: (trailers ?? "")
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => /^Signed-off-by:/i.test(l)),
    });
  }
  return commits;
}

/** Reads every commit selected by the revision arguments, merge commits included. */
export function readCommits(root: string, revisionArgs: readonly string[]): CommitInfo[] {
  for (const a of revisionArgs) {
    if (a.startsWith("-"))
      throw new CheckError(`revision argument ${a} must not start with a dash`);
  }
  const { stdout } = git(root, [
    "log",
    "--no-color",
    "--format=%x1e%H%x1f%an%x1f%ae%x1f%(trailers:key=Signed-off-by,unfold)",
    ...revisionArgs,
    "--",
  ]);
  return parseLog(stdout);
}

/** D1 to D3. */
export function evaluateCommits(commits: readonly CommitInfo[]): Violation[] {
  const out: Violation[] = [];
  for (const c of commits) {
    const short = c.hash.slice(0, 12);
    const parsed = c.signoffs
      .map((s) => SIGNOFF.exec(s))
      .filter((m): m is RegExpExecArray => m !== null);
    if (parsed.length === 0) {
      out.push({
        file: `commit ${short}`,
        rule: "D1",
        reason: `no valid Signed-off-by: Name <email> trailer. D3: fix it with git commit --amend --signoff for the latest commit, or git rebase --signoff <base> for several (commit ${c.hash})`,
      });
      continue;
    }
    const match = parsed.some(
      (m) =>
        (m[2] as string).toLowerCase() === c.authorEmail.toLowerCase() && m[1] === c.authorName,
    );
    if (!match) {
      out.push({
        file: `commit ${short}`,
        rule: "D2",
        reason: `no Signed-off-by trailer matches the author ${c.authorName} <${c.authorEmail}> in both name and email (commit ${c.hash}); re-sign with git commit --amend --signoff --reset-author or git rebase --signoff`,
      });
    }
  }
  return out;
}

export function checkDco(root: string, revisionArgs: readonly string[]): Violation[] {
  return evaluateCommits(readCommits(root, revisionArgs));
}

// ---------------------------------------------------------------------------
// CI range table

export interface CiEvent {
  name: string;
  payload: Record<string, unknown>;
}

export interface CiGit {
  isAncestor(ancestor: string, descendant: string): boolean;
  refExists(ref: string): boolean;
  mergeBase(a: string, b: string): string | undefined;
}

export interface CiRange {
  /** Arguments for `git log`. */
  args: string[];
  /** Start of the range, or null when the range reaches the first commit. Used by `seed-budget`. */
  base: string | null;
}

const isZero = (s: unknown): boolean => typeof s !== "string" || s === "" || /^0+$/.test(s);
const rec = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};

/** The range table in contracts/repo-checks.md section 4. */
export function resolveCiRange(event: CiEvent, g: CiGit): CiRange {
  const p = event.payload;
  if (event.name === "pull_request" || event.name === "pull_request_target") {
    const pr = rec(p.pull_request);
    const base = rec(pr.base).sha;
    const head = rec(pr.head).sha;
    if (typeof base !== "string" || typeof head !== "string") {
      throw new CheckError("pull request event has no base.sha and head.sha");
    }
    return { args: [`${base}..${head}`], base };
  }
  if (event.name === "push") {
    const after = p.after;
    if (typeof after !== "string" || isZero(after))
      throw new CheckError("push event has no after commit");
    const before = p.before;
    const defaultBranch = rec(p.repository).default_branch;
    const ref = typeof p.ref === "string" ? p.ref.replace(/^refs\/heads\//, "") : undefined;
    if (!isZero(before) && g.isAncestor(before as string, after)) {
      return { args: [`${before as string}..${after}`], base: before as string };
    }
    if (typeof defaultBranch !== "string" || ref === defaultBranch) {
      // The default branch has no earlier commit, or it was rewritten: every commit.
      return { args: [after], base: null };
    }
    const remote = `refs/remotes/origin/${defaultBranch}`;
    if (!g.refExists(remote)) return { args: [after], base: null };
    return { args: [after, `^${remote}`], base: g.mergeBase(after, remote) ?? null };
  }
  throw new CheckError(`unsupported CI event ${event.name}; use --range`);
}

export function realCiGit(root: string): CiGit {
  return {
    isAncestor: (a, d) => git(root, ["merge-base", "--is-ancestor", a, d], true).ok,
    refExists: (r) => git(root, ["rev-parse", "--verify", "--quiet", `${r}^{commit}`], true).ok,
    mergeBase: (a, b) => {
      const r = git(root, ["merge-base", a, b], true);
      return r.ok ? r.stdout.trim() : undefined;
    },
  };
}

export function ciRangeFromEnv(root: string, env: Record<string, string | undefined>): CiRange {
  const name = env.GITHUB_EVENT_NAME;
  const file = env.GITHUB_EVENT_PATH;
  if (!name || !file) throw new CheckError("--ci needs GITHUB_EVENT_NAME and GITHUB_EVENT_PATH");
  let payload: unknown;
  try {
    payload = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new CheckError(`cannot read the event payload ${file}: ${(e as Error).message}`);
  }
  return resolveCiRange({ name, payload: rec(payload) }, realCiGit(root));
}
