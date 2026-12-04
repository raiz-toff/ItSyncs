/**
 * The device store's tables as they were just before a commit, for the observer.
 *
 * The device store double changes its tables in place, so after a commit the old rows are gone. The
 * observer reads the tables before a commit only at the keys the transaction names (the queue items
 * it puts, the bindings it puts, the sync state), so the kernel keeps exactly those rows before the
 * commit and answers every keyed read from them, and any other key from the table itself, which the
 * commit did not touch there.
 */
import type { DeviceStoreDisk, DeviceTablesView } from "@obsidockd/device-core/testing";
import { blockedKey, type DeviceTransaction } from "@obsidockd/protocol";

type Tables = DeviceStoreDisk["tables"];

/**
 * A table as it was before a commit: the rows at the keys the commit named, kept before it, and the
 * live table's own rows at every other key. It answers keyed reads only; its rows cannot be listed
 * in their old order, so listing them throws rather than answer in another order.
 */
export class PriorTable<K, V> implements ReadonlyMap<K, V> {
  readonly #live: ReadonlyMap<K, V>;
  /** The keys the commit named, with the row each held before it, or undefined for none. */
  readonly #prior: ReadonlyMap<K, V | undefined>;

  constructor(live: ReadonlyMap<K, V>, keys: Iterable<K>) {
    this.#live = live;
    const prior = new Map<K, V | undefined>();
    for (const key of keys) {
      if (!prior.has(key)) prior.set(key, live.has(key) ? live.get(key) : undefined);
    }
    this.#prior = prior;
  }

  get(key: K): V | undefined {
    return this.#prior.has(key) ? this.#prior.get(key) : this.#live.get(key);
  }

  has(key: K): boolean {
    if (!this.#prior.has(key)) return this.#live.has(key);
    // A row is never undefined, so undefined marks a key that held no row.
    return this.#prior.get(key) !== undefined;
  }

  get size(): number {
    let size = this.#live.size;
    for (const [key, value] of this.#prior) {
      size += (value !== undefined ? 1 : 0) - (this.#live.has(key) ? 1 : 0);
    }
    return size;
  }

  #unlisted(): never {
    throw new Error("the tables before a commit answer keyed reads only");
  }

  forEach(): void {
    this.#unlisted();
  }
  entries(): MapIterator<[K, V]> {
    return this.#unlisted();
  }
  keys(): MapIterator<K> {
    return this.#unlisted();
  }
  values(): MapIterator<V> {
    return this.#unlisted();
  }
  [Symbol.iterator](): MapIterator<[K, V]> {
    return this.#unlisted();
  }
}

/**
 * Keeps, before a commit, the rows at every key the transaction names, and returns the tables as
 * they were then. Valid until the next commit; call it before the commit and read it right after.
 */
export function tablesBefore(tables: Tables, transaction: DeviceTransaction): DeviceTablesView {
  const keyed = <K, V>(
    table: ReadonlyMap<K, V>,
    puts: readonly V[] | undefined,
    removes: readonly K[] | undefined,
    keyOf: (value: V) => K,
  ): PriorTable<K, V> => new PriorTable(table, [...(puts ?? []).map(keyOf), ...(removes ?? [])]);
  const t = transaction;
  return {
    state: tables.state,
    stamps: new PriorTable(tables.stamps, []),
    bindings: keyed(tables.bindings, t.putBindings, t.removeBindings, (b) => b.fileId),
    queue: keyed(tables.queue, t.putQueue, t.removeQueue, (q) => q.operationId),
    staged: new PriorTable(tables.staged, t.dropStaged ?? []),
    blocked: keyed(tables.blocked, t.putBlocked, t.removeBlocked, blockedKey),
    held: keyed(tables.held, t.putHeld, t.removeHeld, (h) => h.path),
    missing: keyed(tables.missing, t.putMissing, t.removeMissing, (m) => m.fileId),
    exclusions: keyed(tables.exclusions, t.putExclusions, t.removeExclusions, (e) => e.fileId),
    intents: keyed(tables.intents, t.putIntents, t.removeIntents, (i) => i.intentId),
  };
}
