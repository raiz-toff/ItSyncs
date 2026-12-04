/**
 * A small part of ICU MessageFormat, enough for whole sentences in any language (specs/010-languages):
 *
 *   {name}                       a value, as it is (a string), or a number in the language's digits
 *   {n, number}                  a number in the language's digits and grouping
 *   {n, plural, =0 {…} one {…} other {…}}   the language's own plural forms; # is the number
 *   {kind, select, file {…} folder {…} other {…}}   a choice by a word, for grammar such as gender
 *
 * An apostrophe is text, as in "can't", except before { } or #: '{' writes a brace. '' writes one
 * apostrophe. That is ICU's own rule, so tools that know ICU read these texts the same way.
 *
 * Nothing here reads a global. The language comes in as an argument.
 */

export type MessageValue = string | number;
export type MessageValues = Readonly<Record<string, MessageValue>>;

export type Part = string | Arg | Plural | Select | Pound;

export interface Arg {
  readonly kind: "arg";
  readonly name: string;
  readonly style: "plain" | "number";
}

export interface Plural {
  readonly kind: "plural";
  readonly name: string;
  /** `=0`, `=1`: an exact number. Checked before the language's forms. */
  readonly exact: ReadonlyMap<number, readonly Part[]>;
  /** `zero`, `one`, `two`, `few`, `many`, `other`. */
  readonly forms: ReadonlyMap<string, readonly Part[]>;
}

export interface Select {
  readonly kind: "select";
  readonly name: string;
  readonly cases: ReadonlyMap<string, readonly Part[]>;
}

export interface Pound {
  readonly kind: "pound";
}

export const PLURAL_FORMS = ["zero", "one", "two", "few", "many", "other"] as const;
export type PluralForm = (typeof PLURAL_FORMS)[number];

export class MessageSyntaxError extends Error {
  readonly text: string;
  readonly at: number;
  constructor(text: string, at: number, why: string) {
    super(`${why} at character ${at + 1} of: ${text}`);
    this.name = "MessageSyntaxError";
    this.text = text;
    this.at = at;
  }
}

export class MessageValueError extends Error {
  readonly argument: string;
  constructor(argument: string, why: string) {
    super(`{${argument}}: ${why}`);
    this.name = "MessageValueError";
    this.argument = argument;
  }
}

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

class Reader {
  at = 0;
  readonly text: string;
  constructor(text: string) {
    this.text = text;
  }

  fail(why: string): never {
    throw new MessageSyntaxError(this.text, this.at, why);
  }

  spaces(): void {
    while (this.at < this.text.length && /\s/.test(this.text[this.at] ?? "")) this.at += 1;
  }

  word(): string {
    this.spaces();
    const start = this.at;
    while (this.at < this.text.length && /[^\s{},]/.test(this.text[this.at] ?? "")) this.at += 1;
    return this.text.slice(start, this.at);
  }

  expect(char: string): void {
    this.spaces();
    if (this.text[this.at] !== char) this.fail(`"${char}" expected`);
    this.at += 1;
  }

  /** Text and arguments up to a `}` that closes a case, or the end. */
  parts(inPlural: boolean, depth: number): Part[] {
    const out: Part[] = [];
    let text = "";
    const flush = (): void => {
      if (text !== "") out.push(text);
      text = "";
    };
    while (this.at < this.text.length) {
      const c = this.text[this.at] as string;
      if (c === "'") {
        const next = this.text[this.at + 1];
        if (next === "'") {
          text += "'";
          this.at += 2;
        } else if (next === "{" || next === "}" || (inPlural && next === "#")) {
          const end = this.text.indexOf("'", this.at + 1);
          if (end === -1) {
            text += this.text.slice(this.at + 1);
            this.at = this.text.length;
          } else {
            text += this.text.slice(this.at + 1, end).replaceAll("''", "'");
            this.at = end + 1;
          }
        } else {
          text += c;
          this.at += 1;
        }
      } else if (c === "{") {
        flush();
        out.push(this.argument(depth, inPlural));
      } else if (c === "}") {
        if (depth === 0) this.fail('"}" without "{"');
        break;
      } else if (c === "#" && inPlural) {
        flush();
        out.push({ kind: "pound" });
        this.at += 1;
      } else {
        text += c;
        this.at += 1;
      }
    }
    flush();
    return out;
  }

