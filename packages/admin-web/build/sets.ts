/**
 * Takes the colour sets from the owner's token files (`tokens-1.css` to `tokens-6.css`) into
 * `styles/sets.css`, one block for each set. Run it again when the token files change:
 *
 *   node packages/admin-web/dist/build/sets.js <folder with the token files>
 *
 * Only colours and shadows are taken. Sizes, spacing and motion are the same in every set and stand
 * in `styles/base.css`. The logo keeps its own colours in every set, so its names are left out, and
 * so is the dot of the plugin, which follows the host's theme.
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_SET, SETS } from "./set-names.js";

const TAKEN = /^\s*(--ui-[\w-]+):\s*([\s\S]*?);/gm;
const LEFT_OUT = /^--ui-(logo|plugin)-/;

/** The colour names and values of one token file, each written on one line. */
export function coloursOf(css: string): readonly (readonly [name: string, value: string])[] {
  const root = /:root\s*\{([\s\S]*?)\n\}/.exec(css.replace(/\/\*[\s\S]*?\*\//g, ""))?.[1] ?? "";
  return [...root.matchAll(TAKEN)]
    .map((m) => [m[1] as string, (m[2] as string).replace(/\s+/g, " ").trim()] as const)
    .filter(([name, value]) => !LEFT_OUT.test(name) && /light-dark\(|^#|^rgb/.test(value));
}

const STATE = /^--ui-(on-)?(success|warning|danger)/;

/**
 * The owner's rulings. Set 1: the state colours of set 4, and a lighter edge in the dark mode. Set 6:
 * a lighter page in the light mode.
 */
function ruled(index: number, read: (index: number) => string): ReturnType<typeof coloursOf> {
  const own = coloursOf(read(index));
  if (index === 6) {
    return own.map(([name, value]) =>
      name === "--ui-bg"
        ? ([name, value.replace(/\(#\w+/, "(#ebeff5")] as const)
        : ([name, value] as const),
    );
  }
  if (index !== 1) return own;
  const four = new Map(coloursOf(read(4)));
  return own.map(([name, value]) => {
    if (STATE.test(name)) return [name, four.get(name) ?? value] as const;
    return name === "--ui-border-strong"
      ? ([name, value.replace(/,\s*#\w+\)/, ", #64868d)")] as const)
      : ([name, value] as const);
  });
}

export function setsCss(read: (index: number) => string): string {
  const blocks = SETS.map(({ id, name }, i) => {
    const selector =
      id === DEFAULT_SET ? `:where(:root),\n[data-set="${id}"]` : `[data-set="${id}"]`;
    const lines = ruled(i + 1, read).map(([n, v]) => `  ${n}: ${v};`);
    return `/* ${name} */\n${selector} {\n${lines.join("\n")}\n}`;
  });
  return `/*
 * The colour sets of the page. Made by build/sets.ts from the owner's token files: change a colour
 * there. Each colour is light-dark(light, dark), and [data-mode] says which of the two is used.
 */

${blocks.join("\n\n")}
`;
}

const folder = process.argv[2];
if (folder !== undefined && process.argv[1] === fileURLToPath(import.meta.url)) {
  const out = fileURLToPath(new URL("../../styles/sets.css", import.meta.url));
  writeFileSync(
    out,
    setsCss((i) => readFileSync(path.join(folder, `tokens-${i}.css`), "utf8")),
  );
  process.stdout.write(`wrote ${out}\n`);
}
