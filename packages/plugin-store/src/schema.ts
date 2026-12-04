/**
 * The schema of a store's database and the way from each older one. The version is IndexedDB's own,
 * so it changes in the same transaction as the records do.
 *
 * - 1: the layout of the plugin plan, section 2.3. One object store per table. A row is
 *   `{ key, stamp, value }`, with the value as plain data and big integers as decimal text. The sync
 *   state is a row of `meta`. Nothing notices a row that is gone or that is from an earlier commit.
 * - 2: a row is `{ key, data, sum }`, with the data as text and a checksum over the stamp, the table,
 *   the key and the data. `meta` holds how many rows each table has and the sum of their checksums,
 *   so a missing row and a row from an earlier commit are noticed. The sync state has its own object
 *   store, so a commit need not read it.
 * - 3: the decided offers of a reconcile and the steps of an intent are rows of their own (`decided`,
 *   `steps`), so a commit writes those that changed. The sync state and an intent no longer hold them.
 * - 4: every stored key is of the real path rules (specs/004-path-rules, rule 13), and `meta` says
 *   which rules made them. Before, a key was the path in NFC and lower case as the engine made it.
 *   Only the keys change: no path, no content and no other record does.
 *
 * The pieces of staged content have one form in every version, so an upgrade does not rewrite them.
 */
import type { Binding } from "@obsidockd/protocol";
import { KEY_RULES, pathKey } from "@obsidockd/sync-rules";
import { Damage } from "./errors.js";
import { type IdbDatabase, type IdbTransaction, result } from "./idb.js";
import {
  checkDigest,
  digestsOf,
  emptyDigests,
  hexOf,
  isArrayBuffer,
  KEYS_OF,
  type MetaRow,
  readMeta,
  STAMP_PREFIX,
  stampBytes,
  stampsOf,
  withRow,
} from "./meta.js";
import {
  ALL_STORES,
  type CountedTable,
  checkedRow,
  decidedOf,
  decodeRow,
  decodeState,
  decodeWholeIntent,
  encodeRow,
  encodeStaged,
  encodeState,
  LOGICAL_STORES,
  META,
  PIECES,
  ROW_TABLES,
  type RowTable,
  type RowValues,
  rowSum,
  STAGED,
  STATE,
  type StoredRow,
  splitIntent,
  storedRow,
  withoutDecided,
} from "./tables.js";

export const SCHEMA_VERSION = 4;

/** The row tables of schemas 1 and 2. */
const TABLES_2 = ROW_TABLES.filter((name) => name !== "steps" && name !== "decided");

const TABLES_2_COUNTED: readonly CountedTable[] = [...TABLES_2, STAGED];

/** The piece size of every store written by schema 1, which did not record it. */
const PIECE_BYTES_1 = 1024 * 1024;

function createStores(db: IdbDatabase): void {
  for (const name of ALL_STORES) {
    if (db.objectStoreNames.contains(name)) continue;
    db.createObjectStore(name, name === PIECES ? {} : { keyPath: "key" });
  }
}

interface RowOf1 {
  readonly key: string;
  readonly stamp: ArrayBuffer;
  readonly value: unknown;
}

function rowsOf1(raw: unknown, table: string): readonly RowOf1[] {
  if (!Array.isArray(raw)) throw new Damage(`${table} is not readable`);
  for (const row of raw as unknown[]) {
    const { key, stamp } = row as Partial<RowOf1>;
    if (typeof key !== "string" || !isArrayBuffer(stamp)) {
      throw new Damage(`${table} holds something that is no row of schema 1`);
    }
  }
  return raw as readonly RowOf1[];
}

