/**
 * Which paths a path can stand above or below, by their canonical keys. `PathPolicy.isAncestor` goes by
 * the folders above a path, compared as `canonicalKey` compares paths, so a path above another has the
 * key of one of its folders.
 */
import type { CanonicalKey, PathPolicy, VaultPath } from "@obsidockd/protocol";

type Keys = Pick<PathPolicy, "canonicalKey">;

/** The keys of the folders above `path`. */
export function folderKeys(paths: Keys, path: VaultPath): CanonicalKey[] {
  const out: CanonicalKey[] = [];
  for (let at = path.indexOf("/"); at >= 0; at = path.indexOf("/", at + 1)) {
    out.push(paths.canonicalKey(path.slice(0, at) as VaultPath));
  }
  return out;
}

/** Things at paths, found by a path that can be theirs, or stand above or below it. */
export interface RelatedPaths<T> {
  /** The things at such paths, some twice. */
  readonly near: (path: VaultPath) => Iterable<T>;
}

export function relatedPaths<T>(
  paths: Keys,
  things: readonly T[],
  pathOf: (thing: T) => VaultPath,
): RelatedPaths<T> {
  const at = new Map<CanonicalKey, T[]>();
  const under = new Map<CanonicalKey, T[]>();
  const add = (map: typeof at, key: CanonicalKey, thing: T): void => {
    const there = map.get(key);
    if (there === undefined) map.set(key, [thing]);
    else there.push(thing);
  };
  for (const thing of things) {
    const path = pathOf(thing);
    add(at, paths.canonicalKey(path), thing);
    for (const folder of folderKeys(paths, path)) add(under, folder, thing);
  }
  return {
    *near(path) {
      const key = paths.canonicalKey(path);
      yield* at.get(key) ?? [];
      yield* under.get(key) ?? [];
      for (const folder of folderKeys(paths, path)) yield* at.get(folder) ?? [];
    },
  };
}
