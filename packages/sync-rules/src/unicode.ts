/**
 * Unicode normal forms and case folding from this package's own tables (specs/004-path-rules, rule
 * 12). Nothing here asks the JavaScript engine about Unicode: an engine's answers follow the Unicode
 * version it was built with, and a key that is stored must not follow it.
 */
import {
  CASE_FOLDS,
  COMBINING_CLASSES,
  DECOMPOSITIONS,
  IGNORABLE,
  MARKS,
  UNICODE_VERSION,
} from "./unicode-tables.js";

export { UNICODE_VERSION };

/** Hangul syllables are composed and decomposed by arithmetic (the Unicode Standard, 3.12). */
const S_BASE = 0xac00;
const L_BASE = 0x1100;
const V_BASE = 0x1161;
const T_BASE = 0x11a7;
const L_COUNT = 19;
const V_COUNT = 21;
const T_COUNT = 28;
const N_COUNT = V_COUNT * T_COUNT;
const S_COUNT = L_COUNT * N_COUNT;

/** Above every code point, so two code points make one number. */
const PAIR = 0x110000;

interface Tables {
  /** The whole canonical decomposition of a code point. */
  readonly decomposed: ReadonlyMap<number, readonly number[]>;
  readonly combining: ReadonlyMap<number, number>;
  readonly composed: ReadonlyMap<number, number>;
  readonly folded: ReadonlyMap<number, readonly number[]>;
  readonly ignorable: readonly number[];
  readonly marks: readonly number[];
}

const fromHex = (text: string): number => Number.parseInt(text, 16);

/** `A-B;C` as a flat list of range starts and ends, in rising order. */
function rangeList(text: string): number[] {
  const out: number[] = [];
  for (const part of text.split(";")) {
    const dash = part.indexOf("-");
    out.push(fromHex(dash === -1 ? part : part.slice(0, dash)));
    out.push(fromHex(dash === -1 ? part : part.slice(dash + 1)));
  }
  return out;
}

function inRanges(list: readonly number[], point: number): boolean {
  let low = 0;
  let high = list.length / 2 - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (point < (list[middle * 2] as number)) high = middle - 1;
    else if (point > (list[middle * 2 + 1] as number)) low = middle + 1;
    else return true;
  }
  return false;
}

function readTables(): Tables {
  const direct = new Map<number, number[]>();
  const composed = new Map<number, number>();
  for (const entry of DECOMPOSITIONS.split(";")) {
    const at = entry.search(/[=>]/);
    const point = fromHex(entry.slice(0, at));
    const parts = entry
      .slice(at + 1)
      .split(" ")
      .map(fromHex);
    direct.set(point, parts);
    if (entry.charAt(at) === "=") {
      composed.set((parts[0] as number) * PAIR + (parts[1] as number), point);
    }
  }
  const decomposed = new Map<number, number[]>();
  const whole = (point: number): number[] => {
    const parts = direct.get(point);
    return parts === undefined ? [point] : parts.flatMap(whole);
  };
  for (const point of direct.keys()) decomposed.set(point, whole(point));
  const combining = new Map<number, number>();
  for (const group of COMBINING_CLASSES.split("|")) {
    const colon = group.indexOf(":");
    const value = Number.parseInt(group.slice(0, colon), 10);
    const list = rangeList(group.slice(colon + 1));
    for (let i = 0; i < list.length; i += 2) {
      for (let point = list[i] as number; point <= (list[i + 1] as number); point++) {
        combining.set(point, value);
      }
    }
  }
  const folded = new Map<number, number[]>();
  for (const entry of CASE_FOLDS.split(";")) {
    const colon = entry.indexOf(":");
    folded.set(
      fromHex(entry.slice(0, colon)),
      entry
        .slice(colon + 1)
        .split(" ")
        .map(fromHex),
    );
  }
  return {
    decomposed,
    combining,
    composed,
    folded,
    ignorable: rangeList(IGNORABLE),
    marks: rangeList(MARKS),
  };
}

let read: Tables | null = null;

/** The tables are read at the first name that is not plain ASCII, not when the code loads. */
function tables(): Tables {
  read ??= readTables();
  return read;
}

/** The code points of a text. Half a surrogate pair stays as it is. */
export function codePoints(text: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out.push((unit - 0xd800) * 0x400 + (next - 0xdc00) + 0x10000);
        i++;
        continue;
      }
    }
    out.push(unit);
  }
  return out;
}

