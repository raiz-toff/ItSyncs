/**
 * The path rules of device and server (constitution IV and VIII, specs/004-path-rules): which paths
 * a vault takes at all, and which paths are one file. What one platform alone cannot hold is in
 * `platforms.ts`, because such a file still syncs between the others.
 */
import type { CanonicalKey, PathPolicy, VaultPath } from "@obsidockd/protocol";
import { pathKey } from "./path-key.js";
import { codePoints, isAscii } from "./unicode.js";

/** The longest path, in UTF-16 units. At most 3,072 bytes of UTF-8, which every platform can hold. */
export const MAX_PATH_UNITS = 1024;
/** The longest name, in bytes of UTF-8: the limit of Linux, macOS, Android and iOS. */
export const MAX_NAME_BYTES = 255;

/** Why a vault does not take a path. The words are stored and sent, so they never change. */
export type PathRefusal =
  | "empty-path"
  | "path-too-long"
  | "control-character"
  | "not-unicode"
  | "escapes-vault"
  | "invisible-name"
  | "name-too-long";

export interface PathProblem {
  readonly reason: PathRefusal;
  /** The name inside the path that is refused, or the whole path when no single name is. */
  readonly name: string;
  /** One English sentence a person can act on. */
  readonly because: string;
}

function hasControl(path: string): boolean {
  for (let i = 0; i < path.length; i++) {
    const unit = path.charCodeAt(i);
    if (unit < 32 || unit === 127) return true;
  }
  return false;
}

/** Half a surrogate pair: no character, and nothing UTF-8 can write. */
function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit < 0xd800 || unit > 0xdfff) continue;
    const next = text.charCodeAt(i + 1);
    if (unit <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) i++;
    else return true;
  }
  return false;
}

/** The bytes of a text in UTF-8. Half a surrogate pair counts as the three bytes of U+FFFD. */
export function utf8Bytes(text: string): number {
  if (isAscii(text)) return text.length;
  let bytes = 0;
  for (const point of codePoints(text)) {
    bytes += point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
  }
  return bytes;
}

function problem(reason: PathRefusal, name: string, because: string): PathProblem {
  return { reason, name, because };
}

/**
 * Why no vault takes this path, or null when it is taken. A path that is refused here is refused by
 * the server and by every device alike, the file stays where it is, and the person is told.
 */
export function pathProblem(path: string): PathProblem | null {
  if (path === "") return problem("empty-path", path, "The path is empty.");
  if (path.length > MAX_PATH_UNITS) {
    return problem(
      "path-too-long",
      path,
      `The path is ${path.length} characters long. The longest path is ${MAX_PATH_UNITS}.`,
    );
  }
  if (hasControl(path)) {
    return problem(
      "control-character",
      path,
      "The path contains a control character, such as a tab or a line break.",
    );
  }
  if (hasLoneSurrogate(path)) {
    return problem(
      "not-unicode",
      path,
      "The path contains half of a character, which cannot be written to a disk or sent.",
    );
  }
  if (path.includes("\\") || /^[A-Za-z]:/.test(path)) {
    return problem(
      "escapes-vault",
      path,
      "The path contains a backslash or starts with a drive letter, which could lead out of the vault.",
    );
  }
  const names = path.split("/");
  for (const name of names) {
    if (name === "" || name === "." || name === "..") {
      return problem(
        "escapes-vault",
        name,
        'A name is empty, "." or "..", which could lead out of the vault.',
      );
    }
  }
  for (const name of names) {
    const key = pathKey(name);
    if (key === "" || key === "." || key === "..") {
      return problem(
        "invisible-name",
        name,
        "A name contains nothing a reader can see but dots, so it cannot be told from no name.",
      );
    }
    const bytes = utf8Bytes(name);
    if (bytes > MAX_NAME_BYTES) {
      return problem(
        "name-too-long",
        name,
        `A name is ${bytes} bytes long. The longest name is ${MAX_NAME_BYTES} bytes, which is fewer characters when they are not plain Latin letters.`,
      );
    }
  }
  return null;
}

/** Rejects what could leave the vault or cannot be stored, and keys a path by `pathKey`. */
export class VaultPaths implements PathPolicy {
  readonly #kept: (path: VaultPath) => boolean;

  /** `kept` names what stays on this device alone, such as hidden files. Nothing by default. */
  constructor(kept: (path: VaultPath) => boolean = () => false) {
    this.#kept = kept;
  }

  check(path: VaultPath): { ok: true } | { ok: false; reason: PathRefusal } {
    const found = pathProblem(path);
    return found === null ? { ok: true } : { ok: false, reason: found.reason };
  }

  canonicalKey(path: VaultPath): CanonicalKey {
    return pathKey(path) as CanonicalKey;
  }

  sameKey(a: VaultPath, b: VaultPath): boolean {
    return pathKey(a) === pathKey(b);
  }

  isAncestor(ancestor: VaultPath, descendant: VaultPath): boolean {
    return pathKey(descendant).startsWith(`${pathKey(ancestor)}/`);
  }

  inSyncedSet(path: VaultPath): boolean {
    return this.check(path).ok && !this.#kept(path);
  }
}
