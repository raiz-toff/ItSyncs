#!/usr/bin/env node
/**
 * Writes the file of one language for its translators, or brings it up to date: every English text
 * in catalog order, with its note and the English text above it as comments. Translated texts are
 * kept; a text not translated yet is a commented line to fill in; a text whose English is gone is
 * dropped and named. Run `npm run build` first.
 *
 *   node tools/i18n/language-file.mjs <tag> [--name "Own name of the language"]
 *     e.g. node tools/i18n/language-file.mjs pt-BR --name "Português (Brasil)"
 *
 * A new language also needs one line in packages/ui/src/i18n/registry.ts.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** `header`: the comment at the top of the file as it is, kept so the language's own notes stay. */
export function languageFile(ground, tag, ownName, header = null) {
  const existing = ground.TRANSLATIONS.find((t) => t.locale.toLowerCase() === tag.toLowerCase());
  const name = ownName ?? existing?.name ?? tag;
  const status = existing?.status ?? "draft";
  const ident = tag.replaceAll("-", "_");
  const known = new Set();
  const lines = [];
  let todo = 0;
  for (const catalog of ground.CATALOGS) {
    for (const m of Object.values(catalog.messages)) {
      known.add(m.id);
      lines.push(`    // ${m.where.replaceAll("\n", " ")}`);
      lines.push(`    // en: ${m.text.replaceAll("\n", " ")}`);
      const own = existing?.messages[m.id];
      if (own === undefined) {
        todo += 1;
        lines.push(`    // ${JSON.stringify(m.id)}: "",`);
      } else {
        lines.push(`    ${JSON.stringify(m.id)}: ${JSON.stringify(own)},`);
      }
    }
  }
  const dropped = Object.keys(existing?.messages ?? {}).filter((id) => !known.has(id));
  const top =
    header ??
    `/**
 * ${name}. One file for the language: every text has its id, a note that says where it is shown,
 * and the English text it translates. A text missing here is shown in English.
 *
 * To translate a text, remove the "//" before its id and write the text between the quotes. Keep
 * every {value} as it is; {n, plural, …} needs one text for each plural form of this language.
 */`;
  const text = `${top}
import type { Translation } from "../catalog.js";

export const ${ident}: Translation = {
  locale: ${JSON.stringify(tag)},
  name: ${JSON.stringify(name)},
  status: ${JSON.stringify(status)},
  messages: {
${lines.join("\n")}
  },
};
`;
  return { text, todo, dropped, ident, isNew: existing === undefined };
}

async function main(argv) {
  const tag = argv[0];
  if (tag === undefined || tag.startsWith("-")) {
    console.error('Usage: node tools/i18n/language-file.mjs <tag> [--name "Own name"]');
    return 2;
  }
  const index = path.join(ROOT, "packages/ui/dist/src/i18n/index.js");
  if (!existsSync(index)) {
    console.error("The compiled texts are missing. Run this first:  npm run build");
    return 2;
  }
  const ground = await import(pathToFileURL(index).href);
  if (ground.canonicalTag(tag) !== tag) {
    console.error(`"${tag}" is not a language tag in its usual form (${ground.canonicalTag(tag) ?? "none"}).`);
    return 2;
  }
  const at = argv.indexOf("--name");
  const file = path.join(ROOT, "packages/ui/src/i18n/lang", `${tag}.ts`);
  const header = existsSync(file) ? (/^\/\*\*[\s\S]*?\*\//.exec(readFileSync(file, "utf8"))?.[0] ?? null) : null;
  const result = languageFile(ground, tag, at === -1 ? undefined : argv[at + 1], header);
  writeFileSync(file, result.text);
  const biome = path.join(ROOT, "node_modules/@biomejs/biome/bin/biome");
  if (existsSync(biome)) execFileSync(process.execPath, [biome, "format", "--write", file], { stdio: "ignore" });
  console.log(`${path.relative(ROOT, file)}: ${result.todo} texts to translate`);
  if (result.dropped.length > 0) console.log(`dropped, as no English text has them: ${result.dropped.join(", ")}`);
  if (result.isNew) {
    console.log(`Add to packages/ui/src/i18n/registry.ts:  import { ${result.ident} } from "./lang/${tag}.js";  and ${result.ident} in TRANSLATIONS.`);
  }
  return 0;
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
