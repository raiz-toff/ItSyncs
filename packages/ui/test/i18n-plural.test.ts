/**
 * Plural forms in English, Nepali, Hindi, German, Russian, Arabic and Japanese (specs/010-languages,
 * section 3). Each language has the forms of its own rules, from the runtime (CLDR), and a text with
 * a form for each of them gets the right one for every number.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createTranslator,
  message,
  type Problem,
  pickLocale,
  type Translation,
} from "#src/i18n/index.js";

const FILES = message<{ n: number }>(
  "test.files",
  "{n, plural, one {# file} other {# files}}",
  "A test: a number of files.",
);

/** A file name in each language's forms, with the numbers written the language's way. */
const TRANSLATIONS: readonly Translation[] = [
  {
    locale: "ne",
    name: "नेपाली",
    status: "draft",
    messages: { "test.files": "{n, plural, one {# फाइल} other {# फाइलहरू}}" },
  },
  {
    locale: "hi",
    name: "हिन्दी",
    status: "draft",
    messages: { "test.files": "{n, plural, one {# फ़ाइल} other {# फ़ाइलें}}" },
  },
  {
    locale: "de",
    name: "Deutsch",
    status: "draft",
    messages: { "test.files": "{n, plural, one {# Datei} other {# Dateien}}" },
  },
  {
    locale: "ru",
    name: "Русский",
    status: "draft",
    messages: {
      "test.files": "{n, plural, one {# файл} few {# файла} many {# файлов} other {# файла}}",
    },
  },
  {
    locale: "ar",
    name: "العربية",
    status: "draft",
    messages: {
      "test.files":
        "{n, plural, zero {لا ملفات} one {ملف واحد} two {ملفان} few {# ملفات} many {# ملفًا} other {# ملف}}",
    },
  },
  {
    locale: "ja",
    name: "日本語",
    status: "draft",
    messages: { "test.files": "{n, plural, other {# 個のファイル}}" },
  },
];

function t(locale: string, n: number): { text: string; problems: Problem[] } {
  const problems: Problem[] = [];
  const tr = createTranslator({
    choice: { locale, direction: locale === "ar" ? "rtl" : "ltr", formatLocale: locale },
    translations: TRANSLATIONS,
    report: (p) => problems.push(p),
  });
  return { text: tr.t(FILES, { n }), problems };
}

const FSI = "\u2068";

const CASES: Readonly<Record<string, readonly (readonly [number, string])[]>> = {
  // English: one for 1 alone.
  en: [
    [0, "0 files"],
    [1, "1 file"],
    [2, "2 files"],
    [21, "21 files"],
    [1000, "1,000 files"],
  ],
  // Nepali: one for 1 alone. Devanagari digits, and the South Asian grouping of digits.
  ne: [
    [0, "० फाइलहरू"],
    [1, "१ फाइल"],
    [2, "२ फाइलहरू"],
    [21, "२१ फाइलहरू"],
    [123456, "१,२३,४५६ फाइलहरू"],
  ],
  // Hindi: 0 and 1 both take "one". Latin digits by default, South Asian grouping.
  hi: [
    [0, "0 फ़ाइल"],
    [1, "1 फ़ाइल"],
    [2, "2 फ़ाइलें"],
    [123456, "1,23,456 फ़ाइलें"],
  ],
  // German: one for 1 alone; a dot groups thousands.
  de: [
    [0, "0 Dateien"],
    [1, "1 Datei"],
    [2, "2 Dateien"],
    [1000, "1.000 Dateien"],
  ],
  // Russian: one (1, 21, 101), few (2–4, 22–24), many (0, 5–20, 25–30, 11–14).
  ru: [
    [0, "0 файлов"],
    [1, "1 файл"],
    [2, "2 файла"],
    [4, "4 файла"],
    [5, "5 файлов"],
    [11, "11 файлов"],
    [12, "12 файлов"],
    [14, "14 файлов"],
    [21, "21 файл"],
    [22, "22 файла"],
    [25, "25 файлов"],
    [101, "101 файл"],
    [111, "111 файлов"],
  ],
  // Arabic: six forms. 0, 1, 2 have words of their own; 3–10 few; 11–99 many; 100–102 other.
  // The runtime writes Latin digits for "ar" (CLDR 42 and later); "ar-EG" would write ٣.
  ar: [
    [0, "لا ملفات"],
    [1, "ملف واحد"],
    [2, "ملفان"],
    [3, "3 ملفات"],
    [10, "10 ملفات"],
    [11, "11 ملفًا"],
    [99, "99 ملفًا"],
    [100, "100 ملف"],
    [102, "102 ملف"],
    [103, "103 ملفات"],
  ],
  // Japanese: no plural forms. One text for every number.
  ja: [
    [0, "0 個のファイル"],
    [1, "1 個のファイル"],
    [2, "2 個のファイル"],
    [1000, "1,000 個のファイル"],
  ],
};

