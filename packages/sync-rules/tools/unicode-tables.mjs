/**
 * Makes `src/unicode-tables.ts` from the official Unicode Character Database, and checks the built
 * rules against the official normalization test. The path rules never ask the running JavaScript
 * engine about Unicode, so a key is the same on every engine, today and later (specs/004-path-rules).
 *
 *   node packages/sync-rules/tools/unicode-tables.mjs make  <folder with the UCD files>
 *   node packages/sync-rules/tools/unicode-tables.mjs check <folder with the UCD files>
 *
 * The folder holds the files named in `SOURCES`, as downloaded from
 * https://www.unicode.org/Public/17.0.0/ucd/ . Their SHA-256 is checked first: other bytes stop the
 * run. `check` needs `npm run build` first.
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { argv, exit, stdout } from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

const VERSION = "17.0.0";
const SOURCES = {
  "UnicodeData.txt": "2e1efc1dcb59c575eedf5ccae60f95229f706ee6d031835247d843c11d96470c",
  "CaseFolding.txt": "ff8d8fefbf123574205085d6714c36149eb946d717a0c585c27f0f4ef58c4183",
  "CompositionExclusions.txt": "2f239196ef3b5b61db5cc476e9bd80f534d15aa1b74e1be1dea5d042a344c85f",
  "DerivedCoreProperties.txt": "24c7fed1195c482faaefd5c1e7eb821c5ee1fb6de07ecdbaa64b56a99da22c08",
  "NormalizationTest.txt": "5019ffd530751a741900c849c0e010332f142a3612234639bd200b82138a87db",
};

const here = dirname(fileURLToPath(import.meta.url));
const [mode, folder] = argv.slice(2);
if ((mode !== "make" && mode !== "check") || folder === undefined) {
  stdout.write("usage: unicode-tables.mjs make|check <folder with the UCD files>\n");
  exit(2);
}

function source(name) {
  const bytes = readFileSync(join(folder, name));
  const hash = createHash("sha256").update(bytes).digest("hex");
  if (hash !== SOURCES[name]) {
    stdout.write(`${name}: SHA-256 is ${hash}, not the recorded ${SOURCES[name]}\n`);
    exit(2);
  }
  return bytes.toString("utf8");
}

/** The data lines of a UCD file, each as its fields, without comments. */
function rows(text) {
  const out = [];
  for (const line of text.split("\n")) {
    const data = line.split("#")[0].trim();
    if (data !== "") out.push(data.split(";").map((field) => field.trim()));
  }
  return out;
}

const hex = (point) => point.toString(16).toUpperCase();
const points = (text) => text.split(" ").map((each) => Number.parseInt(each, 16));

/** Sorted code points as `A-B` ranges and single points. */
function ranges(sorted) {
  const out = [];
  let from = null;
  let to = null;
  for (const point of sorted) {
    if (to !== null && point === to + 1) {
      to = point;
      continue;
    }
    if (from !== null) out.push(from === to ? hex(from) : `${hex(from)}-${hex(to)}`);
    from = point;
    to = point;
  }
  if (from !== null) out.push(from === to ? hex(from) : `${hex(from)}-${hex(to)}`);
  return out.join(";");
}

