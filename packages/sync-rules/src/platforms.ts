/**
 * What each platform can hold (specs/004-path-rules, rules 6 to 9). A vault takes every name that
 * some platform can hold. A device that cannot hold one leaves the file on the server, writes
 * nothing, renames nothing, and tells the person which name it is and why. These functions give the
 * "why".
 */
import { MAX_NAME_BYTES, pathProblem, utf8Bytes } from "./paths.js";
import { codePoints, isIgnorable, isMark, textOf, toNfd } from "./unicode.js";

export type Platform = "windows" | "macos" | "linux" | "android" | "ios";

export const PLATFORMS: readonly Platform[] = ["windows", "macos", "linux", "android", "ios"];

export const PLATFORM_NAMES: Readonly<Record<Platform, string>> = {
  windows: "Windows",
  macos: "macOS",
  linux: "Linux",
  android: "Android",
  ios: "iPhone and iPad",
};

/** Why a platform cannot hold a path. The words are stored and shown by code, so they never change. */
export type PlatformRefusal =
  | "not-accepted"
  | "forbidden-character"
  | "reserved-name"
  | "trailing-dot"
  | "trailing-space"
  | "name-too-long"
  | "path-too-long";

export interface PlatformProblem {
  readonly platform: Platform;
  readonly reason: PlatformRefusal;
  /** The name inside the path that cannot exist, or the whole path when its length is the problem. */
  readonly name: string;
  /** The character that is not allowed, for `forbidden-character`. */
  readonly character?: string;
  /** One English sentence: "... cannot exist on Windows, because ...". */
  readonly because: string;
}

interface Limits {
  /** Characters no name may hold. Control characters are refused by every vault already. */
  readonly forbidden: string;
  /** Whether a name may end in a dot or a space. */
  readonly trailingDotOrSpace: boolean;
  /** Whether the old device names of Windows are taken. */
  readonly reserved: boolean;
  /** The longest name. `nfd-utf16` counts the name as an HFS+ disk stores it. */
  readonly name: readonly {
    readonly unit: "bytes" | "utf16" | "nfd-utf16";
    readonly max: number;
  }[];
  /** The longest full path, from the top of the disk. */
  readonly path: { readonly unit: "bytes" | "utf16"; readonly max: number };
  /** What the vault's own folder is taken to use of the full path, when the caller does not say. */
  readonly rootAllowance: number;
}

const LIMITS: Readonly<Record<Platform, Limits>> = {
  // NTFS through the Win32 API. MAX_PATH is 260 units with the ending zero.
  windows: {
    forbidden: '<>:"|?*',
    trailingDotOrSpace: false,
    reserved: true,
    name: [{ unit: "utf16", max: 255 }],
    path: { unit: "utf16", max: 259 },
    rootAllowance: 80,
  },
  // APFS, and HFS+ on older disks. Finder shows a colon as a slash, and Obsidian refuses it.
  macos: {
    forbidden: ":",
    trailingDotOrSpace: true,
    reserved: false,
    name: [
      { unit: "bytes", max: MAX_NAME_BYTES },
      { unit: "nfd-utf16", max: 255 },
    ],
    path: { unit: "bytes", max: 1023 },
    rootAllowance: 224,
  },
  linux: {
    forbidden: "",
    trailingDotOrSpace: true,
    reserved: false,
    name: [{ unit: "bytes", max: MAX_NAME_BYTES }],
    path: { unit: "bytes", max: 4095 },
    rootAllowance: 1023,
  },
  // Shared storage takes FAT names, whatever file system is below it.
  android: {
    forbidden: '<>:"|?*',
    trailingDotOrSpace: false,
    reserved: false,
    name: [{ unit: "bytes", max: MAX_NAME_BYTES }],
    path: { unit: "bytes", max: 4095 },
    rootAllowance: 1023,
  },
  ios: {
    forbidden: ":",
    trailingDotOrSpace: true,
    reserved: false,
    name: [
      { unit: "bytes", max: MAX_NAME_BYTES },
      { unit: "nfd-utf16", max: 255 },
    ],
    path: { unit: "bytes", max: 1023 },
    rootAllowance: 224,
  },
};

/** The longest path of a folder on Windows: a folder must leave room for a short file name. */
const WINDOWS_FOLDER_MAX = 247;
/** With long paths turned on, Windows takes 32,767 units. */
const WINDOWS_LONG_MAX = 32_767;

