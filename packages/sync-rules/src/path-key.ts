/**
 * The key of a path: what decides whether two paths are one file (specs/004-path-rules, rules 1 to
 * 4). Two paths get one key when some supported disk, or Obsidian itself, would take them for one
 * file. The key is stored on servers and devices, so it never changes by accident: it is computed
 * from this package's own Unicode tables, and the golden vectors hold it in place.
 */
import {
  codePoints,
  combiningClass,
  compose,
  decompose,
  foldOf,
  isAscii,
  isIgnorable,
  reorder,
  takeApart,
  textOf,
  UNICODE_VERSION,
} from "./unicode.js";

/**
 * Which rules made a stored key. A store records this beside its keys. Another number here means
 * every stored key must be made again from its path (`keyChange`).
 */
export const KEY_RULES = { version: 1, unicode: UNICODE_VERSION } as const;

const SMALL_I = 0x69;
const DOTLESS_I = 0x131;
const DOT_ABOVE = 0x307;
const ABOVE = 230;

/**
 * Takes the dot above from an i. `İ` is I with a dot above, and Turkish has it as the capital of
 * `i`, so the dot says nothing a reader could tell apart.
 */
function withoutDotOnI(points: number[]): number[] {
  const out: number[] = [];
  let open = false;
  for (const point of points) {
    if (open && point === DOT_ABOVE) continue;
    if (point === SMALL_I) open = true;
    else if (open) {
      // Marks below or beside the letter stand between it and its dot. Another mark above ends it.
      const value = combiningClass(point);
      if (value === 0 || value === ABOVE) open = false;
    }
    out.push(point);
  }
  return out;
}

const BLACK_FLAG = 0x1f3f4;
const FIRST_TAG = 0xe0020;
const CANCEL_TAG = 0xe007f;

/**
 * Leaves out what no reader sees, except the tags of a flag: after U+1F3F4 the tag letters and the
 * cancel tag name a region (England, Scotland, Wales), so two such flags are two names.
 */
function withoutUnseen(points: readonly number[]): number[] {
  const out: number[] = [];
  let flag = false;
  for (const point of points) {
    const tag = point >= FIRST_TAG && point <= CANCEL_TAG;
    if (tag && flag) {
      out.push(point);
      if (point === CANCEL_TAG) flag = false;
      continue;
    }
    flag = point === BLACK_FLAG;
    if (!isIgnorable(point)) out.push(point);
  }
  return out;
}

function keyOfName(name: string): string {
  if (isAscii(name)) return name.toLowerCase();
  // What is not seen goes first: with it gone, the marks around it are one run, and are put in
  // order as one.
  const seen = withoutUnseen(takeApart(codePoints(name)));
  const folded: number[] = [];
  for (const point of reorder(seen)) {
    const fold = foldOf(point);
    if (fold === undefined) folded.push(point === DOTLESS_I ? SMALL_I : point);
    else for (const each of fold) folded.push(each);
  }
  return textOf(compose(withoutDotOnI(decompose(folded))));
}

/**
 * The key of a path, name by name:
 *
 * 1. what no reader sees is left out (zero-width and direction marks, variation selectors), but
 *    not the tags of a flag after U+1F3F4 (England, Scotland and Wales are three names);
 * 2. letters with accents are taken apart (Unicode NFD), so both spellings of `é` are one;
 * 3. every letter is folded to its caseless form (Unicode full case folding: `ß` and `SS` are `ss`);
 * 4. the four letters `I`, `i`, `İ` and `ı` are one;
 * 5. the result is put together again (Unicode NFC).
 *
 * It takes any text, a refused path too, and gives the same key for it on every engine.
 */
export function pathKey(path: string): string {
  if (isAscii(path)) return path.toLowerCase();
  return path.split("/").map(keyOfName).join("/");
}

/**
 * The key the stand-in rules made before these: NFC and lower case as the running engine has them.
 * Only for the conversion of data stored under the stand-in, and for its tests.
 */
export function standInKey(path: string): string {
  return path.normalize("NFC").toLowerCase().normalize("NFC");
}

export interface KeyChange {
  /** The key the stand-in rules stored for this path. */
  readonly before: string;
  /** The key of these rules. */
  readonly after: string;
  readonly changed: boolean;
}

/**
 * What a conversion of stored data does with one stored path: it stores `after` as the key. The
 * path itself, as the person spelled it, is never changed.
 */
export function keyChange(path: string): KeyChange {
  const before = standInKey(path);
  const after = pathKey(path);
  return { before, after, changed: before !== after };
}