async function from1(tx: IdbTransaction): Promise<void> {
  const meta = tx.objectStore(META);
  const all = (name: string): Promise<unknown> => result<unknown>(tx.objectStore(name).getAll());
  const [metaRaw, stagedRaw, ...tablesRaw] = await Promise.all([
    all(META),
    all(STAGED),
    ...TABLES_2.map(all),
  ]);
  const metaRows = rowsOf1(metaRaw, META);
  const state = metaRows.find((row) => row.key === STATE);
  const stamps = metaRows.filter((row) => row.key.startsWith(STAMP_PREFIX));
  const created = state !== undefined || stamps.length > 0;
  const stamp = state === undefined ? "" : hexOf(state.stamp);
  for (const name of created ? LOGICAL_STORES : []) {
    const record = stamps.find((row) => row.key === `${STAMP_PREFIX}${name}`);
    if (record === undefined) throw new Damage(`the stamp of ${name} is missing`);
    if (hexOf(record.stamp) !== stamp) throw new Damage(`the stamp of ${name} disagrees`);
  }

  // Everything is checked before the first change. A failure after it aborts the whole upgrade.
  const digests = emptyDigests();
  const puts: [string, StoredRow][] = [];
  const put = (table: string, key: string, value: unknown, rowStamp: string): StoredRow => {
    const row = storedRow(rowStamp, table, key, JSON.stringify(value));
    puts.push([table, row]);
    return row;
  };
  TABLES_2.forEach((table, i) => {
    for (const old of rowsOf1(tablesRaw[i], table)) {
      if (hexOf(old.stamp) !== stamp) throw new Damage(`a row of ${table} has another stamp`);
      const row = put(table, old.key, old.value, stamp);
      if (table === "intents") decodeWholeIntent(row);
      else decodeRow(table, row);
      withRow(digests, table, row.sum, 1);
    }
  });
  if (!Array.isArray(stagedRaw)) throw new Damage("staged is not readable");
  for (const old of stagedRaw as { key?: unknown; size?: unknown }[]) {
    if (typeof old.key !== "string" || typeof old.size !== "number") {
      throw new Damage("staged holds something that is no row of schema 1");
    }
    // Content staged by schema 1 has no checksums. Reading gigabytes of it here could take minutes.
    const data = encodeStaged({ size: old.size, pieceBytes: PIECE_BYTES_1, sums: null });
    const row = storedRow("", STAGED, old.key, data);
    puts.push([STAGED, row]);
    withRow(digests, STAGED, row.sum, 1);
  }
  if (state !== undefined) {
    const row = put(STATE, STATE, state.value, stamp);
    const decoded = decodeState(row.data);
    if (hexOf(decoded.storeStamp) !== stamp) throw new Damage("the sync state has another stamp");
    digests.state = rowSum(stamp, STATE, STATE, row.data);
  }
  for (const [table, row] of puts) tx.objectStore(table).put(row);
  for (const row of metaRows) meta.delete(row.key);
  for (const name of created ? LOGICAL_STORES : []) {
    const row: MetaRow = { key: `${STAMP_PREFIX}${name}`, stamp: stampBytes(stamp) };
    meta.put(row);
  }
  meta.put(digests);
}

/**
 * Takes the decided offers out of the sync state and the steps out of the intents. A store whose
 * records contradict each other is left as it is, and the upgrade with it.
 */
async function from2(tx: IdbTransaction): Promise<void> {
  const meta = await readMeta(tx);
  const digests = digestsOf(meta, TABLES_2_COUNTED);
  if (digests === null) throw new Damage("the record of the tables is missing");
  if (digests.state !== null) {
    const stamp = stampsOf(meta).get("sync-state") ?? "";
    const raw = await result<unknown>(tx.objectStore(STATE).get(STATE));
    const old = checkedRow(stamp, STATE, raw);
    if (old.sum !== digests.state) throw new Damage("the sync state is from another commit");
    const state = decodeState(old.data);
    const intents = await result<unknown[]>(tx.objectStore("intents").getAll());
    const rows = intents.map((row) => checkedRow(stamp, "intents", row));
    const found = { count: rows.length, sum: rows.reduce((sum, row) => (sum + row.sum) >>> 0, 0) };
    checkDigest(digests, "intents", found);
    if (!Array.isArray(state.coldStart?.decidedOffers ?? [])) {
      throw new Damage("the sync state has no valid decidedOffers");
    }
    const split = rows.map((row) => splitIntent(decodeWholeIntent(row)));

    digests.tables.intents = { count: 0, sum: 0 };
    const put = <Name extends RowTable>(table: Name, value: RowValues[Name]): void => {
      const { key, data } = encodeRow(table, value);
      const row = storedRow(stamp, table, key, data);
      withRow(digests, table, row.sum, 1);
      tx.objectStore(table).put(row);
    };
    for (const row of decidedOf(state)) put("decided", row);
    for (const { row, steps } of split) {
      put("intents", row);
      for (const step of steps) put("steps", step);
    }
    const now = storedRow(stamp, STATE, STATE, encodeState(withoutDecided(state)));
    tx.objectStore(STATE).put(now);
    digests.state = now.sum;
  }
  tx.objectStore(META).put(digests);
}

