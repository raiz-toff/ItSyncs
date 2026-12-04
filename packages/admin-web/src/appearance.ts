/**
 * How the page looks: the colour set, light or dark, the density, the size of the text and the
 * motion. Each browser keeps its own choice, and asks no server for it. `boot.ts` applies it before
 * the first paint.
 */

export const SETS = [
  { id: "petrol-ice", name: "Petrol and ice" },
  { id: "obsidian-glass", name: "Obsidian glass" },
  { id: "slate-indigo", name: "Slate-indigo" },
  { id: "neutral-grey", name: "Neutral grey" },
  { id: "warm-paper", name: "Warm paper" },
  { id: "fog-lamp", name: "Fog and lamp" },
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
  /** Null: the default of this server. */
  readonly set: SetId | null;
  readonly mode: Mode;
  readonly density: Density;
  readonly text: TextSize;
  readonly motion: Motion;
}

/** The default until the owner of the server chooses another one for everybody. */
export const DEFAULT_SET: SetId = "fog-lamp";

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

/** Reads what a browser kept. Anything not known is the default, never a guess. */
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

/** The set that is drawn: the browser's choice, else the server's, else ours. */
export function shownSet(a: Appearance, serverSet: string | null | undefined): SetId {
  return a.set ?? (isSet(serverSet) ? serverSet : DEFAULT_SET);
}

/** The attributes the stylesheet reads. Light or dark is always said, so nothing depends on timing. */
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

/** Puts the stored look on the page. The server may name its default set in `data-default-set`. */
export function applyStored(a: Appearance = readStored()): void {
  const root = document.documentElement;
  const all = attributesOf(a, root.dataset.defaultSet, systemIsDark());
  for (const [name, value] of Object.entries(all)) root.setAttribute(name, value);
}

// The store the page reads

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

/** One cross-fade of the whole page, or none when less motion is asked for. Nothing is loaded again. */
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
    // A browser that keeps nothing: the choice holds until the page is closed.
  }
  change(next);
}

export function resetAppearance(): void {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Nothing was kept.
  }
  change(DEFAULT_APPEARANCE);
}

/** Follows the other tabs of this browser, and the system's light or dark. */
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
