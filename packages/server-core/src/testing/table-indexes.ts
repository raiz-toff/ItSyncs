/**
 * Indexes over the server store double's tables, so a read finds its rows without scanning a whole
 * table (T262). The store never changes a durable table in place: a write replaces each table it
 * touches. So an index is built once for a table and kept for as long as that table is, and every
 * read answers exactly as the scan it replaces: the same rows, in the same order.
 *
 * Each index also remembers the size of the table it was built from, and is built again when the
 * size differs, so a test that edits a table in place by hand still reads what the table holds.
 */
import type { File, PendingPlainChange } from "../ports/index.js";

const SEPARATOR = "\u0000";

function textOrder(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function bySeq(a: PendingPlainChange, b: PendingPlainChange): number {
  return a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : 0;
}

/** The store's apply order (data-model 2.14). Within one vault no two changes share all three. */
export function byApplyOrder(a: PendingPlainChange, b: PendingPlainChange): number {
  return bySeq(a, b) || a.ordinal - b.ordinal || textOrder(a.fileId, b.fileId);
}

/** One index per table, kept while the table lives and while it holds as many rows as when built. */
function perTable<T extends object, I>(build: (table: T) => I, size: (table: T) => number) {
  const known = new WeakMap<T, { readonly size: number; readonly index: I }>();
  return (table: T): I => {
    const found = known.get(table);
    if (found !== undefined && found.size === size(table)) return found.index;
    const index = build(table);
    known.set(table, { size: size(table), index });
    return index;
  };
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list === undefined) map.set(key, [value]);
  else list.push(value);
}

interface LiveFiles {
  readonly byKey: Map<string, File[]>;
  readonly byPath: Map<string, File[]>;
  /** The live files below a folder path, by that path. */
  readonly below: Map<string, File[]>;
  /** Live conflict copies, by the file and by the canonical key they are copies of. */
  readonly copiesOf: Map<string, File[]>;
  readonly copiesAt: Map<string, File[]>;
}

const liveFileIndex = perTable(
  (files: ReadonlyMap<string, File>): Map<string, LiveFiles> => {
    const vaults = new Map<string, LiveFiles>();
    for (const file of files.values()) {
      if (file.state !== "live") continue;
      let vault = vaults.get(file.vaultId);
      if (vault === undefined) {
        vault = {
          byKey: new Map(),
          byPath: new Map(),
          below: new Map(),
          copiesOf: new Map(),
          copiesAt: new Map(),
        };
        vaults.set(file.vaultId, vault);
      }
      push(vault.byKey, file.canonicalKey, file);
      push(vault.byPath, file.path, file);
      // A file is below the path up to each of its separators.
      for (let at = file.path.indexOf("/"); at >= 0; at = file.path.indexOf("/", at + 1)) {
        push(vault.below, file.path.slice(0, at), file);
      }
      const made = file.conflictCopyOf;
      if (made !== null) {
        push(vault.copiesOf, made.fileId, file);
        push(vault.copiesAt, made.canonicalKey, file);
      }
    }
    return vaults;
  },
  (files) => files.size,
);

function sortedFiles(found: Set<File>): File[] {
  return [...found].sort((a, b) => textOrder(a.fileId, b.fileId));
}

/**
 * The live files of a vault at one of these canonical keys, or at a path that is one of these
 * paths, an ancestor of one or below one, in file ID order: what the scan of every file finds.
 */
export function liveFilesAt(
  files: ReadonlyMap<string, File>,
  vault: string,
  canonicalKeys: readonly string[],
  paths: readonly string[],
): File[] {
  const index = liveFileIndex(files).get(vault);
  if (index === undefined) return [];
  const found = new Set<File>();
  const add = (list: readonly File[] | undefined) => {
    for (const file of list ?? []) found.add(file);
  };
  for (const canonicalKey of canonicalKeys) add(index.byKey.get(canonicalKey));
  for (const path of paths) {
    add(index.byPath.get(path));
    // An ancestor is the path up to any of its separators.
    for (let at = path.indexOf("/"); at >= 0; at = path.indexOf("/", at + 1)) {
      add(index.byPath.get(path.slice(0, at)));
    }
    // A path below it starts with it and a separator.
    add(index.below.get(path));
  }
  return sortedFiles(found);
}

/** The live files of a vault at this canonical key. */
export function liveFilesWithKey(
  files: ReadonlyMap<string, File>,
  vault: string,
  canonicalKey: string,
): readonly File[] {
  return liveFileIndex(files).get(vault)?.byKey.get(canonicalKey) ?? [];
}

/** The live conflict copies of a vault made of this file or at this canonical key, by file ID. */
export function liveCopies(
  files: ReadonlyMap<string, File>,
  vault: string,
  copiesOf: string | undefined,
  copiesAt: string | undefined,
): File[] {
  const index = liveFileIndex(files).get(vault);
  if (index === undefined) return [];
  const found = new Set<File>();
  if (copiesOf !== undefined)
    for (const file of index.copiesOf.get(copiesOf) ?? []) found.add(file);
  if (copiesAt !== undefined)
    for (const file of index.copiesAt.get(copiesAt) ?? []) found.add(file);
  return sortedFiles(found);
}

