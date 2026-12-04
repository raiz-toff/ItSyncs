/**
 * Every area of texts and every language, in one list. `tools/i18n/check.mjs` reads it to find texts
 * a language lacks, ids no text has, and texts no code uses. A new language is one new file in
 * `lang/` and one line here.
 */
import type { Catalog, Translation } from "./catalog.js";
import { DEMO } from "./demo/texts.js";
import { de } from "./lang/de.js";
import { ne } from "./lang/ne.js";

export const CATALOGS: readonly Catalog[] = [
  { area: "demo", file: "packages/ui/src/i18n/demo/texts.ts", exportName: "DEMO", messages: DEMO },
];

export const TRANSLATIONS: readonly Translation[] = [de, ne];

/** The languages a person can choose, English first. */
export const AVAILABLE: readonly string[] = ["en", ...TRANSLATIONS.map((t) => t.locale)];
