import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { CheckError } from "./report.js";

export function toPosix(p: string): string {
  return p.split(path.sep).join("/");
}

export function relPath(root: string, abs: string): string {
  return toPosix(path.relative(root, abs));
}

export function exists(p: string): boolean {
  try {
    statSync(p);
    return true;
  } catch {
    return false;
  }
}

export interface WalkOptions {
  /** Directory names that are never entered. */
  skipDirs?: readonly string[];
  /** Keep only files whose name satisfies this test. */
  match?: (name: string) => boolean;
}

/** All files below `dir`, sorted, without following symbolic links. */
export function walk(dir: string, options: WalkOptions = {}): string[] {
  const skip = new Set(options.skipDirs ?? []);
  const out: string[] = [];
  const visit = (d: string): void => {
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) {
        if (!skip.has(e.name)) visit(full);
      } else if (e.isFile() && (!options.match || options.match(e.name))) {
        out.push(full);
      }
    }
  };
  visit(dir);
  return out;
}

/** Removes comments and trailing commas outside strings, so tsconfig files parse as JSON. */
export function stripJsonc(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i] as string;
    const n = text[i + 1];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === "/" && n === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "/" && n === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 2;
    } else {
      out += c;
      i++;
    }
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

export function readJson(file: string, jsonc = false): unknown {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    throw new CheckError(`cannot read ${file}: ${(e as Error).message}`);
  }
  try {
    return JSON.parse(jsonc ? stripJsonc(text) : text);
  } catch (e) {
    throw new CheckError(`cannot parse ${file}: ${(e as Error).message}`);
  }
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
