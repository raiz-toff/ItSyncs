/**
 * A small reader of stylesheets, for the contrast test: it says which colour a text has and which
 * colour is behind it, for a rendered tree, in the light and the dark theme. It knows what our
 * stylesheets use, and refuses what it does not know.
 */
import type { VElement } from "../tree.js";

interface Compound {
  readonly tag: string | null;
  readonly classes: readonly string[];
  readonly attrs: readonly (readonly [name: string, value: string | null])[];
  readonly root: boolean;
  readonly child: boolean;
}

export interface Rule {
  readonly selector: string;
  readonly compounds: readonly Compound[] | null;
  readonly specificity: number;
  readonly declarations: Readonly<Record<string, string>>;
  /** The at-rules around it, such as `@media (prefers-reduced-motion: reduce)`. */
  readonly at: readonly string[];
  /** Its cascade layer. A rule outside every layer is stronger than any in one. */
  readonly layer: string | null;
}

export interface Rgba {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
}

function parseCompound(text: string, child: boolean): Compound | null {
  // A state or a drawn extra (":hover", "::before") is not the element as it rests.
  if (text.replace(/^:root/, "").includes(":")) return null;
  const classes = [...text.matchAll(/\.([\w-]+)/g)].map((m) => m[1] as string);
  const attrs = [...text.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)].map(
    (m) => [m[1] as string, m[2] ?? null] as const,
  );
  const tag = /^[a-z][a-z0-9]*/.exec(text)?.[0] ?? null;
  return { tag, classes, attrs, root: text.startsWith(":root"), child };
}

function parseSelector(selector: string): readonly Compound[] | null {
  const out: Compound[] = [];
  let child = false;
  for (const part of selector.replace(/>/g, " > ").trim().split(/\s+/)) {
    if (part === ">") {
      child = true;
      continue;
    }
    const compound = parseCompound(part, child);
    if (compound === null) return null;
    out.push(compound);
    child = false;
  }
  return out;
}

function specificityOf(compounds: readonly Compound[] | null): number {
  let total = 0;
  for (const c of compounds ?? []) {
    total +=
      100 * (c.classes.length + c.attrs.length + (c.root ? 1 : 0)) + (c.tag === null ? 0 : 1);
  }
  return total;
}

function declarationsOf(body: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of body.split(";")) {
    const at = part.indexOf(":");
    if (at > 0)
      out[part.slice(0, at).trim()] = part
        .slice(at + 1)
        .trim()
        .replace(/\s+/g, " ");
  }
  return out;
}

/** At-rules whose rules apply where the stylesheet is used as it is meant to be. */
const ALWAYS = /^@(layer|supports)\b/;

export function parseCss(css: string, at: readonly string[] = []): Rule[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const out: Rule[] = [];
  let i = 0;
  while (i < text.length) {
    const open = text.indexOf("{", i);
    if (open < 0) break;
    // A statement such as `@layer a, b;` holds no rules.
    const before = text.slice(i, open);
    const head = before.slice(before.lastIndexOf(";") + 1).trim();
    let depth = 1;
    let end = open + 1;
    while (depth > 0 && end < text.length) {
      if (text[end] === "{") depth += 1;
      if (text[end] === "}") depth -= 1;
      end += 1;
    }
    const body = text.slice(open + 1, end - 1);
    if (head.startsWith("@keyframes")) {
      // Drawn steps, not rules.
    } else if (head.startsWith("@")) {
      out.push(...parseCss(body, [...at, head.replace(/\s+/g, " ")]));
    } else {
      for (const selector of head.split(",").map((s) => s.trim().replace(/\s+/g, " "))) {
        const compounds = parseSelector(selector);
        out.push({
          selector,
          compounds,
          specificity: specificityOf(compounds),
          declarations: declarationsOf(body),
          at,
          layer: at.find((a) => a.startsWith("@layer")) ?? null,
        });
      }
    }
    i = end;
  }
  return out;
}

function matchesCompound(c: Compound, node: VElement, isRoot: boolean): boolean {
  if (c.root && !isRoot) return false;
  if (c.tag !== null && c.tag !== node.tag) return false;
  const classes = String(node.attrs.class ?? "").split(" ");
  if (!c.classes.every((name) => classes.includes(name))) return false;
  return c.attrs.every(([name, value]) => {
    const found = node.attrs[name];
    if (found === undefined || found === null || found === false) return false;
    return value === null || String(found) === value;
  });
}

function matches(
  compounds: readonly Compound[],
  chain: readonly VElement[],
  index = compounds.length - 1,
  at = chain.length - 1,
): boolean {
  const c = compounds[index];
  const node = chain[at];
  if (c === undefined) return true;
  if (node === undefined || !matchesCompound(c, node, at === 0)) return false;
  if (index === 0) return true;
  if (c.child) return matches(compounds, chain, index - 1, at - 1);
  for (let up = at - 1; up >= 0; up -= 1) {
    if (matches(compounds, chain, index - 1, up)) return true;
  }
  return false;
}

/** The layers in the order in which they first come, weakest first. */
function layersOf(rules: readonly Rule[]): ReadonlyMap<string | null, number> {
  const order = new Map<string | null, number>();
  for (const { layer } of rules)
    if (layer !== null && !order.has(layer)) order.set(layer, order.size);
  return order.set(null, Number.POSITIVE_INFINITY);
}

