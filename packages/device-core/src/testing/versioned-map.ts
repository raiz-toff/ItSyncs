/**
 * A map that numbers every change made to it and remembers which keys the recent changes named, so
 * a reader that read it at one version can tell what changed since without comparing every row.
 *
 * A double whose tables change in place (the device store, the vault double) uses it, and the
 * kernel's readers follow it (`changedSince`). It is an ordinary `Map` in every other way: the same
 * order, the same answers, and `structuredClone` copies it as a plain `Map` holding the same rows.
 */

/** How many changed keys a map keeps at most before it forgets the oldest half. */
const KEPT_CHANGES = 4_096;

export class VersionedMap<K, V> extends Map<K, V> {
  #version = 0;
  /** The keys named by the changes after version `#logFrom`, one per change. */
  #log: K[] = [];
  #logFrom = 0;

  constructor(entries?: Iterable<readonly [K, V]> | null) {
    super();
    if (entries !== undefined && entries !== null) {
      for (const [key, value] of entries) super.set(key, value);
    }
  }

  /** How many changes were made to the map: every `set`, `delete` and `clear` counts. */
  get version(): number {
    return this.#version;
  }

  /**
   * The keys the changes made after this version named, or null when the map no longer knows: the
   * version is not one of its own, the map was cleared since, or too many changes were made since.
   */
  changedSince(version: number): readonly K[] | null {
    if (version > this.#version || version < this.#logFrom) return null;
    return this.#log.slice(version - this.#logFrom);
  }

  override set(key: K, value: V): this {
    this.#note(key);
    return super.set(key, value);
  }

  override delete(key: K): boolean {
    this.#note(key);
    return super.delete(key);
  }

  override clear(): void {
    this.#version += 1;
    this.#log = [];
    this.#logFrom = this.#version;
    super.clear();
  }

  #note(key: K): void {
    this.#version += 1;
    this.#log.push(key);
    if (this.#log.length > KEPT_CHANGES * 2) {
      this.#log = this.#log.slice(KEPT_CHANGES);
      this.#logFrom = this.#version - this.#log.length;
    }
  }
}

/**
 * A versioned map of paths that also counts, for each folder path, the keys below it, so whether a
 * folder holds anything is known without reading every key. The vault double's file system asks
 * that on every write (a file over a folder is refused).
 */
export class FolderCountingMap<K extends string, V> extends VersionedMap<K, V> {
  readonly #below = new Map<string, number>();

  /** Whether any key starts with this path and a separator. */
  hasBelow(path: string): boolean {
    return (this.#below.get(path) ?? 0) > 0;
  }

  override set(key: K, value: V): this {
    if (!this.has(key)) this.#count(key, 1);
    return super.set(key, value);
  }

  override delete(key: K): boolean {
    if (this.has(key)) this.#count(key, -1);
    return super.delete(key);
  }

  override clear(): void {
    this.#below.clear();
    super.clear();
  }

  /** A key is below the path up to each of its separators. */
  #count(key: string, by: number): void {
    for (let at = key.indexOf("/"); at >= 0; at = key.indexOf("/", at + 1)) {
      const folder = key.slice(0, at);
      const count = (this.#below.get(folder) ?? 0) + by;
      if (count === 0) this.#below.delete(folder);
      else this.#below.set(folder, count);
    }
  }
}
