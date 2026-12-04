/**
 * A small JavaScript and TypeScript tokenizer. It separates code from comments, strings and
 * template text, so a rule can look at identifiers without being fooled by prose, and without
 * missing a real use hidden behind a string or a template substitution.
 */
export type TokenKind = "ident" | "punct" | "string" | "template" | "number" | "regex" | "comment";

export interface Token {
  kind: TokenKind;
  /** Identifier name, punctuation, string contents without quotes, template text, or comment text. */
  value: string;
  /** For strings, the quote character used. */
  quote?: string;
  /** Offset of the first character. */
  start: number;
  /** One-based line of the first character. */
  line: number;
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "typeof",
  "instanceof",
  "in",
  "of",
  "new",
  "delete",
  "void",
  "throw",
  "case",
  "do",
  "else",
  "yield",
  "await",
]);

const ID_START = /[\p{ID_Start}$_]/u;
const ID_PART = /[\p{ID_Continue}$‌‍]/u;

export function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  const lineStarts = [0];
  for (let k = 0; k < source.length; k++) if (source[k] === "\n") lineStarts.push(k + 1);
  let lineIdx = 0;
  const lineAt = (offset: number): number => {
    while (lineIdx + 1 < lineStarts.length && (lineStarts[lineIdx + 1] as number) <= offset) {
      lineIdx++;
    }
    return lineIdx + 1;
  };
  const push = (kind: TokenKind, value: string, start: number, quote?: string): void => {
    const t: Token = { kind, value, start, line: lineAt(start) };
    if (quote !== undefined) t.quote = quote;
    tokens.push(t);
  };
  /** Previous token that is not a comment. */
  const prevCode = (): Token | undefined => {
    for (let k = tokens.length - 1; k >= 0; k--) {
      const t = tokens[k] as Token;
      if (t.kind !== "comment") return t;
    }
    return undefined;
  };
  // 't' marks a template substitution, 'b' an ordinary brace.
  const stack: ("t" | "b")[] = [];
  let i = 0;
  if (source.startsWith("#!")) {
    while (i < source.length && source[i] !== "\n") i++;
  }

  /** Scans template text from `from`, which is just after a backtick or a closing brace. */
  const scanTemplate = (from: number): void => {
    let j = from;
    while (j < source.length) {
      const c = source[j];
      if (c === "\\") j += 2;
      else if (c === "`") {
        push("template", source.slice(from, j), from, "`");
        i = j + 1;
        return;
      } else if (c === "$" && source[j + 1] === "{") {
        push("template", source.slice(from, j), from, "`");
        push("punct", "${", j);
        stack.push("t");
        i = j + 2;
        return;
      } else j++;
    }
    push("template", source.slice(from), from, "`");
    i = source.length;
  };

  while (i < source.length) {
    const c = source[i] as string;
    const n = source[i + 1];
    if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === " " || c === "﻿") {
      i++;
    } else if (c === "/" && n === "/") {
      const start = i;
      while (i < source.length && source[i] !== "\n") i++;
      push("comment", source.slice(start, i), start);
    } else if (c === "/" && n === "*") {
      const start = i;
      const end = source.indexOf("*/", i + 2);
      i = end === -1 ? source.length : end + 2;
      push("comment", source.slice(start, i), start);
    } else if (c === '"' || c === "'") {
      const start = i;
      let j = i + 1;
      while (j < source.length && source[j] !== c && source[j] !== "\n")
        j += source[j] === "\\" ? 2 : 1;
      push("string", source.slice(start + 1, j), start, c);
      i = j + 1;
    } else if (c === "`") {
      scanTemplate(i + 1);
    } else if (c === "}" && stack[stack.length - 1] === "t") {
      stack.pop();
      push("punct", "}", i);
      scanTemplate(i + 1);
    } else if (
      c === "/" &&
      (() => {
        const p = prevCode();
        if (!p) return true;
        if (
          p.kind === "number" ||
          p.kind === "string" ||
          p.kind === "template" ||
          p.kind === "regex"
        ) {
          return false;
        }
        if (p.kind === "ident") return REGEX_PRECEDING_KEYWORDS.has(p.value);
        return !(p.value === ")" || p.value === "]" || p.value === "}");
      })()
    ) {
      const start = i;
      let j = i + 1;
      let inClass = false;
      while (j < source.length && source[j] !== "\n") {
        const d = source[j];
        if (d === "\\") j++;
        else if (d === "[") inClass = true;
        else if (d === "]") inClass = false;
        else if (d === "/" && !inClass) break;
        j++;
      }
      j++;
      while (j < source.length && ID_PART.test(source[j] as string)) j++;
      push("regex", source.slice(start, j), start);
      i = j;
    } else if (/[0-9]/.test(c) || (c === "." && n !== undefined && /[0-9]/.test(n))) {
      const start = i;
      i++;
      while (i < source.length) {
        const d = source[i] as string;
        if (/[0-9a-zA-Z_.]/.test(d)) {
          if (
            (d === "e" || d === "E") &&
            /[+-]/.test(source[i + 1] ?? "") &&
            !/^0[xX]/.test(source.slice(start, i))
          ) {
            i += 2;
          } else i++;
        } else break;
      }
      push("number", source.slice(start, i), start);
    } else if (ID_START.test(c) || c === "#" || c === "\\") {
      const start = i;
      i++;
      while (i < source.length && ID_PART.test(source[i] as string)) i++;
      push("ident", source.slice(start, i), start);
    } else if (c === "?" && n === ".") {
      push("punct", "?.", i);
      i += 2;
    } else if (c === "." && n === "." && source[i + 2] === ".") {
      push("punct", "...", i);
      i += 3;
    } else if (c === "=" && n === ">") {
      push("punct", "=>", i);
      i += 2;
    } else {
      if (c === "{") stack.push("b");
      else if (c === "}") stack.pop();
      push("punct", c, i);
      i++;
    }
  }
  return tokens;
}

/** Tokens without comments. */
export function code(tokens: readonly Token[]): Token[] {
  return tokens.filter((t) => t.kind !== "comment");
}

/** Identifier tokens in code position: never comment, string or template text. */
export function identifiers(source: string): Token[] {
  return tokenize(source).filter((t) => t.kind === "ident");
}