  argument(depth: number, inPlural: boolean): Part {
    this.expect("{");
    const name = this.word();
    if (!NAME.test(name)) this.fail(`"${name}" is not a name`);
    this.spaces();
    if (this.text[this.at] === "}") {
      this.at += 1;
      return { kind: "arg", name, style: "plain" };
    }
    this.expect(",");
    const type = this.word();
    this.spaces();
    if (type === "number") {
      this.expect("}");
      return { kind: "arg", name, style: "number" };
    }
    if (type !== "plural" && type !== "select") this.fail(`"${type}" is not a known type`);
    this.expect(",");
    const cases = new Map<string, readonly Part[]>();
    for (;;) {
      this.spaces();
      if (this.text[this.at] === "}") {
        this.at += 1;
        break;
      }
      if (this.at >= this.text.length) this.fail('"}" expected');
      const key = this.word();
      if (key === "") this.fail("a case name expected");
      if (cases.has(key)) this.fail(`"${key}" twice`);
      this.expect("{");
      const body = this.parts(type === "plural" || inPlural, depth + 1);
      this.expect("}");
      cases.set(key, body);
    }
    if (!cases.has("other")) this.fail(`{${name}, ${type}} has no "other"`);
    if (type === "select") return { kind: "select", name, cases };
    const exact = new Map<number, readonly Part[]>();
    const forms = new Map<string, readonly Part[]>();
    for (const [key, body] of cases) {
      if (/^=\d+$/.test(key)) exact.set(Number(key.slice(1)), body);
      else if ((PLURAL_FORMS as readonly string[]).includes(key)) forms.set(key, body);
      else this.fail(`"${key}" is not a plural form`);
    }
    return { kind: "plural", name, exact, forms };
  }
}

const PARSED = new Map<string, readonly Part[]>();

/** The parts of a message. Throws `MessageSyntaxError` for a text that is not a message. */
export function parseMessage(text: string): readonly Part[] {
  let parts = PARSED.get(text);
  if (parts === undefined) {
    const reader = new Reader(text);
    parts = reader.parts(false, 0);
    PARSED.set(text, parts);
  }
  return parts;
}

/** Every argument a message reads, with how it reads it. */
export function argumentsOf(
  parts: readonly Part[],
): Map<string, Arg["style"] | "plural" | "select"> {
  const out = new Map<string, Arg["style"] | "plural" | "select">();
  const visit = (list: readonly Part[]): void => {
    for (const part of list) {
      if (typeof part === "string" || part.kind === "pound") continue;
      if (part.kind === "arg") {
        if (!out.has(part.name)) out.set(part.name, part.style);
        continue;
      }
      out.set(part.name, part.kind);
      const bodies = part.kind === "plural" ? [...part.exact.values(), ...part.forms.values()] : [];
      for (const body of part.kind === "select" ? part.cases.values() : bodies) visit(body);
    }
  };
  visit(parts);
  return out;
}

/** What a message needs from its language. Each function is called with the message's language. */
export interface MessageLocale {
  readonly tag: string;
  pluralForm(n: number): string;
  number(n: number): string;
  /** A value put into a sentence: a right-to-left language isolates it, so it keeps its order. */
  text(value: string): string;
}

function numberOf(values: MessageValues, name: string): number {
  const value = values[name];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new MessageValueError(name, "a number is needed");
  }
  return value;
}

/**
 * Writes a parsed message with its values. Throws `MessageValueError` when a value is missing, or,
 * when `lenient`, writes "…" for it and the "other" form.
 */
