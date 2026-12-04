#!/usr/bin/env node
/**
 * Writes the demo status card in every language side by side, as one page to open in a browser:
 * dist/i18n-demo/index.html. Run `npm run build` first.
 *
 * English; German and Nepali (draft translations); Russian, which has no translation yet and so
 * shows English; the long pseudo-language; and the right-to-left one.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const load = (p) => import(pathToFileURL(path.join(ROOT, "packages/ui/dist/src", p)).href);

const i18n = await load("i18n/index.js");
const { demoCard, DEMO_FACTS } = await load("i18n/demo/screen.js");
const { toHtml, escapeHtml } = await load("html.js");

const CLOCK = { nowMs: Date.UTC(2026, 10, 29, 13, 10), offsetMinutes: 60 };
const COLUMNS = [
  ["en", "English"],
  ["de", "German (draft)"],
  ["ne", "Nepali (draft)"],
  ["ru", "Russian: no translation, so English"],
  ["en-XA", "Pseudo: long"],
  ["ar-XB", "Pseudo: right to left"],
];

const problems = [];
const cards = COLUMNS.map(([tag, title]) => {
  const choice = i18n.pluginLocale({ obsidian: tag, system: ["en-GB"] }, i18n.AVAILABLE);
  const tr = i18n.createTranslator({
    choice,
    translations: i18n.TRANSLATIONS,
    report: (p) => problems.push(p),
  });
  const translation = i18n.TRANSLATIONS.find((t) => t.locale === choice.locale) ?? null;
  const body = DEMO_FACTS.map((facts) => toHtml(demoCard(tr, facts, CLOCK, translation))).join("");
  return `<div class="column"><p class="tag">${escapeHtml(title)} · <code>${escapeHtml(tag)}</code></p>${body}</div>`;
});

const page = `<!doctype html>
<html lang="en" dir="ltr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ItSyncs: the demo card in other languages</title>
<style>
  body { font: 15px/1.45 system-ui, sans-serif; margin: 24px; background: #f6f6f4; color: #222; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  .lead { margin: 0 0 20px; max-width: 70ch; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 16px; }
  .tag { font-size: 13px; color: #555; margin: 0 0 6px; }
  .demo-card { background: #fff; border: 1px solid #ddd; border-radius: 8px; padding: 12px 14px; margin-bottom: 12px; }
  .demo-card h2 { font-size: 16px; margin: 0 0 6px; }
  .demo-card h3 { font-size: 14px; margin: 10px 0 2px; }
  .demo-line { margin: 2px 0; }
  .demo-buttons { display: flex; flex-wrap: wrap; gap: 6px; margin: 8px 0; }
  button { font: inherit; padding: 3px 10px; border: 1px solid #bbb; border-radius: 6px; background: #fafafa; }
  [lang="ne"] { font-family: "Noto Sans Devanagari", "Nirmala UI", system-ui, sans-serif; }
</style>
</head>
<body>
<h1>The demo status card in other languages</h1>
<p class="lead">Made by <code>node tools/i18n/demo.mjs</code> from specs/010-languages. Two sets of facts for each
language: 1, 2, 5, 21 and 22 of a thing, large numbers, a size, a percent, "5 minutes ago", a list,
and a file name in Arabic script inside the sentence.</p>
<div class="grid">${cards.join("\n")}</div>
</body>
</html>
`;

const target = path.join(ROOT, "dist", "i18n-demo");
mkdirSync(target, { recursive: true });
writeFileSync(path.join(target, "index.html"), page);
console.log(`written: ${path.relative(ROOT, path.join(target, "index.html"))}`);
if (problems.length > 0) {
  for (const p of problems) console.log(`problem: ${p.locale} ${p.id}: ${p.why}`);
  process.exitCode = 1;
}
