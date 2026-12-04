/**
 * Owner decision G with FR-030 (checker audit A1 finding 2, A2 finding 3): seed 61 (mixed) at full
 * length. Device A's stale edit of logical file L1 is pushed as conflict copy X, unacknowledged for
 * a long time. Meanwhile the user keeps saving the local file at inbox.md and finally deletes it;
 * the ledger names that local file after other logical files on the way (L15, then L25, then L1),
 * so its line of saves never reaches the copied version. Once X is acknowledged, A sends the
 * queued saves to X as X's edits and then the user's delete as X's delete. The delete removed the
 * copy's own local file: the save it emptied replaced, in that file, a save A sent to X and had
 * acknowledged (`#deletedSentTo`). Seeds 772, 815, 872 and 910 have the same shape.
 *
 * The cases next to it stay reported: a delete of the original's local file, none of whose saves
 * reached the copy (`audit-delete-follows-wrong-copy`, `audit-delete-behind-copy-wrong-local-file`,
 * and the "still reported" cases of `ghost-delete-follows-copy-of-copy`).
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { runSeedReport } from "#src/run-seed.js";

describe("a delete behind a copy follows it when the save it emptied was sent to the copy", () => {
  test("seed 61 (mixed): A's delete of the copy is the user's delete of its local file", () => {
    const { result } = runSeedReport({ seed: 61, profile: "mixed" });
    const deletes = result.violations.filter((v) =>
      /unrequested-delete|untraced-delete/.test(v.message),
    );
    assert.deepEqual(deletes, []);
  });
});
