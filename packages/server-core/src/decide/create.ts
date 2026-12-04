/**
 * Table C: create at path P with content H (FR-001, FR-031). The first matching row wins.
 *
 * | # | Condition | Outcome |
 * |---|---|---|
 * | 1 | The path interface rejects P | `path-rejected` |
 * | 1a | The path interface reports P outside the vault's synced set | `path-rejected` |
 * | 2 | A live file has P's canonical key under a different spelling, or P is an ancestor or descendant of a live file's path | `path-collision` |
 * | 3 | A live file is at P and holds H | `already-present`, naming that file |
 * | 4 | A live file is at P and holds other content | `conflict-copy` |
 * | 5 | Otherwise | `committed` with a new file ID |
 */
import type { ContentHash, PathPolicy, VaultPath } from "@obsidockd/protocol";
import type { File } from "../ports/index.js";
import { distinctPaths, nested } from "./paths.js";

export const OUTSIDE_SYNCED_SET = "outside-synced-set";

/** A live file and the content hash of its latest revision. */
export interface LiveContent {
  readonly file: File;
  readonly contentHash: ContentHash;
}

export interface CreateFacts {
  readonly path: VaultPath;
  readonly content: ContentHash;
  /** Live files at P's canonical key, or at an ancestor or descendant of P. */
  readonly liveFiles: readonly LiveContent[];
  readonly paths: PathPolicy;
}

export type CreateDecision =
  | { readonly row: 1; readonly outcome: "path-rejected"; readonly reason: string }
  | { readonly row: "1a"; readonly outcome: "path-rejected"; readonly reason: string }
  | {
      readonly row: 2;
      readonly outcome: "path-collision";
      readonly collidingPaths: readonly VaultPath[];
    }
  | { readonly row: 3; readonly outcome: "already-present"; readonly existing: File }
  | { readonly row: 4; readonly outcome: "conflict-copy"; readonly original: File }
  | { readonly row: 5; readonly outcome: "committed" };

export function decideCreate(facts: CreateFacts): CreateDecision {
  const { path, paths } = facts;
  const checked = paths.check(path);
  if (!checked.ok) return { row: 1, outcome: "path-rejected", reason: checked.reason };
  if (!paths.inSyncedSet(path)) {
    return { row: "1a", outcome: "path-rejected", reason: OUTSIDE_SYNCED_SET };
  }
  const live = facts.liveFiles.filter(({ file }) => file.state === "live");
  const colliding = live.filter(
    ({ file }) =>
      (paths.sameKey(file.path, path) && file.path !== path) || nested(paths, file.path, path),
  );
  if (colliding.length > 0) {
    return {
      row: 2,
      outcome: "path-collision",
      collidingPaths: distinctPaths(colliding.map(({ file }) => file.path)),
    };
  }
  const atPath = live.find(({ file }) => file.path === path);
  if (atPath !== undefined && atPath.contentHash === facts.content) {
    return { row: 3, outcome: "already-present", existing: atPath.file };
  }
  if (atPath !== undefined) return { row: 4, outcome: "conflict-copy", original: atPath.file };
  return { row: 5, outcome: "committed" };
}
