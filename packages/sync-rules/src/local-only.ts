/**
 * What stays on one device and is never synced (specs/004-path-rules, rule 10). Nothing here is ever
 * deleted or renamed by sync: such a file is simply not sent.
 */

/** Why a path stays on its device. */
export type LocalOnly = "obsidian-settings" | "obsidian-trash" | "hidden" | "system-file";

/** Files an operating system or an office program writes by itself, compared without case. */
const SYSTEM_FILES = new Set([
  "thumbs.db",
  "ehthumbs.db",
  "desktop.ini",
  "$recycle.bin",
  "system volume information",
]);

function asciiLower(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    out += unit >= 0x41 && unit <= 0x5a ? String.fromCharCode(unit + 32) : text.charAt(i);
  }
  return out;
}

export interface LocalOnlyOptions {
  /** The folder of Obsidian's settings in this vault. A person can name it otherwise. */
  readonly settingsFolder?: string;
}

/**
 * Why this path stays on its device, or null when it is synced.
 *
 * - Obsidian's settings folder (`.obsidian`): each device has its own windows, plugins and themes.
 * - Obsidian's own trash (`.trash`): a deleted note is kept by the server's history instead.
 * - Any other name that starts with a dot: Obsidian does not show such files, and tools keep their
 *   own state in them (`.git`, `.stfolder`, `.DS_Store`).
 * - Files the system writes by itself: `Thumbs.db`, `desktop.ini`, and the lock files of office
 *   programs, which start with `~$`.
 */
export function localOnly(path: string, options: LocalOnlyOptions = {}): LocalOnly | null {
  const settings = options.settingsFolder ?? ".obsidian";
  if (path === settings || path.startsWith(`${settings}/`)) return "obsidian-settings";
  const names = path.split("/");
  if (names[0] === ".trash") return "obsidian-trash";
  for (const name of names) if (name.startsWith(".")) return "hidden";
  for (const name of names) {
    if (name.startsWith("~$") || SYSTEM_FILES.has(asciiLower(name))) return "system-file";
  }
  return null;
}
