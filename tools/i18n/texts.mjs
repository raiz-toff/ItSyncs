/**
 * Finds, in one source file, the texts a person sees and the places where a sentence is glued from
 * pieces that no translator can put in another order. Built on `scan.mjs`; every rule here is a
 * heuristic, and the report says so.
 *
 * Rules (each finding has one):
 *   two-forms      plural(n, one, other) or many(…): two forms only. Russian and Polish need 3 or
 *                  4, Arabic 6.
 *   inline-plural  n === 1 ? "file" : "files" inside code: the same, written by hand.
 *   fragment       a ternary or call puts a piece of a sentence into a sentence.
 *   concat         "text" + value + "text": the order of the pieces is fixed in code.
 *   jsx-mix        <p>Text {value} text</p>: the order of the pieces is fixed in markup.
 *   number         a number in a sentence with no plural form ("Checking files, 3 of 40").
 *   english-format a date, time, size or number written the English way and put into a text.
 *   pieces         a text that is only values side by side ("${a} ${b}"): order fixed in code.
 *   join           texts joined with a separator: a list ("a, b, c") or sentences side by side.
 *   raw-text       (migrated files only) a text that does not come from a catalog.
 */
import { scanFile } from "./scan.mjs";

/** Calls whose string arguments are never shown. */
const NOT_TEXT_CALLS = new Set([
  "require",
  "import",
  "cn",
  "clsx",
  "cva",
  "querySelector",
  "querySelectorAll",
  "getElementById",
  "closest",
  "matches",
  "addEventListener",
  "removeEventListener",
  "dispatchEvent",
  "getAttribute",
  "hasAttribute",
  "removeAttribute",
  "toggleAttribute",
  "matchMedia",
  "startsWith",
  "endsWith",
  "includes",
  "split",
  "replace",
  "replaceAll",
  "test",
  "match",
  "indexOf",
  "lastIndexOf",
  "has",
  "get",
  "delete",
  "getItem",
  "removeItem",
  "on",
  "off",
  "once",
  "emit",
  "prepare",
  "exec",
  "run",
  "all",
  "pragma",
  "createHash",
  "createHmac",
  "Symbol",
  "describe",
  "it",
  "test",
  "padStart",
  "padEnd",
  "localeCompare",
  "Map",
  "Set",
  "RegExp",
  "fetch",
  "request",
  "join",
  "resolve",
  "dirname",
  "basename",
  "extname",
  "readFileSync",
  "writeFileSync",
  "existsSync",
  "mkdirSync",
  "rmSync",
  "toString",
  "setHeader",
  "getHeader",
  "header",
  "registerView",
  "registerEvent",
  "addCommand",
  "registerObsidianProtocolHandler",
  "addClass",
  "removeClass",
  "toggleClass",
  "createEl",
  "createDiv",
  "createSpan",
  "setIcon",
  "icon",
  "Icon",
]);
/** Calls whose first argument is a tag or a name, and the rest may be shown. */
const FIRST_NOT_TEXT = new Set(["h", "createElement", "createElementNS", "setAttribute", "set", "setItem", "el"]);
const LOG_CALLS = new Set(["log", "debug", "info", "warn", "error", "trace", "write", "say", "print", "out", "err", "fail", "note", "line"]);
const ERROR_CALLS = new Set(["Error", "TypeError", "RangeError", "CheckError", "AssertionError"]);

/** Object keys and attributes whose values are never shown. */
const NOT_TEXT_KEYS = new Set([
  "class",
  "className",
  "id",
  "key",
  "type",
  "role",
  "href",
  "src",
  "rel",
  "target",
  "name",
  "method",
  "kind",
  "action",
  "variant",
  "size",
  "tone",
  "icon",
  "side",
  "align",
  "dir",
  "lang",
  "for",
  "htmlFor",
  "autoComplete",
  "autocomplete",
  "inputMode",
  "inputmode",
  "enterKeyHint",
  "spellcheck",
  "tabindex",
  "tabIndex",
  "style",
  "d",
  "viewBox",
  "fill",
  "stroke",
  "xmlns",
  "path",
  "code",
  "status",
  "state",
  "mode",
  "format",
  "unit",
  "event",
  "route",
  "page",
  "scene",
  "testid",
  "slot",
  "loading",
  "decoding",
  "pattern",
  "accept",
  "form",
  "value",
  "defaultValue",
  "aria-hidden",
  "aria-live",
  "aria-current",
  "aria-controls",
  "aria-describedby",
  "aria-labelledby",
  "aria-expanded",
  "aria-haspopup",
  "aria-modal",
  "aria-pressed",
  "aria-selected",
  "aria-busy",
  "aria-invalid",
  "aria-sort",
  "aria-orientation",
  "content-type",
  "Content-Type",
  "cacheControl",
  "Cache-Control",
]);