const DEVICE_NAMES = new Set([
  "con",
  "prn",
  "aux",
  "nul",
  "conin$",
  "conout$",
  "clock$",
  ...Array.from("0123456789\u00b9\u00b2\u00b3", (digit) => `com${digit}`),
  ...Array.from("0123456789\u00b9\u00b2\u00b3", (digit) => `lpt${digit}`),
]);

function withoutEndSpaces(text: string): string {
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 0x20) end--;
  return text.slice(0, end);
}

/**
 * Whether Windows takes the name for a device. It looks at the part before the first dot, without
 * spaces at its end and without case: `NUL.md`, `aux.tar.gz` and `con .txt` are all devices.
 */
export function isWindowsDeviceName(name: string): boolean {
  const dot = name.indexOf(".");
  const stem = withoutEndSpaces(dot === -1 ? name : name.slice(0, dot));
  if (stem.length < 3 || stem.length > 7) return false;
  let lower = "";
  for (let i = 0; i < stem.length; i++) {
    const unit = stem.charCodeAt(i);
    lower += unit >= 0x41 && unit <= 0x5a ? String.fromCharCode(unit + 32) : stem.charAt(i);
  }
  return DEVICE_NAMES.has(lower);
}

export interface PlatformOptions {
  /**
   * The vault's own folder as the platform names it, like `C:\Users\Ana\Notes`. Without it, a usual
   * length is taken: 80 characters on Windows, 224 bytes on macOS and iOS, 1,023 bytes elsewhere.
   */
  readonly root?: string;
  /** Windows only: long paths are turned on for this computer, so a path may hold 32,767 units. */
  readonly longPaths?: boolean;
}

function shown(character: string): string {
  return character === '"' ? "a double quote" : `"${character}"`;
}

function nameProblem(
  name: string,
  limits: Limits,
): (Omit<PlatformProblem, "platform" | "because"> & { readonly why: string }) | null {
  for (const character of limits.forbidden) {
    if (name.includes(character)) {
      return {
        reason: "forbidden-character",
        name,
        character,
        why: `the name "${name}" contains ${shown(character)}`,
      };
    }
  }
  if (!limits.trailingDotOrSpace) {
    if (name.endsWith(".")) {
      return { reason: "trailing-dot", name, why: `the name "${name}" ends in a dot` };
    }
    if (name.endsWith(" ")) {
      return { reason: "trailing-space", name, why: `the name "${name}" ends in a space` };
    }
  }
  if (limits.reserved && isWindowsDeviceName(name)) {
    const dot = name.indexOf(".");
    const stem = withoutEndSpaces(dot === -1 ? name : name.slice(0, dot));
    return {
      reason: "reserved-name",
      name,
      why: `"${stem}" is the name of a device there, with any ending`,
    };
  }
  for (const { unit, max } of limits.name) {
    const length =
      unit === "bytes" ? utf8Bytes(name) : unit === "utf16" ? name.length : toNfd(name).length;
    if (length > max) {
      const counted = unit === "bytes" ? "bytes" : "characters";
      return {
        reason: "name-too-long",
        name,
        why: `the name "${shortened(name)}" is ${length} ${counted} long and the longest name there is ${max}`,
      };
    }
  }
  return null;
}

/** A long name as a sentence can show it. */
function shortened(name: string): string {
  const points = codePoints(name);
  return points.length <= 40 ? name : `${textOf(points.slice(0, 37))}...`;
}

/**
 * Why this path cannot exist on the platform, or null when it can. A device asks this before it
 * writes a file that came from the server, and may ask it for every platform when a file is made,
 * to warn before another device meets the name.
 */
