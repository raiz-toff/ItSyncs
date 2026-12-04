/** Intents and paths for the tests of security finding S1. */
import {
  type ContentHash,
  type GroupMoveStep,
  sha256ContentHash,
  type VaultIntent,
} from "@obsidockd/protocol";

export const EVIL = new TextEncoder().encode(
  "module.exports = class extends require('obsidian').Plugin {}",
);
export const EVIL_HASH = sha256ContentHash(EVIL);

export function hashOf(text: string): ContentHash {
  return sha256ContentHash(new TextEncoder().encode(text));
}

let nextId = 1;

function intent(fields: Record<string, unknown>): VaultIntent {
  return {
    intentId: nextId++,
    started: true,
    awaitingCopy: false,
    waiting: false,
    steps: null,
    nextStep: 0,
    fileId: null,
    toPath: null,
    contentHash: null,
    expectedSource: "absent",
    expectedTarget: "absent",
    ...fields,
  } as unknown as VaultIntent;
}

/** A new file at `path`. */
export function writeAt(path: unknown, hash: ContentHash = EVIL_HASH): VaultIntent {
  return intent({ action: "write", path, contentHash: hash });
}

/** New content for the file at `path`, which lands at `toPath`. */
export function writeTo(
  path: unknown,
  toPath: unknown,
  held: ContentHash | "absent",
  hash: ContentHash = EVIL_HASH,
): VaultIntent {
  return intent({ action: "write", path, toPath, contentHash: hash, expectedSource: held });
}

export function moveTo(path: unknown, toPath: unknown, held: ContentHash | "absent"): VaultIntent {
  return intent({ action: "move", path, toPath, expectedSource: held });
}

export function removeAt(
  path: unknown,
  held: ContentHash | "absent",
  action: "remove" | "remove-held" = "remove",
): VaultIntent {
  return intent({ action, path, expectedSource: held });
}

export function step(
  fromPath: unknown,
  toPath: unknown,
  held: ContentHash | "absent",
  temporaryPath: unknown = null,
  state: GroupMoveStep["state"] = "pending",
): GroupMoveStep {
  return {
    fileId: "file",
    fromPath,
    toPath,
    temporaryPath,
    memberIndex: 0,
    expectedSource: held,
    expectedTarget: "absent",
    state,
  } as unknown as GroupMoveStep;
}

export function groupMove(steps: readonly GroupMoveStep[], nextStep = 0): VaultIntent {
  return intent({ action: "group-move", path: "notes", toPath: "moved", steps, nextStep });
}

/**
 * Paths no intent may name on any system: each with the place a disk would take it for. Every one
 * is refused by the rules every device shares, with no help from the platform's own rules.
 */
export const BAD_PATHS: readonly string[] = [
  // Out of the vault.
  "../outside.md",
  "notes/../../outside.md",
  "notes/../../../outside.md",
  "..",
  "..\\outside.md",
  "notes\\..\\..\\outside.md",
  "/outside.md",
  "//server/share/outside.md",
  "\\\\server\\share\\outside.md",
  "\\\\?\\C:\\outside.md",
  "C:/outside.md",
  "C:outside.md",
  "c:\\outside.md",
  ".. /outside.md",
  "notes/.. /../outside.md",
  ". ./outside.md",
  // Not one clean name after another.
  "",
  ".",
  "notes/./a.md",
  "notes//a.md",
  "notes/",
  "notes\\a.md",
  "notes/a\u0000.md",
  "notes/a\nb.md",
  "notes/\u007f.md",
  // Obsidian's settings, where plugins are loaded from.
  ".obsidian/plugins/evil/main.js",
  ".obsidian/app.json",
  ".obsidian",
  ".Obsidian/plugins/evil/main.js",
  ".OBSIDIAN/plugins/evil/main.js",
  ".obsidian./plugins/evil/main.js",
  ".obsidian /plugins/evil/main.js",
  // Other hidden names, at the top and deeper.
  ".git/hooks/pre-commit",
  ".git/config",
  "notes/.git/hooks/pre-commit",
  ".trash/note.md",
  ".hidden.md",
  "notes/.hidden.md",
  "notes/.hidden/a.md",
  ".DS_Store",
  "...",
  ".../a.md",
  // The host's own hidden folder.
  ".sync-tmp/new-1",
  ".sync-tmp/1-0",
  ".sync-tmp/bin/notes/a.md",
  ".sync-tmp/../.obsidian/app.json",
  // Files a system writes by itself.
  "Thumbs.db",
  "notes/desktop.ini",
  "notes/DESKTOP.INI",
  "notes/~$report.docx",
  "$RECYCLE.BIN/a.md",
];

/** Paths Windows takes for another file, or cannot hold: refused there by the platform's rules. */
export const WINDOWS_ONLY_PATHS: readonly string[] = [
  "notes/a.md:stream",
  "notes/a.md::$DATA",
  "notes:stream/a.md",
  "notes./a.md",
  "notes /a.md",
  "notes/a.md.",
  "notes/a.md ",
  "CON",
  "notes/NUL.md",
  "notes/com1.txt",
  "notes/a<b.md",
  'notes/a"b.md',
  "notes/a|b.md",
  "notes/a?b.md",
  "notes/a*b.md",
];

/** Paths that must go on working. */
export const GOOD_PATHS: readonly string[] = [
  "a.md",
  "notes/a.md",
  "one/two/three/four/five/six/seven/eight/deep.md",
  `long/${"n".repeat(180)}.md`,
  "заметки/файл.md",
  "ノート/メモ.md",
  "नोट/टिप्पणी.md",
  "笔记/文件.md",
  "ملاحظات/ملف.md",
  "café/naïve résumé.md",
  "emoji/🙂 note.md",
  "v1.2/notes.final.md",
  "dots/a..b.md",
  "tilde/report~1.md",
  "spaced out/a note.md",
  "no-extension/README",
  "obsidian/plugins/main.js",
  "git/hooks/pre-commit",
  "sync-tmp/new-1",
  "trash/note.md",
];
