/**
 * Table V: move of file F with base B to path T (FR-002, FR-032). The first matching row wins.
 *
 * | # | Condition | Outcome |
 * |---|---|---|
 * | 1 | F is unknown, or B is not in F's lineage | `base-unknown` |
 * | 2 | The path interface rejects T | `path-rejected` |
 * | 2a | The path interface reports T outside the vault's synced set | Decide as a delete of F using Table D |
 * | 3 | F's latest revision is a delete | `move-stale` |
 * | 4 | F's current path is already exactly T | `already-present` |
 * | 5 | A path-changing revision follows B | `move-stale`, naming F's current path |
 * | 6 | Another live file holds T's canonical key, or T is an ancestor or descendant of another live file's path | `path-collision` |
 * | 7 | Otherwise | `committed` |
 */
import type { PathPolicy, VaultPath } from "@obsidockd/protocol";
import { follows, inLineage } from "../journal/revisions.js";
import type { File, Revision } from "../ports/index.js";
import { collides, distinctPaths } from "./paths.js";

export interface MoveFacts {
  readonly file: File | null;
  readonly base: Revision | null;
  readonly latest: Revision | null;
  /** F's latest path-changing revision (FR-006). */
  readonly latestPath: Revision | null;
  readonly target: VaultPath;
  /** Live files at T's canonical key, or at an ancestor or descendant of T. F itself is ignored. */
  readonly liveFiles: readonly File[];
  readonly paths: PathPolicy;
}

export type MoveDecision =
  | { readonly row: 1; readonly outcome: "base-unknown" }
  | { readonly row: 2; readonly outcome: "path-rejected"; readonly reason: string }
  /** The move leaves the synced set, so Table D decides it as a delete (FR-045). */
  | { readonly row: "2a"; readonly outcome: "decide-as-delete" }
  | { readonly row: 3; readonly outcome: "move-stale"; readonly deleted: true }
  | { readonly row: 4; readonly outcome: "already-present"; readonly current: Revision }
  | {
      readonly row: 5;
      readonly outcome: "move-stale";
      readonly deleted: false;
      readonly currentPath: VaultPath;
    }
  | {
      readonly row: 6;
      readonly outcome: "path-collision";
      readonly collidingPaths: readonly VaultPath[];
    }
  | { readonly row: 7; readonly outcome: "committed" };

export function decideMove(facts: MoveFacts): MoveDecision {
  const { file, base, latest, latestPath, target, paths } = facts;
  if (file === null || base === null || latest === null || !inLineage(file, base)) {
    return { row: 1, outcome: "base-unknown" };
  }
  const checked = paths.check(target);
  if (!checked.ok) return { row: 2, outcome: "path-rejected", reason: checked.reason };
  if (!paths.inSyncedSet(target)) return { row: "2a", outcome: "decide-as-delete" };
  if (latest.state === "deleted") return { row: 3, outcome: "move-stale", deleted: true };
  if (file.path === target) return { row: 4, outcome: "already-present", current: latest };
  if (latestPath !== null && follows(latestPath, base)) {
    return { row: 5, outcome: "move-stale", deleted: false, currentPath: file.path };
  }
  const colliding = facts.liveFiles.filter(
    (other) =>
      other.fileId !== file.fileId && other.state === "live" && collides(paths, other.path, target),
  );
  if (colliding.length > 0) {
    return {
      row: 6,
      outcome: "path-collision",
      collidingPaths: distinctPaths(colliding.map((other) => other.path)),
    };
  }
  return { row: 7, outcome: "committed" };
}
