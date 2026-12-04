/**
 * The ground for other languages (specs/010-languages): the message format, the fallback to English,
 * the choice of language in the plugin and on the admin page, numbers, sizes, dates and lists, the
 * two pseudo-languages, and the demo card in German and Nepali.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { toHtml } from "#src/html.js";
import { DEMO_FACTS, demoCard } from "#src/i18n/demo/screen.js";
import { DEMO } from "#src/i18n/demo/texts.js";
import {
  AVAILABLE,
  adminLocale,
  argumentsOf,
  bestMatch,
  CATALOGS,
  createTranslator,
  direction,
  englishTranslator,
  fallbackChain,
  formatsFor,
  MessageSyntaxError,
  message,
  type Problem,
  parseMessage,
  pluginLocale,
  printParts,
  TRANSLATIONS,
} from "#src/i18n/index.js";

const CLOCK = { nowMs: Date.UTC(2026, 10, 29, 13, 10), offsetMinutes: 60 };
const FSI = "\u2068";
/** The runtime puts a no-break space between a number and its unit; the tests write a plain one. */
const plain = (text: string): string => text.replaceAll("\u00A0", " ").replaceAll("\u202F", " ");
const PDI = "\u2069";

test("message: an apostrophe is text, except before a brace", () => {
  const en = englishTranslator();
  const m = message<{ name: string }>(
    "test.apostrophe",
    "{name} can't be synced. Write '{name}' or ''quoted''.",
    "A test.",
  );
  assert.equal(en.t(m, { name: "a.md" }), "a.md can't be synced. Write {name} or 'quoted'.");
});

test("message: select chooses by a word, with other as the rest", () => {
  const m = message<{ kind: string; name: string }>(
    "test.select",
    "{kind, select, file {The file {name}} folder {The folder {name}} other {{name}}} is kept.",
    "A test.",
  );
  const en = englishTranslator();
  assert.equal(en.t(m, { kind: "file", name: "a" }), "The file a is kept.");
  assert.equal(en.t(m, { kind: "folder", name: "b" }), "The folder b is kept.");
  assert.equal(en.t(m, { kind: "link", name: "c" }), "c is kept.");
});

test("message: # in a select inside a plural is the number", () => {
  const m = message<{ n: number; kind: string }>(
    "test.nested",
    "{n, plural, one {{kind, select, file {# file} other {# item}}} other {{kind, select, file {# files} other {# items}}}}",
    "A test.",
  );
  assert.equal(englishTranslator().t(m, { n: 3, kind: "file" }), "3 files");
  assert.equal(englishTranslator().t(m, { n: 1, kind: "x" }), "1 item");
});

test("message: texts that are not messages are refused with the place", () => {
  for (const bad of [
    "{n, plural, one {x}}",
    "{n",
    "a } b",
    "{n, fancy}",
    "{n, plural, lots {x} other {y}}",
  ]) {
    assert.throws(() => parseMessage(bad), MessageSyntaxError, bad);
  }
});

test("message: printing parts gives a text that reads back the same", () => {
  for (const m of Object.values(DEMO)) {
    const parts = parseMessage(m.text);
    assert.deepEqual(parseMessage(printParts(parts)), parts, m.id);
  }
});

test("message: the arguments of a text, and how it reads each", () => {
  const args = argumentsOf(parseMessage(DEMO.transfer.text));
  assert.deepEqual(
    [...args],
    [
      ["direction", "select"],
      ["name", "plain"],
      ["percent", "plain"],
    ],
  );
});

test("fallback: a text a language lacks is English; an id is never shown", () => {
  const tr = createTranslator({
    choice: { locale: "de", direction: "ltr", formatLocale: "de" },
    translations: [{ locale: "de", name: "Deutsch", status: "draft", messages: {} }],
  });
  const text = tr.t(DEMO.syncNow);
  assert.equal(text, "Sync now");
  assert.equal(tr.translated(DEMO.syncNow), false);
});

