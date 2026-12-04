#!/usr/bin/env node
/**
 * The check of texts and languages (specs/010-languages, section 5). Run `npm run build` first: it
 * reads the compiled catalogs of `packages/ui/dist/src/i18n`.
 *
 *   node tools/i18n/check.mjs                 catalogs, translations, unused texts, and the files
 *                                             already moved to the catalogs. Fails on an error.
 *   node tools/i18n/check.mjs --verbose       also each untranslated text by language
 *   node tools/i18n/check.mjs --inventory [--out FILE.md]
 *                                             counts every text of the plugin, the admin page and the
 *                                             server, and lists every sentence glued from pieces.
 *
 * Errors: a translation that can't be read, names a value the English text lacks, misses a plural
 * form its language needs, or has an id no English text has; an English text that can't be read or
 * has no note for translators; a text in a moved file that is not in a catalog, or a sentence glued
 * there. Warnings: texts a language has not translated yet; texts no code uses.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { findTexts } from "./texts.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const rel = (file) => path.relative(ROOT, file).replaceAll("\\", "/");

/** Where the texts of each product live, for the inventory. */
export const AREAS = {
  plugin: ["packages/ui/src", "packages/plugin/src", "packages/plugin/obsidian", "packages/obsidian-host/src"],
  admin: ["packages/admin-web/src", "packages/ui-admin/src"],
  server: ["packages/server-app/src"],
};
const SKIP_DIRS = new Set(["node_modules", "dist", "testing", "test", "i18n"]);

/** The parts of the ground itself: not screens, so not checked as moved files. */
const GROUND = /^packages\/ui\/src\/i18n\/(catalog|formats|index|locale|message|pseudo|registry|translator)\.ts$|^packages\/ui\/src\/i18n\/lang\//;

export function sourceFiles(dir, skip = SKIP_DIRS) {
  const out = [];
  const visit = (d) => {
    if (!existsSync(d)) return;
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) {
        if (!skip.has(entry.name)) visit(full);
      } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.d\.ts$|\.test\.tsx?$/.test(entry.name)) {
        out.push(full);
      }
    }
  };
  visit(path.join(ROOT, dir));
  return out.sort();
}

function allSources() {
  const out = new Set();
  for (const pkg of readdirSync(path.join(ROOT, "packages"))) {
    for (const sub of ["src", "obsidian"]) {
      for (const f of sourceFiles(`packages/${pkg}/${sub}`, new Set(["node_modules", "dist"]))) out.add(f);
    }
  }
  return [...out].sort();
}

// ---------------------------------------------------------------------------------------------
// Inventory

const RULE_NAMES = {
  "two-forms": "plural(n, one, other): two forms only",
  "inline-plural": "n === 1 ? word : words, by hand",
  fragment: "a piece of a sentence chosen in code",
  concat: "texts joined with +",
  "jsx-mix": "text and {values} side by side in markup",
  number: "a number in a sentence, no plural form",
  "english-format": "a date, size or number written the English way",
  pieces: "only values side by side",
  join: "texts joined with a separator",
  "raw-text": "a text not in a catalog",
};
const SEVERITY = { high: 0, medium: 1, low: 2 };

