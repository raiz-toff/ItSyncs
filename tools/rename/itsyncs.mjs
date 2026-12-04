#!/usr/bin/env node
/**
 * Renames the product from Obsidockd to ItSyncs across the repository (docs/RENAME.md).
 *
 *   node tools/rename/itsyncs.mjs --dry-run      says what it would change, and changes nothing
 *   node tools/rename/itsyncs.mjs                changes the files, then says what it changed
 *
 *   --root <folder>     the checkout to rename (default: the one this script is in)
 *   --report <file>     also writes the report to this file
 *   --no-format         leaves the formatting of changed code alone (default: Biome formats it)
 *
 * It reads the files git tracks, and nothing else. Running it twice changes nothing the second time.
 *
 * The rules, in this order, each exact and case-sensitive:
 *   obsidockd-lab-sync -> itsyncs        (the plugin's id)
 *   Obsidockd -> ItSyncs, OBSIDOCKD -> ITSYNCS, obsidockd -> itsyncs
 *   Sync prototype -> ItSyncs            (the plugin's working name)
 * File and folder names follow the same rules. A few places are left alone on purpose (KEEP and
 * SKIP below), and every place the rules do not cover is listed in the report for a decision by hand.
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** The renames of text, in this order. */
export const RULES = [
  ["obsidockd-lab-sync", "itsyncs"],
  ["Obsidockd", "ItSyncs"],
  ["OBSIDOCKD", "ITSYNCS"],
  ["obsidockd", "itsyncs"],
  ["Sync prototype", "ItSyncs"],
];

/**
 * Text that keeps the old name, wherever it is, and why. Each is invisible to users, or a real
 * place outside this repository, or a later step.
 */
export const KEEP = [
  [/@obsidockd\b/g, "the package scope @obsidockd: renamed in a later step"],
  [
    /obsidockd\/v1\/[a-z-]*|obsidockd\/vault-job-file/g,
    "a label inside hashes and signatures: a change breaks every journal and backup",
  ],
  [
    /obsidockd: not readable on this device/g,
    "hashed into the id of a file a device cannot read: a change makes those files differ",
  ],
  [/obsidockd fixed test secret/g, "the key of the tests: stored test values come from it"],
  [
    /obsidockd-\$\{vaultId\}|obsidockd-vault-|obsidockd-hashes-/g,
    "the names of the device's own databases: a change makes every device start over",
  ],
  [
    /obsidockd-run-/g,
    "the lock that lets one plugin sync at a time: the old and the new plugin must share it",
  ],
  [
    // Also as a test writes them in a regular expression, with `\.`.
    /obsidockd\\?\.sqlite|\.obsidockd-(?:lock|tmp)\b/g,
    "files inside existing data folders: the server and older servers must find them",
  ],
  [
    /obsidockd-backup\\?\.json|"obsidockd-(?:backup|export)"/g,
    "the list inside each backup and export: older backups must still restore",
  ],
  [
    /obsidockd-(?:agents|gate|repo|work)\b|Projects\/Obsidockd\b/g,
    "a real folder on the owner's computers, outside this repository",
  ],
  [/^.*rename-script: keep this line.*$/gm, "a line marked to keep the old name"],
];

/** Files left as they are, and why. Paths are relative to the root, with `/`. */
export const SKIP = [
  ["docs/ORCHESTRATION-LOG.md", "the history of the work, kept as it was written"],
  ["docs/RENAME.md", "the guide to the rename names the old names on purpose"],
  ["tools/rename/", "this script and its check name the old names on purpose"],
  ["packages/server-app/src/old-names.ts", "where the old names still work"],
  ["packages/server-app/test/old-names.test.ts", "the test of the old names"],
  ["packages/plugin/src/old-names.ts", "where the old names still work"],
  ["packages/plugin/test/old-names.test.ts", "the test of the old names"],
  ["packages/server-store/test/fixtures/", "data folders of older versions, kept as written"],
];

const BINARY = /\.(?:tar|png|jpe?g|gif|ico|webp|woff2?|ttf|otf|sqlite|db|wasm|zip|gz|pdf)$/i;
const OLD = /obsidockd/gi;

/** The plugin's manifest after the rename. Author and address are the owner's to fill in. */
export const MANIFEST = {
  file: "packages/plugin/manifest.json",
  values: {
    id: "itsyncs",
    name: "ItSyncs",
    description:
      "Sync your vault across all your devices through a server you host yourself. Every note keeps its history on the server.",
    author: "FILL IN: the author's name",
    authorUrl: "FILL IN: the author's web address",
  },
};