test("fallback: de-AT uses de; a broken or foreign translation is skipped and reported", () => {
  const problems: Problem[] = [];
  const tr = createTranslator({
    choice: { locale: "de-AT", direction: "ltr", formatLocale: "de-AT" },
    translations: [
      {
        locale: "de",
        name: "Deutsch",
        status: "draft",
        messages: {
          "demo.syncNow": "Jetzt synchronisieren",
          "demo.sending.line": "{n, plural, one {# Änderung}", // broken
          "demo.synced.checked": "Geprüft {wann}.", // a value the English text does not have
        },
      },
    ],
    report: (p) => problems.push(p),
  });
  assert.deepEqual(fallbackChain("de-AT"), ["de-AT", "de", "en"]);
  assert.equal(tr.t(DEMO.syncNow), "Jetzt synchronisieren");
  assert.equal(tr.t(DEMO.sendingLine, { n: 2 }), "2 changes to send, kept here.");
  assert.equal(tr.t(DEMO.syncedChecked, { when: "gestern" }), "Checked gestern.");
  assert.deepEqual(
    problems.map((p) => p.id),
    ["demo.sending.line", "demo.synced.checked"],
  );
  // Told once, however often the text is shown.
  tr.t(DEMO.sendingLine, { n: 3 });
  assert.equal(problems.length, 2);
});

test("fallback: a value missing at run time writes … and not a crash", () => {
  const problems: Problem[] = [];
  const tr = createTranslator({
    choice: { locale: "en", direction: "ltr", formatLocale: "en-GB" },
    translations: [],
    report: (p) => problems.push(p),
  });
  const broken = DEMO.sendingLine as unknown as typeof DEMO.syncNow;
  assert.equal(tr.t(broken), "… changes to send, kept here.");
  assert.equal(problems.length, 1);
});

test("plugin: Obsidian's language wins; English when Obsidian is English", () => {
  const available = ["en", "de", "ne", "pt-BR", "zh", "zh-TW"];
  const pick = (obsidian: string | null, system: string[]): string =>
    pluginLocale({ obsidian, system }, available).locale;
  assert.equal(pick("de", ["en-US"]), "de");
  assert.equal(pick("en", ["de-DE"]), "en");
  assert.equal(pick("ne", ["en-US"]), "ne");
  assert.equal(pick("pt", ["en"]), "pt-BR");
  assert.equal(pick("zh-TW", ["en"]), "zh-TW");
  assert.equal(pick("zh", ["en"]), "zh");
  assert.equal(pick("fr", ["de-DE"]), "en");
  assert.equal(pick(null, ["de-DE", "en"]), "de");
  assert.equal(pick("", ["xx-not-a-tag!", "ne-NP"]), "ne");
  assert.equal(pick("en-XA", []), "en-XA");
});

test("plugin: English keeps the system's English region for dates, else the unambiguous form", () => {
  assert.equal(
    pluginLocale({ obsidian: "en", system: ["en-US"] }, AVAILABLE).formatLocale,
    "en-US",
  );
  assert.equal(
    pluginLocale({ obsidian: "en", system: ["de-DE"] }, AVAILABLE).formatLocale,
    "en-GB",
  );
  assert.equal(pluginLocale({ obsidian: "de", system: ["en-US"] }, AVAILABLE).formatLocale, "de");
});

test("admin page: the person's choice, then the browser's languages in order, then English", () => {
  const available = ["en", "de", "ne", "ar"];
  assert.equal(
    adminLocale({ chosen: null, browser: ["fr-FR", "de-CH", "en"] }, available).locale,
    "de",
  );
  assert.equal(adminLocale({ chosen: "ne", browser: ["de"] }, available).locale, "ne");
  assert.equal(adminLocale({ chosen: null, browser: [] }, available).locale, "en");
  const arabic = adminLocale({ chosen: null, browser: ["ar-EG"] }, available);
  assert.equal(arabic.locale, "ar");
  assert.equal(arabic.direction, "rtl");
});

test("direction: from the language's script", () => {
  for (const rtl of ["ar", "he", "fa", "ur", "ps", "ckb", "dv", "yi", "ar-XB"]) {
    assert.equal(direction(rtl), "rtl", rtl);
  }
  for (const ltr of ["en", "ne", "hi", "de", "ru", "ja", "zh-TW", "en-XA", "not a tag"]) {
    assert.equal(direction(ltr), "ltr", ltr);
  }
});

