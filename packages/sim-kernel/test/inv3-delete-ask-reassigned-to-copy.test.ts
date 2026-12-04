/**
 * INV-3 G4, owner decision G with G9 (seed 2910): one logical file had two local files on a device and
 * the user deleted both. The first delete was queued behind a create that only later ended as a conflict
 * copy, so its delete followed the copy and was sent last. The delete of the second local file, of the
 * logical file's own server file, was sent first, and the ledger gave it the oldest unspent ask: the first
 * delete. When the copy's delete came, the only ask that follows the copy was spent, and the user's other
 * delete, which fits the first operation as well, lay unused: `G4:unrequested-delete` for a delete the
 * user made. The ledger now hands the earlier operation the other ask and gives the copy's delete its own.
 * Each user delete still explains one sent delete, and each sent delete has one.
 *
 * Near misses: with no other ask to hand over, with the other ask made only after the earlier operation
 * was sent, or with no ask that follows the copy, the delete stays unexplained.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { A, C1, F, P, R1, World } from "./invariant-fixtures.js";

/** The user deletes the file at P twice (the device wrote it back in between); returns both asks. */
function twoDeletes(w: World) {
  const first = w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  w.ledger.recordDelivery({ device: A, file: F, revision: R1, path: P });
  w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C1 });
  const second = w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  assert.ok(first.logical !== null && second.logical !== null);
  assert.equal(
    w.ledger.identity.canonical(first.logical),
    w.ledger.identity.canonical(second.logical),
  );
  return { first, second, logical: first.logical };
}

test("seed 2910: the ask that follows the copy, spent on the file's own delete, is handed back when another ask fits that delete", () => {
  const w = new World();
  const { first, second, logical } = twoDeletes(w);
  const later = second.at + 10;
  assert.equal(
    w.ledger.userAskedToDelete(A, logical, later),
    true,
    "the own delete takes the oldest",
  );
  const behind = (askAt: number): boolean => askAt === first.at;
  assert.equal(w.ledger.userAskedToDelete(A, logical, later + 1, behind), true);
  // Both asks are used up now: a third delete has none.
  assert.equal(w.ledger.userAskedToDelete(A, logical, later + 2), false);
  assert.equal(w.ledger.userAskedToDelete(A, logical, later + 2, behind), false);
});

test("near miss: with one user delete only, the copy's delete stays unexplained", () => {
  const w = new World();
  const first = w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  assert.ok(first.logical !== null);
  assert.equal(w.ledger.userAskedToDelete(A, first.logical, first.at + 10), true);
  const behind = (askAt: number): boolean => askAt === first.at;
  assert.equal(w.ledger.userAskedToDelete(A, first.logical, first.at + 11, behind), false);
});

test("near miss: the other ask was made after the earlier delete was sent", () => {
  const w = new World();
  const { first, second, logical } = twoDeletes(w);
  assert.equal(w.ledger.userAskedToDelete(A, logical, second.at), true, "sent before the second");
  const behind = (askAt: number): boolean => askAt === first.at;
  assert.equal(w.ledger.userAskedToDelete(A, logical, second.at + 10, behind), false);
});

test("near miss: no ask follows the copy", () => {
  const w = new World();
  const { second, logical } = twoDeletes(w);
  assert.equal(w.ledger.userAskedToDelete(A, logical, second.at + 10), true);
  assert.equal(
    w.ledger.userAskedToDelete(A, logical, second.at + 11, () => false),
    false,
  );
});
