/**
 * Table D: delete of file F with base B (FR-034). The first matching row wins.
 *
 * | # | Condition | Outcome |
 * |---|---|---|
 * | 1 | F is unknown, or B is not in F's lineage | `base-unknown` |
 * | 2 | F's latest revision is a delete | `already-present` |
 * | 3 | B is not F's latest revision | `delete-stale` |
 * | 4 | The delete guard answers "hold" | `delete-held` with a hold ID |
 * | 5 | Otherwise | `committed` as a restorable delete revision |
 *
 * Row 4 needs the guard's answer, which only an effect can obtain. Until it is known the table
 * answers `consult-guard`, and is asked again with the answer.
 */
import type { HoldId } from "@obsidockd/protocol";
import { inLineage } from "../journal/revisions.js";
import type { File, Revision } from "../ports/index.js";

export type GuardAnswer =
  | { readonly kind: "apply" }
  | { readonly kind: "hold"; readonly holdId: HoldId };

export interface DeleteFacts {
  readonly file: File | null;
  readonly base: Revision | null;
  readonly latest: Revision | null;
  /** Null until the guard has been consulted for this operation. */
  readonly guard: GuardAnswer | null;
}

export type DeleteDecision =
  | { readonly row: 1; readonly outcome: "base-unknown" }
  | { readonly row: 2; readonly outcome: "already-present"; readonly current: Revision }
  | { readonly row: 3; readonly outcome: "delete-stale"; readonly current: Revision }
  | { readonly row: 4; readonly outcome: "consult-guard" }
  | { readonly row: 4; readonly outcome: "delete-held"; readonly holdId: HoldId }
  | { readonly row: 5; readonly outcome: "committed" };

export function decideDelete(facts: DeleteFacts): DeleteDecision {
  const { file, base, latest } = facts;
  if (file === null || base === null || latest === null || !inLineage(file, base)) {
    return { row: 1, outcome: "base-unknown" };
  }
  if (latest.state === "deleted") return { row: 2, outcome: "already-present", current: latest };
  if (base.revisionId !== file.latestRevision || base.revisionId !== latest.revisionId) {
    return { row: 3, outcome: "delete-stale", current: latest };
  }
  if (facts.guard === null) return { row: 4, outcome: "consult-guard" };
  if (facts.guard.kind === "hold") {
    return { row: 4, outcome: "delete-held", holdId: facts.guard.holdId };
  }
  return { row: 5, outcome: "committed" };
}
