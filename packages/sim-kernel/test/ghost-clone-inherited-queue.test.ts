/**
 * Decisions AP and AW with the real machines: what a `device-clone` inherited in its source's queue is
 * judged as its source queued it. Each seed is cut to the shortest length that had the finding.
 *
 * - 5056: the user moved one file on the source, and then another file whose duty the clone shares.
 *   The later move, carried out, does not use up the inherited move of the first file.
 * - 4136: an inherited create of a file the user has moved on the source since it was queued.
 * - 3246: an inherited create of the file a reconcile of the source duplicated (decision J).
 *
 * The near misses stand in `ghost-clone-inherited-move.test.ts` (a move not in the copied queue, to
 * another path, by no clone, after the copy) and `audit-reconcile-duplicate-late-move-near.test.ts`.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { runSeedOnce } from "#src/index.js";

for (const [seed, maxActions] of [
  [5056, 166],
  [4136, 163],
  [3246, 114],
] as const) {
  test(`seed ${seed} at ${maxActions} actions`, () => {
    const { report } = runSeedOnce({ seed, profile: "recovery" }, { maxActions });
    assert.deepEqual(report.result.violations, []);
  });
}
