/** The records of `meta`, and what they say about the store. */
import { Damage, PluginStoreError } from "./errors.js";
import { type IdbTransaction, result } from "./idb.js";
import { COUNTED_TABLES, type CountedTable, LOGICAL_STORES, META } from "./tables.js";

export const STAMP_PREFIX = "stamp:";
export const DIGESTS = "digests";
export const IDENTITY = "identity";
export const OWNER = "owner";
export const SUSPECT = "suspect";
/** Which path rules made the keys the store holds (specs/004-path-rules, rule 12). */
export const KEYS_OF = "key-rules";

export type MetaRow =
  | { readonly key: string; readonly stamp: ArrayBuffer }
  | { readonly key: typeof IDENTITY; readonly vaultId: string; readonly generation: string }
  | { readonly key: typeof OWNER; readonly owner: string }
  | { readonly key: typeof SUSPECT; readonly reason: string }
  | { readonly key: typeof KEYS_OF; readonly version: number; readonly unicode: string };

/** How many rows a table has, and the sum of their checksums modulo 2^32. */
export interface Digest {
  count: number;
  sum: number;
}

export interface Digests {
  readonly key: typeof DIGESTS;
  /** The checksum of the sync state, or null in a store that was not created yet. */
  state: number | null;
  readonly tables: Record<CountedTable, Digest>;
}

export function emptyDigests(): Digests {
  const tables = {} as Record<CountedTable, Digest>;
  for (const name of COUNTED_TABLES) tables[name] = { count: 0, sum: 0 };
  return { key: DIGESTS, state: null, tables };
}

/** Counts one row in (`1`) or out (`-1`). */
export function withRow(digests: Digests, table: CountedTable, sum: number, step: 1 | -1): void {
  const digest = digests.tables[table];
  digest.count += step;
  digest.sum = (digest.sum + step * sum) >>> 0;
}

/** By its class name, so that a buffer of another window of the app is one too. */
export function isArrayBuffer(value: unknown): value is ArrayBuffer {
  return Object.prototype.toString.call(value) === "[object ArrayBuffer]";
}

export function hexOf(bytes: ArrayBuffer | Uint8Array): string {
  let out = "";
  for (const byte of new Uint8Array(bytes)) out += byte.toString(16).padStart(2, "0");
  return out;
}

export function stampBytes(hex: string): ArrayBuffer {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  }
  return bytes.buffer;
}

export type MetaRecords = ReadonlyMap<string, Readonly<Record<string, unknown>>>;

export async function readMeta(tx: IdbTransaction): Promise<MetaRecords> {
  const rows = await result<{ key?: unknown }[]>(tx.objectStore(META).getAll());
  const out = new Map<string, Readonly<Record<string, unknown>>>();
  for (const row of rows) {
    if (typeof row.key === "string") out.set(row.key, row as Record<string, unknown>);
  }
  return out;
}

/** A copy that was replaced must never write again, whatever kind of lock the platform has. */
export function checkOwner(meta: MetaRecords, owner: string): void {
  if (meta.get(OWNER)?.owner !== owner) {
    throw new PluginStoreError("fenced", "another copy of the plugin took this store over");
  }
}

/** The digests on record, of `tables` at least; a table the record was made before has no row. */
export function digestsOf(
  meta: MetaRecords,
  tables: readonly CountedTable[] = COUNTED_TABLES,
): Digests | null {
  const raw = meta.get(DIGESTS) as Partial<Digests> | undefined;
  if (raw === undefined || typeof raw.tables !== "object" || raw.tables === null) return null;
  const out = emptyDigests();
  if (raw.state !== null && typeof raw.state !== "number") return null;
  out.state = raw.state;
  for (const name of tables) {
    const digest = raw.tables[name] as Partial<Digest> | undefined;
    if (typeof digest?.count !== "number" || typeof digest.sum !== "number") return null;
    out.tables[name] = { count: digest.count, sum: digest.sum };
  }
  return out;
}

/** The stamps on record, in hexadecimal. */
export function stampsOf(meta: MetaRecords): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  for (const [key, row] of meta) {
    if (!key.startsWith(STAMP_PREFIX)) continue;
    const stamp = row.stamp;
    out.set(key.slice(STAMP_PREFIX.length), isArrayBuffer(stamp) ? hexOf(stamp) : "");
  }
  return out;
}

export type Condition =
  /** No state was ever committed here. Content may be staged. */
  | { readonly kind: "fresh"; readonly digests: Digests }
  | { readonly kind: "intact"; readonly digests: Digests; readonly stamp: string }
  | { readonly kind: "damaged"; readonly reason: string };

/** What `meta` alone says. Whether the rows agree with it is checked where they are read. */
export function conditionOf(meta: MetaRecords): Condition {
  const suspect = meta.get(SUSPECT);
  if (suspect !== undefined) return { kind: "damaged", reason: `${suspect.reason}` };
  const digests = digestsOf(meta);
  if (digests === null) return { kind: "damaged", reason: "the record of the tables is missing" };
  const stamps = stampsOf(meta);
  if (digests.state === null && stamps.size === 0) return { kind: "fresh", digests };
  if (digests.state === null) return { kind: "damaged", reason: "the sync state is missing" };
  const stamp = stamps.get("sync-state");
  for (const name of LOGICAL_STORES) {
    const found = stamps.get(name);
    if (found === undefined) return { kind: "damaged", reason: `the stamp of ${name} is missing` };
    if (found !== stamp) return { kind: "damaged", reason: `the stamp of ${name} disagrees` };
  }
  if (stamp?.length !== 32) return { kind: "damaged", reason: "the stamps are not 16 bytes" };
  return { kind: "intact", digests, stamp };
}

/** Compares what a table holds with what `meta` says it holds. */
export function checkDigest(digests: Digests, table: CountedTable, found: Digest): void {
  const expected = digests.tables[table];
  if (expected.count !== found.count) {
    throw new Damage(`${table} holds ${found.count} rows, not ${expected.count}`);
  }
  if (expected.sum !== found.sum) throw new Damage(`a row of ${table} is from another commit`);
}
