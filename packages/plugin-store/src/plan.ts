/** A transaction of the port as the rows it changes, made before anything is opened. */
import type { ContentHash, DeviceTransaction } from "@obsidockd/protocol";
import {
  decidedOf,
  encodeRow,
  encodeState,
  type IntentRow,
  ROW_TABLES,
  type RowTable,
  type RowValues,
  removeKey,
  splitIntent,
  withoutDecided,
} from "./tables.js";

/** A row of a list, by its place. */
export interface PlannedRow {
  readonly index: number;
  readonly data: string;
}

/** What becomes of an intent: its record, or null when it goes, and its steps. */
export interface PlannedIntent {
  readonly id: number;
  readonly row: IntentRow | null;
  /** The store's own steps stay, but those in `steps`. */
  readonly keeps: boolean;
  readonly steps: readonly PlannedRow[];
}

export interface CommitPlan {
  readonly state: {
    readonly stamp: Uint8Array;
    readonly data: string;
    /** How many of the decided offers the store holds stay, and the ones after them. */
    readonly keepDecided: number;
    readonly decided: readonly PlannedRow[];
  } | null;
  /** The new data of each changed row, or null for a row that goes. */
  readonly tables: ReadonlyMap<PlainTable, ReadonlyMap<string, string | null>>;
  readonly intents: readonly PlannedIntent[];
  readonly dropStaged: ReadonlySet<ContentHash>;
}

/** The tables whose rows a transaction names one by one. */
export type PlainTable = Exclude<RowTable, "intents" | "steps" | "decided">;
const PLAIN_TABLES = ROW_TABLES.filter(
  (name): name is PlainTable => name !== "intents" && name !== "steps" && name !== "decided",
);

type Puts = { readonly [Name in PlainTable]?: readonly RowValues[Name][] };
type Removes = { readonly [Name in PlainTable]?: readonly (string | number)[] };

function planTable<Name extends PlainTable>(
  table: Name,
  puts: readonly RowValues[Name][] | undefined,
  removes: readonly (string | number)[] | undefined,
): ReadonlyMap<string, string | null> {
  const rows = new Map<string, string | null>();
  for (const key of removes ?? []) rows.set(removeKey(key), null);
  for (const value of puts ?? []) {
    const row = encodeRow(table, value);
    if (rows.get(row.key) === null) {
      throw new RangeError("a transaction both puts and removes the same key");
    }
    rows.set(row.key, row.data);
  }
  return rows;
}

/**
 * Throws `RangeError` when a key is both put and removed, and `TypeError` when a record would not
 * load back. Everything is encoded here, so nothing of the caller's is read later.
 */
export function planCommit(tx: DeviceTransaction): CommitPlan {
  const puts: Puts = {
    bindings: tx.putBindings,
    queue: tx.putQueue,
    blocked: tx.putBlocked,
    held: tx.putHeld,
    missing: tx.putMissing,
    exclusions: tx.putExclusions,
  } as Puts;
  const removes: Removes = {
    bindings: tx.removeBindings,
    queue: tx.removeQueue,
    blocked: tx.removeBlocked,
    held: tx.removeHeld,
    missing: tx.removeMissing,
    exclusions: tx.removeExclusions,
  } as Removes;
  const tables = new Map<PlainTable, ReadonlyMap<string, string | null>>();
  for (const table of PLAIN_TABLES) {
    const rows = planTable(table, puts[table], removes[table]);
    if (rows.size > 0) tables.set(table, rows);
  }
  return {
    state: planState(tx),
    tables,
    intents: planIntents(tx),
    dropStaged: new Set(tx.dropStaged ?? []),
  };
}

function planState(tx: DeviceTransaction): CommitPlan["state"] {
  const { state, keepDecided } = tx;
  if (keepDecided !== undefined && (state?.coldStart ?? null) === null) throw new RangeError(KEEPS);
  if (state === undefined) return null;
  const kept = keepDecided ?? 0;
  const decided = decidedOf(state).map(({ offer }, n) => {
    const index = kept + n;
    return { index, data: encodeRow("decided", { index, offer }).data };
  });
  return {
    stamp: Uint8Array.from(state.storeStamp),
    data: encodeState(withoutDecided(state)),
    keepDecided: kept,
    decided,
  };
}

function planIntents(tx: DeviceTransaction): readonly PlannedIntent[] {
  const keep = new Set<number>(tx.keepSteps ?? []);
  const changed = new Map<number, PlannedRow[]>();
  for (const row of tx.putSteps ?? []) {
    if (!keep.has(row.intentId)) throw new RangeError(KEEPS);
    const steps = changed.get(row.intentId) ?? [];
    changed.set(row.intentId, steps);
    steps.push({ index: row.index, data: encodeRow("steps", row).data });
  }
  const out = new Map<number, PlannedIntent>();
  for (const id of tx.removeIntents ?? []) {
    out.set(id, { id, row: null, keeps: false, steps: [] });
  }
  for (const intent of tx.putIntents ?? []) {
    const id = intent.intentId;
    if (out.get(id)?.row === null) {
      throw new RangeError("a transaction both puts and removes the same key");
    }
    const { row, steps } = splitIntent(intent);
    const keeps = keep.delete(id);
    if (keeps && (steps.length > 0 || row.steps === null)) throw new RangeError(KEEPS);
    const all = steps.map((step, index) => ({ index, data: encodeRow("steps", step).data }));
    out.set(id, { id, row, keeps, steps: keeps ? (changed.get(id) ?? []) : all });
  }
  if (keep.size > 0) throw new RangeError(KEEPS);
  return [...out.values()];
}

export const KEEPS = "a commit keeps rows the store does not hold";
