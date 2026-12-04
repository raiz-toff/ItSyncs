/**
 * `t(text, values)`: one text in the person's language (specs/010-languages, section 3).
 *
 * The text is looked up in the chosen language, then in its parent ("de" for "de-AT"), then English
 * is used. A translation that can't be read, or that names a value the English text does not have,
 * is skipped the same way, and told to `report`: a person sees English, never an id and never a
 * broken text.
 */
import type { Message, NoValues, Translation } from "./catalog.js";
import { type Formats, formatsFor } from "./formats.js";
import {
  direction as directionOf,
  fallbackChain,
  type LocaleChoice,
  PSEUDO_LONG,
  PSEUDO_RTL,
  SOURCE_LOCALE,
} from "./locale.js";
import {
  argumentsOf,
  formatParts,
  type MessageLocale,
  type MessageValues,
  type Part,
  parseMessage,
} from "./message.js";
import { pseudoFrame, pseudoParts } from "./pseudo.js";

export interface Problem {
  readonly id: string;
  readonly locale: string;
  readonly why: string;
}

/** The values a text needs: none, or exactly the ones its `message<…>` names. */
export type ValuesOf<V> = keyof V extends never ? [] : [values: V];

export interface Translator {
  /** The language of the texts. */
  readonly locale: string;
  readonly direction: "ltr" | "rtl";
  /** Numbers, sizes, dates and lists to put into texts, written the person's way. */
  readonly formats: Formats;
  t<V extends MessageValues>(text: Message<V>, ...values: ValuesOf<V>): string;
  /** Whether the chosen language has its own text for this one, rather than English. */
  translated(text: Message<MessageValues>): boolean;
}

export interface TranslatorOptions {
  readonly choice: LocaleChoice;
  readonly translations: readonly Translation[];
  /** Told once for each text that could not be shown in the chosen language for a fault. */
  readonly report?: (problem: Problem) => void;
}

const RTL_CHARS = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC]/;
const FSI = "\u2068";
const PDI = "\u2069";

function pluralRules(tag: string): (n: number) => string {
  try {
    const rules = new Intl.PluralRules(tag);
    return (n) => rules.select(n);
  } catch {
    return (n) => (n === 1 ? "one" : "other");
  }
}

function messageLocale(tag: string, formatTag: string): MessageLocale {
  const rtl = directionOf(tag) === "rtl";
  const formats = formatsFor(formatTag);
  return {
    tag,
    pluralForm: pluralRules(tag),
    number: formats.number,
    // A file name in a sentence keeps its own direction, and does not move the words around it.
    text: (value) => (rtl || RTL_CHARS.test(value) ? `${FSI}${value}${PDI}` : value),
  };
}

/** Whether a translation reads only values the English text has, the same way. */
function fits(translated: readonly Part[], english: readonly Part[]): string | null {
  const theirs = argumentsOf(translated);
  const ours = argumentsOf(english);
  for (const [name, how] of theirs) {
    const own = ours.get(name);
    if (own === undefined) return `{${name}} is not in the English text`;
    const numeric = (k: string): boolean => k === "number" || k === "plural";
    if (numeric(how) && !numeric(own) && own !== "plain") {
      return `{${name}} is read as a number, and the English text reads it as ${own}`;
    }
  }
  return null;
}

export function createTranslator(options: TranslatorOptions): Translator {
  const { choice } = options;
  const tables = new Map(options.translations.map((t) => [t.locale.toLowerCase(), t]));
  const pseudo =
    choice.locale === PSEUDO_LONG ? "long" : choice.locale === PSEUDO_RTL ? "rtl" : null;
  // A pseudo-language is made from English alone, even when "ar" has texts of its own.
  const chain =
    pseudo === null ? fallbackChain(choice.locale).filter((tag) => tag !== SOURCE_LOCALE) : [];
  const reported = new Set<string>();
  const report = (problem: Problem): void => {
    const key = `${problem.locale} ${problem.id}`;
    if (reported.has(key)) return;
    reported.add(key);
    options.report?.(problem);
  };
  const locales = new Map<string, MessageLocale>();
  const localeFor = (tag: string): MessageLocale => {
    let found = locales.get(tag);
    if (found === undefined) {
      const formatTag =
        tag === choice.locale ? choice.formatLocale : tag === SOURCE_LOCALE ? "en-GB" : tag;
      found = messageLocale(tag, formatTag);
      locales.set(tag, found);
    }
    return found;
  };
  const englishLocale = messageLocale(
    pseudo === "rtl" ? PSEUDO_RTL : SOURCE_LOCALE,
    pseudo === null ? (choice.locale === SOURCE_LOCALE ? choice.formatLocale : "en-GB") : "en-GB",
  );

  const lookup = (text: Message<MessageValues>, values: MessageValues): string | null => {
    for (const tag of chain) {
      const raw = tables.get(tag.toLowerCase())?.messages[text.id];
      if (raw === undefined) continue;
      try {
        const parts = parseMessage(raw);
        const misfit = fits(parts, parseMessage(text.text));
        if (misfit !== null) {
          report({ id: text.id, locale: tag, why: misfit });
          continue;
        }
        return formatParts(parts, values, localeFor(tag));
      } catch (error) {
        report({ id: text.id, locale: tag, why: (error as Error).message });
      }
    }
    return null;
  };

  const english = (text: Message<MessageValues>, values: MessageValues): string => {
    let parts: readonly Part[];
    try {
      parts = parseMessage(text.text);
    } catch (error) {
      report({ id: text.id, locale: SOURCE_LOCALE, why: (error as Error).message });
      return text.text;
    }
    if (pseudo !== null) parts = pseudoParts(parts, pseudo);
    try {
      const out = formatParts(parts, values, englishLocale);
      return pseudo === null ? out : pseudoFrame(out, pseudo);
    } catch (error) {
      report({ id: text.id, locale: SOURCE_LOCALE, why: (error as Error).message });
      // A value is missing: the text without it is still better than an id or nothing.
      return formatParts(parts, values, englishLocale, null, true);
    }
  };

  return {
    locale: choice.locale,
    direction: choice.direction,
    formats: formatsFor(choice.formatLocale),
    t<V extends MessageValues>(text: Message<V>, ...given: ValuesOf<V>): string {
      const values = (given[0] ?? {}) as MessageValues;
      const general = text as unknown as Message<MessageValues>;
      return lookup(general, values) ?? english(general, values);
    },
    translated(text) {
      return chain.some((tag) => tables.get(tag.toLowerCase())?.messages[text.id] !== undefined);
    },
  };
}

/** A translator for tests and for code that has no person yet: English, in the unambiguous form. */
export function englishTranslator(): Translator {
  return createTranslator({
    choice: { locale: SOURCE_LOCALE, direction: "ltr", formatLocale: "en-GB" },
    translations: [],
  });
}

export type { NoValues };
