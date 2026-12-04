/**
 * The last check before the disk (security review, finding S1). A server that is hostile or taken
 * over can name any path in an answer, and the core may hand it on in an intent. So the adapter asks
 * here about every path of every intent, whatever the core says, and touches nothing when one path
 * is refused.
 *
 * A path is taken only when all of this holds:
 *
 * - it passes the vault's path rules: no `..`, no `.`, no empty name, no backslash, no drive letter,
 *   no control character, not absolute;
 * - it is not one that stays on its device: Obsidian's settings folder under the name this vault
 *   gives it, `.trash`, any name that starts with a dot (`.git`, the host's own `.sync-tmp`), a file
 *   the system writes by itself. This is asked of the path as written and of its canonical key, so
 *   another spelling of such a name (capital letters, characters a disk ignores) is refused too;
 * - read as Windows and as every other system reads it, it names a place below the vault's folder.
 *
 * What only the disk can say (a name the disk takes for another one, a link that leads elsewhere)
 * is asked by the adapter, which holds the disk. The words below name both kinds of refusal.
 */
import type { PathPolicy, VaultPath } from "@obsidockd/protocol";
import { localOnly, pathProblem } from "@obsidockd/sync-rules";
import { isHidden } from "./path-index.js";

/** Why a path of an intent is refused. Shown by the plugin, never logged. */
export type UnsafePath =
  /** Not a text at all. */
  | "not-a-path"
  /** The vault's path rules refuse it. */
  | "path-rules"
  /** Read as a disk reads it, it does not stay below the vault's folder. */
  | "leaves-vault"
  /** It stays on its device and is never synced: settings, trash, a hidden name, a system file. */
  | "stays-local"
  /** This device cannot hold a file of this name. */
  | "not-here"
  /** A folder on the way is on the disk under another spelling, such as a short name of Windows. */
  | "other-spelling"
  /** A link on the way leads out of the vault, or to a place that is itself refused. */
  | "link"
  /** A temporary path that is not one of the host's own. */
  | "temporary-path";

export interface PathGuardOptions {
  readonly paths: PathPolicy;
  /** The folder of Obsidian's settings in this vault. Absent, null or empty: `.obsidian`. */
  readonly settingsFolder?: string | null;
}

const SETTINGS = ".obsidian";

function endsInDotOrSpace(name: string): boolean {
  const last = name.charCodeAt(name.length - 1);
  return last === 0x2e || last === 0x20;
}

/** A name of dots and spaces only. Windows drops dots and spaces at the end of a name. */
function isNoName(name: string): boolean {
  let end = name.length;
  while (end > 0 && endsInDotOrSpace(name.slice(0, end))) end--;
  return end === 0;
}

/**
 * Whether the path, joined to a folder, names a place below that folder on every system. It reads
 * the path as Windows does too, where a backslash also parts names, a name of dots and spaces is no
 * name, and a start like `C:` or `\\?\` leaves the folder. The path rules refuse all of it already.
 * This is here for what a later change of the rules might let through.
 */
export function staysBelow(path: string): boolean {
  if (path === "" || /^[A-Za-z]:/.test(path)) return false;
  for (const name of path.split(/[\\/]/)) {
    if (name === "" || name === "." || name === ".." || isNoName(name)) return false;
  }
  return true;
}

/**
 * Why this path names no place the host may even look at, or null when it does: a path the rules
 * refuse, one that leaves the vault, or a hidden name under any spelling. Asks nothing of the disk.
 */
export function outsidePath(path: unknown, paths: PathPolicy): UnsafePath | null {
  if (typeof path !== "string") return "not-a-path";
  if (pathProblem(path) !== null || !paths.check(path as VaultPath).ok) return "path-rules";
  if (!staysBelow(path)) return "leaves-vault";
  if (isHidden(path) || isHidden(paths.canonicalKey(path as VaultPath))) return "stays-local";
  return null;
}

/**
 * Why no intent may name this path, or null when it may. Asks nothing of the disk.
 */
export function unsafePath(path: unknown, options: PathGuardOptions): UnsafePath | null {
  const outside = outsidePath(path, options.paths);
  if (outside !== null || typeof path !== "string") return outside ?? "not-a-path";
  const { paths } = options;
  const given = options.settingsFolder;
  const settingsFolder = typeof given === "string" && given !== "" ? given : SETTINGS;
  if (localOnly(path, { settingsFolder }) !== null) return "stays-local";
  if (!paths.inSyncedSet(path as VaultPath)) return "stays-local";
  // Another spelling of a name that stays here is the same name to a disk that folds names.
  const key = paths.canonicalKey(path as VaultPath);
  const settingsKey = paths.canonicalKey(settingsFolder as VaultPath);
  return localOnly(key, { settingsFolder: settingsKey }) === null ? null : "stays-local";
}

/**
 * The path below `root` that a full path of the platform names, with `/` between names. Empty for
 * the root itself, null for a place that is not below it. Both are as the disk spells them.
 */
export function belowRoot(root: string, full: string): string | null {
  const names = (text: string): string[] => text.split(/[\\/]/).filter((name) => name !== "");
  const top = names(root);
  const all = names(full);
  if (all.length < top.length || top.some((name, i) => name !== all[i])) return null;
  return all.slice(top.length).join("/");
}