const NUMBER_CALLS = new Set(["count", "String", "toFixed", "length", "size", "Number", "round", "floor", "ceil", "trunc"]);
const ENGLISH_FORMAT_CALLS = new Set([
  "bytes",
  "count",
  "relative",
  "relativeTime",
  "exactTime",
  "exact",
  "dayText",
  "toFixed",
  "toLocaleString",
  "toLocaleDateString",
  "toLocaleTimeString",
  "toISOString",
]);
const FORMAT_CALLS = new Set([
  "plural",
  "many",
  "count",
  "bytes",
  "relative",
  "relativeTime",
  "exactTime",
  "exact",
  "dayText",
  "cutMiddle",
  "toFixed",
  "toLocaleString",
  "toLocaleDateString",
  "toLocaleTimeString",
]);

const LETTERS = /\p{L}[\p{L}\p{M}]+/u;

/** Whether a string reads as words a person sees, rather than code. */
export function looksLikeText(raw) {
  const value = raw.trim();
  if (value.length < 2 || !LETTERS.test(value)) return false;
  if (/^(https?:|mailto:|data:|file:|\.{0,2}\/|#[\w-]|@[\w-]+\/)/.test(value)) return false;
  if (/^[a-z][\w.+-]*\/[\w.+-]+$/.test(value)) return false; // a MIME type or a path
  if (/^[a-z]+\/[\w.+-]+\s*;/.test(value)) return false; // a MIME type with parameters
  if (/^[a-z]+(-[a-z]+)+ ['a-z*]/.test(value)) return false; // a policy directive: default-src 'none'
  if (/^[;,&|]/.test(value)) return false; // the tail of a header
  if (/=/.test(value) && !/[A-Z]/.test(value) && !/\s[a-z]+\s[a-z]+\s/.test(value)) return false; // max-age=1
  if (/^(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS) /.test(value)) return false; // a route
  if (/^[a-z-]+\{…\}$/.test(value)) return false; // an id made of a word and a value
  if (/^\s*(SELECT|INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|PRAGMA|BEGIN|COMMIT|WITH|VALUES)\b/.test(value)) return false;
  if (/^[a-z0-9]+([-_.:/][a-z0-9]+)*$/.test(value)) return false; // kebab, snake, a path
  if (/^[a-z]+[A-Z][A-Za-z0-9]*$/.test(value)) return false; // camelCase
  if (/^[A-Z0-9_]+$/.test(value)) return false; // CONSTANT
  if (/^[A-Z][a-z]+(-[A-Z][a-z]+)+$/.test(value)) return false; // a header name
  if (/^[\w.-]+\.(ts|tsx|js|mjs|json|css|md|sqlite|html|svg|png)$/.test(value)) return false;
  const words = value.split(/\s+/);
  const classLike = words.every((w) => /^[!-]?[a-z0-9]+([-:/.[\]%#()_*&>~+][a-z0-9.[\]%#()_*&>~+-]*)*$/.test(w));
  if (classLike && words.some((w) => /[-:[]/.test(w))) return false; // a class list
  if (/^[\w-]+(\s*[,:]\s*[\w-]+)*$/.test(value) && !/[A-Z]/.test(value[0]) && words.length === 1) return false;
  if (/[;{}]\s*$/.test(value) && /[:;]/.test(value) && !/\s[a-z]+\s[a-z]+\s/.test(value)) return false; // CSS
  if (/^[^\p{L}]*$/u.test(value)) return false;
  if (words.length >= 2) return true;
  return /^\p{Lu}\p{Ll}/u.test(value) || /^\p{L}+[.!?:…]$/u.test(value) || /[^\x00-\x7F]/.test(value);
}

const isFragment = (text) => !/[.!?:…)"'”]\s*$/.test(text.trim());

/**
 * Every text and every glued sentence of one file.
 * @returns {{ texts: object[], glue: object[], formats: Map<string, number>, ignored: number }}
 */
export function findTexts(file, source) {
  const jsx = file.endsWith(".tsx");
  const { tokens, elements } = scanFile(source, { jsx });
  const lines = source.split("\n");
  const ignored = (line) =>
    /i18n-ignore/.test(lines[line - 1] ?? "") || /i18n-ignore/.test(lines[line - 2] ?? "");
  const texts = [];
  const glue = [];
  const formats = new Map();
  let ignoredCount = 0;

  const addText = (text) => {
    if (ignored(text.line)) {
      ignoredCount += 1;
      return;
    }
    texts.push({ file, ...text });
  };
  const addGlue = (finding) => {
    if (ignored(finding.line)) {
      ignoredCount += 1;
      return;
    }
    glue.push({ file, ...finding });
  };

  const templateText = (t) => t.quasis.reduce((out, q, i) => out + (i > 0 ? "{…}" : "") + q, "");

  /** Reads one list of tokens: an expression, a template's value, or a JSX value. */
  const walk = (list, outer) => {
    const stack = [];
    const code = list.filter((t) => t.kind !== "comment");
    for (let i = 0; i < code.length; i += 1) {
      const t = code[i];
      const prev = code[i - 1];
      const prev2 = code[i - 2];
      const next = code[i + 1];
      if (t.kind === "punct" && (t.value === "(" || t.value === "[" || t.value === "{")) {
        let callee = null;
        if (t.value === "(" && prev?.kind === "ident" && prev2?.value !== "function") {
          callee = prev.value;
          if (prev2?.value === "new") callee = prev.value;
          else if (prev2?.value === "." && code[i - 3]?.kind === "ident" && code[i - 3].value === "console") {
            callee = "log";
          }
        }
        stack.push({ open: t.value, callee, arg: 0 });
        continue;
      }
      if (t.kind === "punct" && (t.value === ")" || t.value === "]" || t.value === "}")) {
        stack.pop();
        continue;
      }
      if (t.kind === "punct" && t.value === ",") {
        const top = stack[stack.length - 1];
        if (top !== undefined) top.arg += 1;
        continue;
      }
      if (t.kind === "ident" && next?.kind === "punct" && next.value === "(" && prev?.value !== "function") {
        if (FORMAT_CALLS.has(t.value)) formats.set(t.value, (formats.get(t.value) ?? 0) + 1);
      }
      if (t.kind === "ident" && t.value === "Intl") formats.set("Intl", (formats.get("Intl") ?? 0) + 1);
      // n === 1 ? "file" : "files"
      if (
        t.kind === "punct" &&
        ["===", "!==", "==", "!=", ">", "<", ">=", "<="].includes(t.value) &&
        next?.kind === "number" &&
        (next.value === "1" || next.value === "2") &&
        code[i + 2]?.value === "?"
      ) {
        // Two texts right after the "?", one for each side: a plural form chosen by hand. One text
        // and a null is a part shown or not, which is no plural.
        const branch = code.slice(i + 3, i + 12).filter((x) => x.kind === "string" || x.kind === "template");
        const words = branch.map((x) => (x.kind === "string" ? x.value : templateText(x))).filter(
          (w) =>
            LETTERS.test(w) &&
            !/^(span|div|p|a|li|ul|ol|strong|em|b|i|code|pre|button|section|small|label|td|tr|th|h[1-6])$/.test(w) &&
            !/^[a-z]+(-[a-z]+)+$/.test(w),
        );
        if (words.length >= 2) {
          const pieces = words.slice(0, 2).some(isFragment);
          addGlue({ rule: "inline-plural", severity: pieces ? "high" : "medium", line: t.line, text: words.slice(0, 2).join(" | ") });
        }
      }
      // .join(", ")
      if (t.kind === "ident" && t.value === "join" && prev?.value === "." && next?.value === "(") {
        const sep = code[i + 2];
        if (sep?.kind === "string" && code[i + 3]?.value === ")" && /^(, |,|; | · | – | — | |\. |\n|\n\n| and | or )$/.test(sep.value)) {
          addGlue({
            rule: "join",
            severity: sep.value === ", " || sep.value === ", " ? "medium" : "low",
            line: t.line,
            text: `join(${JSON.stringify(sep.value)})`,
          });
        }
      }
      if (t.kind === "jsx") {
        visitElement(t.element);
        continue;
      }
      if (t.kind !== "string" && t.kind !== "template") continue;

      const top = stack[stack.length - 1];
      const callee = top?.open === "(" ? top.callee : null;
      const arg = top?.arg ?? 0;
      let key = null;
      if (prev?.value === ":" && (prev2?.kind === "ident" || prev2?.kind === "string")) {
        const before = code[i - 3];
        if (before === undefined || before.value === "{" || before.value === "," ) key = prev2.value;
      }
      const isKey = next?.value === ":" && (prev?.value === "{" || prev?.value === ",");
      const compared =
        ["===", "!==", "==", "!="].includes(prev?.value) ||
        ["===", "!==", "==", "!="].includes(next?.value) ||
        prev?.value === "case" ||
        (prev?.value === "in" && t.kind === "string") ||
        next?.value === "in";
      const imported = prev?.value === "from" || prev?.value === "import" || callee === "require";
      const typeLike = prev?.value === "|" || next?.value === "|" || (prev?.value === "<" && next?.value === ">");
      const indexKey = prev?.value === "[" && next?.value === "]";
      if (isKey || compared || imported || typeLike || indexKey) continue;
      if (key !== null && NOT_TEXT_KEYS.has(key)) continue;
      if (callee !== null && NOT_TEXT_CALLS.has(callee)) continue;
      if (callee !== null && FIRST_NOT_TEXT.has(callee) && arg === 0) continue;

      const value = t.kind === "string" ? t.value : templateText(t);
      if (t.kind === "template") {
        for (const expr of t.exprs) walk(expr, { template: t });
      }
      if (!looksLikeText(value)) continue;
      const where = callee !== null && LOG_CALLS.has(callee) ? "log" : callee !== null && ERROR_CALLS.has(callee) ? "error" : "ui";

      if (callee === "plural" || callee === "many") {
        if (arg === 1) {
          addText({ kind: "plural", where, line: t.line, text: value });
          addGlue({ rule: "two-forms", severity: "medium", line: t.line, text: value });
        }
        continue;
      }
      const kind = outer?.template !== undefined ? "fragment" : t.kind === "template" && t.exprs.length > 0 ? "template" : "constant";
      addText({ kind, where, line: t.line, text: value });

      const concat = prev?.value === "+" || next?.value === "+";
      if (concat && where === "ui") {
        addGlue({ rule: "concat", severity: isFragment(value) ? "high" : "medium", line: t.line, text: value });
      }
      if (outer?.template !== undefined && where === "ui" && isFragment(value)) {
        addGlue({ rule: "fragment", severity: "high", line: t.line, text: `${value}  ⟵ in: ${templateText(outer.template)}` });
      }
      if (t.kind === "template" && t.exprs.length > 0 && where === "ui") templateGlue(t, value);
    }
  };

  const templateGlue = (t, value) => {
    const own = t.quasis.join("");
    const ownLetters = (own.match(/\p{L}/gu) ?? []).length;
    if (t.exprs.length >= 2 && ownLetters < 3) {
      addGlue({ rule: "pieces", severity: "low", line: t.line, text: value });
      return;
    }
    for (const expr of t.exprs) {
      const idents = expr.filter((x) => x.kind === "ident").map((x) => x.value);
      if (idents.some((x) => ENGLISH_FORMAT_CALLS.has(x))) {
        const which = idents.filter((x) => ENGLISH_FORMAT_CALLS.has(x)).join(", ");
        addGlue({ rule: "english-format", severity: "medium", line: t.line, text: `${value}  ⟵ ${which}` });
      }
      if (idents.some((x) => NUMBER_CALLS.has(x)) && ownLetters >= 3) {
        addGlue({ rule: "number", severity: "medium", line: t.line, text: value });
      }
    }
  };

  const visitElement = (node) => {
    let textChildren = 0;
    let exprChildren = 0;
    const parts = [];
    for (const attr of node.attrs) {
      if (attr.value !== undefined) {
        if (!NOT_TEXT_KEYS.has(attr.name) && !attr.name.startsWith("data-") && looksLikeText(attr.value)) {
          addText({ kind: "jsx-attr", where: "ui", line: attr.line, text: attr.value });
        }
      } else if (attr.tokens !== undefined && !NOT_TEXT_KEYS.has(attr.name)) {
        walk(attr.tokens, null);
      }
    }
    for (const child of node.children) {
      if (child.kind === "text") {
        if (LETTERS.test(child.value)) {
          textChildren += 1;
          addText({ kind: "jsx-text", where: "ui", line: child.line, text: child.value.trim() });
        }
        parts.push(child.value.trim());
      } else if (child.kind === "expr") {
        const plain = child.tokens.length === 1 && child.tokens[0].kind === "string" && /^\s*$/.test(child.tokens[0].value);
        if (!plain) {
          exprChildren += 1;
          parts.push("{…}");
        }
        walk(child.tokens, null);
      } else {
        visitElement(child.element);
        parts.push(`<${child.element.tag}>`);
      }
    }
    if (textChildren > 0 && exprChildren > 0) {
      addGlue({ rule: "jsx-mix", severity: "high", line: node.line, text: `<${node.tag}> ${parts.join(" ")}` });
    }
  };

  walk(tokens, null);
  // Elements are visited from the tokens that hold them; the lexer's own list is only a cross-check.
  void elements;
  return { texts, glue, formats, ignored: ignoredCount };
}
