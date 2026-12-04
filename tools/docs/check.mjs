#!/usr/bin/env node
/**
 * Checks the guides against the product, so that a guide cannot say what the code does not do.
 *
 *   node tools/docs/check.mjs            checks, and lists what is wrong
 *   node tools/docs/check.mjs --write    writes docs/PROBLEM-CODES.md again from the word list, then checks
 *
 * What it checks:
 *   1. Every relative link leads to a file that is there, and every `#part` to a heading of it.
 *   2. Every setting named in the guides (ITSYNCS_...) is one the server reads
 *      (packages/server-app/src/config.ts), and docs/SETTINGS.md describes every one of them.
 *   3. Every `itsyncs` command in the guides is in the server's own list of commands
 *      (cli.ts, data-commands.ts), and docs/COMMANDS.md shows every one of them.
 *   4. docs/PROBLEM-CODES.md is exactly what the plugin's table of messages gives
 *      (specs/006-words/codes.md), and the troubleshooting page leads to it.
 *   5. No guide names the product's earlier name, but the page about the new name.
 *   6. Every guide can be found from docs/README.md.
 *
 * Exit code 0: nothing is wrong. 1: something is, and each place is listed.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const { values } = parseArgs({
  options: {
    root: { type: "string", default: path.resolve(HERE, "..", "..") },
    write: { type: "boolean", default: false },
  },
});
const ROOT = path.resolve(values.root);
const read = (name) => readFileSync(path.join(ROOT, name), "utf8").replaceAll("\r\n", "\n");
const there = (name) => existsSync(path.join(ROOT, name));

/** Pages in docs/ that are notes of the work, not guides. They are not part of the public copy. */
const NOT_GUIDES = new Set([
  "BUILD-PROMPT.md",
  "DEVICE-TEST-CHECKLIST.md",
  "HANDOFF.md",
  "ORCHESTRATION-LOG.md",
  "QC-REVIEW.md",
  "RELEASING.md",
  "RESEARCH.md",
  "TECH-STACK.md",
  "USER-PAIN-ANALYSIS.md",
]);
/** The one guide that names the earlier name, because it is about the new one. */
const ABOUT_THE_NAME = "docs/RENAME.md";
const INDEX = "docs/README.md";
const CODES_PAGE = "docs/PROBLEM-CODES.md";
const CODES_SOURCE = "specs/006-words/codes.md";

const guides = readdirSync(path.join(ROOT, "docs"))
  .filter((name) => name.endsWith(".md") && !NOT_GUIDES.has(name))
  .map((name) => `docs/${name}`)
  .sort();
/** Everything a reader of the repository's front page is led to. */
const pages = [
  "README.md",
  "SECURITY.md",
  "CHANGELOG.md",
  "TRY-IT.md",
  ...guides,
  "packages/server-app/README.md",
  "packages/plugin/README.md",
].filter(there);
/** Where settings and commands are checked: the guides, the front pages and the compose files. */
const productPages = [
  "README.md",
  "SECURITY.md",
  "CHANGELOG.md",
  ...guides,
  "compose.yaml",
  "compose.build.yaml",
].filter(there);

const problems = [];
const wrong = (file, line, text) => problems.push(`${file}${line > 0 ? `:${line}` : ""}: ${text}`);

// The page of messages is written first, so that the checks below read the new one.
if (values.write) {
  const made = codesPage();
  writeFileSync(path.join(ROOT, CODES_PAGE), made.text);
  console.log(`wrote ${CODES_PAGE}: ${made.count} messages.`);
}

// 1. Links.

/** The lines of a page, with the lines inside a code block marked. */
function linesOf(text) {
  let inCode = false;
  return text.split("\n").map((line) => {
    const fence = /^\s*(```|~~~)/.test(line);
    if (fence) inCode = !inCode;
    return { line, code: inCode || fence };
  });
}

/** The address GitHub gives to a heading. */
function slugOf(heading) {
  return heading
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[`*]/g, "")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
}

const slugs = new Map();
function slugsOf(file) {
  const known = slugs.get(file);
  if (known !== undefined) return known;
  const seen = new Map();
  const out = new Set();
  for (const { line, code } of linesOf(read(file))) {
    const heading = code ? null : /^#{1,6}\s+(.*?)\s*#*$/.exec(line);
    if (heading === null) continue;
    const slug = slugOf(heading[1]);
    const count = seen.get(slug) ?? 0;
    seen.set(slug, count + 1);
    out.add(count === 0 ? slug : `${slug}-${count}`);
  }
  slugs.set(file, out);
  return out;
}

const linked = new Map();
for (const file of pages) {
  const targets = new Set();
  linked.set(file, targets);
  for (const [index, { line, code }] of linesOf(read(file)).entries()) {
    if (code) continue;
    const plain = line.replace(/`[^`]*`/g, (span) => " ".repeat(span.length));
    for (const match of plain.matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
      const target = match[1];
      if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(target)) continue;
      const [to, part] = target.split("#");
      const dest = to === "" ? file : path.posix.normalize(path.posix.join(path.posix.dirname(file), decodeURI(to)));
      if (dest.startsWith("..") || !there(dest)) {
        wrong(file, index + 1, `the link to ${target} leads to no file`);
        continue;
      }
      targets.add(dest);
      if (part !== undefined && part !== "" && dest.endsWith(".md") && !slugsOf(dest).has(part)) {
        wrong(file, index + 1, `${dest} has no heading for #${part}`);
      }
    }
  }
}

