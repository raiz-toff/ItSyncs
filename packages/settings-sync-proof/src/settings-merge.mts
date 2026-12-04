/**
 * The key-by-key merge of one JSON settings file (specs/009-settings-sync, part 3).
 *
 * Three versions go in: the base (what both devices last agreed on), mine (this device's file now)
 * and theirs (the server's file now). One answer comes out: the merged text, every key where both
 * sides changed the same value, or a refusal with the reason.
 *
 * It is a pure function: no clock, no disk, no platform calls. The same code can run on a device
 * and on the server.
 */

/** A value JSON can hold. */
export type Json = null | boolean | number | string | readonly Json[] | JsonObject;
export interface JsonObject {
  readonly [key: string]: Json;
}

/** How one file is merged. Every field is optional: an empty rule merges the top-level keys only. */
export interface MergeRule {
  /** Keys that belong to this device: always this device's value, never taken from another. */
  readonly localKeys?: readonly string[];
  /** Keys whose value is a list of names, merged name by name (`enabledCssSnippets`). */
  readonly setKeys?: readonly string[];
  /** Keys whose value is an object, merged one level deeper with their own rule (`types`). */
  readonly nested?: Readonly<Record<string, MergeRule>>;
  /** The whole file is a list of names, merged name by name (`community-plugins.json`). */
  readonly rootIsSet?: boolean;
}

/** One key that both sides changed in different ways. */
export interface KeyConflict {
  /** The path of the key from the top of the file, such as `["types", "tags"]`. */
  readonly path: readonly string[];
  /** The value in the base, or `undefined` when the key was not there. */
  readonly base: Json | undefined;
  /** This device's value, or `undefined` when this device removed the key. */
  readonly mine: Json | undefined;
  /** The server's value, or `undefined` when the server removed the key. */
  readonly theirs: Json | undefined;
  /** Which side's value the merged file holds. */
  readonly kept: "mine" | "theirs";
}

export type RefusedReason =
  /** This device's file is empty or not JSON, such as a file cut short by a crash. */
  | "mine-not-json"
  /** The server's file is not JSON. The server checks every push, so this means a bug. */
  | "theirs-not-json"
  /** One side is an object and the other a list, or a list file holds something else than names. */
  | "not-same-shape"
  /** A side is larger than `SETTINGS_MAX_BYTES`. */
  | "too-large"
  /** A side nests deeper than `SETTINGS_MAX_DEPTH`. */
  | "too-deep";

export type SettingsMerge =
  | {
      readonly kind: "merged";
      /** The text to write. When the result equals mine, this is mine's text, byte for byte. */
      readonly text: string;
      /** The merged value equals this device's file: nothing to write here. */
      readonly sameAsMine: boolean;
      /** The merged value equals the server's file: nothing to send. */
      readonly sameAsTheirs: boolean;
      /** Keys both sides changed differently. Empty when the merge was clean. */
      readonly conflicts: readonly KeyConflict[];
    }
  | { readonly kind: "refused"; readonly reason: RefusedReason };

export interface MergeOptions {
  /** Which side keeps a key both sides changed. The design says the server's: `"theirs"`. */
  readonly winner?: "mine" | "theirs";
}

/** Settings files above this size are not merged. The largest core file seen is under 10 KB. */
export const SETTINGS_MAX_BYTES = 1024 * 1024;
/** Settings files nesting deeper than this are not merged. Real ones nest less than 10 deep. */
export const SETTINGS_MAX_DEPTH = 64;

type Read =
  | { readonly kind: "ok"; readonly value: Json }
  | { readonly kind: "bad"; readonly reason: "not-json" | "too-large" | "too-deep" };

const hasOwn = (object: JsonObject, key: string): boolean => Object.hasOwn(object, key);

function isObject(value: Json | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNameList(value: Json | undefined): value is readonly string[] {
  if (!Array.isArray(value)) return false;
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string" || seen.has(item)) return false;
    seen.add(item);
  }
  return true;
}

/** How deep the brackets nest, outside of strings. Counted before parsing, so nothing overflows. */
export function nestingDepth(text: string): number {
  let depth = 0;
  let deepest = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (inString) {
      if (c === 0x5c) i++;
      else if (c === 0x22) inString = false;
    } else if (c === 0x22) inString = true;
    else if (c === 0x7b || c === 0x5b) {
      depth++;
      if (depth > deepest) deepest = depth;
    } else if (c === 0x7d || c === 0x5d) depth--;
  }
  return deepest;
}

