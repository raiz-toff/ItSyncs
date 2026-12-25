/**
 * How the page looks: the colour theme, light/dark/system mode, density, text scale, and motion.
 * Stored locally per browser; `boot.ts` applies it synchronously before first paint.
 */

export const SETS = [
  { id: "carbon-cyan", name: "Carbon & Cyan" },
  { id: "cobalt-slate", name: "Cobalt & Slate" },
  { id: "obsidian-violet", name: "Graphite & Violet" },
  { id: "terminal-emerald", name: "Terminal & Emerald" },
  { id: "stone-copper", name: "Stone & Copper" },
  { id: "pure-monochrome", name: "Pure Monochrome" },
] as const;
export type SetId = (typeof SETS)[number]["id"];

export const MODES = ["system", "light", "dark"] as const;
export type Mode = (typeof MODES)[number];
export const DENSITIES = ["comfortable", "compact"] as const;
export type Density = (typeof DENSITIES)[number];
export const TEXT_SIZES = [90, 100, 110, 120, 130] as const;
export type TextSize = (typeof TEXT_SIZES)[number];
export const MOTIONS = ["system", "reduce"] as const;
export type Motion = (typeof MOTIONS)[number];

export interface Appearance {
  /** Null uses the server's default theme (or `DEFAULT_SET`). */
  readonly set: SetId | null;
  readonly mode: Mode;
  readonly density: Density;
  readonly text: TextSize;
  readonly motion: Motion;
}

export const DEFAULT_SET: SetId = "carbon-cyan";

export const DEFAULT_APPEARANCE: Appearance = {
  set: null,
  mode: "system",
  density: "comfortable",
  text: 100,
  motion: "system",
};

export const STORAGE_KEY = "itsyncs-appearance";

const isSet = (value: unknown): value is SetId => SETS.some((s) => s.id === value);

function pick<T>(list: readonly T[], value: unknown, other: T): T {
  return list.includes(value as T) ? (value as T) : other;
}

/** Parses stored browser appearance preferences, falling back safely to defaults. */
export function parseAppearance(text: string | null): Appearance {
  let value: unknown = null;
  try {
    value = text === null ? null : JSON.parse(text);
  } catch {
    return DEFAULT_APPEARANCE;
  }
  if (typeof value !== "object" || value === null) return DEFAULT_APPEARANCE;
  const v = value as Record<string, unknown>;
  return {
    set: isSet(v.set) ? v.set : null,
    mode: pick(MODES, v.mode, "system"),
    density: pick(DENSITIES, v.density, "comfortable"),
    text: pick(TEXT_SIZES, v.text, 100),
    motion: pick(MOTIONS, v.motion, "system"),
  };
}

/** Resolves the active theme: browser override -> server default -> `DEFAULT_SET`. */
export function shownSet(a: Appearance, serverSet: string | null | undefined): SetId {
  return a.set ?? (isSet(serverSet) ? serverSet : DEFAULT_SET);
}

/** Root data attributes consumed by CSS. Light or dark is always resolved explicitly. */
export function attributesOf(
  a: Appearance,
  serverSet: string | null | undefined,
  systemDark: boolean,
): Readonly<Record<string, string>> {
  return {
    "data-set": shownSet(a, serverSet),
    "data-mode": a.mode === "system" ? (systemDark ? "dark" : "light") : a.mode,
    "data-density": a.density,
    "data-text": String(a.text),
    "data-motion": a.motion,
  };
}

function readStored(): Appearance {
  try {
    return parseAppearance(localStorage.getItem(STORAGE_KEY));
  } catch {
    return DEFAULT_APPEARANCE;
  }
}

const dark = (): MediaQueryList => matchMedia("(prefers-color-scheme: dark)");

export const systemIsDark = (): boolean => dark().matches;

/** Applies the stored appearance attributes to `<html>`. */
export function applyStored(a: Appearance = readStored()): void {
  const root = document.documentElement;
  const all = attributesOf(a, root.dataset.defaultSet, systemIsDark());
  for (const [name, value] of Object.entries(all)) root.setAttribute(name, value);
}

let current: Appearance | null = null;
const listeners = new Set<() => void>();

export function getAppearance(): Appearance {
  current ??= readStored();
  return current;
}

export function subscribeAppearance(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Smooth view-transition cross-fade on theme/mode changes unless reduced motion is active. */
function change(next: Appearance): void {
  current = next;
  const still = next.motion === "reduce" || matchMedia("(prefers-reduced-motion: reduce)").matches;
  const draw = (): void => {
    applyStored(next);
    for (const listener of listeners) listener();
  };
  if (!still && typeof document.startViewTransition === "function" && !document.hidden) {
    document.startViewTransition(draw);
  } else draw();
}

export function setAppearance(patch: Partial<Appearance>): void {
  const next = { ...getAppearance(), ...patch };
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ephemeral session when localStorage is unavailable.
  }
  change(next);
}

export function resetAppearance(): void {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Nothing stored.
  }
  change(DEFAULT_APPEARANCE);
}

/** Syncs appearance across open browser tabs and OS light/dark changes. */
export function watchAppearance(): () => void {
  const other = (e: StorageEvent): void => {
    if (e.key === STORAGE_KEY || e.key === null) change(parseAppearance(e.newValue));
  };
  const system = (): void => {
    if (getAppearance().mode === "system") change(getAppearance());
  };
  const query = dark();
  addEventListener("storage", other);
  query.addEventListener("change", system);
  return () => {
    removeEventListener("storage", other);
    query.removeEventListener("change", system);
  };
}