// 2. Settings.

const config = read("packages/server-app/src/config.ts");
const knownBlock = /const KNOWN = \[([\s\S]*?)\] as const;/.exec(config);
const settings = new Set([...(knownBlock?.[1] ?? "").matchAll(/"(ITSYNCS_[A-Z_]+)"/g)].map((m) => m[1]));
if (settings.size === 0) wrong("packages/server-app/src/config.ts", 0, "the list KNOWN was not found");
for (const file of productPages) {
  for (const [index, line] of read(file).split("\n").entries()) {
    for (const match of line.matchAll(/\bITSYNCS_[A-Z][A-Z_]*[A-Z]\b/g)) {
      if (!settings.has(match[0])) wrong(file, index + 1, `${match[0]} is not a setting of the server`);
    }
  }
}
if (there("docs/SETTINGS.md")) {
  const page = read("docs/SETTINGS.md");
  for (const name of settings) {
    if (!page.includes(`\`${name}\``)) wrong("docs/SETTINGS.md", 0, `the setting ${name} is not described`);
  }
}

// 3. Commands.

const usage = [
  /const USAGE = `([\s\S]*?)`;/.exec(read("packages/server-app/src/cli.ts"))?.[1] ?? "",
  /export const DATA_USAGE = `([\s\S]*?)`;/.exec(read("packages/server-app/src/data-commands.ts"))?.[1] ?? "",
].join("\n");
const commands = new Set([...usage.matchAll(/^ {2}([a-z][a-z-]*)\b/gm)].map((m) => m[1]));
if (commands.size === 0) wrong("packages/server-app/src/cli.ts", 0, "the list of commands was not found");
const actionsBlock = /export const OWNER_ACTIONS = \[([\s\S]*?)\]/.exec(read("packages/server-app/src/owner-calls.ts"));
const actions = new Set([...(actionsBlock?.[1] ?? "").matchAll(/"([a-z-]+)"/g)].map((m) => m[1]));
/** The image's own short commands, and the tools of its shell that the guides use. */
const IN_THE_IMAGE = new Set(["setup-code", "reset-code", "sh", "rm"]);
for (const file of productPages) {
  for (const [index, { line, code }] of linesOf(read(file)).entries()) {
    const seen = [];
    // With Docker: docker exec itsyncs itsyncs <command>, or one of the image's short commands.
    for (const m of line.matchAll(/docker exec (?:-\S+ )*itsyncs ([a-z][\w-]*)(?: ([a-z][\w-]*))?(?: ([a-z][\w-]*))?/g)) {
      if (m[1] === "itsyncs") seen.push([m[2], m[3]]);
      else if (!IN_THE_IMAGE.has(m[1])) {
        wrong(file, index + 1, `"docker exec itsyncs ${m[1]}" is not a command of the image`);
      }
    }
    // In running text: `itsyncs <command>`. In a block of commands: a line that starts with it.
    // `itsyncs will not start: ...` is a message of the server, not a command.
    for (const m of line.matchAll(/`itsyncs ([a-z][a-z-]*)(?: ([a-z][a-z-]*))?/g)) {
      if (m[1] !== "will") seen.push([m[1], m[2]]);
    }
    const first = code ? /^\s*itsyncs ([a-z][a-z-]*)(?: ([a-z][a-z-]*))?/.exec(line) : null;
    if (first !== null && first[1] !== "will") seen.push([first[1], first[2]]);
    for (const m of line.matchAll(/cli\.js ([a-z][a-z-]*)/g)) seen.push([m[1], undefined]);
    for (const m of line.matchAll(/`action ([a-z][a-z-]*)/g)) seen.push(["action", m[1]]);
    for (const [command, kind] of seen) {
      if (command === undefined) continue;
      if (!commands.has(command)) wrong(file, index + 1, `"itsyncs ${command}" is not a command of the server`);
      else if (command === "action" && kind !== undefined && !actions.has(kind)) {
        wrong(file, index + 1, `"action ${kind}" is not an action of the server`);
      }
    }
  }
}
if (there("docs/COMMANDS.md")) {
  const page = read("docs/COMMANDS.md");
  for (const command of commands) {
    if (!page.includes(`\`${command}\``) && !page.includes(`\`${command} `)) {
      wrong("docs/COMMANDS.md", 0, `the command ${command} is not shown`);
    }
  }
}