/** Reads one side. A byte order mark at the start is allowed, as some editors write one. */
export function readSettings(text: string): Read {
  if (text.length > SETTINGS_MAX_BYTES) return { kind: "bad", reason: "too-large" };
  if (nestingDepth(text) > SETTINGS_MAX_DEPTH) return { kind: "bad", reason: "too-deep" };
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (body.trim() === "") return { kind: "bad", reason: "not-json" };
  try {
    return { kind: "ok", value: JSON.parse(body) as Json };
  } catch {
    return { kind: "bad", reason: "not-json" };
  }
}

/** Whether two values are the same. Key order does not count; list order does. */
export function sameJson(a: Json | undefined, b: Json | undefined): boolean {
  const stack: [Json | undefined, Json | undefined][] = [[a, b]];
  while (stack.length > 0) {
    const [x, y] = stack.pop() as [Json | undefined, Json | undefined];
    if (x === y) continue;
    if (x === undefined || y === undefined || x === null || y === null) return false;
    if (typeof x !== "object" || typeof y !== "object") {
      // Two numbers that are both NaN cannot come from JSON, so plain comparison is enough.
      return false;
    }
    if (Array.isArray(x) !== Array.isArray(y)) return false;
    if (Array.isArray(x) && Array.isArray(y)) {
      if (x.length !== y.length) return false;
      for (let i = 0; i < x.length; i++) stack.push([x[i], y[i]]);
      continue;
    }
    const xo = x as JsonObject;
    const yo = y as JsonObject;
    const xKeys = Object.keys(xo);
    if (xKeys.length !== Object.keys(yo).length) return false;
    for (const key of xKeys) {
      if (!hasOwn(yo, key)) return false;
      stack.push([xo[key], yo[key]]);
    }
  }
  return true;
}

/** Builds an object from entries. `Object.fromEntries` defines keys, so `__proto__` stays a key. */
function objectOf(entries: readonly (readonly [string, Json])[]): JsonObject {
  return Object.fromEntries(entries) as JsonObject;
}

interface Work {
  readonly conflicts: KeyConflict[];
  readonly winner: "mine" | "theirs";
}

/**
 * Merges two lists of names against their base, name by name.
 *
 * - A name either side added is in the result. A name either side removed is not.
 * - Without a base nothing is removed: a name only one side has was added by that side.
 * - The order is the server's, then the names only this device added, in this device's order.
 *
 * Two sides cannot disagree about one name: adding needs it absent from the base, removing needs it
 * present. So a list never has a conflict.
 */
export function mergeNameLists(
  base: readonly string[] | undefined,
  mine: readonly string[],
  theirs: readonly string[],
): string[] {
  const inBase = new Set(base ?? []);
  const inMine = new Set(mine);
  const inTheirs = new Set(theirs);
  const removed = (name: string): boolean =>
    inBase.has(name) && (!inMine.has(name) || !inTheirs.has(name));
  const out: string[] = [];
  for (const name of theirs) if (!removed(name)) out.push(name);
  for (const name of mine) if (!inTheirs.has(name) && !removed(name)) out.push(name);
  return out;
}

/** The merged value of one key, or `undefined` when the key is gone. */
function mergeValue(
  path: readonly string[],
  base: Json | undefined,
  mine: Json | undefined,
  theirs: Json | undefined,
  rule: { readonly set: boolean; readonly nested: MergeRule | undefined },
  work: Work,
): Json | undefined {
  if (sameJson(mine, theirs)) return mine;
  if (sameJson(base, mine)) return theirs;
  if (sameJson(base, theirs)) return mine;
  // Both sides changed this key, in different ways.
  if (rule.set && isNameList(mine) && isNameList(theirs)) {
    return mergeNameLists(isNameList(base) ? base : undefined, mine, theirs);
  }
  if (rule.nested !== undefined && isObject(mine) && isObject(theirs)) {
    return mergeObject(path, isObject(base) ? base : undefined, mine, theirs, rule.nested, work);
  }
  work.conflicts.push({ path, base, mine, theirs, kept: work.winner });
  return work.winner === "mine" ? mine : theirs;
}

