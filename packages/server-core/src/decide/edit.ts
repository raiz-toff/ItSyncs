/**
 * Table E: edit of file F with base B and content H (FR-028). The first matching row wins.
 *
 * | # | Condition | Outcome |
 * |---|---|---|
 * | 1 | F is unknown, or B is not in F's lineage | `base-unknown` |
 * | 2 | F's latest revision is a delete | `revived` at its last path, or at a conflict-copy path |
 * | 3 | H equals F's current content | `already-present` |
 * | 4 | No content-changing revision follows B | `committed` at F's current path |
 * | 5 | Otherwise | `stale`, naming F's current revision |
 */
import type { ContentHash, PathPolicy } from "@obsidockd/protocol";
import { follows, inLineage } from "../journal/revisions.js";
import type { File, Revision } from "../ports/index.js";
import { collides } from "./paths.js";

export interface EditFacts {
  readonly file: File | null;
  /** The named base's record, or null when the vault holds no such revision. */
  readonly base: Revision | null;
  /** F's latest revision. */
  readonly latest: Revision | null;
  /** F's latest content-changing revision (FR-006). */
  readonly latestContent: Revision | null;
  readonly content: ContentHash;
  /** Live files a revival at F's last path could collide with. F itself is ignored. */
  readonly liveFiles: readonly File[];
  readonly paths: PathPolicy;
}

export type EditDecision =
  | { readonly row: 1; readonly outcome: "base-unknown" }
  /** `atLastPath` is false when another live file blocks the last path, so a copy path is needed. */
  | { readonly row: 2; readonly outcome: "revived"; readonly atLastPath: boolean }
  | { readonly row: 3; readonly outcome: "already-present"; readonly current: Revision }
  | { readonly row: 4; readonly outcome: "committed" }
  | { readonly row: 5; readonly outcome: "stale"; readonly current: Revision };

export function decideEdit(facts: EditFacts): EditDecision {
  const { file, base, latest, latestContent } = facts;
  if (file === null || base === null || latest === null || !inLineage(file, base)) {
    return { row: 1, outcome: "base-unknown" };
  }
  if (latest.state === "deleted") {
    const blocked = facts.liveFiles.some(
      (other) =>
        other.fileId !== file.fileId &&
        other.state === "live" &&
        collides(facts.paths, other.path, latest.path),
    );
    return { row: 2, outcome: "revived", atLastPath: !blocked };
  }
  if (latest.contentHash === facts.content) {
    return { row: 3, outcome: "already-present", current: latest };
  }
  if (latestContent === null || !follows(latestContent, base)) {
    return { row: 4, outcome: "committed" };
  }
  return { row: 5, outcome: "stale", current: latest };
}