function inventory(outFile) {
  const rows = [];
  const glue = [];
  const formats = new Map();
  for (const [area, dirs] of Object.entries(AREAS)) {
    for (const dir of dirs) {
      const row = { area, dir, files: 0, ui: 0, log: 0, error: 0, kinds: {}, glue: 0 };
      for (const file of sourceFiles(dir)) {
        const found = findTexts(rel(file), readFileSync(file, "utf8"));
        row.files += 1;
        for (const t of found.texts) {
          row[t.where] += 1;
          if (t.where === "ui") row.kinds[t.kind] = (row.kinds[t.kind] ?? 0) + 1;
        }
        for (const g of found.glue) glue.push({ area, ...g });
        row.glue += found.glue.length;
        for (const [name, n] of found.formats) {
          const key = `${area} ${name}`;
          formats.set(key, (formats.get(key) ?? 0) + n);
        }
      }
      rows.push(row);
    }
  }
  glue.sort((a, b) => SEVERITY[a.severity] - SEVERITY[b.severity] || a.file.localeCompare(b.file) || a.line - b.line);

  const kinds = ["constant", "template", "plural", "fragment", "jsx-text", "jsx-attr"];
  const md = [];
  md.push("# Inventory of texts", "");
  md.push(
    "Made by `node tools/i18n/check.mjs --inventory`. Found by reading the source, not by running it: a",
    "heuristic, so a count can be off by a few in either direction. `ui` is a text a person sees on a",
    "screen; `log` a line of a log or the command line; `error` the message of an exception.",
    "",
  );
  md.push(`| area | folder | files | ui texts | ${kinds.join(" | ")} | log | error | glued |`);
  md.push(`|---|---|---|---|${kinds.map(() => "---").join("|")}|---|---|---|`);
  const total = { files: 0, ui: 0, log: 0, error: 0, glue: 0, kinds: {} };
  for (const r of rows) {
    md.push(
      `| ${r.area} | \`${r.dir}\` | ${r.files} | ${r.ui} | ${kinds.map((k) => r.kinds[k] ?? 0).join(" | ")} | ${r.log} | ${r.error} | ${r.glue} |`,
    );
    for (const k of ["files", "ui", "log", "error", "glue"]) total[k] += r[k];
    for (const k of kinds) total.kinds[k] = (total.kinds[k] ?? 0) + (r.kinds[k] ?? 0);
  }
  md.push(
    `| **all** | | ${total.files} | ${total.ui} | ${kinds.map((k) => total.kinds[k]).join(" | ")} | ${total.log} | ${total.error} | ${total.glue} |`,
    "",
  );
  md.push("## Formatting calls", "", "| area | call | sites |", "|---|---|---|");
  for (const [key, n] of [...formats].sort()) {
    const [area, name] = key.split(" ");
    md.push(`| ${area} | \`${name}\` | ${n} |`);
  }
  md.push("", "## Glued sentences by rule", "", "| rule | what | high | medium | low |", "|---|---|---|---|---|");
  for (const [rule, what] of Object.entries(RULE_NAMES)) {
    const of = (s) => glue.filter((g) => g.rule === rule && g.severity === s).length;
    if (of("high") + of("medium") + of("low") > 0) md.push(`| ${rule} | ${what} | ${of("high")} | ${of("medium")} | ${of("low")} |`);
  }
  md.push("", "## Every glued sentence", "", "| # | severity | rule | file:line | text |", "|---|---|---|---|---|");
  glue.forEach((g, i) => {
    const text = g.text.replaceAll("|", "\\|").replaceAll("\n", "⏎").slice(0, 160);
    md.push(`| ${i + 1} | ${g.severity} | ${g.rule} | \`${g.file}:${g.line}\` | ${text} |`);
  });
  const report = `${md.join("\n")}\n`;
  if (outFile !== null) writeFileSync(path.resolve(outFile), report);
  const summary = rows.map((r) => `${r.dir}: ${r.ui} ui texts, ${r.log} log, ${r.error} error, ${r.glue} glued`);
  console.log(summary.join("\n"));
  console.log(
    `all: ${total.files} files, ${total.ui} ui texts, ${total.log} log, ${total.error} error, ${glue.length} glued (high ${glue.filter((g) => g.severity === "high").length}, medium ${glue.filter((g) => g.severity === "medium").length}, low ${glue.filter((g) => g.severity === "low").length})`,
  );
  if (outFile !== null) console.log(`written: ${outFile}`);
  return 0;
}

// ---------------------------------------------------------------------------------------------
// The check

async function loadGround() {
  const index = path.join(ROOT, "packages/ui/dist/src/i18n/index.js");
  if (!existsSync(index)) {
    console.error("The compiled texts are missing. Run this first:  npm run build");
    process.exit(2);
  }
  return import(pathToFileURL(index).href);
}

function pluralNodes(parts, out = []) {
  for (const part of parts) {
    if (typeof part === "string" || part.kind === "pound" || part.kind === "arg") continue;
    if (part.kind === "plural") {
      out.push(part);
      for (const body of [...part.exact.values(), ...part.forms.values()]) pluralNodes(body, out);
    } else for (const body of part.cases.values()) pluralNodes(body, out);
  }
  return out;
}

