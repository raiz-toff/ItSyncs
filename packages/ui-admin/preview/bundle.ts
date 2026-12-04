/**
 * Puts the compiled modules of the tour into one page, so that it opens with a double click and asks
 * no other file for anything. Each module is kept as it is. Only the names it imports are changed, to
 * names in an import map whose entries hold the modules themselves.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

/** An import or export of another module, as the compiler writes it: at the start of a line. */
const FROM = /^((?:import|export|\})[^\n]*?\bfrom |import )"([^"\n]+)";$/gm;

export interface Bundle {
  readonly importMap: string;
  readonly start: string;
}

export function bundle(entry: string): Bundle {
  const names = new Map<string, string>();
  const imports: Record<string, string> = {};
  const add = (url: string): string => {
    const known = names.get(url);
    if (known !== undefined) return known;
    const name = `m${names.size}`;
    names.set(url, name);
    const source = readFileSync(fileURLToPath(url), "utf8")
      .replace(/^\/\/# sourceMappingURL=.*$/gm, "")
      .replace(FROM, (_, before: string, wanted: string) => {
        const found = wanted.startsWith(".")
          ? new URL(wanted, url).href
          : import.meta.resolve(wanted);
        return `${before}"${add(found)}";`;
      });
    imports[name] =
      `data:text/javascript;charset=utf-8;base64,${Buffer.from(source).toString("base64")}`;
    return name;
  };
  const first = add(pathToFileURL(entry).href);
  return { importMap: JSON.stringify({ imports }), start: `import "${first}";` };
}

export function scriptHash(text: string): string {
  return `'sha256-${createHash("sha256").update(text).digest("base64")}'`;
}