/**
 * A binding with the keys the real rules give its paths. The paths are the person's own spelling and
 * stay as they are. The same record comes back when its keys are already those.
 */
export function withRealKeys(binding: Binding): Binding {
  const key = pathKey(binding.path) as Binding["canonicalKey"];
  const pending = binding.pending;
  const pendingKey = pending === null ? null : (pathKey(pending.path) as Binding["canonicalKey"]);
  if (key === binding.canonicalKey && (pending === null || pendingKey === pending.canonicalKey)) {
    return binding;
  }
  return {
    ...binding,
    canonicalKey: key,
    pending: pending === null ? null : { ...pending, canonicalKey: pendingKey as typeof key },
  };
}

/** Writes down that every key the store holds is of the rules this plugin runs. */
function recordKeyRules(tx: IdbTransaction): void {
  tx.objectStore(META).put({
    key: KEYS_OF,
    version: KEY_RULES.version,
    unicode: KEY_RULES.unicode,
  });
}

/**
 * Gives every binding the key of the real rules. A row is found by its file and read with its
 * checksum, so a store whose rows are damaged is left as it is, and the upgrade with it. Two files
 * whose names became one name both stay bound, each to its own server file: the server parts them
 * with a rename when it is updated.
 */
async function from3(tx: IdbTransaction): Promise<void> {
  const meta = await readMeta(tx);
  const digests = digestsOf(meta);
  if (digests === null) throw new Damage("the record of the tables is missing");
  if (digests.state !== null) {
    const stamp = stampsOf(meta).get("bindings") ?? "";
    const raw = await result<unknown[]>(tx.objectStore("bindings").getAll());
    const rows = raw.map((row) => checkedRow(stamp, "bindings", row));
    const found = { count: rows.length, sum: rows.reduce((sum, row) => (sum + row.sum) >>> 0, 0) };
    checkDigest(digests, "bindings", found);
    // Every row is read before the first is written.
    const changed: StoredRow[] = [];
    for (const old of rows) {
      const binding = decodeRow("bindings", old);
      const now = withRealKeys(binding);
      if (now === binding) continue;
      const { key, data } = encodeRow("bindings", now);
      const row = storedRow(stamp, "bindings", key, data);
      withRow(digests, "bindings", old.sum, -1);
      withRow(digests, "bindings", row.sum, 1);
      changed.push(row);
    }
    for (const row of changed) tx.objectStore("bindings").put(row);
    tx.objectStore(META).put(digests);
  }
  recordKeyRules(tx);
}

/** Runs inside the version-change transaction. A rejection aborts it, and the old version stays. */
export async function upgradeSchema(
  db: IdbDatabase,
  tx: IdbTransaction,
  oldVersion: number,
): Promise<void> {
  createStores(db);
  if (oldVersion === 0) {
    tx.objectStore(META).put(emptyDigests());
    recordKeyRules(tx);
    return;
  }
  if (oldVersion === 1) await from1(tx);
  if (oldVersion <= 2) await from2(tx);
  if (oldVersion <= 3) await from3(tx);
}

/** Whether every object store is there. A database that lost one is damaged. */
export function missingStore(db: IdbDatabase): string | null {
  return ALL_STORES.find((name) => !db.objectStoreNames.contains(name)) ?? null;
}