export function formatParts(
  parts: readonly Part[],
  values: MessageValues,
  locale: MessageLocale,
  pound: number | null = null,
  lenient = false,
): string {
  let out = "";
  for (const part of parts) {
    if (typeof part === "string") {
      out += part;
      continue;
    }
    switch (part.kind) {
      case "pound":
        if (pound === null) out += "#";
        else out += Number.isNaN(pound) ? "…" : locale.number(pound);
        break;
      case "arg": {
        const value = values[part.name];
        const wrong =
          value === undefined ||
          (typeof value === "number" && !Number.isFinite(value)) ||
          (part.style === "number" && typeof value !== "number");
        if (wrong) {
          if (lenient) out += "…";
          else throw new MessageValueError(part.name, "no value, or not a number");
        } else if (typeof value === "number") out += locale.number(value);
        else out += locale.text(value);
        break;
      }
      case "plural": {
        let n = Number.NaN;
        try {
          n = numberOf(values, part.name);
        } catch (error) {
          if (!lenient) throw error;
        }
        const body =
          (Number.isNaN(n)
            ? undefined
            : (part.exact.get(n) ?? part.forms.get(locale.pluralForm(n)))) ??
          (part.forms.get("other") as readonly Part[]);
        out += formatParts(body, values, locale, n, lenient);
        break;
      }
      case "select": {
        const value = values[part.name];
        if (value === undefined && !lenient) throw new MessageValueError(part.name, "no value");
        const body =
          (value === undefined ? undefined : part.cases.get(String(value))) ??
          (part.cases.get("other") as readonly Part[]);
        out += formatParts(body, values, locale, pound, lenient);
        break;
      }
    }
  }
  return out;
}

/** Writes parts back as message text: the pseudo-languages change only the text between them. */
export function printParts(parts: readonly Part[], inPlural = false): string {
  let out = "";
  for (const part of parts) {
    if (typeof part === "string") {
      out += quote(part, inPlural);
      continue;
    }
    switch (part.kind) {
      case "pound":
        out += "#";
        break;
      case "arg":
        out += part.style === "plain" ? `{${part.name}}` : `{${part.name}, number}`;
        break;
      case "plural": {
        const cases = [
          ...[...part.exact].map(([n, body]) => `=${n} {${printParts(body, true)}}`),
          ...[...part.forms].map(([form, body]) => `${form} {${printParts(body, true)}}`),
        ];
        out += `{${part.name}, plural, ${cases.join(" ")}}`;
        break;
      }
      case "select": {
        const cases = [...part.cases].map(
          ([key, body]) => `${key} {${printParts(body, inPlural)}}`,
        );
        out += `{${part.name}, select, ${cases.join(" ")}}`;
        break;
      }
    }
  }
  return out;
}

function quote(text: string, inPlural: boolean): string {
  const special = inPlural ? /['{}#]/ : /['{}]/;
  if (!special.test(text)) return text;
  let out = "";
  for (const c of text) {
    if (c === "'") out += "''";
    else if (c === "{" || c === "}" || (inPlural && c === "#")) out += `'${c}'`;
    else out += c;
  }
  return out;
}

/** Maps every piece of text in a message, and keeps its arguments and forms as they are. */
export function mapText(parts: readonly Part[], map: (text: string) => string): Part[] {
  return parts.map((part): Part => {
    if (typeof part === "string") return map(part);
    if (part.kind === "plural") {
      return {
        ...part,
        exact: new Map([...part.exact].map(([n, body]) => [n, mapText(body, map)])),
        forms: new Map([...part.forms].map(([form, body]) => [form, mapText(body, map)])),
      };
    }
    if (part.kind === "select") {
      return {
        ...part,
        cases: new Map([...part.cases].map(([key, body]) => [key, mapText(body, map)])),
      };
    }
    return part;
  });
}
