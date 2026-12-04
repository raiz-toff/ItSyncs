/**
 * A map of one entry for each of many files, of which an event changes one. A change copies the few
 * entries beside it and shares all the others, so it costs the same however many there are. It is
 * plain data, as all of the machine's state is.
 */
type Key = string | number;

/** Keys of one hash, or 32 ways on by the next five bits of it. */
type Node<K, V> =
  | { readonly hash: number; readonly entries: readonly (readonly [K, V])[] }
  | readonly (Node<K, V> | null)[];

/** Null holds nothing. */
export type Shelf<K extends Key, V> = { readonly top: Node<K, V> | null };

export const EMPTY_SHELF: Shelf<never, never> = { top: null };

const BITS = 5;
const WAYS = 1 << BITS;
const NO_WAYS: readonly null[] = new Array<null>(WAYS).fill(null);

function hashOf(key: Key): number {
  if (typeof key !== "string") return Math.imul(key, 0x9e3779b1);
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) hash = (Math.imul(hash, 31) + key.charCodeAt(i)) | 0;
  // Keys that differ only at their end differ in the first bits tried too.
  hash ^= hash >>> 15;
  return Math.imul(hash, 0x2c1b3c6d);
}

function isLeaf<K, V>(node: Node<K, V>): node is Extract<Node<K, V>, { readonly hash: number }> {
  return !Array.isArray(node);
}

function withKid<K, V>(
  ways: readonly (Node<K, V> | null)[],
  at: number,
  kid: Node<K, V> | null,
): readonly (Node<K, V> | null)[] {
  const out = ways.slice();
  out[at] = kid;
  return out;
}

export function shelved<K extends Key, V>(shelf: Shelf<K, V>, key: K): V | undefined {
  let node = shelf.top;
  const hash = hashOf(key);
  for (let shift = 0; node !== null; shift += BITS) {
    if (isLeaf(node)) {
      if (node.hash !== hash) return undefined;
      for (const entry of node.entries) if (entry[0] === key) return entry[1];
      return undefined;
    }
    node = node[(hash >>> shift) & (WAYS - 1)] ?? null;
  }
  return undefined;
}

function put<K, V>(
  node: Node<K, V> | null,
  shift: number,
  hash: number,
  entry: readonly [K, V],
): Node<K, V> {
  if (node === null) return { hash, entries: [entry] };
  if (isLeaf(node)) {
    if (node.hash === hash) {
      const at = node.entries.findIndex((e) => e[0] === entry[0]);
      const entries = node.entries.slice();
      if (at < 0) entries.push(entry);
      else entries[at] = entry;
      return { hash, entries };
    }
    const ways = withKid<K, V>(NO_WAYS, (node.hash >>> shift) & (WAYS - 1), node);
    return put(ways, shift, hash, entry);
  }
  const at = (hash >>> shift) & (WAYS - 1);
  return withKid(node, at, put(node[at] ?? null, shift + BITS, hash, entry));
}

export function shelve<K extends Key, V>(shelf: Shelf<K, V>, key: K, value: V): Shelf<K, V> {
  return { top: put(shelf.top, 0, hashOf(key), [key, value]) };
}

/** `node` without `key`, the same node when it is not there. */
function take<K, V>(
  node: Node<K, V> | null,
  shift: number,
  hash: number,
  key: K,
): Node<K, V> | null {
  if (node === null) return null;
  if (isLeaf(node)) {
    if (node.hash !== hash || !node.entries.some((e) => e[0] === key)) return node;
    return node.entries.length === 1
      ? null
      : { hash, entries: node.entries.filter((e) => e[0] !== key) };
  }
  const at = (hash >>> shift) & (WAYS - 1);
  const kid = node[at] ?? null;
  const left = take(kid, shift + BITS, hash, key);
  if (left === kid) return node;
  return left === null && node.every((n, i) => i === at || n === null)
    ? null
    : withKid(node, at, left);
}

export function unshelve<K extends Key, V>(shelf: Shelf<K, V>, key: K): Shelf<K, V> {
  const top = take(shelf.top, 0, hashOf(key), key);
  return top === shelf.top ? shelf : { top };
}

/** The values held, in no order that says anything. */
export function* shelfValues<K extends Key, V>(shelf: Shelf<K, V>): Generator<V> {
  if (shelf.top !== null) yield* valuesOf(shelf.top);
}

function* valuesOf<K, V>(node: Node<K, V>): Generator<V> {
  if (isLeaf(node)) {
    for (const entry of node.entries) yield entry[1];
    return;
  }
  for (const kid of node) if (kid !== null) yield* valuesOf(kid);
}