const LAYERS = new WeakMap<readonly Rule[], ReadonlyMap<string | null, number>>();

/** The declared value of a property on the last element of a chain, or null. */
function declared(rules: readonly Rule[], chain: readonly VElement[], name: string): string | null {
  let layers = LAYERS.get(rules);
  if (layers === undefined) {
    layers = layersOf(rules);
    LAYERS.set(rules, layers);
  }
  let best: string | null = null;
  let specificity = -1;
  let layer = -1;
  for (const rule of rules) {
    if (rule.compounds === null || rule.at.some((a) => !ALWAYS.test(a))) continue;
    const value =
      rule.declarations[name] ??
      (name === "background-color" ? rule.declarations.background : undefined);
    if (value === undefined) continue;
    const at = layers.get(rule.layer) ?? 0;
    if (at < layer || (at === layer && rule.specificity < specificity)) continue;
    if (!matches(rule.compounds, chain)) continue;
    best = value;
    specificity = rule.specificity;
    layer = at;
  }
  return best;
}

function variable(rules: readonly Rule[], chain: readonly VElement[], name: string): string | null {
  for (let i = chain.length; i > 0; i -= 1) {
    const value = declared(rules, chain.slice(0, i), name);
    if (value !== null) return value;
  }
  return null;
}

function splitArgs(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let current = "";
  for (const ch of text) {
    if (ch === "(") depth += 1;
    if (ch === ")") depth -= 1;
    if (ch === "," && depth === 0) {
      out.push(current.trim());
      current = "";
    } else current += ch;
  }
  return [...out, current.trim()];
}

export type Theme = "light" | "dark";

function colourOf(
  value: string,
  rules: readonly Rule[],
  chain: readonly VElement[],
  theme: Theme,
): Rgba | null {
  if (value === "currentColor") return textColour(rules, chain, theme);
  const call = /^([\w-]+)\((.*)\)$/s.exec(value);
  if (value === "transparent" || value === "none") return { r: 0, g: 0, b: 0, a: 0 };
  if (call === null) {
    const hex = /^#([0-9a-f]{6})$/i.exec(value)?.[1];
    if (hex === undefined) throw new Error(`the contrast test does not know the colour ${value}`);
    const byte = (i: number): number => Number.parseInt(hex.slice(i, i + 2), 16);
    return { r: byte(0), g: byte(2), b: byte(4), a: 1 };
  }
  const [, name, inside = ""] = call;
  const args = splitArgs(inside);
  switch (name) {
    case "var": {
      const found = variable(rules, chain, args[0] as string) ?? args[1] ?? null;
      if (found === null) throw new Error(`no value for the variable ${args[0]}`);
      return colourOf(found, rules, chain, theme);
    }
    case "light-dark":
      return colourOf(args[theme === "light" ? 0 : 1] as string, rules, chain, theme);
    case "rgb": {
      const parts = inside.split(/[\s/]+/).map(Number);
      return { r: parts[0] ?? 0, g: parts[1] ?? 0, b: parts[2] ?? 0, a: parts[3] ?? 1 };
    }
    case "color-mix": {
      // Only a colour mixed with transparent: the colour at that share.
      const share = /^(.*)\s(\d+)%$/.exec(args[1] ?? "");
      if (share === null || args[2] !== "transparent") {
        throw new Error(`the contrast test does not know ${value}`);
      }
      const colour = colourOf(share[1] as string, rules, chain, theme);
      return colour === null ? null : { ...colour, a: Number(share[2]) / 100 };
    }
    default:
      throw new Error(`the contrast test does not know ${value}`);
  }
}

export function over(top: Rgba, below: Rgba): Rgba {
  const mix = (t: number, b: number): number => t * top.a + b * (1 - top.a);
  return { r: mix(top.r, below.r), g: mix(top.g, below.g), b: mix(top.b, below.b), a: 1 };
}

/** The colour of text in the last element of the chain. */
export function textColour(rules: readonly Rule[], chain: readonly VElement[], theme: Theme): Rgba {
  for (let i = chain.length; i > 0; i -= 1) {
    const part = chain.slice(0, i);
    const value = declared(rules, part, "color");
    if (value === null || value === "inherit" || value === "currentColor") continue;
    const colour = colourOf(value, rules, part, theme);
    if (colour !== null) return colour;
  }
  throw new Error("no text colour is declared");
}

/** The colour behind the last element of the chain, with see-through layers laid over each other. */
export function backgroundColour(
  rules: readonly Rule[],
  chain: readonly VElement[],
  theme: Theme,
): Rgba {
  let below: Rgba | null = null;
  for (let i = 1; i <= chain.length; i += 1) {
    const part = chain.slice(0, i);
    const value = declared(rules, part, "background-color");
    if (value === null || value === "none" || value === "inherit") continue;
    const colour = colourOf(value, rules, part, theme);
    if (colour === null || colour.a === 0) continue;
    below = colour.a === 1 || below === null ? colour : over(colour, below);
  }
  if (below === null) throw new Error("no background is declared");
  return below;
}

function luminance({ r, g, b }: Rgba): number {
  const channel = (v: number): number => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

/** WCAG 2 contrast of two colours. */
export function contrast(a: Rgba, b: Rgba): number {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
