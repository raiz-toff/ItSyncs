#!/usr/bin/env node
/**
 * For the move to the catalogs (specs/010-languages, section 8, step 3): prints, for every
 * `plural(n, one, other)` and `many(n, one, other)` call, the ICU text that replaces it. It writes no
 * file: the person who moves a text chooses its id and its note.
 *
 *   node tools/i18n/plurals.mjs [folder …]     (default: every folder of the inventory)
 *
 * `plural` picks its first text for exactly 1. When that text shows the number ("{n} file"), it is
 * the grammar form "one"; when it does not ("Remove the copy"), it means exactly one and becomes
 * "=1", so Russian 21 does not get it.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AREAS, sourceFiles } from "./check.mjs";
import { scanFile } from "./scan.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** ICU text for one `plural` pair. `name` is the value's name in the message. */
export function pluralToIcu(one, other, name = "n") {
  // An apostrophe is text in ICU unless a brace or # follows it, so "can't" stays as it is.
  const quote = (text) => text.replace(/'(?=[{}#])/g, "''").replace(/#/g, "'#'");
  const body = (text) => quote(text).replaceAll(`{${name}}`, "#");
  const exact = !one.includes(`{${name}}`);
  return `{${name}, plural, ${exact ? "=1" : "one"} {${body(one)}} other {${body(other)}}}`;
}

function argsOf(tokens, open) {
  const args = [];
  let current = [];
  let depth = 0;
  for (let i = open + 1; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.kind === "punct" && "([{".includes(t.value)) depth += 1;
    if (t.kind === "punct" && ")]}".includes(t.value)) {
      if (depth === 0) {
        args.push(current);
        return args;
      }
      depth -= 1;
    }
    if (t.kind === "punct" && t.value === "," && depth === 0) {
      args.push(current);
      current = [];
    } else if (t.kind !== "comment") current.push(t);
  }
  return args;
}

const textOf = (arg) => {
  if (arg.length !== 1) return null;
  const t = arg[0];
  if (t.kind === "string") return t.value;
  if (t.kind === "template" && t.exprs.length === 0) return t.quasis[0];
  return null;
};

export function pluralsIn(file, source) {
  const out = [];
  const visit = (tokens) => {
    for (let i = 0; i < tokens.length; i += 1) {
      const t = tokens[i];
      if (t.kind === "template") for (const e of t.exprs) visit(e);
      if (t.kind === "jsx") continue;
      if (t.kind !== "ident" || (t.value !== "plural" && t.value !== "many")) continue;
      if (tokens[i + 1]?.value !== "(" || tokens[i - 1]?.value === "function") continue;
      const args = argsOf(tokens, i + 1);
      const one = textOf(args[1] ?? []);
      let other = textOf(args[2] ?? []);
      if (t.value === "many" && args.length === 2 && one !== null) other = `${one}s`;
      if (one === null || other === null) {
        out.push({ file, line: t.line, icu: null, why: "a text is not a plain string: move it by hand" });
        continue;
      }
      // many(n, "file") counts without "{n}" in its text: the number is written before it.
      const name = "n";
      const withNumber = (s) => (t.value === "many" && !s.includes("{n}") ? `{n} ${s}` : s);
      out.push({ file, line: t.line, icu: pluralToIcu(withNumber(one), withNumber(other), name), one, other });
    }
  };
  visit(scanFile(source, { jsx: file.endsWith(".tsx") }).tokens);
  return out;
}

function main(argv) {
  const dirs = argv.length > 0 ? argv : Object.values(AREAS).flat();
  let n = 0;
  for (const dir of dirs) {
    for (const file of sourceFiles(dir)) {
      const rel = path.relative(ROOT, file).replaceAll("\\", "/");
      for (const p of pluralsIn(rel, readFileSync(file, "utf8"))) {
        n += 1;
        console.log(`${p.file}:${p.line}`);
        console.log(p.icu === null ? `  ! ${p.why}` : `  ${p.icu}`);
      }
    }
  }
  console.log(`${n} plural calls`);
  return 0;
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