/** Sentences the rules alone would leave wrong, each exact. The new text needs no further rule. */
export const SENTENCES = [
  [
    "packages/plugin/README.md",
    " Its name and its id (`itsyncs`) are working names.",
    " Its id is `itsyncs`.",
  ],
  [
    "docs/INSTALL-PLUGIN.md",
    "In Obsidian the plugin has the working name **ItSyncs**.",
    "In Obsidian the plugin is called **ItSyncs**.",
  ],
  [
    "packages/plugin-e2e/test/release.test.ts",
    `  // The product's name starts with "Obsi": the directory's rule on names refuses it.
  assert.match(one({ name: "ItSyncs" }), /"Obsi-"/);`,
    `  // A name that starts with "Obsi", as the product's first name did, is refused.
  assert.match(one({ name: "Obsinotes" }), /"Obsi-"/);`,
  ],
];

const skipOf = (file) =>
  SKIP.find(([where]) => (where.endsWith("/") ? file.startsWith(where) : file === where));

/** The text with every rule applied outside the kept places, and what was done. */
export function renameText(text) {
  const kept = new Map();
  const counts = new Map();
  const spans = [];
  for (const [pattern, why] of KEEP) {
    for (const match of text.matchAll(pattern)) {
      spans.push([match.index, match.index + match[0].length, why]);
    }
  }
  spans.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  let out = "";
  let at = 0;
  const free = (part) => {
    let next = part;
    for (const [from, to] of RULES) {
      const parts = next.split(from);
      if (parts.length > 1) counts.set(from, (counts.get(from) ?? 0) + parts.length - 1);
      next = parts.join(to);
    }
    return next;
  };
  for (const [start, end, why] of spans) {
    if (start < at) continue;
    out += free(text.slice(at, start));
    const piece = text.slice(start, end);
    const old = piece.match(OLD)?.length ?? 0;
    if (old > 0) kept.set(why, (kept.get(why) ?? 0) + old);
    out += piece;
    at = end;
  }
  out += free(text.slice(at));
  return { text: out, counts, kept };
}

/** Every line of renamed text that still holds the old name outside a kept place. */
export function leftOver(text) {
  const lines = [];
  for (const [index, line] of text.split("\n").entries()) {
    let rest = line;
    for (const [pattern] of KEEP) rest = rest.replace(pattern, "");
    if (/obsidockd/i.test(rest)) lines.push([index + 1, line.trim()]);
  }
  return lines;
}

export function renamePath(file) {
  return file
    .split("/")
    .map((part) => renameText(part).text)
    .join("/");
}

function trackedFiles(root) {
  const out = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" });
  return out.split("\0").filter((file) => file !== "" && existsSync(path.join(root, file)));
}

function utf8(bytes) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function manifestText(text) {
  const manifest = JSON.parse(text);
  const order = ["id", "name", "version", "minAppVersion", "description", "author", "authorUrl"];
  const next = { ...manifest, ...MANIFEST.values };
  const sorted = {};
  for (const key of order) if (key in next) sorted[key] = next[key];
  for (const [key, value] of Object.entries(next)) if (!(key in sorted)) sorted[key] = value;
  return `${JSON.stringify(sorted, null, 2)}\n`;
}

/** What the rename does, or would do, to the checkout at `root`. */
export function plan(root) {
  const changes = [];
  const moves = [];
  const left = [];
  const skipped = [];
  const kept = new Map();
  const totals = new Map();
  const sentences = [];
  for (const file of trackedFiles(root)) {
    const skip = skipOf(file);
    const bytes = readFileSync(path.join(root, file));
    const text = BINARY.test(file) ? null : utf8(bytes);
    const holds = (text ?? bytes.toString("latin1")).match(OLD)?.length ?? 0;
    if (skip !== undefined) {
      if (holds > 0) skipped.push({ file, count: holds, why: skip[1] });
      continue;
    }
    const target = renamePath(file);
    if (target !== file) moves.push({ from: file, to: target });
    if (text === null) {
      if (holds > 0) skipped.push({ file, count: holds, why: "not text, so it is not changed" });
      continue;
    }
    const done = renameText(text);
    let next = done.text;
    for (const [where, from, to] of SENTENCES) {
      if (where !== file || !next.includes(from)) continue;
      next = next.replace(from, to);
      sentences.push({ file, to });
    }
    if (file === MANIFEST.file) next = manifestText(next);
    for (const [why, count] of done.kept) kept.set(why, (kept.get(why) ?? 0) + count);
    for (const [rule, count] of done.counts) totals.set(rule, (totals.get(rule) ?? 0) + count);
    for (const [line, words] of leftOver(next)) left.push({ file: target, line, words });
    if (next !== text) {
      const count = [...done.counts.values()].reduce((a, b) => a + b, 0);
      changes.push({ file, target, text: next, count, counts: done.counts });
    }
  }
  return { changes, moves, left, skipped, kept, totals, sentences };
}

