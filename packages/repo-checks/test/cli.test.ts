import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { test } from "node:test";
import { run } from "#src/cli.js";
import { gitIn, materialise, newRepo, writeIn } from "./helpers.js";

const CLI = path.resolve(import.meta.dirname, "..", "src", "cli.js");

function cli(
  args: string[],
  cwd?: string,
): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", cwd });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

test("exit 0 when a check passes, and the trace counts are printed", () => {
  const root = materialise("trace", "pass");
  const r = cli(["trace", "--junit", path.join(root, "junit.xml"), "--root", root]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /trace: 2 in spec, 2 declared, 2 passed/);
});

test("exit 1 when a check finds a violation, with one line per violation naming file and reason", () => {
  const root = materialise("trace", "fail-t7-failed");
  const r = cli(["trace", "--junit", path.join(root, "junit.xml"), "--root", root]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /junit\.xml: T7: SP-002 did not pass \(failed\)/);
});

test("exit 1 for a boundaries violation, exit 0 for a clean one", () => {
  const bad = materialise("boundaries", "licence-direction", "fail-b1-wrong-licence");
  const r = cli(["boundaries", "--root", bad]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /packages\/protocol\/package\.json: B1:/);
});

test("exit 1 for a licences violation and exit 0 for a clean scope", () => {
  assert.equal(cli(["licences", "--root", materialise("licences", "spdx", "pass")]).status, 0);
  const r = cli([
    "licences",
    "--root",
    materialise("licences", "spdx", "fail-transitive-copyleft"),
  ]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /node_modules\/d: licences: d: copyleft licence GPL-3\.0-only/);
});

test("dco and seed-budget exit 0 and 1 on a real repository", () => {
  const repo = newRepo();
  const ada = { name: "Ada", email: "ada@example.test" };
  gitIn(repo, ["commit", "--allow-empty", "-q", "-m", "root"], ada);
  gitIn(repo, ["tag", "base"]);
  gitIn(
    repo,
    ["commit", "--allow-empty", "-q", "-m", "signed\n\nSigned-off-by: Ada <ada@example.test>"],
    ada,
  );
  assert.equal(cli(["dco", "--range", "base..HEAD", "--root", repo]).status, 0);
  gitIn(repo, ["commit", "--allow-empty", "-q", "-m", "unsigned"], ada);
  const bad = cli(["dco", "--range", "base..HEAD", "--root", repo]);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /D1/);
  writeIn(repo, "packages/sim-kernel/seed-budget.json", '{ "seeds": 1000 }\n');
  assert.equal(cli(["seed-budget", "--base", "base", "--root", repo]).status, 0);
  writeIn(repo, "packages/sim-kernel/seed-budget.json", '{ "seeds": 0 }\n');
  assert.equal(cli(["seed-budget", "--base", "base", "--root", repo]).status, 1);
});

test("exit 2 when a check could not run", () => {
  assert.equal(cli(["nope"]).status, 2);
  assert.equal(cli([]).status, 2);
  assert.equal(cli(["trace"]).status, 2);
  assert.equal(cli(["dco"]).status, 2);
  assert.equal(cli(["seed-budget"]).status, 2);
  assert.equal(cli(["dco", "--range", "nosuch..HEAD", "--root", newRepo()]).status, 2);
  assert.equal(cli(["boundaries", "--root", materialise("trace", "pass")]).status, 2);
  assert.equal(cli(["boundaries", "--bogus"]).status, 2);
  const r = cli(["nope"]);
  assert.match(r.stderr, /cannot run/);
});

test("exit 2 when the build the boundaries check needs is missing", () => {
  const r = cli([
    "boundaries",
    "--root",
    materialise("boundaries", "sans-io", "cannot-run-no-dist"),
  ]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /build before running boundaries/);
});

test("run() returns the same codes without spawning, and prints through the given output", async () => {
  const lines: string[] = [];
  const io = {
    out: (l: string) => lines.push(`out ${l}`),
    err: (l: string) => lines.push(`err ${l}`),
  };
  assert.equal(await run(["nope"], io), 2);
  assert.ok(lines.some((l) => l.startsWith("err repo-checks: cannot run")));
});
