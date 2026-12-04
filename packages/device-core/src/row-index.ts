/**
 * Lookups in the tables of the mirror that do not read every row.
 *
 * A table stays the plain array the store's snapshot holds, in the store's order. Its index belongs
 * to that one array and is a function of it alone: `indexed` builds it from the rows, and `patched`,
 * the one place that makes the next array of a table, derives the next index from the same changes.
 * No array is ever changed in place, so an index cannot be older than its rows, and an earlier array
 * keeps its own. A lookup in an array without an index, such as a filtered one, reads its rows and
 * answers the same.
 */
import {
  EMPTY_SHELF,
  type Shelf,
  shelfValues,
  shelve,
  shelved,
  unshelve,
} from "./identity/shelf.js";

type Key = string | number;

/** What a table's rows are looked up by. */
export interface TableSpec<Row, Group extends string = string, Flag extends string = string> {
  readonly id: (row: Row) => Key;
  /** The keys a row is found under. */
  readonly groups: { readonly [G in Group]: (row: Row) => readonly Key[] };
  /** The rows of a kind, read in the table's order. */
  readonly flags: { readonly [F in Flag]: (row: Row) => boolean };
  /** The table's order, when it is not the order its rows were added in. Zero for one row only. */
  readonly order?: (a: Row, b: Row) => number;
}

// The rows of a kind, by a number that follows the order the rows were added in.

type Ways<Row> = readonly (Ways<Row> | Row | undefined)[];

interface Ranked<Row> {
  readonly depth: number;
  readonly top: Ways<Row>;
}

const BITS = 5;
const WAYS = 1 << BITS;
const NO_RANKS: Ranked<never> = { depth: 1, top: [] };

function setWay<Row>(
  ways: Ways<Row>,
  depth: number,
  rank: number,
  row: Row | undefined,
): Ways<Row> | undefined {
  const at = Math.floor(rank / 2 ** (BITS * (depth - 1))) % WAYS;
  const out = ways.slice();
  while (out.length < at) out.push(undefined);
  const below = (): Ways<Row> => (out[at] as Ways<Row> | undefined) ?? [];
  out[at] = depth === 1 ? row : setWay(below(), depth - 1, rank, row);
  return row === undefined && out.every((way) => way === undefined) ? undefined : out;
}

function withRank<Row>(set: Ranked<Row>, rank: number, row: Row | undefined): Ranked<Row> {
  let { depth, top } = set;
  while (rank >= 2 ** (BITS * depth)) {
    depth += 1;
    top = [top];
  }
  return { depth, top: setWay(top, depth, rank, row) ?? [] };
}

function* inRank<Row>(ways: Ways<Row>, depth: number): Generator<Row> {
  for (const way of ways) {
    if (way === undefined) continue;
    if (depth === 1) yield way as Row;
    else yield* inRank(way as Ways<Row>, depth - 1);
  }
}

// An index.

interface Placed<Row> {
  readonly row: Row;
  /** Follows the order the rows were added in. Unused in a table with an order of its own. */
  readonly rank: number;
}

interface Flagged<Row> {
  readonly size: number;
  readonly ranked: Ranked<Row>;
  /** In a table with an order of its own, in place of `ranked`. */
  readonly rows: Shelf<Key, Row>;
}

const NO_ROWS: Flagged<never> = { size: 0, ranked: NO_RANKS, rows: EMPTY_SHELF };

interface Index<Row> {
  readonly spec: TableSpec<Row>;
  readonly byId: Shelf<Key, Placed<Row>>;
  readonly groups: { readonly [group: string]: Shelf<Key, readonly Key[]> };
  readonly flags: { readonly [flag: string]: Flagged<Row> };
  /** The rank of the next row. A removed row's is not used again. */
  readonly next: number;
  /** False for rows given in another order than the table's own. */
  readonly inOrder: boolean;
}

const indexes = new WeakMap<readonly unknown[], Index<never>>();

function indexOf<Row>(rows: readonly Row[], spec: TableSpec<Row>): Index<Row> | undefined {
  const index = indexes.get(rows) as Index<Row> | undefined;
  return index?.spec === spec ? index : undefined;
}

function sameKeys(a: readonly Key[], b: readonly Key[]): boolean {
  return a.length === b.length && a.every((key, i) => key === b[i]);
}