export function platformProblem(
  path: string,
  platform: Platform,
  options: PlatformOptions = {},
): PlatformProblem | null {
  const where = PLATFORM_NAMES[platform];
  const refused = pathProblem(path);
  if (refused !== null) {
    return {
      platform,
      reason: "not-accepted",
      name: refused.name,
      because: `"${shortened(path)}" cannot be synced at all. ${refused.because}`,
    };
  }
  const limits = LIMITS[platform];
  for (const name of path.split("/")) {
    const found = nameProblem(name, limits);
    if (found !== null) {
      const { why, ...rest } = found;
      return {
        platform,
        ...rest,
        because: `"${shortened(path)}" cannot exist on ${where}, because ${why}.`,
      };
    }
  }
  const { unit } = limits.path;
  const measure = (text: string): number => (unit === "bytes" ? utf8Bytes(text) : text.length);
  const root = options.root === undefined ? limits.rootAllowance : measure(options.root);
  const max =
    platform === "windows" && options.longPaths === true ? WINDOWS_LONG_MAX : limits.path.max;
  const full = root + 1 + measure(path);
  const slash = path.lastIndexOf("/");
  const folder = slash === -1 ? root : root + 1 + slash;
  const folderTooLong =
    platform === "windows" && options.longPaths !== true && folder > WINDOWS_FOLDER_MAX;
  if (full > max || folderTooLong) {
    const counted = unit === "bytes" ? "bytes" : "characters";
    const why = folderTooLong
      ? `its folder is ${folder} characters long with the vault's own folder, and the longest folder path there is ${WINDOWS_FOLDER_MAX}`
      : `it is ${full} ${counted} long with the vault's own folder, and the longest path there is ${max}`;
    return {
      platform,
      reason: "path-too-long",
      name: path,
      because: `"${shortened(path)}" cannot exist on ${where}, because ${why}.`,
    };
  }
  return null;
}

/** Every platform that cannot hold this path, each with its reason. Empty: it can exist everywhere. */
export function platformProblems(path: string): PlatformProblem[] {
  const out: PlatformProblem[] = [];
  for (const platform of PLATFORMS) {
    const found = platformProblem(path, platform);
    if (found !== null) out.push(found);
  }
  return out;
}

/** The start of a text that fits the bytes, with no character and no letter-with-marks cut in half. */
export function cutToBytes(text: string, bytes: number): string {
  const points = codePoints(text);
  let used = 0;
  let keep = 0;
  for (; keep < points.length; keep++) {
    const point = points[keep] as number;
    used += point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
    if (used > bytes) break;
  }
  if (keep === points.length) return text;
  // Not between a letter and its marks, the halves of a flag, or the parts of a joined emoji.
  while (keep > 0 && joinsBefore(points, keep)) keep--;
  return textOf(points.slice(0, keep));
}

const JOINER = 0x200d;
const isFlagHalf = (point: number): boolean => point >= 0x1f1e6 && point <= 0x1f1ff;
const isSkinTone = (point: number): boolean => point >= 0x1f3fb && point <= 0x1f3ff;
/** The vowels and final consonants of a Hangul syllable written in parts. */
const isJamoTail = (point: number): boolean => point >= 0x1160 && point <= 0x11ff;

/** Whether the code point at `at` belongs to the one before it. */
function joinsBefore(points: readonly number[], at: number): boolean {
  const point = points[at] as number;
  const before = points[at - 1] as number;
  if (isMark(point) || isIgnorable(point) || isSkinTone(point) || isJamoTail(point)) return true;
  if (before === JOINER) return true;
  if (isFlagHalf(point)) {
    let halves = 0;
    for (let i = at - 1; i >= 0 && isFlagHalf(points[i] as number); i--) halves++;
    return halves % 2 === 1;
  }
  return false;
}

/**
 * A name close to this one that every platform can hold, to offer to the person. Nothing renames a
 * file by it without the person's own choice: a rename made this way is an ordinary rename, which
 * every device sees.
 */
export function nameForEveryPlatform(name: string): string {
  let out = "";
  for (const point of codePoints(name)) {
    if (point < 0x20 || point === 0x7f || (point >= 0xd800 && point <= 0xdfff)) continue;
    const character = textOf([point]);
    out += '<>:"|?*\\/'.includes(character) ? "-" : character;
  }
  while (out.endsWith(".") || out.endsWith(" ")) out = out.slice(0, -1);
  if (isWindowsDeviceName(out)) {
    const dot = out.indexOf(".");
    out = dot === -1 ? `${out}_` : `${withoutEndSpaces(out.slice(0, dot))}_${out.slice(dot)}`;
  }
  if (out === "" || out === "." || out === "..") return "_";
  if (utf8Bytes(out) <= MAX_NAME_BYTES) return out;
  const dot = out.lastIndexOf(".");
  const ending = dot > 0 && utf8Bytes(out.slice(dot)) <= 32 ? out.slice(dot) : "";
  const stem = cutToBytes(
    out.slice(0, out.length - ending.length),
    MAX_NAME_BYTES - utf8Bytes(ending),
  );
  return `${withoutEndSpaces(stem)}${ending}`;
}
