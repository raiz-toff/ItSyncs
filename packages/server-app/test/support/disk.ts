/** Data directories of one test, and the real storage on them. */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after } from "node:test";
import { Logger } from "#src/log.js";
import { type DiskStorageOptions, openDiskStorage, type Storage } from "#src/storage.js";
import { ROOMY } from "./roomy.js";

export const quiet = new Logger("error", () => {});

const base = mkdtempSync(path.join(tmpdir(), "itsyncs-app-"));
let made = 0;
// Once everything that holds a file open has ended.
after(() => rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));

export function dataDirectory(): string {
  return path.join(base, `${made++}`, "data");
}

export function openOn(
  directory: string,
  options: Partial<Omit<DiskStorageOptions, "directory">> = {},
): Storage {
  return openDiskStorage({ directory, log: quiet, diskSpace: () => ROOMY, ...options });
}

/** Every file of a vault's plain tree, by its path, with its content. */
export function plainFiles(directory: string, vault = "notes"): Map<string, string> {
  const root = path.join(directory, "vaults", vault);
  const out = new Map<string, string>();
  const walk = (folder: string): void => {
    for (const entry of readdirSync(path.join(root, folder), { withFileTypes: true })) {
      const name = folder === "" ? entry.name : `${folder}/${entry.name}`;
      if (entry.isDirectory()) walk(name);
      else out.set(name, readFileSync(path.join(root, name), "utf8"));
    }
  };
  try {
    walk("");
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
  }
  return out;
}
