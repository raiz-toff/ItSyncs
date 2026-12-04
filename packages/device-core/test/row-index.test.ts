/** The lookups of the mirror's tables (`row-index.ts`): what they answer is what reading every row does. */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  countThat,
  indexed,
  patched,
  rowOf,
  rowsBy,
  rowsThat,
  type TableSpec,
} from "#src/row-index.js";

interface Row {
  readonly id: string;
  readonly keys: readonly string[];
  readonly on: boolean;
  readonly position: number;
}

const ADDED: TableSpec<Row, "key", "on"> = {
  id: (row) => row.id,
  groups: { key: (row) => row.keys },
  flags: { on: (row) => row.on },
};

const ORDERED: TableSpec<Row, "key", "on"> = {
  ...ADDED,
  order: (a, b) => a.position - b.position || (a.id < b.id ? -1 : a.id === b.id ? 0 : 1),
};

/** A small deterministic generator (mulberry32). */
function randomFrom(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
}

function someRow(random: (below: number) => number, ids: number): Row {
  const keys = Array.from({ length: random(3) }, () => `k${random(9)}`);
  return { id: `r${random(ids)}`, keys, on: random(2) === 0, position: random(40) };
}

/** The rows with the changes made one after another, as a store that reads every row makes them. */
function made(
  rows: readonly Row[],
  changes: ReadonlyMap<string, Row | null>,
  order: TableSpec<Row>["order"],
): Row[] {
  const out: Row[] = [];
  for (const row of rows) {
    const change = changes.get(row.id);
    if (change !== null) out.push(change ?? row);
  }
  for (const [id, row] of changes) {
    if (row !== null && !rows.some((r) => r.id === id)) out.push(row);
  }
  return order === undefined ? out : out.sort(order);
}

function assertAnswers(rows: readonly Row[], spec: TableSpec<Row, "key", "on">): void {
  for (const { id } of [...rows, { id: "none" }]) {
    assert.equal(rowOf(rows, spec, id), rows.find((r) => r.id === id) ?? null);
  }
  for (let k = 0; k < 9; k++) {
    const found = rows.filter((r) => r.keys.includes(`k${k}`));
    assert.deepEqual(rowsBy(rows, spec, "key", `k${k}`), found);
  }
  const on = rows.filter((r) => r.on);
  assert.deepEqual([...rowsThat(rows, spec, "on")], on);
  assert.equal(countThat(rows, spec, "on"), on.length);
}

for (const [name, spec] of [
  ["in the order they were added", ADDED],
  ["in an order of their own", ORDERED],
] as const) {
  test(`random changes leave the rows, and every lookup, as reading them all does: ${name}`, () => {
    for (let seed = 1; seed <= 60; seed++) {
      const random = randomFrom(seed);
      let rows: readonly Row[] = [];
      const kept: [readonly Row[], string][] = [];
      for (let step = 0; step < 60; step++) {
        const changes = new Map<string, Row | null>();
        for (let n = random(6); n >= 0; n--) {
          const row = someRow(random, 30);
          changes.set(row.id, random(3) === 0 ? null : row);
        }
        const expected = made(rows, changes, spec.order);
        rows = patched(rows, spec, changes);
        assert.deepEqual(rows, expected);
        assertAnswers(rows, spec);
        kept.push([rows, JSON.stringify(rows)]);
      }
      for (const [older, as] of kept) {
        assert.equal(JSON.stringify(older), as, "an older table is never changed");
      }
      const [older] = kept[10] as [readonly Row[], string];
      assertAnswers(older, spec);
    }
  });
}

test("rows with no index, and rows given out of the table's order, are answered the same", () => {
  const random = randomFrom(5);
  const rows: Row[] = [];
  while (rows.length < 20) {
    const row = someRow(random, 99);
    if (!rows.some((r) => r.id === row.id)) rows.push(row);
  }
  assertAnswers(rows, ADDED);
  const change = new Map([["new", { id: "new", keys: ["k1"], on: true, position: 7 }]]);
  const sorted = patched(indexed([...rows], ORDERED), ORDERED, change);
  assert.deepEqual(sorted, made(rows, change, ORDERED.order));
  assertAnswers(sorted, ORDERED);
});

test("rows that come and go for long leave the lookups as they were", () => {
  let rows: readonly Row[] = [];
  for (let n = 0; n < 2_000; n++) {
    const row: Row = { id: `r${n}`, keys: [`k${n % 9}`], on: n % 2 === 0, position: n };
    rows = patched(rows, ADDED, new Map([[row.id, row]]));
    if (n >= 5) rows = patched(rows, ADDED, new Map([[`r${n - 5}`, null]]));
  }
  assert.deepEqual(
    rows.map((r) => r.id),
    ["r1995", "r1996", "r1997", "r1998", "r1999"],
  );
  assertAnswers(rows, ADDED);
});
