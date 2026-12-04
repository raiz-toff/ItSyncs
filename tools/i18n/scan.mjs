/**
 * Reads TypeScript and TSX source well enough to find the texts a person sees, and the places where
 * a sentence is built from pieces. It separates code from comments, strings, templates and JSX; it is
 * not a full parser, and says so in its counts ("found by reading the source, not by running it").
 *
 * scanFile(source, { jsx }) → { tokens, elements }
 *   tokens: every token of the code, with templates and JSX expressions read inside, each with its line
 *   elements: every JSX element whose children mix text and {values}
 */

const REGEX_BEFORE = new Set([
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
const ID_PART = /[\p{ID_Continue}$\u200C\u200D]/u;

function lineStarts(source) {
  const starts = [0];
  for (let i = 0; i < source.length; i += 1) if (source[i] === "\n") starts.push(i + 1);
  return starts;
}

function lineOf(starts, at) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= at) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

const ESCAPES = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", 0: "\0" };

function decodeEscape(source, i) {
  // source[i] is the character after the backslash. Returns [text, next index].
  const c = source[i];
  if (c === "u") {
    if (source[i + 1] === "{") {
      const end = source.indexOf("}", i);
      return [String.fromCodePoint(Number.parseInt(source.slice(i + 2, end), 16)), end + 1];
    }
    return [String.fromCharCode(Number.parseInt(source.slice(i + 1, i + 5), 16)), i + 5];
  }
  if (c === "x") return [String.fromCharCode(Number.parseInt(source.slice(i + 1, i + 3), 16)), i + 3];
  if (c === "\r" && source[i + 1] === "\n") return ["", i + 2];
  if (c === "\n") return ["", i + 1];
  return [ESCAPES[c] ?? c, i + 1];
}

class Lexer {
  constructor(source, jsx) {
    this.src = source;
    this.jsx = jsx;
    this.starts = lineStarts(source);
    this.elements = [];
  }

  line(at) {
    return lineOf(this.starts, at);
  }

  /** Code up to the end, or up to the `}` that closes an expression when `inBrace`. */
  expression(i, inBrace) {
    const src = this.src;
    const tokens = [];
    let depth = 0;
    const last = () => tokens[tokens.length - 1];
    const regexAllowed = () => {
      const t = last();
      if (t === undefined) return true;
      if (t.kind === "punct") return !/^[)\]}]$/.test(t.value);
      if (t.kind === "ident") return REGEX_BEFORE.has(t.value);
      return false;
    };
    while (i < src.length) {
      const c = src[i];
      if (/\s/.test(c)) {
        i += 1;
        continue;
      }
      if (c === "/" && src[i + 1] === "/") {
        const end = src.indexOf("\n", i);
        tokens.push({ kind: "comment", value: src.slice(i + 2, end === -1 ? src.length : end), start: i, line: this.line(i) });
        i = end === -1 ? src.length : end;
        continue;
      }
      if (c === "/" && src[i + 1] === "*") {
        const end = src.indexOf("*/", i + 2);
        tokens.push({ kind: "comment", value: src.slice(i + 2, end === -1 ? src.length : end), start: i, line: this.line(i) });
        i = end === -1 ? src.length : end + 2;
        continue;
      }
      if (c === '"' || c === "'") {
        const start = i;
        let value = "";
        i += 1;
        while (i < src.length && src[i] !== c && src[i] !== "\n") {
          if (src[i] === "\\") {
            const [text, next] = decodeEscape(src, i + 1);
            value += text;
            i = next;
          } else {
            value += src[i];
            i += 1;
          }
        }
        i += 1;
        tokens.push({ kind: "string", value, quote: c, start, line: this.line(start) });
        continue;
      }
      if (c === "`") {
        const start = i;
        const quasis = [];
        const exprs = [];
        let text = "";
        i += 1;
        while (i < src.length && src[i] !== "`") {
          if (src[i] === "\\") {
            const [t, next] = decodeEscape(src, i + 1);
            text += t;
            i = next;
          } else if (src[i] === "$" && src[i + 1] === "{") {
            quasis.push(text);
            text = "";
            const inner = this.expression(i + 2, true);
            exprs.push(inner.tokens);
            i = inner.end + 1;
          } else {
            text += src[i];
            i += 1;
          }
        }
        quasis.push(text);
        i += 1;
        tokens.push({ kind: "template", quasis, exprs, start, line: this.line(start) });
        continue;
      }
      if (c === "/" && regexAllowed()) {
        const start = i;
        let inClass = false;
        i += 1;
        while (i < src.length && src[i] !== "\n") {
          if (src[i] === "\\") i += 2;
          else if (src[i] === "[") (inClass = true), (i += 1);
          else if (src[i] === "]") (inClass = false), (i += 1);
          else if (src[i] === "/" && !inClass) break;
          else i += 1;
        }
        i += 1;
        while (i < src.length && /[a-z]/.test(src[i])) i += 1;
        tokens.push({ kind: "regex", value: src.slice(start, i), start, line: this.line(start) });
        continue;
      }
      if (this.jsx && c === "<" && regexAllowed() && /[A-Za-z>]/.test(src[i + 1] ?? "")) {
        const saved = this.elements.length;
        try {
          const element = this.element(i);
          tokens.push({ kind: "jsx", element: element.node, start: i, line: this.line(i) });
          i = element.end;
          continue;
        } catch {
          this.elements.length = saved;
          // Not JSX (a type argument): read the "<" as an operator.
        }
      }
      if (ID_START.test(c)) {
        const start = i;
        i += 1;
        while (i < src.length && ID_PART.test(src[i])) i += 1;
        tokens.push({ kind: "ident", value: src.slice(start, i), start, line: this.line(start) });
        continue;
      }
      if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(src[i + 1] ?? ""))) {
        const start = i;
        i += 1;
        while (i < src.length && /[0-9a-zA-Z_.]/.test(src[i])) i += 1;
        tokens.push({ kind: "number", value: src.slice(start, i), start, line: this.line(start) });
        continue;
      }
      if (c === "{") depth += 1;
      if (c === "}") {
        if (inBrace && depth === 0) return { tokens, end: i };
        depth -= 1;
      }
      const three = src.slice(i, i + 3);
      const two = src.slice(i, i + 2);
      const op = ["===", "!==", "...", "**=", "&&=", "||=", "??="].includes(three)
        ? three
        : ["==", "!=", "<=", ">=", "=>", "&&", "||", "??", "?.", "++", "--", "+=", "-="].includes(two)
          ? two
          : c;
      tokens.push({ kind: "punct", value: op, start: i, line: this.line(i) });
      i += op.length;
    }
    if (inBrace) throw new Error("unclosed brace");
    return { tokens, end: i };
  }

  /** A JSX element from its "<". Throws when it is not one. */
  element(i) {
    const src = this.src;
    const start = i;
    i += 1;
    let tag = "";
    while (/[A-Za-z0-9_.:-]/.test(src[i] ?? "")) tag += src[i++];
    const node = { tag, attrs: [], children: [], line: this.line(start) };
    for (;;) {
      while (/\s/.test(src[i] ?? "")) i += 1;
      if (i >= src.length) throw new Error("end in a tag");
      if (src[i] === "/" && src[i + 1] === ">") return { node, end: i + 2 };
      if (src[i] === ">") {
        i += 1;
        break;
      }
      if (src[i] === "{") {
        const inner = this.expression(i + 1, true);
        node.attrs.push({ name: "...", tokens: inner.tokens, line: this.line(i) });
        i = inner.end + 1;
        continue;
      }
      let name = "";
      while (/[^\s=/>{]/.test(src[i] ?? "")) name += src[i++];
      if (name === "" || !/^[A-Za-z_][\w:.-]*$/.test(name)) throw new Error("not an attribute");
      while (/\s/.test(src[i] ?? "")) i += 1;
      const attr = { name, line: this.line(i) };
      if (src[i] === "=") {
        i += 1;
        while (/\s/.test(src[i] ?? "")) i += 1;
        if (src[i] === '"' || src[i] === "'") {
          const q = src[i];
          const end = src.indexOf(q, i + 1);
          attr.value = src.slice(i + 1, end);
          i = end + 1;
        } else if (src[i] === "{") {
          const inner = this.expression(i + 1, true);
          attr.tokens = inner.tokens;
          i = inner.end + 1;
        } else if (src[i] === "<") {
          const inner = this.element(i);
          attr.tokens = [{ kind: "jsx", element: inner.node, line: attr.line }];
          i = inner.end;
        } else throw new Error("attribute value");
      }
      node.attrs.push(attr);
    }
    // Children, up to the closing tag.
    for (;;) {
      if (i >= src.length) throw new Error("end in children");
      if (src[i] === "<" && src[i + 1] === "/") {
        const end = src.indexOf(">", i);
        i = end + 1;
        break;
      }
      if (src[i] === "<") {
        const inner = this.element(i);
        node.children.push({ kind: "element", element: inner.node, line: inner.node.line });
        i = inner.end;
        continue;
      }
      if (src[i] === "{") {
        const inner = this.expression(i + 1, true);
        const code = inner.tokens.filter((t) => t.kind !== "comment");
        if (code.length > 0) node.children.push({ kind: "expr", tokens: code, line: this.line(i) });
        i = inner.end + 1;
        continue;
      }
      const textStart = i;
      while (i < src.length && src[i] !== "<" && src[i] !== "{") i += 1;
      const raw = src.slice(textStart, i);
      const value = raw
        .replace(/\s+/g, " ")
        .replaceAll("&apos;", "'")
        .replaceAll("&quot;", '"')
        .replaceAll("&amp;", "&")
        .replaceAll("&nbsp;", "\u00A0");
      if (value.trim() !== "") {
        node.children.push({ kind: "text", value, line: this.line(textStart + raw.search(/\S/)) });
      }
    }
    this.elements.push(node);
    return { node, end: i };
  }
}

export function scanFile(source, { jsx = false } = {}) {
  const lexer = new Lexer(source, jsx);
  const { tokens } = lexer.expression(0, false);
  return { tokens, elements: lexer.elements };
}