function mergeObject(
  path: readonly string[],
  base: JsonObject | undefined,
  mine: JsonObject,
  theirs: JsonObject,
  rule: MergeRule,
  work: Work,
): JsonObject {
  const local = new Set(rule.localKeys ?? []);
  const sets = new Set(rule.setKeys ?? []);
  // This device's order first, then keys only the server has, in the server's order.
  const keys = [...Object.keys(mine)];
  for (const key of Object.keys(theirs)) if (!hasOwn(mine, key)) keys.push(key);
  // A key that only the base has was removed by both sides. It is not in `keys`, so it stays removed.
  const out: (readonly [string, Json])[] = [];
  for (const key of keys) {
    const m = hasOwn(mine, key) ? mine[key] : undefined;
    if (local.has(key)) {
      if (m !== undefined) out.push([key, m]);
      continue;
    }
    const t = hasOwn(theirs, key) ? theirs[key] : undefined;
    // Without a base, nothing was removed: a key only one side has was added by that side, and
    // `mergeValue` keeps it, because it equals the missing base on the other side.
    const b = base !== undefined && hasOwn(base, key) ? base[key] : undefined;
    const value = mergeValue(
      [...path, key],
      b,
      m,
      t,
      { set: sets.has(key), nested: rule.nested?.[key] },
      work,
    );
    if (value !== undefined) out.push([key, value]);
  }
  return objectOf(out);
}

/** The indent, line ending and final line break of a file, so a merged file looks like mine. */
interface Layout {
  readonly indent: string;
  readonly newline: string;
  readonly finalNewline: boolean;
}

function layoutOf(text: string): Layout {
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const indent = /\n([ \t]+)\S/.exec(text)?.[1] ?? (text.includes("\n") ? "  " : "");
  return { indent, newline, finalNewline: /\n$/.test(text) };
}

/** Writes a value the way the file was written. Obsidian itself writes two spaces and no final break. */
export function writeSettings(value: Json, layout: Layout): string {
  let text = JSON.stringify(value, null, layout.indent);
  if (layout.newline !== "\n") text = text.replace(/\n/g, layout.newline);
  return layout.finalNewline ? text + layout.newline : text;
}

/**
 * Merges one JSON settings file.
 *
 * - `base`: the text both sides last agreed on, or `null` when there is none (a device that already
 *   had settings meets the server for the first time). Without a base nothing is removed.
 * - `mine`: this device's file. `theirs`: the server's file.
 *
 * A key only one side changed takes that change. A key both changed the same way takes it once. A
 * key both changed differently keeps the winner's value and is listed in `conflicts`, so the other
 * value can be shown to the person and put back with one tap.
 */
export function mergeSettings(
  base: string | null,
  mine: string,
  theirs: string,
  rule: MergeRule = {},
  options: MergeOptions = {},
): SettingsMerge {
  const m = readSettings(mine);
  if (m.kind === "bad")
    return { kind: "refused", reason: m.reason === "not-json" ? "mine-not-json" : m.reason };
  const t = readSettings(theirs);
  if (t.kind === "bad")
    return { kind: "refused", reason: t.reason === "not-json" ? "theirs-not-json" : t.reason };
  // A base that cannot be read is no help: merge as if there were none, which removes nothing.
  const b = base === null ? undefined : readSettings(base);
  const baseValue = b?.kind === "ok" ? b.value : undefined;
  const work: Work = { conflicts: [], winner: options.winner ?? "theirs" };

  let merged: Json;
  if (rule.rootIsSet === true) {
    if (!isNameList(m.value) || !isNameList(t.value))
      return { kind: "refused", reason: "not-same-shape" };
    merged = mergeNameLists(isNameList(baseValue) ? baseValue : undefined, m.value, t.value);
  } else if (isObject(m.value) && isObject(t.value)) {
    merged = mergeObject(
      [],
      isObject(baseValue) ? baseValue : undefined,
      m.value,
      t.value,
      rule,
      work,
    );
  } else if (
    Array.isArray(m.value) !== Array.isArray(t.value) ||
    isObject(m.value) !== isObject(t.value)
  ) {
    return { kind: "refused", reason: "not-same-shape" };
  } else {
    // Two lists, or two plain values: the file is one value.
    const value = mergeValue(
      [],
      baseValue,
      m.value,
      t.value,
      { set: false, nested: undefined },
      work,
    );
    merged = value === undefined ? null : value;
  }

  const sameAsMine = sameJson(merged, m.value);
  return {
    kind: "merged",
    text: sameAsMine ? mine : writeSettings(merged, layoutOf(mine)),
    sameAsMine,
    sameAsTheirs: sameJson(merged, t.value),
    conflicts: work.conflicts,
  };
}

/**
 * The keys this device changed since the base, leaving out the keys that belong to the device.
 *
 * This tells a change the person made from Obsidian writing the file again by itself: a file saved
 * with other spacing, another key order, or only new zoom and window values has no changed keys,
 * and is not sent. Returns `null` when the file now is not JSON (never sent either).
 */
