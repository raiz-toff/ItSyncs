/**
 * Table B: folder move with members (file, base, target) (FR-033). The first matching row wins.
 *
 * | # | Condition | Outcome |
 * |---|---|---|
 * | 1 | Any member's file is unknown, or its base is not in that file's lineage | `base-unknown`, and no member moves |
 * | 2 | The path interface rejects any target, or reports any target outside the vault's synced set | `path-rejected`, and no member moves |
 * | 3 | Every member's current path is already exactly its target | `already-present` with no journal entry |
 * | 4 | After skipping every member that is deleted, or has a path-changing revision after its base, no member remains | `move-stale` with no journal entry |
 * | 5 | With all remaining members applied together, two live files would hold one canonical key, or one live file's path would be an ancestor of another's | `path-collision` naming the paths, and no member moves |
 * | 6 | Otherwise | `committed`: all remaining members move at one sequence, and the result lists the skipped members |
 *
 * A folder move never consults the delete guard and never creates a delete revision (FR-033).
 */
import type { FileId, PathPolicy, VaultPath } from "@obsidockd/protocol";
import { follows, inLineage } from "../journal/revisions.js";
import type { File, Revision } from "../ports/index.js";
import { OUTSIDE_SYNCED_SET } from "./create.js";
import { collides, distinctPaths } from "./paths.js";

export interface MemberFacts {
  readonly file: File | null;
  readonly base: Revision | null;
  readonly latest: Revision | null;
  readonly latestPath: Revision | null;
  readonly target: VaultPath;
}

export interface FolderMoveFacts {
  readonly members: readonly MemberFacts[];
  /** Live files at any target's canonical key, or at an ancestor or descendant of any target. */
  readonly liveFiles: readonly File[];
  readonly paths: PathPolicy;
}

export type FolderMoveDecision =
  | { readonly row: 1; readonly outcome: "base-unknown" }
  | { readonly row: 2; readonly outcome: "path-rejected"; readonly reason: string }
  | { readonly row: 3; readonly outcome: "already-present" }
  | { readonly row: 4; readonly outcome: "move-stale" }
  | {
      readonly row: 5;
      readonly outcome: "path-collision";
      readonly collidingPaths: readonly VaultPath[];
    }
  | {
      readonly row: 6;
      readonly outcome: "committed";
      /** Indexes into `members`, in the listed order, of the members that move. */
      readonly moving: readonly number[];
      /**
       * Members that do not move: those row 4 skips, and any member already at its target, which
       * this entry leaves where it is.
       */
      readonly skipped: readonly FileId[];
    };

/**
 * Interpretation: a member list that names one file twice cannot be applied "together", so it is
 * answered `path-collision` naming the targets, and no member moves.
 */
export function decideFolderMove(facts: FolderMoveFacts): FolderMoveDecision {
  const { members, paths } = facts;
  for (const member of members) {
    if (
      member.file === null ||
      member.base === null ||
      member.latest === null ||
      !inLineage(member.file, member.base)
    ) {
      return { row: 1, outcome: "base-unknown" };
    }
  }
  const known = members as readonly (MemberFacts & {
    file: File;
    base: Revision;
    latest: Revision;
  })[];
  for (const member of known) {
    const checked = paths.check(member.target);
    if (!checked.ok) return { row: 2, outcome: "path-rejected", reason: checked.reason };
    if (!paths.inSyncedSet(member.target)) {
      return { row: 2, outcome: "path-rejected", reason: OUTSIDE_SYNCED_SET };
    }
  }
  const ids = known.map((member) => member.file.fileId);
  if (new Set(ids).size !== ids.length) {
    return {
      row: 5,
      outcome: "path-collision",
      collidingPaths: distinctPaths(known.map((member) => member.target)),
    };
  }
  const live = (member: (typeof known)[number]): boolean => member.latest.state === "live";
  if (known.length > 0 && known.every((m) => live(m) && m.file.path === m.target)) {
    return { row: 3, outcome: "already-present" };
  }
  const remaining = known.filter(
    (member) =>
      live(member) && !(member.latestPath !== null && follows(member.latestPath, member.base)),
  );
  if (remaining.length === 0) return { row: 4, outcome: "move-stale" };

  // The final layout: remaining members at their targets, every other live file where it is.
  const finalPath = new Map<FileId, VaultPath>();
  for (const file of facts.liveFiles)
    if (file.state === "live") finalPath.set(file.fileId, file.path);
  for (const member of known) if (live(member)) finalPath.set(member.file.fileId, member.file.path);
  for (const member of remaining) finalPath.set(member.file.fileId, member.target);
  const movingIds = new Set(remaining.map((member) => member.file.fileId));
  const layout = [...finalPath.entries()];
  const colliding: VaultPath[] = [];
  for (let i = 0; i < layout.length; i++) {
    for (let j = i + 1; j < layout.length; j++) {
      const [fileA, pathA] = layout[i] as [FileId, VaultPath];
      const [fileB, pathB] = layout[j] as [FileId, VaultPath];
      if (!movingIds.has(fileA) && !movingIds.has(fileB)) continue;
      if (collides(paths, pathA, pathB)) colliding.push(pathA, pathB);
    }
  }
  if (colliding.length > 0) {
    return { row: 5, outcome: "path-collision", collidingPaths: distinctPaths(colliding) };
  }
  const moving: number[] = [];
  const skipped: FileId[] = [];
  known.forEach((member, index) => {
    const moves = movingIds.has(member.file.fileId) && member.file.path !== member.target;
    if (moves) moving.push(index);
    else skipped.push(member.file.fileId);
  });
  if (moving.length === 0) return { row: 4, outcome: "move-stale" };
  return { row: 6, outcome: "committed", moving, skipped };
}
