import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after } from "node:test";
import { gzipSync } from "node:zlib";
import type { Violation } from "#src/report.js";

/** The source fixtures directory. Tests run from dist/test, so it sits two levels up. */
export const FIXTURES = path.resolve(import.meta.dirname, "..", "..", "test", "fixtures");

const cleanups: string[] = [];
after(() => {
  for (const d of cleanups) rmSync(d, { recursive: true, force: true });
});

export function tempDir(prefix = "repo-checks-"): string {
  const d = mkdtempSync(path.join(tmpdir(), prefix));
  cleanups.push(d);
  return d;
}

/** Folders named `_dist` and `_node_modules` are stored under those names because git ignores `dist` and `node_modules`. */
function renameIgnored(dir: string): void {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (!statSync(full).isDirectory()) continue;
    renameIgnored(full);
    if (name === "_dist" || name === "_node_modules")
      renameSync(full, path.join(dir, name.slice(1)));
  }
}

/** Copies a fixture to a temporary directory, so a check can never change the fixture. */
export function materialise(...parts: string[]): string {
  const target = path.join(tempDir(), "fixture");
  cpSync(path.join(FIXTURES, ...parts), target, { recursive: true });
  renameIgnored(target);
  return target;
}

export const rulesOf = (violations: readonly Violation[]): string[] =>
  [...new Set(violations.map((v) => v.rule ?? ""))].sort();

/** Asserts exactly these rules fail, and that some message mentions `reason`. */
export function assertFails(
  violations: readonly Violation[],
  rules: string[],
  reason: string | RegExp,
): void {
  assert.deepEqual(rulesOf(violations), rules, JSON.stringify(violations, null, 1));
  const matcher =
    typeof reason === "string" ? (s: string) => s.includes(reason) : (s: string) => reason.test(s);
  assert.ok(
    violations.some((v) => matcher(v.reason) || matcher(v.file)),
    `no violation mentions ${String(reason)}: ${JSON.stringify(violations, null, 1)}`,
  );
}

export function assertPasses(violations: readonly Violation[]): void {
  assert.deepEqual(violations, []);
}

// ---------------------------------------------------------------------------
// A minimal tar writer, so tests can build npm tarballs without a dependency.

function octal(n: number, width: number): string {
  return `${n.toString(8).padStart(width - 1, "0")}\0`;
}

export function makeTarball(files: Record<string, string | Uint8Array>): Uint8Array {
  const blocks: Uint8Array[] = [];
  for (const [name, content] of Object.entries(files)) {
    const data = typeof content === "string" ? new TextEncoder().encode(content) : content;
    const header = new Uint8Array(512);
    const put = (s: string, at: number): void => header.set(new TextEncoder().encode(s), at);
    put(name, 0);
    put(octal(0o644, 8), 100);
    put(octal(0, 8), 108);
    put(octal(0, 8), 116);
    put(octal(data.length, 12), 124);
    put(octal(0, 12), 136);
    put("        ", 148);
    put("0", 156);
    put("ustar\0", 257);
    put("00", 263);
    let sum = 0;
    for (const b of header) sum += b;
    put(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    blocks.push(header, data, new Uint8Array((512 - (data.length % 512)) % 512));
  }
  blocks.push(new Uint8Array(1024));
  const all = new Uint8Array(blocks.reduce((n, b) => n + b.length, 0));
  let pos = 0;
  for (const b of blocks) {
    all.set(b, pos);
    pos += b.length;
  }
  return new Uint8Array(gzipSync(all));
}

// ---------------------------------------------------------------------------
// Temporary git repositories

export interface Identity {
  name: string;
  email: string;
}

export function gitIn(
  cwd: string,
  args: string[],
  who: Identity = { name: "Test", email: "test@example.test" },
  input?: string,
): string {
  const r = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    input,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: cwd,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: who.name,
      GIT_AUTHOR_EMAIL: who.email,
      GIT_COMMITTER_NAME: who.name,
      GIT_COMMITTER_EMAIL: who.email,
    },
  });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

export function newRepo(): string {
  const dir = tempDir("repo-checks-git-");
  gitIn(dir, ["init", "-q", "-b", "main"]);
  return dir;
}

export function writeIn(dir: string, rel: string, text: string): void {
  const full = path.join(dir, rel);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, text);
}
