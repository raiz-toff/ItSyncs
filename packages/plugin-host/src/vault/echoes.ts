/**
 * The echoes the host still expects of its own changes (rule 7 of table-h-interfaces section 10).
 *
 * An expectation is recorded before the change is made, because the platform may raise the event
 * before the call returns. Whether an event is an echo is decided by the caller from the file's
 * state at that moment. This table only remembers what was written where.
 */
import type { ContentHash, VaultPath } from "@obsidockd/protocol";

interface Pending {
  readonly hash: ContentHash;
  readonly echoes: number;
}

/** No file name on any platform holds it. */
const SEPARATOR = "\u0000";

function renameKey(from: VaultPath, to: VaultPath): string {
  return `${from}${SEPARATOR}${to}`;
}

class Expectations<Key> {
  readonly #pending = new Map<Key, Pending>();

  expect(key: Key, hash: ContentHash): void {
    const known = this.#pending.get(key);
    // Only the newest content can still be at the path, so an older expectation is replaced.
    const echoes = known !== undefined ? known.echoes + 1 : 1;
    this.#pending.set(key, { hash, echoes });
  }

  hashFor(key: Key): ContentHash | null {
    return this.#pending.get(key)?.hash ?? null;
  }

  use(key: Key): void {
    const known = this.#pending.get(key);
    if (known === undefined) return;
    if (known.echoes > 1) this.#pending.set(key, { ...known, echoes: known.echoes - 1 });
    else this.#pending.delete(key);
  }

  end(key: Key): void {
    this.#pending.delete(key);
  }

  keys(): Key[] {
    return [...this.#pending.keys()];
  }

  clear(): void {
    this.#pending.clear();
  }
}

export class PendingEchoes {
  /** Create and modify events, by path. */
  readonly writes = new Expectations<VaultPath>();
  /**
   * The delete event of a replace that moved the old file aside and put the new one at the same
   * path. It is an echo only while the new content stands there.
   */
  readonly replaced = new Expectations<VaultPath>();
  readonly #renames = new Expectations<string>();

  expectRename(from: VaultPath, to: VaultPath, hash: ContentHash): void {
    this.#renames.expect(renameKey(from, to), hash);
  }

  renamed(from: VaultPath, to: VaultPath): ContentHash | null {
    return this.#renames.hashFor(renameKey(from, to));
  }

  useRename(from: VaultPath, to: VaultPath): void {
    this.#renames.use(renameKey(from, to));
  }

  /** An event for this path reached the core, or the change was not made. */
  end(path: VaultPath): void {
    this.writes.end(path);
    this.replaced.end(path);
    for (const key of this.#renames.keys()) {
      if (key.split(SEPARATOR).includes(path)) this.#renames.end(key);
    }
  }

  /** Every path something is expected at. */
  paths(): VaultPath[] {
    const renames = this.#renames.keys().flatMap((key) => key.split(SEPARATOR) as VaultPath[]);
    return [...new Set([...this.writes.keys(), ...this.replaced.keys(), ...renames])];
  }

  clear(): void {
    this.writes.clear();
    this.replaced.clear();
    this.#renames.clear();
  }
}
