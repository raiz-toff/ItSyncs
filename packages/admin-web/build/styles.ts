/**
 * The stylesheet: Tailwind's compiler with our tokens. The compiler is used without its scanner and
 * without its optimiser, so nothing native but esbuild is needed, and every licence is permissive.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { compile } from "tailwindcss";

const at = (file: string): string => fileURLToPath(new URL(`../../${file}`, import.meta.url));
const style = (name: string): string => readFileSync(at(`styles/${name}`), "utf8");

/** Everything in the source that could be a class name. The compiler drops what it does not know. */
export function candidates(): string[] {
  const found = new Set<string>();
  const visit = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, e.name);
      if (e.isDirectory()) visit(file);
      else if (/\.tsx?$/.test(e.name)) {
        for (const word of readFileSync(file, "utf8").split(/[\s"'`]+/)) found.add(word);
      }
    }
  };
  visit(at("src"));
  visit(at("demo"));
  return [...found];
}

export const TARGET = ["chrome123", "firefox125", "safari17.5"];

/** The compiled stylesheet before it is made small. */
export async function plainCss(): Promise<string> {
  const compiled = await compile(style("app.css"), {
    base: at("styles"),
    loadStylesheet: async (id, base) => {
      const file = fileURLToPath(import.meta.resolve(id));
      return { path: file, base, content: readFileSync(file, "utf8") };
    },
  });
  return `${style("sets.css")}\n${style("base.css")}\n${compiled.build(candidates())}`;
}

export async function smallCss(): Promise<string> {
  const { code } = await esbuild.transform(await plainCss(), {
    loader: "css",
    minify: true,
    target: TARGET,
    legalComments: "none",
  });
  return code;
}
