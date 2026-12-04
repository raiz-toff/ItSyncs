/**
 * The remembered hashes of the start scan (A4, option B).
 *
 * An entry says: when the file had this size and this modification time, its bytes had this hash.
 * It is used only to answer `vault-hash`, at most once for each path after each start, and never
 * after an event for the path. `applyIntent` and the echo filter always read the file.
 */
import {
  type ContentHash,
  isContentHash,
  type MaybePromise,
  type VaultPath,
} from "@obsidockd/protocol";
import type { IoStat } from "./io.js";

export interface RememberedHash {
  readonly path: VaultPath;
  readonly size: number;
  readonly mtime: number;
  readonly hash: ContentHash;
}

/** Where the remembered hashes outlive the app. Losing them costs time and nothing else. */
export interface HashCacheStorage {
  load(): MaybePromise<readonly RememberedHash[]>;
  save(entries: readonly RememberedHash[]): MaybePromise<void>;
}

function readable(entry: unknown): entry is RememberedHash {
  if (typeof entry !== "object" || entry === null) return false;
  const { path, size, mtime, hash } = entry as Partial<RememberedHash>;
  return (
    typeof path === "string" &&
    typeof size === "number" &&
    typeof mtime === "number" &&
    isContentHash(hash)
  );
}

export class HashCache {
  readonly #entries = new Map<VaultPath, RememberedHash>();
  /** Paths whose entry this start may still use. */
  readonly #fresh = new Set<VaultPath>();
  #changed = false;

  /** Takes in what an earlier run remembered. Anything unreadable is left out. */
  load(entries: readonly RememberedHash[]): number {
    this.#entries.clear();
    for (const entry of entries as readonly unknown[]) {
      if (readable(entry)) this.#entries.set(entry.path, entry);
    }
    this.#changed = false;
    return this.#entries.size;
  }

  /** The machine starts: each entry may answer once more. */
  beginStart(): void {
    this.#fresh.clear();
    for (const path of this.#entries.keys()) this.#fresh.add(path);
  }

  /** Whether an answer from memory is still possible for this path. */
  mayAnswer(path: VaultPath): boolean {
    return this.#fresh.has(path);
  }

  /** The remembered hash for a file with this stat, used up by the call. */
  take(path: VaultPath, stat: IoStat): ContentHash | null {
    if (!this.#fresh.delete(path)) return null;
    const entry = this.#entries.get(path);
    if (entry === undefined || entry.size !== stat.size || entry.mtime !== stat.mtime) return null;
    return entry.hash;
  }

  remember(path: VaultPath, stat: IoStat, hash: ContentHash): void {
    this.#entries.set(path, { path, size: stat.size, mtime: stat.mtime, hash });
    this.#changed = true;
  }

  /** An event or an intent touched the path, so nothing remembered about it is used. */
  forget(path: VaultPath): void {
    this.#fresh.delete(path);
    if (this.#entries.delete(path)) this.#changed = true;
  }

  /** What to save, or null when nothing changed since the last call. */
  takeChanged(): readonly RememberedHash[] | null {
    if (!this.#changed) return null;
    this.#changed = false;
    return [...this.#entries.values()];
  }
}
