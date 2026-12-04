/** Path relations the decision tables share (FR-031 to FR-033, FR-133). */
import type { PathPolicy, VaultPath } from "@obsidockd/protocol";

/** One path is an ancestor or a descendant of the other. */
export function nested(paths: PathPolicy, a: VaultPath, b: VaultPath): boolean {
  return paths.isAncestor(a, b) || paths.isAncestor(b, a);
}

/** Two paths would collide: they share a canonical key, or one contains the other. */
export function collides(paths: PathPolicy, a: VaultPath, b: VaultPath): boolean {
  return paths.sameKey(a, b) || nested(paths, a, b);
}

/**
 * FR-133: a conflict-copy path is free when no live file has its canonical key and no live file's
 * path is an ancestor or descendant of it.
 */
export function isFreeCopyPath(
  paths: PathPolicy,
  candidate: VaultPath,
  livePaths: readonly VaultPath[],
): boolean {
  return livePaths.every((path) => !collides(paths, candidate, path));
}

/** Distinct paths in first-seen order. */
export function distinctPaths(list: readonly VaultPath[]): VaultPath[] {
  const out: VaultPath[] = [];
  for (const path of list) if (!out.includes(path)) out.push(path);
  return out;
}
