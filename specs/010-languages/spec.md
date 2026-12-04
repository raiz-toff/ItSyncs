# 010: Ready for other languages

Status: the ground is built (`packages/ui/src/i18n`, `tools/i18n`). No existing screen uses it yet.
The texts move over after the two rewrites of the English texts end (section 8).

## 1. Why

Every text is English and written inside the code. The owner and many users do not have English as
their first language, and Obsidian itself has 70+ languages. Translating later must not mean
rewriting the interface. So the rules and the tools come first, and the texts are moved once.

## 2. What is there today

Counted by `node tools/i18n/check.mjs --inventory` (a reader of the source, so counts can be off by a
few). The full table and every finding are in the job's notes (`inventory.md`).

| Product | Where | Texts a person sees |
|---|---|---|
| Plugin | `packages/ui/src`, `packages/plugin`, `packages/obsidian-host` | 773 |
| Admin page | `packages/admin-web/src`, `packages/ui-admin/src` | 1,257 |
| Server | `packages/server-app/src` (command line, answers) | 113, plus 36 log lines and 8 error messages |
| **All** | 150 files | **2,140** |

How they are built: 1,566 plain constants, 289 templates with values, 108 `plural(…)` pairs, 22
pieces chosen inside other texts, 100 JSX texts and 105 JSX attributes (admin page only). Numbers,
sizes and times come from `packages/ui/src/format.ts`: `count` (39 calls), `bytes` (16),
`relative`/`relativeTime`/`exactTime`/`dayText` (35), all English except the date of
`exactTime` when a locale is passed.

Sentences glued in a way a translator can't fix: 239 places (36 high, 182 medium, 21 low). By kind:

| Kind | Count | Why it breaks |
|---|---|---|
| `plural(n, one, other)` and `many(…)` | 111 (118 calls; 4 with a computed text) | Two forms. Russian, Polish and Ukrainian need 3 or 4, Arabic 6, Japanese 1. Hindi puts 0 with 1. `n === 1` also differs from the "one" form: in Russian 21 is "one". |
| `n === 1 ? "word" : "words"` by hand | 9 | The same, without even a helper. |
| A piece chosen in code (`"a file"` when the name is missing) | 15 | Case and gender change with the sentence around it ("einer Datei", "файла"). |
| JSX text next to `{values}` | 14 | Word order is fixed in markup. |
| A number in a sentence with no plural form | 29 | "3 of 40 devices": the noun's form depends on the number in most languages. |
| A number, size or date written the English way | 31 | `1,234` is `1.234` in German, `१,२३४` in Nepali; "2.5 GB" is "2,5 GB". |
| Joined with a separator | 28 | "a, b, c" is a list, which `Intl.ListFormat` writes in each language. |
| Values side by side | 2 | Order fixed in code. |

The 20 worst, with file and line, are in the job report; all 239 are in `inventory.md`.

## 3. The approach (decided)

1. **Message format: ICU MessageFormat, the part we need.** `{name}`, `{n, number}`,
   `{n, plural, =0 {…} one {# file} other {# files}}`, `{kind, select, file {…} folder {…} other {…}}`.
   It is the format of Android, iOS (as `.xcstrings` plural variants), FormatJS, Weblate, Crowdin and
   Lokalise, and the one translators know. The plural forms come from `Intl.PluralRules` (CLDR data in
   the runtime). A reader and writer of this part is 350 lines (`message.ts`) and needs no package.
2. **Numbers, sizes, dates, "5 minutes ago", lists: `Intl`.** `formats.ts` wraps
   `Intl.NumberFormat` (also units: byte, KB, MB, GB, TB, and percent), `Intl.DateTimeFormat`,
   `Intl.RelativeTimeFormat` and `Intl.ListFormat`. When a runtime lacks one of them, the English form
   is written. Values are written by these before they go into a text, so the text only places them.
3. **No new dependency.** i18next (used by the Tasks plugin) writes plurals as keys with suffixes and
   has its own format; FormatJS is correct but adds tens of KB to a plugin that must stay one file.
   Everything needed is built into the runtime: `Intl` is in Electron, every phone browser engine
   Obsidian runs on, and Node.
4. **The plugin speaks Obsidian's language.** `getLanguage()` (Obsidian 1.8.7 and later, the
   plugin's `minAppVersion`) gives the code the person chose in Obsidian ("en" by default). The Tasks
   plugin does the same and has no setting of its own; we follow that. A person who keeps Obsidian in
   English gets English, even on a German system. Older plugins read `localStorage.language` or
   `moment.locale()`; neither is needed now.
5. **The admin page:** the language the person chose on the page (kept in the browser), else the
   browser's languages in order (`navigator.languages`), else English. A language list on the Settings
   page shows each language in its own name and marks drafts.
6. **The server's messages stay English** for now: log lines and the command line are for the person
   who runs the server, and answers to devices carry codes that the plugin words in the person's
   language. Server texts move last, if at all (section 8, step 6).