for (const [locale, cases] of Object.entries(CASES)) {
  test(`plural forms: ${locale}`, () => {
    for (const [n, expected] of cases) {
      const { text, problems } = t(locale, n);
      assert.deepEqual(problems, [], `${locale} ${n}`);
      assert.equal(text.replaceAll(FSI, "").replaceAll("\u2069", ""), expected, `${locale} ${n}`);
    }
  });
}

test("each language's forms are the runtime's: a translation can name exactly these", () => {
  const forms = (tag: string): string[] =>
    new Intl.PluralRules(tag).resolvedOptions().pluralCategories as string[];
  assert.deepEqual(forms("en").sort(), ["one", "other"]);
  assert.deepEqual(forms("ne").sort(), ["one", "other"]);
  assert.deepEqual(forms("hi").sort(), ["one", "other"]);
  assert.deepEqual(forms("de").sort(), ["one", "other"]);
  assert.deepEqual(forms("ru").sort(), ["few", "many", "one", "other"]);
  assert.deepEqual(forms("ar").sort(), ["few", "many", "one", "other", "two", "zero"]);
  assert.deepEqual(forms("ja"), ["other"]);
});

test("=1 is exactly one: Russian 21 takes the 'one' form, and not the text for a single copy", () => {
  const removeAll = message<{ n: number }>(
    "test.removeAll",
    "{n, plural, =1 {Remove the copy} other {Remove all # copies}}",
    "A test.",
  );
  const tr = createTranslator({
    choice: { locale: "ru", direction: "ltr", formatLocale: "ru" },
    translations: [
      {
        locale: "ru",
        name: "Русский",
        status: "draft",
        messages: {
          "test.removeAll":
            "{n, plural, =1 {Удалить копию} one {Удалить все # копию} few {Удалить все # копии} many {Удалить все # копий} other {Удалить все # копии}}",
        },
      },
    ],
  });
  assert.equal(tr.t(removeAll, { n: 1 }), "Удалить копию");
  assert.equal(tr.t(removeAll, { n: 21 }), "Удалить все 21 копию");
  assert.equal(tr.t(removeAll, { n: 3 }), "Удалить все 3 копии");
  assert.equal(tr.t(removeAll, { n: 5 }), "Удалить все 5 копий");
});

test("a language without a translation is English with English forms, and never an id", () => {
  const locale = pickLocale(["pl-PL"], ["en", "de"]);
  assert.equal(locale, "en");
  const tr = createTranslator({
    choice: { locale: "pl", direction: "ltr", formatLocale: "pl" },
    translations: TRANSLATIONS,
  });
  // Polish says 22 is "few" and 25 "many"; English texts know only one and other.
  assert.equal(tr.t(FILES, { n: 22 }), "22 files");
  assert.equal(tr.t(FILES, { n: 1 }), "1 file");
  assert.equal(tr.t(FILES, { n: 21 }), "21 files");
});

test("a translation that lacks a form its language needs falls to 'other', and the check finds it", () => {
  const tr = createTranslator({
    choice: { locale: "ru", direction: "ltr", formatLocale: "ru" },
    translations: [
      {
        locale: "ru",
        name: "Русский",
        status: "draft",
        messages: { "test.files": "{n, plural, one {# файл} other {# файлов}}" },
      },
    ],
  });
  // Written so, 3 is wrong Russian ("3 файлов"); tools/i18n/check.mjs reports the missing "few".
  assert.equal(tr.t(FILES, { n: 3 }), "3 файлов");
});