test("bestMatch: a region falls to its language; a script is never swapped", () => {
  assert.equal(bestMatch("de-AT", ["en", "de"]), "de");
  assert.equal(bestMatch("zh-Hant-TW", ["zh-Hant"]), "zh-Hant");
  assert.equal(bestMatch("zh-TW", ["zh"]), null);
  assert.equal(bestMatch("sr-Latn", ["sr"]), null);
  assert.equal(bestMatch("sr", ["sr-Cyrl"]), "sr-Cyrl");
});

test("formats: numbers, percents and sizes in the language's way", () => {
  const wrap = (f: ReturnType<typeof formatsFor>) => ({
    number: (n: number) => plain(f.number(n)),
    percent: (n: number) => plain(f.percent(n)),
    size: (n: number) => plain(f.size(n)),
  });
  const en = wrap(formatsFor("en-GB"));
  const de = wrap(formatsFor("de"));
  const ne = wrap(formatsFor("ne"));
  assert.equal(en.number(1234567), "1,234,567");
  assert.equal(de.number(1234567), "1.234.567");
  assert.equal(ne.number(1234567), "१२,३४,५६७");
  assert.equal(en.percent(45), "45%");
  assert.equal(de.percent(45), "45 %");
  assert.equal(en.size(1), "1 byte");
  assert.equal(en.size(512), "512 bytes");
  assert.equal(en.size(2_500_000_000), "2.5 GB");
  assert.equal(en.size(12_400_000), "12 MB");
  assert.equal(de.size(2_500_000_000), "2,5 GB");
  assert.equal(ne.size(2_500_000_000), "२.५ GB");
});

test("formats: dates, times ago, day headings and lists", () => {
  const en = formatsFor("en-GB");
  const de = formatsFor("de");
  const at = Date.UTC(2026, 2, 5, 13, 2);
  const clock = { nowMs: at, offsetMinutes: 60 };
  assert.equal(en.dateTime(at, clock), "5 Mar 2026, 14:02");
  assert.equal(plain(de.dateTime(at, clock)), "05.03.2026, 14:02");
  assert.equal(en.ago(at - 30_000, clock), "now");
  assert.equal(en.ago(at - 5 * 60_000, clock), "5 minutes ago");
  assert.equal(de.ago(at - 5 * 60_000, clock), "vor 5 Minuten");
  assert.equal(en.ago(at - 3 * 3_600_000, clock), "3 hours ago");
  assert.equal(en.ago(at - 24 * 3_600_000, clock), "yesterday");
  assert.equal(de.ago(at - 3 * 24 * 3_600_000, clock), "vor 3 Tagen");
  assert.equal(en.ago(at - 40 * 24 * 3_600_000, clock), "24 Jan 2026, 14:02");
  assert.equal(en.day(at - 60_000, clock), "Today");
  assert.equal(de.day(at - 24 * 3_600_000, clock), "Gestern");
  assert.equal(en.list(["a", "b", "c"]), "a, b and c");
  assert.equal(de.list(["a", "b"], "or"), "a oder b");
  assert.equal(formatsFor("ne").list(["a", "b", "c"]), "a, b र c");
  assert.equal(formatsFor("ja").list(["a", "b", "c"]), "a、b、c");
});

test("formats: a tag the runtime can't read writes English", () => {
  const odd = formatsFor("x-not-valid!");
  assert.equal(odd.number(1234), "1,234");
  assert.equal(odd.size(2_500_000), "2.5 MB");
  assert.equal(odd.list(["a", "b", "c"]), "a, b and c");
});

test("values in a sentence keep their own direction", () => {
  const en = englishTranslator();
  assert.equal(en.t(DEMO.kept, { kind: "file", name: "a.md" }), "The file a.md is kept.");
  // A right-to-left name in an English sentence is isolated, so the full stop stays at the end.
  assert.equal(
    en.t(DEMO.kept, { kind: "file", name: "ملف.md" }),
    `The file ${FSI}ملف.md${PDI} is kept.`,
  );
});

test("pseudo en-XA: accented, longer, framed; values unchanged", () => {
  const tr = createTranslator({
    choice: pluginLocale({ obsidian: "en-XA", system: [] }, AVAILABLE),
    translations: TRANSLATIONS,
  });
  const text = tr.t(DEMO.kept, { kind: "file", name: "Recipes.md" });
  assert.match(text, /^⟦Ţĥé~+ ƒîļé~+ Recipes\.md îš ķéþţ~+\.⟧$/);
  const english = englishTranslator().t(DEMO.diskFull, { size: "2.5 GB" });
  const pseudo = tr.t(DEMO.diskFull, { size: "2.5 GB" });
  assert.ok(pseudo.length >= english.length * 1.3, `${pseudo.length} vs ${english.length}`);
});

