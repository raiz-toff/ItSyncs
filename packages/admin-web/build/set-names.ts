/** The sets in the order of the token files. `src/appearance.ts` has the same list; a test compares. */
export const SETS = [
  { id: "petrol-ice", name: "Petrol and ice" },
  { id: "obsidian-glass", name: "Obsidian glass" },
  { id: "slate-indigo", name: "Slate-indigo" },
  { id: "neutral-grey", name: "Neutral grey" },
  { id: "warm-paper", name: "Warm paper" },
  { id: "fog-lamp", name: "Fog and lamp" },
] as const;

export const DEFAULT_SET = "fog-lamp";
