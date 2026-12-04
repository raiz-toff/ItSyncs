/**
 * Tests of the text check: `node --test tools/i18n/` (after `npm run build`).
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { check } from "./check.mjs";
import { scanFile } from "./scan.mjs";
import { findTexts, looksLikeText } from "./texts.mjs";

const ground = await import(new URL("../../packages/ui/dist/src/i18n/index.js", import.meta.url).href);

test("scan: JSX text with an apostrophe is text, not the start of a string", () => {
  const src = `const a = () => <p className="x">You can't do this. {count(n)} left</p>;\nconst b = "after";`;
  const { tokens } = scanFile(src, { jsx: true });
  const strings = tokens.filter((t) => t.kind === "string").map((t) => t.value);
  assert.deepEqual(strings, ["after"]);
  const found = findTexts("a.tsx", src);
  assert.deepEqual(
    found.texts.map((t) => t.text),
    ["You can't do this.", "left"],
  );
  assert.equal(found.glue[0].rule, "jsx-mix");
});

test("scan: a generic in TSX is not JSX, a division is not a regex", () => {
  const src = "const f = useState<string>(\"Hello there\"); const g = a / b / c; const h = <T,>(x: T) => x;";
  const found = findTexts("a.tsx", src);
  assert.deepEqual(found.texts.map((t) => t.text), ["Hello there"]);
});

test("texts: code strings are not texts", () => {
  for (const code of ["flex items-center gap-2", "text/html; charset=utf-8", "default-src 'none'", "sync-now", "camelCase", "SELECT * FROM x", "https://x.org", "max-age=0"]) {
    assert.equal(looksLikeText(code), false, code);
  }
  for (const text of ["Synced", "Sync now", "less than a minute ago", "Language:", "नेपाली भाषा"]) {
    assert.equal(looksLikeText(text), true, text);
  }
});

test("texts: each kind of glued sentence is found", () => {
  const src = [
    'const a = plural(n, "{n} file", "{n} files");',
    'const b = `${count(n)} ${n === 1 ? "file was" : "files were"} kept.`;',
    'const c = "Sent to " + name + " now";',
    'const d = `The change to ${path === null ? "a file" : path} is kept.`;',
    "const e = `Checking files, ${count(done)} of ${count(total)}`;",
    "const f = `Checked ${relativeTime(at, clock)}.`;",
    'const g = names.join(", ");',
    "// i18n-ignore: a made-up name",
    'const h = "Made Up Name";',
  ].join("\n");
  const rules = findTexts("a.ts", src).glue.map((g) => `${g.rule}:${g.line}`);
  for (const want of ["two-forms:1", "inline-plural:2", "concat:3", "fragment:4", "number:5", "english-format:6", "join:7"]) {
    assert.ok(rules.includes(want), `${want} in ${rules.join(" ")}`);
  }
  assert.ok(!findTexts("a.ts", src).texts.some((t) => t.text === "Made Up Name"));
});

const english = ground.message("t.files", "{n, plural, one {# file} other {# files}}", "A test: files.");

function fakeGround(messages, extra = {}) {
  return {
    ...ground,
    CATALOGS: [
      {
        area: "t",
        file: "fake/texts.ts",
        exportName: "T",
        messages: { files: english, ...extra },
      },
    ],
    TRANSLATIONS: [{ locale: "ru", name: "Русский", status: "draft", messages }],
  };
}

function sources(text) {
  const dir = mkdtempSync(path.join(tmpdir(), "i18n-check-"));
  const file = path.join(dir, "use.ts");
  writeFileSync(file, text);
  return { files: [file], done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("check: a Russian text without the few and many forms is an error", async () => {
  const s = sources("t(T.files, { n })");
  const result = await check({
    ground: fakeGround({ "t.files": "{n, plural, one {# файл} other {# файлов}}" }),
    sources: s.files,
  });
  s.done();
  assert.ok(result.errors.some((e) => e.includes("lacks few, many")), result.errors.join("\n"));
});

test("check: an id without English, a foreign value and a broken text are errors", async () => {
  const s = sources("t(T.files, { n })");
  const result = await check({
    ground: fakeGround({
      "t.files": "{count, plural, one {# файл} few {# файла} many {# файлов} other {# файла}}",
      "t.gone": "старый текст",
    }),
    sources: s.files,
  });
  s.done();
  assert.ok(result.errors.some((e) => e.includes("{count} is not in the English text")));
  assert.ok(result.errors.some((e) => e.includes("t.gone: no English text has this id")));
});

test("check: untranslated and unused texts are warnings, not errors", async () => {
  const unused = ground.message("t.unused", "Never shown", "A test: no code uses it.");
  const s = sources("t(T.files, { n })");
  const result = await check({ ground: fakeGround({}, { unused }), sources: s.files });
  s.done();
  assert.deepEqual(result.errors, []);
  assert.ok(result.warnings.some((w) => w.includes("2 of 2 texts not translated yet")));
  assert.ok(result.warnings.some((w) => w.includes("T.unused is not used")));
});

test("check: the project's own catalogs and languages pass", async () => {
  const result = await check();
  assert.deepEqual(result.errors, []);
  assert.ok(result.texts >= 17);
});

test("plurals: a plural pair becomes ICU; a text without the number is =1", async () => {
  const { pluralToIcu, pluralsIn } = await import("./plurals.mjs");
  assert.equal(pluralToIcu("{n} file", "{n} files"), "{n, plural, one {# file} other {# files}}");
  assert.equal(
    pluralToIcu("Can't sync yet", "{n} files can't sync yet"),
    "{n, plural, =1 {Can't sync yet} other {# files can't sync yet}}",
  );
  const found = pluralsIn("a.ts", 'const a = plural(n, "{n} copy", "{n} copies");\nconst b = many(k, "file");');
  assert.deepEqual(
    found.map((p) => p.icu),
    ["{n, plural, one {# copy} other {# copies}}", "{n, plural, one {# file} other {# files}}"],
  );
  // What it prints can be read by the message reader, and gives the same English.
  const en = ground.englishTranslator();
  const m = ground.message("t.p", found[0].icu, "A test.");
  assert.equal(en.t(m, { n: 1 }), "1 copy");
  assert.equal(en.t(m, { n: 3 }), "3 copies");
});
