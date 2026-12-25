/** All 6 Precision Infrastructure colour themes: complete token parity and WCAG AA contrast in Light & Dark. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { DEFAULT_SET, SETS } from "#src/appearance.js";

const css = (name: string): string =>
  readFileSync(new URL(`../../styles/${name}`, import.meta.url), "utf8");

const LOGO = {
  light: ["#1b7686", "#0a3843", "#0f5e6e", "#06262e"],
  dark: ["#7fd0dd", "#3a9bad", "#55b5c6", "#2f8799"],
};

function blocks(): Map<string, Map<string, readonly [light: string, dark: string]>> {
  const out = new Map<string, Map<string, readonly [string, string]>>();
  for (const m of css("sets.css").matchAll(/\[data-set="([\w-]+)"\] \{\n([\s\S]*?)\n\}/g)) {
    const names = new Map<string, readonly [string, string]>();
    for (const d of (m[2] as string).matchAll(
      /(--ui-[\w-]+):\s*light-dark\((#[0-9a-f]{6}),\s*(#[0-9a-f]{6})\);/gi,
    )) {
      names.set(d[1] as string, [d[2] as string, d[3] as string]);
    }
    out.set(m[1] as string, names);
  }
  return out;
}

function light(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const x = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

const ratio = (a: string, b: string): number => {
  const [x, y] = [light(a), light(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};

const GROUNDS = ["bg", "sidebar", "surface", "surface-hover", "surface-raised"] as const;
const TEXT: readonly (readonly [front: string, back: string])[] = [
  ...[...GROUNDS, "surface-sunken", "accent-soft"].flatMap((b) =>
    ["text", "text-muted"].map((t) => [t, b] as const),
  ),
  ...[...GROUNDS, "surface-sunken"].map((b) => ["text-subtle", b] as const),
  ...[...GROUNDS, "accent-soft"].map((b) => ["accent-text", b] as const),
  ["on-accent", "accent"],
  ["on-accent", "accent-hover"],
  ["on-accent", "accent-pressed"],
  ["on-danger", "danger-solid"],
  ["on-warning", "warning-solid"],
  ["on-success", "success-solid"],
  ...["success", "warning", "danger", "info"].flatMap((s) => [
    [`${s}-text`, `${s}-soft`] as const,
    [`${s}-text`, "surface"] as const,
    [`${s}-text`, "surface-raised"] as const,
    ["text", `${s}-soft`] as const,
  ]),
  ["on-selection", "selection"],
];
const EDGES: readonly (readonly [front: string, back: string])[] = [
  ...[...GROUNDS, "surface-sunken"].map((b) => ["border-strong", b] as const),
  ...[...GROUNDS, "surface-sunken"].map((b) => ["focus", b] as const),
  ...["success", "warning", "danger", "info"].map((s) => [`${s}-border`, "surface"] as const),
];

test("the page and the stylesheet name the same six themes, with carbon-cyan default", () => {
  assert.equal(DEFAULT_SET, "carbon-cyan");
  assert.deepEqual([...blocks().keys()].sort(), SETS.map((s) => s.id).sort());
});

test("every theme has every colour token, and names no colour of the logo", () => {
  const all = blocks();
  const names = [...(all.get(DEFAULT_SET)?.keys() ?? [])].sort();
  assert.ok(names.length >= 40, `expected >= 40 colour tokens, got ${names.length}`);
  for (const [id, set] of all) assert.deepEqual([...set.keys()].sort(), names, id);
  assert.doesNotMatch(css("sets.css"), /--ui-logo/);
});

for (const [kind, pairs, least] of [
  ["text", TEXT, 4.5],
  ["edges and the focus ring", EDGES, 3],
] as const) {
  test(`${kind} contrast of at least ${least}:1 in every theme, light and dark`, () => {
    const bad: string[] = [];
    for (const [id, set] of blocks()) {
      for (const mode of [0, 1] as const) {
        for (const [front, back] of pairs) {
          const a = set.get(`--ui-${front}`)?.[mode];
          const b = set.get(`--ui-${back}`)?.[mode];
          assert.ok(a !== undefined && b !== undefined, `${front} ${back}`);
          const value = ratio(a, b);
          if (value < least) {
            bad.push(
              `${id} ${mode === 0 ? "light" : "dark"}: ${front} on ${back} ${value.toFixed(2)}`,
            );
          }
        }
      }
    }
    assert.deepEqual(bad, []);
  });
}

test("the logo in its own colours stands out against sidebar and card surfaces in every theme", () => {
  for (const [id, set] of blocks()) {
    for (const name of ["--ui-surface", "--ui-sidebar"] as const) {
      const surface = set.get(name);
      assert.ok(surface !== undefined);
      for (const colour of LOGO.light)
        assert.ok(ratio(colour, surface[0]) >= 3, `${id} light ${name} ${colour}`);
      for (const colour of LOGO.dark)
        assert.ok(ratio(colour, surface[1]) >= 3, `${id} dark ${name} ${colour}`);
    }
  }
});

test("the logo's colours are those of its files, and amber is not among them", () => {
  const base = css("base.css");
  for (const c of [...LOGO.light, ...LOGO.dark, "#2f90a1", "#5fd8e0", "#a3dce5", "#eafcfd"]) {
    assert.ok(base.includes(c), c);
  }
  const logo = [...base.matchAll(/--logo-[\w-]+: light-dark\((#\w+), (#\w+)\)/g)].flatMap((m) => [
    m[1],
    m[2],
  ]);
  assert.equal(logo.length, 14);
  for (const c of logo) {
    const [r, , b] = [1, 3, 5].map((i) => Number.parseInt((c as string).slice(i, i + 2), 16));
    assert.ok((b as number) > (r as number), `${c} is a warm colour`);
  }
});