export async function check({ verbose = false, ground = null, sources = null } = {}) {
  const g = ground ?? (await loadGround());
  const errors = [];
  const warnings = [];
  const english = new Map();

  for (const catalog of g.CATALOGS) {
    for (const [key, m] of Object.entries(catalog.messages)) {
      const at = `${catalog.file} ${catalog.exportName}.${key}`;
      if (english.has(m.id)) errors.push(`${at}: the id ${m.id} is used twice`);
      english.set(m.id, { ...m, catalog, key });
      if (!m.id.startsWith(`${catalog.area}.`)) errors.push(`${at}: the id ${m.id} does not start with "${catalog.area}."`);
      if (m.where.trim().length < 10) errors.push(`${at}: no note for translators that says where it is shown`);
      try {
        const parts = g.parseMessage(m.text);
        for (const p of pluralNodes(parts)) {
          if (!p.forms.has("one") && !p.exact.has(1)) warnings.push(`${at}: {${p.name}, plural} has no "one" form`);
        }
      } catch (e) {
        errors.push(`${at}: ${e.message}`);
      }
    }
  }

  for (const t of g.TRANSLATIONS) {
    let categories = null;
    try {
      categories = new Set(new Intl.PluralRules(t.locale).resolvedOptions().pluralCategories);
    } catch {
      errors.push(`${t.locale}: the runtime does not know this language's plural rules`);
    }
    const missing = [];
    for (const [id, m] of english) if (t.messages[id] === undefined) missing.push(`${id} (${m.catalog.exportName}.${m.key})`);
    for (const [id, raw] of Object.entries(t.messages)) {
      const at = `${t.locale} ${id}`;
      const own = english.get(id);
      if (own === undefined) {
        errors.push(`${at}: no English text has this id (removed or renamed?)`);
        continue;
      }
      let parts;
      try {
        parts = g.parseMessage(raw);
      } catch (e) {
        errors.push(`${at}: ${e.message}`);
        continue;
      }
      const theirs = g.argumentsOf(parts);
      const ours = g.argumentsOf(g.parseMessage(own.text));
      for (const name of theirs.keys()) {
        if (!ours.has(name)) errors.push(`${at}: {${name}} is not in the English text`);
      }
      for (const [name, how] of ours) {
        if (!theirs.has(name) && how !== "plural" && how !== "select") {
          warnings.push(`${at}: {${name}} of the English text is not used`);
        }
      }
      if (categories !== null) {
        for (const p of pluralNodes(parts)) {
          // A form is lacking unless =N texts cover every whole number of it: =1 covers "one" in
          // German, where "one" is 1 alone, and not in Russian, where 21 is "one" too.
          const rules = new Intl.PluralRules(t.locale);
          const covered = (c) => {
            const numbers = [];
            for (let n = 0; n <= 1000; n += 1) if (rules.select(n) === c) numbers.push(n);
            return numbers.length > 0 && numbers.every((n) => p.exact.has(n));
          };
          const lacks = [...categories].filter((c) => c !== "other" && !p.forms.has(c) && !covered(c));
          if (lacks.length > 0) errors.push(`${at}: {${p.name}, plural} lacks ${lacks.join(", ")}, which ${t.locale} needs`);
          const extra = [...p.forms.keys()].filter((c) => !categories.has(c));
          if (extra.length > 0) warnings.push(`${at}: {${p.name}, plural} has ${extra.join(", ")}, which ${t.locale} never uses`);
        }
      }
    }
    const share = english.size === 0 ? 100 : Math.round((100 * (english.size - missing.length)) / english.size);
    if (missing.length > 0) {
      warnings.push(`${t.locale}: ${missing.length} of ${english.size} texts not translated yet (${share}% done); they show in English`);
      if (verbose) for (const m of missing) warnings.push(`${t.locale}: not translated: ${m}`);
    }
  }

  // Texts no code uses, and moved files that still hold texts of their own.
  const files = sources ?? allSources();
  const code = files.map((f) => ({ file: rel(f), text: readFileSync(f, "utf8") }));
  for (const catalog of g.CATALOGS) {
    const users = code.filter((c) => c.file !== catalog.file && c.text.includes(catalog.exportName));
    if (users.some((c) => new RegExp(`\\b${catalog.exportName}\\s*\\[`).test(c.text))) {
      warnings.push(`${catalog.exportName}: read with [ ] somewhere, so unused texts can't be found`);
      continue;
    }
    for (const key of Object.keys(catalog.messages)) {
      const used = users.some((c) => new RegExp(`\\b${catalog.exportName}\\.${key}\\b`).test(c.text));
      if (!used) warnings.push(`${catalog.file}: ${catalog.exportName}.${key} is not used by any code`);
    }
  }
  const catalogFiles = new Set(g.CATALOGS.map((c) => c.file));
  let moved = 0;
  for (const { file, text } of code) {
    if (GROUND.test(file) || catalogFiles.has(file)) continue;
    const importsGround = /from\s+["'][^"']*i18n[^"']*["']/.test(text) || file.startsWith("packages/ui/src/i18n/");
    if (!importsGround) continue;
    moved += 1;
    const found = findTexts(file, text);
    for (const t of found.texts) {
      if (t.where === "ui") errors.push(`${file}:${t.line}: a text that is not in a catalog: ${JSON.stringify(t.text)}`);
    }
    for (const gl of found.glue) {
      const line = `${file}:${gl.line}: glued (${gl.rule}): ${gl.text}`;
      if (gl.severity === "low") warnings.push(line);
      else errors.push(line);
    }
  }
  return { errors, warnings, texts: english.size, languages: g.TRANSLATIONS.length, moved };
}

async function main(argv) {
  if (argv.includes("--inventory")) {
    const at = argv.indexOf("--out");
    return inventory(at === -1 ? null : argv[at + 1]);
  }
  const result = await check({ verbose: argv.includes("--verbose") });
  for (const w of result.warnings) console.log(`warning: ${w}`);
  for (const e of result.errors) console.log(`error: ${e}`);
  console.log(
    `i18n: ${result.texts} texts, ${result.languages} languages, ${result.moved} moved files; ${result.errors.length} errors, ${result.warnings.length} warnings`,
  );
  return result.errors.length === 0 ? 0 : 1;
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