// 4. The messages of the plugin.

/** docs/PROBLEM-CODES.md, as the table of the word list gives it. */
function codesPage() {
  const source = read(CODES_SOURCE);
  const table = /<!-- table: start[^>]*-->([\s\S]*?)<!-- table: end -->/.exec(source);
  if (table === null) throw new Error(`${CODES_SOURCE} has no table between its two marks`);
  const out = [
    "# Every message of the plugin",
    "",
    "<!-- Written by tools/docs/check.mjs --write from specs/006-words/codes.md. Do not change it by hand. -->",
    "",
    "The plugin never shows a bare code. For everything it reports, it shows a sentence that says what happened and what is kept, and a next step. This page lists them all, as the plugin shows them. File names and addresses in the list are examples.",
    "",
    "To find a message, search this page for a few of its words (Ctrl+F). The code in the last column is what you see under **Details for support**, and what to give when you [report a problem](GET-HELP.md).",
    "",
    "The problems people meet most have longer entries: [Troubleshooting](TROUBLESHOOTING.md).",
    "",
  ];
  const sections = [];
  const body = [];
  let count = 0;
  for (const line of table[1].split("\n")) {
    const heading = /^### (.*)$/.exec(line);
    if (heading !== null) {
      sections.push(heading[1]);
      if (body.length > 0) body.push("");
      body.push(`## ${heading[1]}`, "", "| The plugin says | Do this | Code |", "| --- | --- | --- |");
      continue;
    }
    const cells = line.startsWith("|") ? line.slice(1, line.lastIndexOf("|")).split(" | ").map((cell) => cell.trim()) : null;
    if (cells === null || cells.length !== 4 || cells[0] === "Code" || /^-+\|?/.test(cells[0])) continue;
    const [code, title, text, next] = cells;
    const says = title === "" ? text : `**${title}.** ${text}`;
    body.push(`| ${says} | ${next} | ${code} |`);
    count++;
  }
  out.push("On this page:", "", ...sections.map((name) => `- [${name}](#${slugOf(name)})`), "", ...body);
  return { text: `${out.join("\n").trimEnd()}\n`, count };
}

try {
  const made = codesPage();
  if (!there(CODES_PAGE)) wrong(CODES_PAGE, 0, "is not there. Run: node tools/docs/check.mjs --write");
  else if (read(CODES_PAGE) !== made.text) {
    wrong(CODES_PAGE, 0, `differs from ${CODES_SOURCE}. Run: node tools/docs/check.mjs --write`);
  }
  if (made.count === 0) wrong(CODES_SOURCE, 0, "no message was found in the table");
} catch (cause) {
  wrong(CODES_SOURCE, 0, cause.message);
}
if (there("docs/TROUBLESHOOTING.md") && !linked.get("docs/TROUBLESHOOTING.md")?.has(CODES_PAGE)) {
  wrong("docs/TROUBLESHOOTING.md", 0, `does not lead to ${CODES_PAGE}`);
}

// 5. The earlier name. Written in two parts, so that a rename of the source leaves this line alone.
const earlier = new RegExp(`${["obsi", "dockd"].join("")}|${["sync", "prototype"].join(" ")}`, "i");
for (const file of productPages) {
  if (file === ABOUT_THE_NAME) continue;
  for (const [index, line] of read(file).split("\n").entries()) {
    if (earlier.test(line)) wrong(file, index + 1, "names the product's earlier name");
  }
}

// 6. Every guide is listed on the front page of the guides.
const fromIndex = linked.get(INDEX) ?? new Set();
for (const file of guides) {
  if (file !== INDEX && !fromIndex.has(file)) wrong(INDEX, 0, `does not list ${file}`);
}

if (problems.length === 0) {
  console.log(
    `docs check: ${pages.length} pages, ${settings.size} settings, ${commands.size} commands: nothing is wrong.`,
  );
} else {
  console.log(`docs check: ${problems.length} places are wrong:`);
  for (const line of problems) console.log(`  ${line}`);
  process.exitCode = 1;
}