function regrouped(
  before: Shelf<Key, readonly Key[]>,
  id: Key,
  was: readonly Key[],
  is: readonly Key[],
): Shelf<Key, readonly Key[]> {
  if (sameKeys(was, is)) return before;
  let shelf = before;
  const old = new Set(was);
  const now = new Set(is);
  for (const key of old) {
    if (now.has(key)) continue;
    const left = (shelved(shelf, key) ?? []).filter((other) => other !== id);
    shelf = left.length === 0 ? unshelve(shelf, key) : shelve(shelf, key, left);
  }
  for (const key of now) {
    if (!old.has(key)) shelf = shelve(shelf, key, [...(shelved(shelf, key) ?? []), id]);
  }
  return shelf;
}

function reflagged<Row>(
  before: Flagged<Row>,
  id: Key,
  placed: Placed<Row> | null,
  rank: number,
  was: boolean,
  ordered: boolean,
): Flagged<Row> {
  if (!was && placed === null) return before;
  const size = before.size + (placed === null ? 0 : 1) - (was ? 1 : 0);
  if (size === 0) return NO_ROWS;
  if (!ordered) return { ...before, size, ranked: withRank(before.ranked, rank, placed?.row) };
  const rows = placed === null ? unshelve(before.rows, id) : shelve(before.rows, id, placed.row);
  return { ...before, size, rows };
}

/** The index with the row `id` as `row`, or without it. */
function change<Row>(index: Index<Row>, id: Key, row: Row | null): Index<Row> {
  const { spec } = index;
  const old = shelved(index.byId, id);
  if (old === undefined && row === null) return index;
  const rank = old?.rank ?? index.next;
  const placed = row === null ? null : { row, rank };
  const groups: Record<string, Shelf<Key, readonly Key[]>> = {};
  for (const group in spec.groups) {
    const keysOf = spec.groups[group] as (row: Row) => readonly Key[];
    const was = old === undefined ? [] : keysOf(old.row);
    const is = row === null ? [] : keysOf(row);
    groups[group] = regrouped(index.groups[group] as Shelf<Key, readonly Key[]>, id, was, is);
  }
  const flags: Record<string, Flagged<Row>> = {};
  for (const flag in spec.flags) {
    const has = spec.flags[flag] as (row: Row) => boolean;
    const was = old !== undefined && has(old.row);
    const is = row !== null && has(row) ? placed : null;
    const before = index.flags[flag] as Flagged<Row>;
    flags[flag] = reflagged(before, id, is, rank, was, spec.order !== undefined);
  }
  return {
    spec,
    byId: placed === null ? unshelve(index.byId, id) : shelve(index.byId, id, placed),
    groups,
    flags,
    next: old === undefined ? index.next + 1 : index.next,
    inOrder: index.inOrder,
  };
}

function areInOrder<Row>(rows: readonly Row[], { order }: TableSpec<Row>): boolean {
  return (
    order === undefined || rows.every((row, at) => at === 0 || order(rows[at - 1] as Row, row) < 0)
  );
}

function build<Row>(rows: readonly Row[], spec: TableSpec<Row>): Index<Row> {
  const each = <T>(names: object, value: T): Record<string, T> =>
    Object.fromEntries(Object.keys(names).map((name) => [name, value]));
  let index: Index<Row> = {
    spec,
    byId: EMPTY_SHELF,
    groups: each(spec.groups, EMPTY_SHELF as Shelf<Key, readonly Key[]>),
    flags: each(spec.flags, NO_ROWS as Flagged<Row>),
    next: 0,
    inOrder: areInOrder(rows, spec),
  };
  for (const row of rows) index = change(index, spec.id(row), row);
  return index;
}

/** The same rows, with their index. */
export function indexed<Row>(rows: readonly Row[], spec: TableSpec<Row>): readonly Row[] {
  if (indexOf(rows, spec) === undefined)
    indexes.set(rows, build(rows, spec) as unknown as Index<never>);
  return rows;
}