function make() {
  const data = rows(source("UnicodeData.txt"));
  const excluded = new Set(
    rows(source("CompositionExclusions.txt")).map(([point]) => points(point)[0]),
  );
  const classOf = new Map();
  const marks = [];
  const raw = new Map();
  for (const fields of data) {
    const point = Number.parseInt(fields[0], 16);
    const combining = Number.parseInt(fields[3], 10);
    if (combining !== 0) classOf.set(point, combining);
    if (fields[2].startsWith("M")) marks.push(point);
    // A decomposition with a tag, like <compat>, is not a canonical one.
    if (fields[5] !== "" && !fields[5].startsWith("<")) raw.set(point, points(fields[5]));
  }
  const decompositions = [];
  for (const [point, parts] of raw) {
    // Composed again: a pair that is not excluded, and whose first part starts a character.
    const composes =
      parts.length === 2 && !excluded.has(point) && !classOf.has(point) && !classOf.has(parts[0]);
    decompositions.push(`${hex(point)}${composes ? "=" : ">"}${parts.map(hex).join(" ")}`);
  }
  const byClass = new Map();
  for (const [point, combining] of classOf) {
    if (!byClass.has(combining)) byClass.set(combining, []);
    byClass.get(combining).push(point);
  }
  const classes = [...byClass]
    .sort(([a], [b]) => a - b)
    .map(([combining, list]) => `${combining}:${ranges(list.sort((a, b) => a - b))}`);
  const folds = [];
  for (const [point, status, mapping] of rows(source("CaseFolding.txt"))) {
    // C and F together are the full case folding. S is the simple one, T is for Turkic languages.
    if (status === "C" || status === "F") folds.push(`${point}:${mapping}`);
  }
  const ignorable = [];
  for (const [range, property] of rows(source("DerivedCoreProperties.txt"))) {
    if (property !== "Default_Ignorable_Code_Point") continue;
    const [from, to = from] = range.split("..").map((each) => Number.parseInt(each, 16));
    for (let point = from; point <= to; point++) ignorable.push(point);
  }
  const lines = [
    "/**",
    ` * Tables of the Unicode Character Database ${VERSION}, made by \`tools/unicode-tables.mjs\`.`,
    " * Do not edit by hand, and do not make them again from another Unicode version without a",
    " * conversion of every stored key (specs/004-path-rules, rule 12).",
    " *",
    " * Source: https://www.unicode.org/Public/17.0.0/ucd/ (UnicodeData.txt, CaseFolding.txt,",
    " * CompositionExclusions.txt, DerivedCoreProperties.txt). Copyright © 1991-2026 Unicode, Inc.",
    " * Used under the Unicode License V3, see `unicode/LICENSE-UNICODE.txt` of this package.",
    " */",
    "",
    `export const UNICODE_VERSION = "${VERSION}";`,
    "",
    "/** `point=a b`: decomposes to a and b, and they compose again. `point>a b`: decomposes only. */",
    `export const DECOMPOSITIONS =\n  "${decompositions.join(";")}";`,
    "",
    "/** `class:ranges`, for every canonical combining class that is not zero. */",
    `export const COMBINING_CLASSES =\n  "${classes.join("|")}";`,
    "",
    "/** `point:folded`, the full case folding (statuses C and F). */",
    `export const CASE_FOLDS =\n  "${folds.join(";").replaceAll("; ", ";")}";`,
    "",
    "/** Default_Ignorable_Code_Point: what no reader sees. */",
    `export const IGNORABLE =\n  "${ranges(ignorable.sort((a, b) => a - b))}";`,
    "",
    "/** General category M: marks that belong to the letter before them. */",
    `export const MARKS =\n  "${ranges(marks.sort((a, b) => a - b))}";`,
    "",
  ];
  const target = join(here, "..", "src", "unicode-tables.ts");
  writeFileSync(target, lines.join("\n"));
  stdout.write(
    `${target}: ${raw.size} decompositions, ${classOf.size} combining classes, ${folds.length} folds, ` +
      `${ignorable.length} ignorable, ${marks.length} marks\n`,
  );
}

async function check() {
  const built = pathToFileURL(join(here, "..", "dist", "src", "unicode.js")).href;
  const { toNfc, toNfd, UNICODE_VERSION } = await import(built);
  if (UNICODE_VERSION !== VERSION) {
    stdout.write(`the built tables are of Unicode ${UNICODE_VERSION}, not ${VERSION}\n`);
    exit(1);
  }
  const text = (field) => String.fromCodePoint(...points(field));
  let lines = 0;
  let wrong = 0;
  const named = new Set();
  let inPartOne = false;
  for (const line of source("NormalizationTest.txt").split("\n")) {
    if (line.startsWith("@Part")) inPartOne = line.startsWith("@Part1");
    const data = line.split("#")[0].trim();
    if (data === "" || data.startsWith("@")) continue;
    const [c1, c2, c3, c4, c5] = data.split(";").slice(0, 5).map(text);
    if (inPartOne) named.add(c1);
    lines++;
    const good =
      [c1, c2, c3].every((each) => toNfc(each) === c2 && toNfd(each) === c3) &&
      [c4, c5].every((each) => toNfc(each) === c4 && toNfd(each) === c5);
    if (!good) {
      wrong++;
      if (wrong <= 10) stdout.write(`wrong: ${data}\n`);
    }
  }
  // Every code point the first part does not name is its own normal form.
  let others = 0;
  for (let point = 0; point <= 0x10ffff; point++) {
    if (point >= 0xd800 && point <= 0xdfff) continue;
    const one = String.fromCodePoint(point);
    if (named.has(one)) continue;
    others++;
    if (toNfc(one) !== one || toNfd(one) !== one) {
      wrong++;
      if (wrong <= 10) stdout.write(`wrong: ${hex(point)} is not its own normal form\n`);
    }
  }
  stdout.write(
    `NormalizationTest ${VERSION}: ${lines} lines, ${others} other code points, ${wrong} wrong\n`,
  );
  exit(wrong === 0 ? 0 : 1);
}

if (mode === "make") make();
else await check();
