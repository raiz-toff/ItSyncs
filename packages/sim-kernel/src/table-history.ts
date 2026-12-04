/**
 * The server's tables at each journal head the run has passed, for a scripted rollback.
 *
 * Keeping a whole copy of the tables at every head costs memory that grows with the square of the
 * journal. The store never changes a table in place (it replaces each table a write touches), so the
 * history keeps the newest copy whole, by reference, and each older copy as the few rows that differ
 * from the copy after it. A rollback rebuilds the copy it needs by undoing those differences.
 */
import type { Seq } from "@obsidockd/protocol";
import type { ServerStoreDisk } from "@obsidockd/server-core/testing";

type Tables = ServerStoreDisk["tables"];
type Table = Map<unknown, unknown> | Set<unknown>;

/** A row the later copy has but this one does not. */
const ABSENT: unique symbol = Symbol("absent");

/**
 * What a table held, for each row the later copy holds differently, and the order of the table's
 * keys when the later copy does not keep them in the same order (a row deleted or moved), so the
 * rebuilt table iterates exactly as the original did.
 */
interface TableUndo {
  readonly rows: Map<unknown, unknown>;
  readonly order: readonly unknown[] | null;
}

interface Version {
  /** The whole tables, for the newest version only. */
  tables: Tables | null;
  /** How to turn the next version back into this one, for every older version. */
  undo: { readonly meta: Tables["meta"]; readonly tables: Map<string, TableUndo> } | null;
  next: Version | null;
}
/** The older table's keys when the newer one does not hold them in the same relative order. */
function keyOrder(older: Table, newer: Table): unknown[] | null {
  const kept = older.keys();
  for (const key of newer.keys()) {
    if (!older.has(key)) continue;
    if (kept.next().value !== key) return [...older.keys()];
  }
  // Every key of the older table still in the newer one came in order; any left over were deleted.
  return kept.next().done === true ? null : [...older.keys()];
}

function tableUndo(older: Table, newer: Table): TableUndo {
  const undo = new Map<unknown, unknown>();
  if (older instanceof Set) {
    for (const row of older) if (!newer.has(row)) undo.set(row, row);
    for (const row of newer) if (!older.has(row)) undo.set(row, ABSENT);
    return { rows: undo, order: keyOrder(older, newer) };
  }
  const later = newer as Map<unknown, unknown>;
  // Most writes only add rows at the end, which a walk through both tables in order finds cheaply.
  if (later.size >= older.size) {
    const rows = later.entries();
    let grown = true;
    for (const [key, value] of older) {
      const next = rows.next().value as [unknown, unknown];
      if (next[0] !== key || next[1] !== value) {
        grown = false;
        break;
      }
    }
    if (grown) {
      for (const [key] of rows) undo.set(key, ABSENT);
      return { rows: undo, order: null };
    }
  }
  for (const [key, value] of older) {
    if (later.get(key) !== value || !later.has(key)) undo.set(key, value);
  }
  for (const key of later.keys()) if (!older.has(key)) undo.set(key, ABSENT);
  return { rows: undo, order: keyOrder(older, later) };
}

function applyUndo(table: Table, undo: TableUndo): Table {
  const { rows, order } = undo;
  if (table instanceof Set) {
    if (order !== null) return new Set(order);
    const out = new Set(table);
    for (const [row, value] of rows) {
      if (value === ABSENT) out.delete(row);
      else out.add(row);
    }
    return out;
  }
  if (order !== null) {
    // Rebuilt in the original key order: a row the later copy deleted or moved goes back in place.
    return new Map(order.map((key) => [key, rows.has(key) ? rows.get(key) : table.get(key)]));
  }
  const out = new Map(table);
  for (const [key, value] of rows) {
    if (value === ABSENT) out.delete(key);
    else out.set(key, value);
  }
  return out;
}
export class TableHistory {
  #newest: Version | null = null;
  readonly #byHead = new Map<Seq, Version>();

  /** Records the tables as they stand at this head. A later record at the same head replaces it. */
  record(head: Seq, tables: Tables): void {
    const version: Version = { tables: { ...tables }, undo: null, next: null };
    const previous = this.#newest;
    if (previous?.tables != null) {
      const changed = new Map<string, TableUndo>();
      for (const name of Object.keys(tables) as (keyof Tables)[]) {
        if (name === "meta") continue;
        const older = previous.tables[name] as Table;
        const newer = tables[name] as Table;
        if (older !== newer) changed.set(name, tableUndo(older, newer));
      }
      previous.undo = { meta: previous.tables.meta, tables: changed };
      previous.tables = null;
      previous.next = version;
    }
    this.#newest = version;
    this.#byHead.set(head, version);
  }

  /** Whether tables were recorded at this head. */
  has(head: Seq): boolean {
    return this.#byHead.has(head);
  }

  /** The tables recorded at this head, as a copy of their own, or undefined when none were. */
  at(head: Seq): Tables | undefined {
    const wanted = this.#byHead.get(head);
    if (wanted === undefined) return undefined;
    const chain: Version[] = [];
    let cursor: Version = wanted;
    while (cursor.tables === null) {
      chain.push(cursor);
      cursor = cursor.next as Version;
    }
    const tables: Record<string, unknown> = { ...cursor.tables };
    for (let i = chain.length - 1; i >= 0; i -= 1) {
      const { undo } = chain[i] as Version;
      if (undo === null) continue;
      tables.meta = undo.meta;
      for (const [name, rows] of undo.tables) tables[name] = applyUndo(tables[name] as Table, rows);
    }
    return tables as unknown as Tables;
  }
}
