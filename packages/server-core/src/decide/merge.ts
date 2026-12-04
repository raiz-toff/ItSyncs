/**
 * Table M: merge of file F with base B, device version D and merged content M (FR-029). The first
 * matching row wins.
 *
 * | # | Condition | Outcome |
 * |---|---|---|
 * | 1 | F is unknown, or B is not in F's lineage | `base-unknown` |
 * | 2 | A content-changing revision follows B, or F's latest revision is a delete | `stale`, naming F's current revision |
 * | 3 | The merge policy treats F's file type as opaque | `merge-rejected` |
 * | 4 | The merge-policy validator rejects M | `merge-rejected` |
 * | 5 | Otherwise | `merged` |
 *
 * Rows 3 and 4 need the merge policy, which only the `validate-merge` effect can ask. Until its
 * answer is known the table answers `consult-mergeability` (row 3) or `validate` (row 4), and is
 * asked again with the answer. Between rows 3 and 4 the pipeline checks that the server holds the
 * merged bytes, because validation needs them (machine-interface section 4.5).
 *
 * Row 2 also matches when F's latest revision is a delete and B is that delete: a merge never
 * makes a deleted file live, because only Table E row 2 checks the revival's path.
 */
import type { ValidationResult } from "@obsidockd/protocol";
import { follows, inLineage } from "../journal/revisions.js";
import type { File, Revision } from "../ports/index.js";

/** The reason a `merge-rejected` outcome carries for row 3. */
export const OPAQUE_FILE_TYPE = "opaque-file-type";

export type Mergeability = "mergeable" | "opaque";

export interface MergeFacts {
  readonly file: File | null;
  /** The named base's record, or null when the vault holds no such revision. */
  readonly base: Revision | null;
  /** F's latest revision. */
  readonly latest: Revision | null;
  /** F's latest content-changing revision (FR-006). */
  readonly latestContent: Revision | null;
  /** The merge policy's answer for F's current path, or null until it has been asked. */
  readonly mergeability: Mergeability | null;
  /** The validator's answer for M, or null until it has been asked. */
  readonly validation: ValidationResult | null;
}

export type MergeDecision =
  | { readonly row: 1; readonly outcome: "base-unknown" }
  | { readonly row: 2; readonly outcome: "stale"; readonly current: Revision }
  | { readonly row: 3; readonly outcome: "consult-mergeability" }
  | { readonly row: 3; readonly outcome: "merge-rejected"; readonly reason: string }
  | { readonly row: 4; readonly outcome: "validate" }
  | { readonly row: 4; readonly outcome: "merge-rejected"; readonly reason: string }
  | { readonly row: 5; readonly outcome: "merged"; readonly current: Revision };

export function decideMerge(facts: MergeFacts): MergeDecision {
  const { file, base, latest, latestContent } = facts;
  if (file === null || base === null || latest === null || !inLineage(file, base)) {
    return { row: 1, outcome: "base-unknown" };
  }
  // A base that is F's delete revision has no content-changing revision after it, yet merging onto
  // it would make F live again without the path check Table E row 2 makes. The stale names the
  // delete, so the device pushes its version as an edit (FR-035) and Table E decides the revival.
  if (latest.state === "deleted" || (latestContent !== null && follows(latestContent, base))) {
    return { row: 2, outcome: "stale", current: latest };
  }
  if (facts.mergeability === null) return { row: 3, outcome: "consult-mergeability" };
  if (facts.mergeability === "opaque") {
    return { row: 3, outcome: "merge-rejected", reason: OPAQUE_FILE_TYPE };
  }
  if (facts.validation === null) return { row: 4, outcome: "validate" };
  if (facts.validation.kind === "rejected") {
    return { row: 4, outcome: "merge-rejected", reason: facts.validation.reason };
  }
  return { row: 5, outcome: "merged", current: latest };
}