7. **Fallback:** the chosen language ("pt-BR"), then its parent ("pt"), then English. A text that is
   missing, can't be read, or names a value the English text does not have, is shown in English and
   told once to a `report` function. Never an id, never a broken text. A missing value writes "…".
8. **Right to left:** the direction comes from the language's script (`Intl.Locale#maximize`), and the
   root element of a screen gets `lang` and `dir`. A value inside a sentence (a file name) is isolated
   with Unicode marks (FSI…PDI) when the language is right to left or the value has right-to-left
   letters, so "ملاحظات.md" does not pull the full stop to the wrong side. Styles must use logical
   properties (`margin-inline-start`, not `margin-left`): today `packages/ui/styles/device.css` has
   none with left or right, and the admin page uses only logical classes (`ms-`, `pe-`, `text-start`).
9. **Two pseudo-languages for tests:** `en-XA` (accented, 50% longer per word, framed in ⟦ ⟧) shows
   untranslated, cut-off and glued text; `ar-XB` (each word turned with RLO…PDF, laid out right to
   left) shows broken mirroring. Both are made from English at run time; nobody maintains them.
10. **Texts live in code; each language is one file.** English: `message(id, text, where)` next to the
   screen, with a note for translators. Other languages: `lang/<tag>.ts`, id → text, with the note and
   the English text above each line as comments. `tools/i18n/language-file.mjs <tag>` writes and
   updates it. `tools/i18n/check.mjs` fails on a broken or foreign translation, a missing plural form,
   an id without English, and a moved screen with a text outside a catalog or a glued sentence.

## 4. How a text is written (rules for whoever writes English texts)

These keep a text translatable. The check enforces the first five in moved files.

1. One message is one whole sentence, or several. Never a piece: no `"a file"` put into another text.
   When the name may be missing, write two texts (`{path} was combined.` and `A file was combined.`).
2. Values are named: `{path}`, `{n}`, `{when}`. Never `+`, never a template with words in code.
3. A count uses `{n, plural, one {# file} other {# files}}`, even in English where it looks like two
   forms. Write `=1 {…}` (and `=0 {…}`) only when the text for exactly one is different in meaning
   ("Remove the copy" against "Remove all # copies"); "one" is a grammar form, and in Russian it is
   also 21, 31, 101.
4. A word that changes with a kind is a `select`: `{kind, select, file {…} folder {…} other {…}}`, so
   languages with gender can write each case their own way.
5. Numbers, sizes, dates, times ago and lists are written by `tr.formats` before they go in: never
   `count()`, `bytes()`, `toFixed()` or `join(", ")` in a text.
6. Quotes belong to the text: `"{path}" can't be synced.` A German translator writes „{path}“.
7. Each text has a note: where it is shown, what each value holds, how long it may be.
8. A changed meaning gets a new id. A fixed typo keeps the id.
9. A heading, a button and a sentence that say the same thing are still three texts: their grammar
   differs in other languages.

## 5. The parts (built)

| File | What |
|---|---|
| `packages/ui/src/i18n/message.ts` | Reads and writes the ICU part; `formatParts` with the language's plural rules. |
| `packages/ui/src/i18n/catalog.ts` | `message<V>(id, text, where)`: the English text, typed with its values. `Translation`: one language. |
| `packages/ui/src/i18n/translator.ts` | `createTranslator({ choice, translations, report })` → `tr.t(text, values)`, `tr.formats`, `tr.direction`. |
| `packages/ui/src/i18n/locale.ts` | `pluginLocale`, `adminLocale`, `pickLocale`, `bestMatch`, `fallbackChain`, `direction`. |
| `packages/ui/src/i18n/formats.ts` | number, percent, size, date, date and time, ago, day heading, list. |
| `packages/ui/src/i18n/pseudo.ts` | `en-XA` and `ar-XB`. |
| `packages/ui/src/i18n/registry.ts` | Every catalog and every language: the list the check reads. |
| `packages/ui/src/i18n/lang/de.ts`, `ne.ts` | German and Nepali, draft. |
| `packages/ui/src/i18n/demo/*` | The slice (section 6). |
| `tools/i18n/check.mjs` | The check, and `--inventory`. |
| `tools/i18n/language-file.mjs` | Writes or updates one language's file. |
| `tools/i18n/plurals.mjs` | Turns each `plural(…)` pair into the ICU text, as a list to paste (step 3). |
| `tools/i18n/demo.mjs` | `dist/i18n-demo/index.html`: the slice in six languages side by side. |
| `packages/ui/test/i18n*.test.ts`, `tools/i18n/*.test.mjs` | Tests: plural forms in English, Nepali, Hindi, German, Russian, Arabic and Japanese; fallback; choice of language; formats; pseudo-languages; the slice; the check. |

Everything in `packages/ui/src/i18n` is plugin-safe (no `window`, no Node), so the plugin and the
admin page use the same code. The values are typed: `tr.t(DEMO.checking, { done: 3 })` fails to
compile, as `total` is missing.