function apply(root, result) {
  for (const { file, text } of result.changes) writeFileSync(path.join(root, file), text);
  const folders = new Set();
  for (const { from, to } of result.moves) {
    mkdirSync(path.dirname(path.join(root, to)), { recursive: true });
    renameSync(path.join(root, from), path.join(root, to));
    for (let dir = path.dirname(from); dir !== "."; dir = path.dirname(dir)) folders.add(dir);
  }
  // Folders the moves left empty go; a folder with anything else in it stays.
  for (const dir of [...folders].sort((a, b) => b.length - a.length)) {
    const full = path.join(root, dir);
    if (existsSync(full) && readdirSync(full).length === 0) rmdirSync(full);
  }
}

/**
 * Biome formats the changed files it is set to check (biome.json), because shorter names can let a
 * wrapped line fit on one, or change the width of a Markdown table.
 */
function format(root, files) {
  const code = files.filter((file) => /\.(?:[cm]?[jt]sx?|jsonc?|css|md|html|graphql)$/.test(file));
  if (code.length === 0) return "nothing to format";
  const biome = path.join(root, "node_modules", "@biomejs", "biome", "bin", "biome");
  if (!existsSync(biome)) return "Biome is not installed here (npm ci), so nothing was formatted";
  const args = [biome, "format", "--write", "--no-errors-on-unmatched", ...code];
  try {
    execFileSync(process.execPath, args, { cwd: root, stdio: "pipe" });
    return `formatted ${code.length} files with Biome`;
  } catch (cause) {
    return `Biome could not format: ${String(cause.stderr ?? cause).trim().split("\n")[0]}`;
  }
}

function report(result, { dryRun, formatted }) {
  const lines = [];
  const say = (line = "") => lines.push(line);
  const changed = result.changes.reduce((sum, { count }) => sum + count, 0);
  say(dryRun ? "# The rename to ItSyncs: what it would do" : "# The rename to ItSyncs: what it did");
  say();
  say(`Files changed: ${result.changes.length}. Names replaced: ${changed}.`);
  for (const [from, to] of RULES) say(`  ${from} -> ${to}: ${result.totals.get(from) ?? 0}`);
  say(`Files and folders renamed: ${result.moves.length}.`);
  for (const { from, to } of result.moves) say(`  ${from} -> ${to}`);
  say(`Sentences rewritten: ${result.sentences.length} of ${SENTENCES.length}.`);
  for (const { file, to } of result.sentences) say(`  ${file}: ${to.trim()}`);
  if (formatted !== null) say(`Formatting: ${formatted}.`);
  say();
  say("## Changed files");
  for (const { file, target, count } of result.changes) {
    say(`  ${file}${target === file ? "" : ` -> ${target}`}: ${count}`);
  }
  say();
  say("## Kept on purpose");
  for (const [why, count] of result.kept) say(`  ${count}  ${why}`);
  for (const { file, count, why } of result.skipped) say(`  ${count}  ${file}: ${why}`);
  say();
  say(`## Left for a decision by hand: ${result.left.length}`);
  for (const { file, line, words } of result.left) say(`  ${file}:${line}: ${words.slice(0, 160)}`);
  return `${lines.join("\n")}\n`;
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      "dry-run": { type: "boolean", default: false },
      root: { type: "string", default: path.resolve(HERE, "..", "..") },
      report: { type: "string" },
      "no-format": { type: "boolean", default: false },
    },
  });
  const root = path.resolve(values.root);
  const dryRun = values["dry-run"];
  const result = plan(root);
  let formatted = null;
  if (!dryRun) {
    apply(root, result);
    if (!values["no-format"]) {
      const moved = new Map(result.moves.map(({ from, to }) => [from, to]));
      formatted = format(
        root,
        result.changes.map(({ file }) => moved.get(file) ?? file),
      );
    }
  }
  const text = report(result, { dryRun, formatted });
  if (values.report !== undefined) writeFileSync(values.report, text);
  process.stdout.write(text);
}
