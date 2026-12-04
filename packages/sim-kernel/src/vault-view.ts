/**
 * A device's vault as it was just before an intent was applied, for logging what the intent really
 * did (`#recordVaultChanges` in run.ts).
 *
 * Two ways to know it, which answer alike. `fullVaultBefore` hashes every file before the intent,
 * as the kernel always did; a run without the checkpoint memo still uses it, so the memo's
 * equivalence test compares the two. `recordedVaultBefore` keeps only the files the intent touched,
 * as the vault's map records them, so applying an intent costs what the intent changes and not the
 * size of the vault.
 */
import type { ContentHash, VaultPath } from "@obsidockd/protocol";
import type { CountingMap, PriorRow } from "./truth.js";

type StoredFile = { readonly bytes: Uint8Array };

export interface VaultBefore {
  /** Whether a file was at this path before the intent. */
  has(path: VaultPath): boolean;
  /** The hash of the file at this path before the intent, or undefined for none. */
  get(path: VaultPath): ContentHash | undefined;
  /** The paths that held a file before the intent and hold none now, in the vault's old order. */
  removed(): Iterable<readonly [VaultPath, ContentHash]>;
  /**
   * The files now in the vault that may differ from before, in the vault's order. Every other file
   * is the very file that was there before.
   */
  candidates(): Iterable<readonly [VaultPath, StoredFile]>;
}

/** Every file's hash, read before the intent. */
export function fullVaultBefore(
  files: ReadonlyMap<VaultPath, StoredFile>,
  hashOf: (bytes: Uint8Array) => ContentHash,
): VaultBefore {
  const before = new Map<VaultPath, ContentHash>();
  for (const [path, file] of files) before.set(path, hashOf(file.bytes));
  return {
    has: (path) => before.has(path),
    get: (path) => before.get(path),
    *removed() {
      for (const entry of before) if (!files.has(entry[0])) yield entry;
    },
    candidates: () => files.entries(),
  };
}

/**
 * The files the intent touched, as `files` recorded them while it was applied (`record`), with
 * every untouched file read from the vault itself. The map lists its rows in the order their keys
 * were first put, which its ordinals keep, so both lists come in the order the full read gives.
 */
export function recordedVaultBefore(
  files: CountingMap<VaultPath, StoredFile>,
  touched: ReadonlyMap<VaultPath, PriorRow<StoredFile>>,
  hashOf: (bytes: Uint8Array) => ContentHash,
): VaultBefore {
  const byOrdinal = (a: { readonly ordinal: number }, b: { readonly ordinal: number }) =>
    a.ordinal - b.ordinal;
  return {
    has: (path) => {
      const prior = touched.get(path);
      return prior === undefined ? files.has(path) : prior.value !== undefined;
    },
    get: (path) => {
      const prior = touched.get(path);
      const file = prior === undefined ? files.get(path) : prior.value;
      return file === undefined ? undefined : hashOf(file.bytes);
    },
    removed: () =>
      [...touched]
        .flatMap(([path, prior]) =>
          prior.value === undefined || files.has(path)
            ? []
            : [{ path, ordinal: prior.ordinal, hash: hashOf(prior.value.bytes) }],
        )
        .sort(byOrdinal)
        .map(({ path, hash }) => [path, hash] as const),
    candidates: () =>
      [...touched.keys()]
        .flatMap((path) => {
          const file = files.get(path);
          return file === undefined ? [] : [{ path, file, ordinal: files.ordinalOf(path) ?? 0 }];
        })
        .sort(byOrdinal)
        .map(({ path, file }) => [path, file] as const),
  };
}
