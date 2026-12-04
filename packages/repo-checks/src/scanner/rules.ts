import { builtinModules } from "node:module";
import { code, type Token, tokenize } from "./tokenizer.js";

export interface Finding {
  line: number;
  rule: string;
  reason: string;
}

export interface Specifier {
  value: string;
  line: number;
}

const GLOBAL_OBJECTS = new Set(["globalThis", "global", "window", "self"]);
const NODE_BUILTINS = new Set(builtinModules);

export function isNodeBuiltin(spec: string): boolean {
  return spec.startsWith("node:") || NODE_BUILTINS.has(spec);
}

/** Splits a bare specifier into its package name. */
export function packageNameOf(spec: string): string {
  const parts = spec.split("/");
  return spec.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] as string);
}

export function parse(source: string): { all: Token[]; sig: Token[] } {
  const all = tokenize(source);
  return { all, sig: code(all) };
}

const isDot = (t: Token | undefined): boolean =>
  t?.kind === "punct" && (t.value === "." || t.value === "?.");
const isStr = (t: Token | undefined): t is Token => t?.kind === "string";
const isP = (t: Token | undefined, v: string): boolean => t?.kind === "punct" && t.value === v;

/** Every import, re-export, `require` and dynamic `import` whose specifier is a string literal. */
export function importSpecifiers(sig: readonly Token[]): Specifier[] {
  const out: Specifier[] = [];
  for (let i = 0; i < sig.length; i++) {
    const t = sig[i] as Token;
    if (t.kind !== "ident") continue;
    const next = sig[i + 1];
    if ((t.value === "import" || t.value === "from") && isStr(next) && !isDot(sig[i - 1])) {
      out.push({ value: next.value, line: next.line });
    } else if (
      (t.value === "import" || t.value === "require") &&
      isP(next, "(") &&
      isStr(sig[i + 2])
    ) {
      const lit = sig[i + 2] as Token;
      out.push({ value: lit.value, line: lit.line });
    }
  }
  return out;
}

/** B8: `import(` whose argument is not a string literal. */
export function nonLiteralDynamicImports(sig: readonly Token[]): Finding[] {
  const out: Finding[] = [];
  for (let i = 0; i < sig.length; i++) {
    const t = sig[i] as Token;
    if (t.kind === "ident" && t.value === "import" && isP(sig[i + 1], "(")) {
      const arg = sig[i + 2];
      const after = sig[i + 3];
      const literal = isStr(arg) && (isP(after, ")") || isP(after, ","));
      if (!literal) {
        out.push({
          line: t.line,
          rule: "B8",
          reason: "import( with an argument that is not a string literal",
        });
      }
    }
  }
  return out;
}

/**
 * Finds uses of the named globals. A global is a use when it is not a property of something else.
 * Reaching it through `globalThis.X` or `globalThis["X"]` is also a use, so a string cannot hide it.
 */
export function forbiddenGlobals(
  sig: readonly Token[],
  names: readonly string[],
  rule: string,
): Finding[] {
  const set = new Set(names);
  const out: Finding[] = [];
  for (let i = 0; i < sig.length; i++) {
    const t = sig[i] as Token;
    if (t.kind === "ident" && set.has(t.value)) {
      const prev = sig[i - 1];
      if (!isDot(prev)) out.push({ line: t.line, rule, reason: `forbidden identifier ${t.value}` });
      else if (sig[i - 2]?.kind === "ident" && GLOBAL_OBJECTS.has((sig[i - 2] as Token).value)) {
        out.push({
          line: t.line,
          rule,
          reason: `forbidden identifier ${t.value} reached through ${(sig[i - 2] as Token).value}`,
        });
      }
    } else if (
      isStr(t) &&
      t.quote !== "`" &&
      set.has(t.value) &&
      isP(sig[i - 1], "[") &&
      isP(sig[i + 1], "]")
    ) {
      const obj = sig[i - 2];
      if (obj?.kind === "ident" && GLOBAL_OBJECTS.has(obj.value)) {
        out.push({
          line: t.line,
          rule,
          reason: `forbidden identifier ${t.value} reached through ${obj.value}[...]`,
        });
      }
    }
  }
  return out;
}

/** Finds a member name in any position, and as a string inside brackets: `x["name"]`. */
export function forbiddenMembers(
  sig: readonly Token[],
  names: readonly string[],
  rule: string,
): Finding[] {
  const set = new Set(names);
  const out: Finding[] = [];
  for (let i = 0; i < sig.length; i++) {
    const t = sig[i] as Token;
    if (t.kind === "ident" && set.has(t.value)) {
      out.push({ line: t.line, rule, reason: `forbidden identifier ${t.value}` });
    } else if (
      isStr(t) &&
      t.quote !== "`" &&
      set.has(t.value) &&
      isP(sig[i - 1], "[") &&
      isP(sig[i + 1], "]")
    ) {
      const before = sig[i - 2];
      if (before && (before.kind === "ident" || isP(before, ")") || isP(before, "]"))) {
        out.push({
          line: t.line,
          rule,
          reason: `forbidden member ${t.value} reached through a string`,
        });
      }
    }
  }
  return out;
}