export function changedKeys(
  base: string | null,
  now: string,
  rule: MergeRule = {},
): string[][] | null {
  const n = readSettings(now);
  if (n.kind === "bad") return null;
  const b = base === null ? undefined : readSettings(base);
  const baseValue = b?.kind === "ok" ? b.value : undefined;
  const out: string[][] = [];
  const walk = (
    path: string[],
    before: Json | undefined,
    after: Json | undefined,
    at: MergeRule | undefined,
  ) => {
    if (sameJson(before, after)) return;
    if (at === undefined || !isObject(before) || !isObject(after)) {
      out.push(path);
      return;
    }
    const local = new Set(at.localKeys ?? []);
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    for (const key of keys) {
      if (local.has(key)) continue;
      const x = hasOwn(before, key) ? before[key] : undefined;
      const y = hasOwn(after, key) ? after[key] : undefined;
      if (sameJson(x, y)) continue;
      const deeper = at.nested?.[key];
      if (deeper !== undefined && isObject(x) && isObject(y)) walk([...path, key], x, y, deeper);
      else out.push([...path, key]);
    }
  };
  if (rule.rootIsSet === true) {
    if (!sameJson(baseValue, n.value)) out.push([]);
    return out;
  }
  walk([], baseValue, n.value, rule);
  return out;
}

export type WriteBack =
  | {
      readonly kind: "ok";
      /** The file with every received value put back. Equals `now` when nothing was undone. */
      readonly text: string;
      /** The keys Obsidian wrote back with the value they had before the received change. */
      readonly reverted: readonly (readonly string[])[];
    }
  | { readonly kind: "bad" };

/**
 * Undoes Obsidian writing old settings back over settings this device just received.
 *
 * Obsidian and its plugins keep their settings in memory and read the file only at start. When a
 * received change is written to the file, the next time Obsidian saves (the person changes another
 * setting, or opens a settings tab) it writes its old values back over the received ones. Users of
 * every sync tool lose settings this way, and the old values then spread to every device.
 *
 * So, until Obsidian has been reloaded after a received change:
 *
 * - `before` is the file just before the change was written, `applied` is what was written, and
 *   `now` is the file Obsidian has saved since.
 * - A key the change set, whose value in `now` is again exactly the value in `before`, was written
 *   back from memory. It gets the received value again and is not sent.
 * - Every other key is left as it is in `now`: a setting the person changed in the meantime is a
 *   real change.
 *
 * The cost, accepted: a person who sets a received key back to its old value by hand before the
 * reload is taken for Obsidian. They are told that a reload is waiting, and can change it again.
 */
export function undoStaleWriteBack(
  before: string,
  applied: string,
  now: string,
  rule: MergeRule = {},
): WriteBack {
  const b = readSettings(before);
  const a = readSettings(applied);
  const n = readSettings(now);
  if (b.kind === "bad" || a.kind === "bad" || n.kind === "bad") return { kind: "bad" };
  const reverted: string[][] = [];
  const fix = (
    path: string[],
    was: Json | undefined,
    set: Json | undefined,
    is: Json | undefined,
    at: MergeRule | undefined,
  ): Json | undefined => {
    if (sameJson(was, set)) return is;
    if (
      at !== undefined &&
      at.rootIsSet !== true &&
      isObject(was) &&
      isObject(set) &&
      isObject(is)
    ) {
      const local = new Set(at.localKeys ?? []);
      const keys = [...Object.keys(is)];
      for (const key of Object.keys(set)) if (!hasOwn(is, key)) keys.push(key);
      const out: (readonly [string, Json])[] = [];
      for (const key of keys) {
        const x = hasOwn(is, key) ? is[key] : undefined;
        const value = local.has(key)
          ? x
          : fix(
              [...path, key],
              hasOwn(was, key) ? was[key] : undefined,
              hasOwn(set, key) ? set[key] : undefined,
              x,
              at.nested?.[key],
            );
        if (value !== undefined) out.push([key, value]);
      }
      return objectOf(out);
    }
    if (sameJson(is, was)) {
      reverted.push(path);
      return set;
    }
    return is;
  };
  const fixed = fix([], b.value, a.value, n.value, rule);
  if (reverted.length === 0) return { kind: "ok", text: now, reverted };
  return {
    kind: "ok",
    text: writeSettings(fixed === undefined ? null : fixed, layoutOf(now)),
    reverted,
  };
}
