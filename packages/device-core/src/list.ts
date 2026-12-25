/**
 * A list that grows at its end, one entry of many files at a time, and is never changed in place.
 * Adding to it costs the same however long it is. Plain data, as all of the machine's state is.
 */
import { EMPTY_SHELF, type Shelf, shelve, shelved, unshelve } from "./identity/shelf.js";

export interface List<T> {
  readonly length: number;
  readonly held: Shelf<number, T>;
}

export const EMPTY_LIST: List<never> = { length: 0, held: EMPTY_SHELF };

export function added<T>(list: List<T>, entry: T): List<T> {
  return { length: list.length + 1, held: shelve(list.held, list.length, entry) };
}

export function arrayOf<T>(list: List<T>): T[] {
  return Array.from({ length: list.length }, (_, at) => shelved(list.held, at) as T);
}

/** Keys in the order they were first added, each held once, of which any may leave. */
export interface Line<K extends string> {
  /** No key stands before this place. */
  readonly first: number;
  readonly next: number;
  readonly at: Shelf<number, K>;
  readonly places: Shelf<K, number>;
}

export const EMPTY_LINE: Line<never> = { first: 0, next: 0, at: EMPTY_SHELF, places: EMPTY_SHELF };

export function firstIn<K extends string>(line: Line<K>): K | undefined {
  return shelved(line.at, line.first);
}

/** The line with `key`, where it already stands or at the end. */
export function joined<K extends string>(line: Line<K>, key: K): Line<K> {
  if (shelved(line.places, key) !== undefined) return line;
  return {
    first: line.first,
    next: line.next + 1,
    at: shelve(line.at, line.next, key),
    places: shelve(line.places, key, line.next),
  };
}

export function leftBy<K extends string>(line: Line<K>, key: K): Line<K> {
  const place = shelved(line.places, key);
  if (place === undefined) return line;
  const at = unshelve(line.at, place);
  let { first } = line;
  while (first < line.next && shelved(at, first) === undefined) first += 1;
  return { first, next: line.next, at, places: unshelve(line.places, key) };
}

export function filterLine<K extends string>(line: Line<K>, keep: (key: K) => boolean): Line<K> {
  let out: Line<K> = EMPTY_LINE;
  for (let i = line.first; i < line.next; i++) {
    const key = shelved(line.at, i);
    if (key !== undefined && keep(key)) out = joined(out, key);
  }
  return out;
}