/** `Math.random`, as `Math.random` or `Math["random"]`. */
export function mathRandom(sig: readonly Token[]): Finding[] {
  const out: Finding[] = [];
  for (let i = 0; i < sig.length; i++) {
    const t = sig[i] as Token;
    const viaDot =
      t.kind === "ident" &&
      t.value === "random" &&
      isDot(sig[i - 1]) &&
      sig[i - 2]?.value === "Math";
    const viaStr =
      isStr(t) && t.value === "random" && isP(sig[i - 1], "[") && sig[i - 2]?.value === "Math";
    if (viaDot || viaStr)
      out.push({ line: t.line, rule: "B10", reason: "forbidden identifier Math.random" });
  }
  return out;
}

/** B8: `.constructor` property access. */
export function constructorAccess(sig: readonly Token[]): Finding[] {
  const out: Finding[] = [];
  for (let i = 0; i < sig.length; i++) {
    const t = sig[i] as Token;
    const viaDot = t.kind === "ident" && t.value === "constructor" && isDot(sig[i - 1]);
    const viaStr =
      isStr(t) &&
      t.value === "constructor" &&
      isP(sig[i - 1], "[") &&
      sig[i - 2] !== undefined &&
      !isP(sig[i - 2], "{") &&
      !isP(sig[i - 2], ",");
    if (viaDot || viaStr)
      out.push({ line: t.line, rule: "B8", reason: "forbidden .constructor property access" });
  }
  return out;
}

/** B11: `Number(`, `parseInt(` and `parseFloat(`. */
export function numberParsing(sig: readonly Token[]): Finding[] {
  const out: Finding[] = [];
  for (let i = 0; i < sig.length; i++) {
    const t = sig[i] as Token;
    if (t.kind !== "ident" || !isP(sig[i + 1], "(")) continue;
    if (
      t.value === "parseInt" ||
      t.value === "parseFloat" ||
      (t.value === "Number" && !isDot(sig[i - 1]))
    ) {
      out.push({ line: t.line, rule: "B11", reason: `forbidden call ${t.value}(` });
    }
  }
  return out;
}

/** B12: suppression comments. */
export function suppressionComments(all: readonly Token[]): Finding[] {
  const out: Finding[] = [];
  for (const t of all) {
    if (t.kind !== "comment") continue;
    const m = /@ts-(ignore|nocheck)\b/.exec(t.value);
    if (m) out.push({ line: t.line, rule: "B12", reason: `forbidden directive @ts-${m[1]}` });
  }
  return out;
}

/** B12: `declare global`. */
export function declareGlobal(sig: readonly Token[]): Finding[] {
  const out: Finding[] = [];
  for (let i = 0; i < sig.length; i++) {
    if (sig[i]?.value === "declare" && sig[i]?.kind === "ident" && sig[i + 1]?.value === "global") {
      out.push({
        line: (sig[i] as Token).line,
        rule: "B12",
        reason: "declare global is forbidden",
      });
    }
  }
  return out;
}

const VALUE_DECLARES = new Set([
  "const",
  "let",
  "var",
  "function",
  "class",
  "enum",
  "namespace",
  "module",
  "abstract",
]);

/** B12: `declare` of a value. Type-only declarations (`type`, `interface`) are allowed. */
export function declareValues(sig: readonly Token[]): Finding[] {
  const out: Finding[] = [];
  for (let i = 0; i < sig.length; i++) {
    const t = sig[i] as Token;
    if (t.kind === "ident" && t.value === "declare" && !isDot(sig[i - 1])) {
      const next = sig[i + 1];
      if (next?.kind === "ident" && VALUE_DECLARES.has(next.value)) {
        out.push({ line: t.line, rule: "B12", reason: `declare ${next.value} declares a value` });
      }
    }
  }
  return out;
}

/** B14: triple-slash directives. */
export function tripleSlash(all: readonly Token[]): Finding[] {
  const out: Finding[] = [];
  for (const t of all) {
    if (
      t.kind === "comment" &&
      /^\/\/\/\s*<(reference|amd-module|amd-dependency)\b/.test(t.value)
    ) {
      out.push({ line: t.line, rule: "B14", reason: "triple-slash directive" });
    }
  }
  return out;
}

export const B8_IDENTIFIERS = [
  "process",
  "Buffer",
  "require",
  "module",
  "__dirname",
  "__filename",
  "global",
  "globalThis",
  "electron",
  "window",
  "self",
  "eval",
  "Function",
  "Reflect",
];

export const B10_GLOBALS = [
  "Date",
  "performance",
  "setTimeout",
  "setInterval",
  "setImmediate",
  "queueMicrotask",
  "fetch",
  "crypto",
  "WeakRef",
  "FinalizationRegistry",
  "Intl",
];

export const B10_MEMBERS = [
  "localeCompare",
  "normalize",
  "toLocaleString",
  "toLocaleLowerCase",
  "toLocaleUpperCase",
];
