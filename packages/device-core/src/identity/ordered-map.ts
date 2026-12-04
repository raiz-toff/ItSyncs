/**
 * A map that is never changed in place, with the order and the answers of an ordinary `Map`: a key
 * set again keeps its place, one deleted and set again comes last. A change costs the same however
 * many entries there are, so one entry of many files may change with every event.
 */
import { EMPTY_SHELF, type Shelf, shelfValues, shelve, shelved, unshelve } from "./shelf.js";

type Key = string | number;

interface Entry<K, V> {
  readonly key: K;
  readonly value: V;
  /** Grows with every key added. */
  readonly rank: number;
}

class OrderedMap<K extends Key, V> implements ReadonlyMap<K, V> {
  readonly size: number;
  readonly held: Shelf<K, Entry<K, V>>;
  readonly next: number;

  constructor(held: Shelf<K, Entry<K, V>>, size: number, next: number) {
    this.held = held;
    this.size = size;
    this.next = next;
  }

  get(key: K): V | undefined {
    return shelved(this.held, key)?.value;
  }

  has(key: K): boolean {
    return shelved(this.held, key) !== undefined;
  }

  with(key: K, value: V): OrderedMap<K, V> {
    const old = shelved(this.held, key);
    const rank = old?.rank ?? this.next;
    const held = shelve(this.held, key, { key, value, rank });
    return old === undefined
      ? new OrderedMap(held, this.size + 1, this.next + 1)
      : new OrderedMap(held, this.size, this.next);
  }

  without(key: K): OrderedMap<K, V> {
    return this.has(key)
      ? new OrderedMap(unshelve(this.held, key), this.size - 1, this.next)
      : this;
  }

  forEach(each: (value: V, key: K, map: ReadonlyMap<K, V>) => void): void {
    for (const [key, value] of this) each(value, key, this);
  }

  *entries(): MapIterator<[K, V]> {
    const entries = [...shelfValues(this.held)].sort((a, b) => a.rank - b.rank);
    for (const { key, value } of entries) yield [key, value];
  }

  *keys(): MapIterator<K> {
    for (const [key] of this.entries()) yield key;
  }

  *values(): MapIterator<V> {
    for (const [, value] of this.entries()) yield value;
  }

  [Symbol.iterator](): MapIterator<[K, V]> {
    return this.entries();
  }
}

function ordered<K extends Key, V>(map: ReadonlyMap<K, V>): OrderedMap<K, V> {
  if (map instanceof OrderedMap) return map;
  let out = new OrderedMap<K, V>(EMPTY_SHELF, 0, 0);
  for (const [key, value] of map) out = out.with(key, value);
  return out;
}

export function withEntry<K extends Key, V>(
  map: ReadonlyMap<K, V>,
  key: K,
  value: V,
): ReadonlyMap<K, V> {
  return ordered(map).with(key, value);
}

export function without<K extends Key, V>(map: ReadonlyMap<K, V>, key: K): ReadonlyMap<K, V> {
  return map.has(key) ? ordered(map).without(key) : map;
}