/** The first position in `rows` not `before` something, when those before it come first. */
function firstNot<Row>(rows: readonly Row[], before: (row: Row) => boolean): number {
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (before(rows[middle] as Row)) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** Where the row `placed`, one of `rows`, stands among them. */
function positionOf<Row>(rows: readonly Row[], index: Index<Row>, placed: Placed<Row>): number {
  const { order, id } = index.spec;
  if (order !== undefined) return firstNot(rows, (row) => order(row, placed.row) < 0);
  const rankOf = (row: Row): number => shelved(index.byId, id(row))?.rank ?? 0;
  return firstNot(rows, (row) => rankOf(row) < placed.rank);
}

/**
 * The rows with `changes` made. A row put takes the place of the one with its ID, or of a new one in
 * the table's order; null removes.
 */
export function patched<Row, Id extends Key>(
  before: readonly Row[],
  spec: TableSpec<Row>,
  changes: ReadonlyMap<Id, Row | null>,
): readonly Row[] {
  if (changes.size === 0) return before;
  const { order } = spec;
  let rows = indexed(before, spec);
  let was = indexOf(rows, spec) as Index<Row>;
  if (!was.inOrder) {
    rows = indexed([...rows].sort(order), spec);
    was = indexOf(rows, spec) as Index<Row>;
  }
  let index = was;
  let out = rows.slice();
  const removed = new Set<number>();
  const added: Row[] = [];
  for (const [id, row] of changes) {
    const old = shelved(was.byId, id);
    if (old === undefined) {
      if (row === null) continue;
      added.push(row);
    } else {
      const at = positionOf(rows, was, old);
      if (row === null || (order !== undefined && order(old.row, row) !== 0)) removed.add(at);
      else out[at] = row;
      if (row !== null && removed.has(at)) added.push(row);
    }
    index = change(index, id, row);
  }
  if (removed.size === 1) for (const at of removed) out.splice(at, 1);
  else if (removed.size > 1) out = out.filter((_, at) => !removed.has(at));
  for (const row of added) {
    const last = out[out.length - 1];
    if (order === undefined || last === undefined || order(last, row) < 0) out.push(row);
    else
      out.splice(
        firstNot(out, (other) => order(other, row) < 0),
        0,
        row,
      );
  }
  // Ranks grow with every row added: once most are of rows long gone, the index is made again.
  if (order === undefined && index.next > 64 && index.next > out.length * 4) {
    return indexed(out, spec);
  }
  indexes.set(out, index as unknown as Index<never>);
  return out;
}

// Lookups.

/** The rows are known to stand in the table's order. */
export function isInOrder<Row>(rows: readonly Row[], spec: TableSpec<Row>): boolean {
  return indexOf(rows, spec)?.inOrder === true;
}

/** The row with this ID. */
export function rowOf<Row>(rows: readonly Row[], spec: TableSpec<Row>, id: Key): Row | null {
  const index = indexOf(rows, spec);
  if (index === undefined) return rows.find((row) => spec.id(row) === id) ?? null;
  return shelved(index.byId, id)?.row ?? null;
}

/** The rows `group` lists under `key`, in the table's order. */
export function rowsBy<Row, Group extends string>(
  rows: readonly Row[],
  spec: TableSpec<Row, Group>,
  group: Group,
  key: Key,
): readonly Row[] {
  const index = indexOf(rows, spec as unknown as TableSpec<Row>);
  if (index === undefined) return rows.filter((row) => spec.groups[group](row).includes(key));
  const ids = shelved(index.groups[group] as Shelf<Key, readonly Key[]>, key) ?? [];
  const found = ids.map((id) => shelved(index.byId, id) as Placed<Row>);
  const { order } = spec;
  if (order !== undefined) return found.map((one) => one.row).sort(order);
  return found.sort((a, b) => a.rank - b.rank).map((one) => one.row);
}

/** The rows of a kind, in the table's order. */
export function rowsThat<Row, Flag extends string>(
  rows: readonly Row[],
  spec: TableSpec<Row, string, Flag>,
  flag: Flag,
): Iterable<Row> {
  const index = indexOf(rows, spec as unknown as TableSpec<Row>);
  if (index === undefined) return rows.filter(spec.flags[flag]);
  const flagged = index.flags[flag] as Flagged<Row>;
  if (spec.order !== undefined) return [...shelfValues(flagged.rows)].sort(spec.order);
  return inRank(flagged.ranked.top, flagged.ranked.depth);
}

/** How many rows of a kind there are. */
export function countThat<Row, Flag extends string>(
  rows: readonly Row[],
  spec: TableSpec<Row, string, Flag>,
  flag: Flag,
): number {
  const index = indexOf(rows, spec as unknown as TableSpec<Row>);
  if (index === undefined) return rows.filter(spec.flags[flag]).length;
  return (index.flags[flag] as Flagged<Row>).size;
}
