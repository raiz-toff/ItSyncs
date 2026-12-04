import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The package's folder, from `dist/test`. */
export const PACKAGE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

export const read = (name: string): string => readFileSync(path.join(PACKAGE, name), "utf8");

/** Another package's source as text. The interface never imports the cores (constitution XII). */
export const readSource = (name: string): string =>
  readFileSync(path.join(PACKAGE, "..", name), "utf8");

export const DEVICE_CSS = `${read("styles/obsidian-stand-in.css")}\n${read("styles/device.css")}`;