type PendingTable = ReadonlyMap<string, PendingPlainChange>;

/** The changes that pass `keep`, by vault, each vault's in apply order. */
function changesByVault(
  table: PendingTable,
  keep: (change: PendingPlainChange) => boolean,
): Map<string, PendingPlainChange[]> {
  const vaults = new Map<string, PendingPlainChange[]>();
  for (const change of table.values()) if (keep(change)) push(vaults, change.vaultId, change);
  for (const list of vaults.values()) list.sort(byApplyOrder);
  return vaults;
}

const allChanges = perTable(
  (table: PendingTable) => changesByVault(table, () => true),
  (table) => table.size,
);

const stillPending = perTable(
  (table: PendingTable) => changesByVault(table, (change) => change.state === "pending"),
  (table) => table.size,
);

/** Every change naming a path, as its source or its target, by vault and path. */
const changesByPath = perTable(
  (table: PendingTable): Map<string, Map<string, PendingPlainChange[]>> => {
    const vaults = new Map<string, Map<string, PendingPlainChange[]>>();
    for (const change of table.values()) {
      let vault = vaults.get(change.vaultId);
      if (vault === undefined) {
        vault = new Map();
        vaults.set(change.vaultId, vault);
      }
      if (change.fromPath !== null) push(vault, change.fromPath, change);
      if (change.toPath !== null && change.toPath !== change.fromPath) {
        push(vault, change.toPath, change);
      }
    }
    return vaults;
  },
  (table) => table.size,
);

/** Every plain-file change of the vault in apply order, the table's own rows: never to be changed. */
export function plainChangesOf(
  table: ReadonlyMap<string, PendingPlainChange>,
  vault: string,
): readonly PendingPlainChange[] {
  return allChanges(table).get(vault) ?? [];
}

/** The vault's plain-file changes still pending, in apply order: the table's own rows. */
export function pendingChangesOf(
  table: ReadonlyMap<string, PendingPlainChange>,
  vault: string,
): readonly PendingPlainChange[] {
  return stillPending(table).get(vault) ?? [];
}

/** The vault's plain-file changes from or to one of these paths, in apply order. */
export function plainChangesAt(
  table: ReadonlyMap<string, PendingPlainChange>,
  vault: string,
  paths: readonly string[],
): PendingPlainChange[] {
  const index = changesByPath(table).get(vault);
  if (index === undefined) return [];
  const found = new Set<PendingPlainChange>();
  for (const path of paths) for (const change of index.get(path) ?? []) found.add(change);
  return [...found].sort(byApplyOrder);
}

/** The name the blob store holds a hash's bytes under, as the first name ending in it. */
const blobNames = perTable(
  (blobs: ReadonlyMap<string, unknown>): Map<string, string> => {
    const byHash = new Map<string, string>();
    for (const name of blobs.keys()) {
      const at = name.lastIndexOf(SEPARATOR);
      if (at < 0) continue;
      const hash = name.slice(at + 1);
      if (!byHash.has(hash)) byHash.set(hash, name);
    }
    return byHash;
  },
  (blobs) => blobs.size,
);

/**
 * The first name in the blob table that ends in a separator and this hash, as a scan of the table in
 * its order finds it, or undefined when none does.
 */
export function blobNameFor(blobs: ReadonlyMap<string, unknown>, hash: string): string | undefined {
  if (hash.includes(SEPARATOR)) {
    for (const name of blobs.keys()) if (name.endsWith(`${SEPARATOR}${hash}`)) return name;
    return undefined;
  }
  return blobNames(blobs).get(hash);
}

const remembered = new WeakMap<
  object,
  { readonly size: number; readonly values: Map<string, unknown> }
>();

/**
 * A value read from one table, remembered under this name for as long as the table lives and holds
 * as many rows: the store never changes a durable table in place, so it is the same value.
 */
export function readOnce<T>(
  table: ReadonlyMap<unknown, unknown>,
  name: string,
  compute: () => T,
): T {
  let known = remembered.get(table);
  if (known === undefined || known.size !== table.size) {
    known = { size: table.size, values: new Map() };
    remembered.set(table, known);
  }
  if (known.values.has(name)) return known.values.get(name) as T;
  const value = compute();
  known.values.set(name, value);
  return value;
}

/** The first place in `rows`, sorted by `textOf`, whose text sorts after `after`. */
export function firstAfter<T>(
  rows: readonly T[],
  after: string,
  textOf: (row: T) => string,
): number {
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (textOf(rows[middle] as T) > after) high = middle;
    else low = middle + 1;
  }
  return low;
}
