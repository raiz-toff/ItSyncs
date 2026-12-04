/**
 * Which language a person gets, and which way it is written (specs/010-languages, section 3).
 *
 * Nothing here reads a global: the plugin passes Obsidian's language (`getLanguage()`), the admin
 * page passes the browser's languages and the person's own choice. So the same input gives the same
 * answer in a test, in the plugin and in the page.
 */

/** The language every text is written in first, and the one every other language falls back to. */
export const SOURCE_LOCALE = "en";

/** Accented and longer English: shows text that is not translatable, cut off, or glued. */
export const PSEUDO_LONG = "en-XA";
/** English written right to left: shows layouts that break in Arabic, Hebrew, Persian or Urdu. */
export const PSEUDO_RTL = "ar-XB";
export const PSEUDO_LOCALES: readonly string[] = [PSEUDO_LONG, PSEUDO_RTL];

export type Direction = "ltr" | "rtl";

/** Scripts written right to left (Unicode script codes). */
const RTL_SCRIPTS = new Set([
  "Adlm",
  "Arab",
  "Hebr",
  "Mand",
  "Mend",
  "Nkoo",
  "Rohg",
  "Samr",
  "Syrc",
  "Thaa",
  "Yezi",
]);

/** The tag in its one written form ("pt-br" becomes "pt-BR"), or null when it is not a tag. */
export function canonicalTag(tag: string | null | undefined): string | null {
  if (tag === null || tag === undefined) return null;
  const cleaned = tag.trim().replaceAll("_", "-");
  if (cleaned === "") return null;
  try {
    return Intl.getCanonicalLocales(cleaned)[0] ?? null;
  } catch {
    return null;
  }
}

function languageOf(tag: string): string {
  return tag.split("-")[0]?.toLowerCase() ?? tag;
}

/** Which way a language is written. A tag that can't be read is written left to right. */
export function direction(tag: string): Direction {
  if (tag === PSEUDO_RTL) return "rtl";
  try {
    const script = new Intl.Locale(tag).maximize().script;
    return script !== undefined && RTL_SCRIPTS.has(script) ? "rtl" : "ltr";
  } catch {
    return "ltr";
  }
}

/**
 * The language from `available` that suits a wanted tag best, or null. In this order: the same tag
 * ("pt-BR"), the language alone ("de" for "de-AT"), then the same language of another region ("pt-BR"
 * for "pt"; "zh-TW" is never given for "zh", as the script differs).
 */
export function bestMatch(wanted: string, available: readonly string[]): string | null {
  const tag = canonicalTag(wanted);
  if (tag === null) return null;
  const lower = new Map(available.map((a) => [a.toLowerCase(), a]));
  const exact = lower.get(tag.toLowerCase());
  if (exact !== undefined) return exact;
  const scriptOf = (t: string): string | undefined => {
    try {
      return new Intl.Locale(t).maximize().script;
    } catch {
      return undefined;
    }
  };
  const script = scriptOf(tag);
  if (script === undefined) return null;
  // Remove the subtags one by one from the end: "zh-Hant-TW" → "zh-Hant" → "zh", and keep only a
  // language in the same script: "zh" is Simplified Chinese, and never stands for "zh-TW".
  const parts = tag.split("-");
  for (let n = parts.length - 1; n >= 1; n -= 1) {
    const shorter = lower.get(parts.slice(0, n).join("-").toLowerCase());
    if (shorter !== undefined && scriptOf(shorter) === script) return shorter;
  }
  const language = languageOf(tag);
  for (const candidate of available) {
    if (languageOf(candidate) === language && scriptOf(candidate) === script) return candidate;
  }
  return null;
}

/** The first wanted tag that has a language in `available`; English when none has. */
export function pickLocale(
  wanted: readonly (string | null | undefined)[],
  available: readonly string[],
): string {
  for (const tag of wanted) {
    if (tag === null || tag === undefined) continue;
    if (PSEUDO_LOCALES.includes(tag)) return tag;
    const found = bestMatch(tag, available);
    if (found !== null) return found;
  }
  return SOURCE_LOCALE;
}

/**
 * The languages a text is looked up in, the best first and English last: "de-AT" gives
 * ["de-AT", "de", "en"]. A pseudo-language has only English below it.
 */
export function fallbackChain(tag: string): readonly string[] {
  const chain: string[] = [];
  const parts = tag.split("-");
  for (let n = parts.length; n >= 1; n -= 1) {
    const candidate = parts.slice(0, n).join("-");
    if (candidate.toLowerCase() !== SOURCE_LOCALE) chain.push(candidate);
  }
  chain.push(SOURCE_LOCALE);
  return chain;
}

export interface LocaleChoice {
  /** The language the texts are in: one of the available ones, a pseudo-language, or English. */
  readonly locale: string;
  readonly direction: Direction;
  /**
   * The tag numbers, dates and sizes are written with. The texts' language, except for English,
   * where the region of the system is kept: "en-US" writes "Mar 5, 2026", and English with no
   * region writes the form that can't be misread, "5 Mar 2026".
   */
  readonly formatLocale: string;
}

function choice(locale: string, system: readonly string[]): LocaleChoice {
  let formatLocale = locale;
  if (locale === SOURCE_LOCALE) {
    const english = system.map(canonicalTag).find((t) => t !== null && languageOf(t) === "en");
    formatLocale =
      english !== undefined && english !== null && english !== "en" ? english : "en-GB";
  } else if (locale === PSEUDO_LONG || locale === PSEUDO_RTL) {
    formatLocale = "en-GB";
  }
  return { locale, direction: direction(locale), formatLocale };
}

/**
 * The plugin's language: Obsidian's own language setting, so the plugin speaks like the app around
 * it. Obsidian tells it with `getLanguage()` (version 1.8.7 and later, which the manifest asks for)
 * and says "en" when nothing was chosen. Only when it says nothing is the system's language used.
 */
export function pluginLocale(
  input: { readonly obsidian: string | null; readonly system: readonly string[] },
  available: readonly string[],
): LocaleChoice {
  const wanted = input.obsidian !== null && input.obsidian !== "" ? [input.obsidian] : input.system;
  return choice(pickLocale(wanted, available), input.system);
}

/**
 * The admin page's language: the one the person chose on the page, if any, then the browser's
 * languages in the person's order (`navigator.languages`), then English.
 */
export function adminLocale(
  input: { readonly chosen: string | null; readonly browser: readonly string[] },
  available: readonly string[],
): LocaleChoice {
  const wanted = input.chosen !== null && input.chosen !== "" ? [input.chosen] : input.browser;
  return choice(pickLocale(wanted, available), input.browser);
}