export function textOf(points: readonly number[]): string {
  let out = "";
  for (const point of points) {
    out +=
      point < 0x10000
        ? String.fromCharCode(point)
        : String.fromCharCode(
            0xd800 + ((point - 0x10000) >> 10),
            0xdc00 + ((point - 0x10000) & 0x3ff),
          );
  }
  return out;
}

/** The canonical combining class: 0 for a letter that starts a character. */
export function combiningClass(point: number): number {
  return tables().combining.get(point) ?? 0;
}

/** Whether no reader sees this code point (Default_Ignorable_Code_Point). */
export function isIgnorable(point: number): boolean {
  return inRanges(tables().ignorable, point);
}

/** Whether this code point is a mark on the letter before it (general category M). */
export function isMark(point: number): boolean {
  return inRanges(tables().marks, point);
}

function pushDecomposed(out: number[], point: number): void {
  if (point >= S_BASE && point < S_BASE + S_COUNT) {
    const index = point - S_BASE;
    out.push(L_BASE + Math.floor(index / N_COUNT));
    out.push(V_BASE + Math.floor((index % N_COUNT) / T_COUNT));
    if (index % T_COUNT !== 0) out.push(T_BASE + (index % T_COUNT));
    return;
  }
  const parts = tables().decomposed.get(point);
  if (parts === undefined) out.push(point);
  else for (const part of parts) out.push(part);
}

/**
 * Puts every run of marks in the order of their combining classes, in place. Equal classes keep
 * their order.
 */
export function reorder(points: number[]): number[] {
  const { combining } = tables();
  for (let i = 1; i < points.length; i++) {
    const value = combining.get(points[i] as number) ?? 0;
    if (value === 0) continue;
    const point = points[i] as number;
    let at = i;
    while (at > 0 && (combining.get(points[at - 1] as number) ?? 0) > value) {
      points[at] = points[at - 1] as number;
      at--;
    }
    points[at] = point;
  }
  return points;
}

/** Every code point taken apart into its letter and marks, with the marks not yet put in order. */
export function takeApart(points: readonly number[]): number[] {
  const out: number[] = [];
  for (const point of points) pushDecomposed(out, point);
  return out;
}

/** Canonical decomposition (NFD) of code points. */
export function decompose(points: readonly number[]): number[] {
  return reorder(takeApart(points));
}

function pair(first: number, second: number): number | undefined {
  if (
    first >= L_BASE &&
    first < L_BASE + L_COUNT &&
    second >= V_BASE &&
    second < V_BASE + V_COUNT
  ) {
    return S_BASE + ((first - L_BASE) * V_COUNT + (second - V_BASE)) * T_COUNT;
  }
  if (
    first >= S_BASE &&
    first < S_BASE + S_COUNT &&
    (first - S_BASE) % T_COUNT === 0 &&
    second > T_BASE &&
    second < T_BASE + T_COUNT
  ) {
    return first + (second - T_BASE);
  }
  return tables().composed.get(first * PAIR + second);
}

/** Canonical composition of decomposed code points (the second half of NFC). */
export function compose(points: readonly number[]): number[] {
  const { combining } = tables();
  const out: number[] = [];
  let starter = -1;
  let lastClass = -1;
  for (const point of points) {
    const value = combining.get(point) ?? 0;
    if (starter !== -1 && (lastClass < value || lastClass === -1)) {
      const both = pair(out[starter] as number, point);
      if (both !== undefined) {
        out[starter] = both;
        continue;
      }
    }
    if (value === 0) {
      starter = out.length;
      lastClass = -1;
    } else {
      lastClass = value;
    }
    out.push(point);
  }
  return out;
}

/** The full case folding of one code point: what compares letters without their case. */
export function foldOf(point: number): readonly number[] | undefined {
  return tables().folded.get(point);
}

export function isAscii(text: string): boolean {
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) > 0x7f) return false;
  return true;
}

/** Unicode normal form D. */
export function toNfd(text: string): string {
  return isAscii(text) ? text : textOf(decompose(codePoints(text)));
}

/** Unicode normal form C. */
export function toNfc(text: string): string {
  return isAscii(text) ? text : textOf(compose(decompose(codePoints(text))));
}