test("pseudo ar-XB: right to left, each word turned, values isolated", () => {
  const choice = pluginLocale({ obsidian: "ar-XB", system: [] }, AVAILABLE);
  assert.equal(choice.direction, "rtl");
  const tr = createTranslator({ choice, translations: TRANSLATIONS });
  assert.equal(
    tr.t(DEMO.kept, { kind: "folder", name: "Projects" }),
    `\u200F\u202EThe\u202C \u202Efolder\u202C ${FSI}Projects${PDI} \u202Eis\u202C \u202Ekept\u202C.`,
  );
});

test("the slice: German and Nepali have every demo text, and each reads only English values", () => {
  const demo = CATALOGS.find((c) => c.area === "demo");
  assert.ok(demo !== undefined);
  for (const translation of TRANSLATIONS) {
    for (const m of Object.values(demo.messages)) {
      const raw = translation.messages[m.id];
      assert.ok(raw !== undefined, `${translation.locale} lacks ${m.id}`);
      const theirs = argumentsOf(parseMessage(raw));
      const ours = argumentsOf(parseMessage(m.text));
      for (const name of theirs.keys()) assert.ok(ours.has(name), `${m.id}: {${name}}`);
    }
  }
});

test("the slice: the card in every language, with no id, no problem and no English left", () => {
  const ids = Object.values(DEMO).map((m) => m.id);
  for (const tag of ["en", "de", "ne", "ru", "en-XA", "ar-XB"]) {
    const problems: Problem[] = [];
    const choice = pluginLocale({ obsidian: tag, system: ["en-GB"] }, AVAILABLE);
    const tr = createTranslator({
      choice,
      translations: TRANSLATIONS,
      report: (p) => problems.push(p),
    });
    for (const facts of DEMO_FACTS) {
      const translation = TRANSLATIONS.find((t) => t.locale === choice.locale) ?? null;
      const html = toHtml(demoCard(tr, facts, CLOCK, translation));
      assert.deepEqual(problems, [], tag);
      for (const id of ids) assert.ok(!html.includes(id), `${tag} shows ${id}`);
      assert.ok(html.includes(`lang="${choice.locale}"`));
      assert.ok(html.includes(`dir="${choice.direction}"`));
      if (tag === "de" || tag === "ne") {
        for (const english of ["Sync now", "Checked", "changes", "Free at least", "Remove"]) {
          assert.ok(!html.includes(english), `${tag} still says "${english}"`);
        }
      }
    }
  }
});

test("the slice: what the owner sees in German and Nepali", () => {
  const card = (tag: string): string => {
    const choice = pluginLocale({ obsidian: tag, system: [] }, AVAILABLE);
    const tr = createTranslator({ choice, translations: TRANSLATIONS });
    return [
      tr.t(DEMO.offlineLine, { n: 2 }),
      tr.t(DEMO.checking, { done: 1234, total: 56789 }),
      tr.t(DEMO.removeAll, { n: 21 }),
      tr.t(DEMO.diskFull, { size: tr.formats.size(2_500_000_000) }),
    ]
      .map(plain)
      .join("\n");
  };
  assert.equal(
    card("de"),
    [
      "2 Änderungen warten auf diesem Gerät.",
      "Dateien werden geprüft: 1.234 von 56.789",
      "Alle 21 Kopien entfernen",
      "Mindestens 2,5 GB freigeben: den Papierkorb leeren oder nicht benötigte Dateien oder Apps entfernen.",
    ].join("\n"),
  );
  assert.equal(
    card("ne"),
    [
      "२ परिवर्तनहरू यस डिभाइसमा पर्खिरहेका छन्।",
      "फाइलहरू जाँच हुँदै, ५६,७८९ मध्ये १,२३४",
      "सबै २१ प्रतिलिपिहरू हटाउनुहोस्",
      "कम्तीमा २.५ GB ठाउँ खाली गर्नुहोस्: रद्दी टोकरी खाली गर्नुहोस्, वा नचाहिने फाइल वा एप हटाउनुहोस्।",
    ].join("\n"),
  );
});
