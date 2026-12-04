/**
 * Skipped folders: this device's selective-sync rule (FR-045, FR-049, FR-066). The rule is kept
 * first and the core is told after, so every read of it finds what the person chose. A change of
 * the rule deletes nothing anywhere: the core never makes a delete or a move of it (SP-039).
 */
import type { LocalExclusion, VaultPath } from "@obsidockd/protocol";
import { localOnly, VaultPaths } from "@obsidockd/sync-rules";
import type { FolderFacts } from "@obsidockd/ui";
import type { VaultLike } from "./api.js";

const PATHS = new VaultPaths();

/** Whether `path` is the folder itself or stands under it, by the keys the core compares. */
export function inFolder(folder: string, path: string): boolean {
  const [a, b] = [folder as VaultPath, path as VaultPath];
  return PATHS.sameKey(a, b) || PATHS.isAncestor(a, b);
}

/** Every folder of the vault, by its path. The top of the vault is none. */
export function vaultFolders(vault: Pick<VaultLike, "getAllLoadedFiles" | "getFiles">): string[] {
  const files = new Set(vault.getFiles().map((file) => file.path));
  return vault
    .getAllLoadedFiles()
    .map((each) => each.path)
    .filter((path) => path !== "/" && path !== "" && !files.has(path));
}

/** What each skipped folder holds back, and what waits in it to be sent. */
export function folderFacts(
  skipped: readonly string[],
  folders: readonly string[],
  exclusions: readonly LocalExclusion[],
  unsent: readonly string[],
): Record<string, FolderFacts> {
  const out: Record<string, FolderFacts> = {};
  for (const folder of skipped) {
    out[folder] = {
      notHere: exclusions.filter((e) => e.kind === "excluded" && inFolder(folder, e.path)).length,
      unsent: unsent.filter((path) => inFolder(folder, path)).length,
      exists: folders.some((path) => PATHS.sameKey(path as VaultPath, folder as VaultPath)),
    };
  }
  return out;
}

/** The rule with one more folder. A folder inside it is no longer named on its own. */
export function withFolder(skipped: readonly string[], folder: string): string[] {
  if (skipped.some((each) => inFolder(each, folder))) return [...skipped];
  return [...skipped.filter((each) => !inFolder(folder, each)), folder];
}

export function withoutFolder(skipped: readonly string[], folder: string): string[] {
  return skipped.filter((each) => each !== folder);
}

/** A folder the rule can name: a path the core takes, and not one that never syncs anyway. */
export function isSkippable(folder: string, settingsFolder?: string): boolean {
  const path = folder as VaultPath;
  // What stays on this device anyway (`staysHere`) needs no rule.
  if (localOnly(folder, settingsFolder === undefined ? {} : { settingsFolder }) !== null) {
    return false;
  }
  return PATHS.check(path).ok && PATHS.inSyncedSet(path);
}