## 6. The slice

Every area of texts was being rewritten by the two other jobs, so the slice is a demo status card in
new files (`packages/ui/src/i18n/demo/`): 17 texts modelled on the plugin's status texts, chosen to
show what breaks most: plural forms with `=0` and `=1`, a select by kind, a file name in the sentence,
two numbers in another order (Nepali puts the total first), a size, a percent, "5 minutes ago", a
date, a list, and a draft mark. German and Nepali are complete. `node tools/i18n/demo.mjs` writes a
page with the card in English, German, Nepali, Russian (no translation: English, no ids), `en-XA` and
`ar-XB`.

## 7. How a small project gets and reviews translations

- **Where translators work:** the language's file in the repository, edited on GitHub's web page or
  in a pull request: the way Obsidian's own translations work (`obsidianmd/obsidian-translations`: copy
  the English file, translate, open a pull request). Each line has its note and the English above it.
- **Later, if many come:** Hosted Weblate is free for libre projects and has a check for ICU
  MessageFormat; Crowdin has an open source plan. Both read JSON files; a 40-line export/import to JSON
  would be added then. Not built now.
- **Review:** a language ships as `status: "draft"` until a second person whose first language it is
  has read it on the demo page and in the app. The admin page marks drafts in its list. The check must
  pass. A new language is not shipped below 90% translated (the check prints the share).
- **Never machine-translated** text without a speaker's review.

## 8. Migration plan (after the two rewrites end)

Order: plugin first (most users see it, and Obsidian already has the person's language), then the
admin page, then server messages if ever. Each step is one commit per area, with its tests updated.

| Step | What | Size |
|---|---|---|
| 1 | Wire the ground: plugin reads `getLanguage()`, makes one translator at start and passes it with the `Clock` to every model; the admin page makes one from `adminLocale` and sets `lang`/`dir` on `<html>`. Admin `build.ts` must stop writing `dir="ltr"`. | S |
| 2 | `format.ts`: `count`, `bytes`, `relative*`, `dayText`, `exactTime` call `tr.formats` (same English output for "en-GB", so tests stay). `plural()` stays only until step 3 ends, then is removed. | S |
| 3 | Plugin text modules, one file at a time (`device/text.ts` 642 lines, then `activity.ts`, `items.ts`, `conflict.ts`, `pairing.ts`, `settings.ts`, `status.ts`, `history.ts`, `native.ts`, `parts.ts`, `shortcuts.ts`): each constant → `message("plugin.<area>.<key>", text, where)`; each `plural(n, a, b)` → the ICU text that `tools/i18n/plurals.mjs` prints; each function that returns text → a `message<V>` and a call `tr.t(M.x, { … })` at the place that used it. Fix the 36 high findings while moving (each needs a second whole sentence, not code). | M (about 775 texts) |
| 4 | Admin page: `ui-admin/src/text.ts` and the `ui-admin` models like step 3; `admin-web/src/words.ts` likewise; then the JSX texts and attributes of `admin-web/src/screens/*` move into `words.ts` messages (100 + 105). | L (about 1,260 texts) |
| 5 | Each moved file is checked by `tools/i18n/check.mjs` from the first commit on (a file that imports the ground is a moved file). `admin:check` runs its right-to-left sweep with `ar-XB`, and screenshots with `en-XA`. | S |
| 6 | Server command line and answers: only if the owner wants it. | M |

Mechanical, by a script where it helps:
- `tools/i18n/plurals.mjs` prints, for every `plural(…)` and `many(…)` call, the ICU text to paste
  (118 calls today: 114 printed, each read back by the message reader; 4 have a computed text and are
  moved by hand). It writes nothing: the person moving the file decides the id and the note.
- The ids follow the export path: `STATUS.sending(n).what` becomes `plugin.status.sending.what`.
- The existing tests that compare English text keep working: the English translator writes the same
  English (dates in "en-GB": "5 Mar 2026, 14:02", the form `format.ts` writes today).

What translators get after step 3: `packages/ui/src/i18n/lang/<tag>.ts`, one file per language, with
every text in screen order, each with a comment that says where it is shown and the English text. For
the admin page, a second file per language (`lang/admin/<tag>.ts`), so the plugin does not carry the
admin page's texts.

Size of a language in the plugin: the English texts are 36 KB today (measured on the source; the
admin page's are 42 KB). A translation is about as large, more for scripts that take 3 bytes a
letter such as Devanagari. Ten languages add about 400 KB to `main.js` (not measured in a build). If that grows too much, the languages can be packed with
`CompressionStream` and unpacked on demand. Not needed for the first few.

## 9. Open questions for the owner

- A. The plugin follows Obsidian's language only (recommended, as Tasks does), or B. also has its
  own language setting.
- A. Server messages stay English (recommended), or B. they follow a server setting.
- German: "du" or "Sie"? The draft avoids both. Obsidian's own German should decide.
