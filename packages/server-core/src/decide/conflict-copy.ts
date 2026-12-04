/**
 * The conflict-copy decision (FR-030): a conflict-copy operation of file F with base B and content
 * H. The first matching row wins.
 *
 * | # | Condition | Outcome |
 * |---|---|---|
 * | 1 | F is unknown, or B is not in F's lineage | `base-unknown` |
 * | 2 | F is live and its current content is H | `already-present`, naming F's current revision |
 * | 3 | A live conflict copy of F holds H | `already-present`, naming that copy |
 * | 4 | Otherwise | `conflict-copy`: a new file at a conflict-copy path, F unchanged |
 *
 * FR-030 states row 1 for an unknown file. A base outside F's lineage is decided the same way, as
 * every other table does, because such a base comes from a history this vault never had.
 *
 * A deleted F has no current content, so row 2 never matches it, and the content is kept as a copy
 * made from F's last path.
 */
import type { ContentHash } from "@obsidockd/protocol";
import { inLineage } from "../journal/revisions.js";
import type { File, Revision } from "../ports/index.js";
import type { LiveContent } from "./create.js";

export interface ConflictCopyFacts {
  readonly file: File | null;
  /** The named base's record, or null when the vault holds no such revision. */
  readonly base: Revision | null;
  /** F's latest revision. */
  readonly latest: Revision | null;
  readonly content: ContentHash;
  /** Conflict copies made from F, each with its current content. Only live ones count. */
  readonly copies: readonly LiveContent[];
}

export type ConflictCopyDecision =
  | { readonly row: 1; readonly outcome: "base-unknown" }
  | { readonly row: 2; readonly outcome: "already-present"; readonly current: Revision }
  | { readonly row: 3; readonly outcome: "already-present"; readonly copy: File }
  | { readonly row: 4; readonly outcome: "conflict-copy"; readonly original: Revision };

export function decideConflictCopy(facts: ConflictCopyFacts): ConflictCopyDecision {
  const { file, base, latest } = facts;
  if (file === null || base === null || latest === null || !inLineage(file, base)) {
    return { row: 1, outcome: "base-unknown" };
  }
  if (latest.state === "live" && latest.contentHash === facts.content) {
    return { row: 2, outcome: "already-present", current: latest };
  }
  const copy = facts.copies.find(
    ({ file: candidate, contentHash }) =>
      candidate.state === "live" &&
      candidate.fileId !== file.fileId &&
      candidate.conflictCopyOf?.fileId === file.fileId &&
      contentHash === facts.content,
  );
  if (copy !== undefined) return { row: 3, outcome: "already-present", copy: copy.file };
  return { row: 4, outcome: "conflict-copy", original: latest };
}
