/**
 * Table K row 7 with the server file deleted (seed 836 at 19 actions). Device A has a queued edit
 * of file F when another device deletes F on the server. A's cold-start reconcile offers the edit's
 * bytes at F's path, the server commits the offer as a NEW server file G there, and A binds G. The
 * user's next save at that path is sent as an edit of G. G continues the user's file on A: the
 * user's file there becomes a new logical file in F's family, linked to G, so the edit traces.
 * Still reported: the same edit when F was not deleted (the narrow rule does not apply), an edit of
 * G carrying another file's bytes, and an edit of the deleted F carrying the user's later save.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  A,
  B,
  C1,
  C2,
  C3,
  C4,
  F,
  file,
  op,
  P,
  path,
  R1,
  rev,
  World,
} from "./invariant-fixtures.js";

const G = file("G");
const Q = path("notes/q.md");

/** A queues an edit of F; B deletes F unless `keepF`; A's offer of the edit commits as new file G. */
function offeredAsNewFile(keepF = false): World {
  const world = new World();
  const { ledger } = world;
  ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  ledger.recordEditRecorded({
    device: A,
    operationId: op("QE"),
    contentHash: C2,
    target: { file: F },
  });
  if (!keepF) world.delete(B, "OD", "R2", R1);
  ledger.recordOperationSent({
    device: A,
    operationId: op("OF"),
    kind: "reconcile-offer",
    file: null,
    path: P,
    base: null,
    contentHash: C2,
    fromQueuedOperation: true,
  });
  world.commit({ op: "OF", rev: "RG", kind: "create", hash: C2, file: G });
  world.decide(A, "OF", "reconcile-offer", "committed", {
    file: G,
    hash: C2,
    revisions: [rev("RG")],
  });
  world.acknowledge(A, "OF", "committed", rev("RG"), C2);
  return world;
}

/** The user saves `hash` at `at` on A, and A sends it as an edit of `target`. */
function saveAndEdit(world: World, hash: typeof C3, at = P, target = G, id = "OE"): string[] {
  const { ledger } = world;
  const prior = at === P ? C2 : null;
  ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: prior,
    priorLocalHash: prior,
  });
  ledger.recordVaultRead({ device: A, path: at, contentHash: hash });
  ledger.recordOperationSent({
    device: A,
    operationId: op(id),
    kind: "edit",
    file: target,
    path: P,
    base: rev("RG"),
    contentHash: hash,
  });
  return ledger.identity.findings.map((finding) => finding.clause);
}

describe("a reconcile offer committed as a new file while the file's server file is deleted", () => {
  test("continues the user's file: the next save, sent as an edit of the new file, traces", () => {
    const world = offeredAsNewFile();
    assert.deepEqual(saveAndEdit(world, C3), []);
    const logical = world.ledger.identity.linkOf(G);
    assert.ok(logical !== null);
    const original = world.ledger.identity.linkOf(F);
    assert.ok(original !== null);
    assert.ok(world.ledger.identity.familyOf(original).has(G), "G is in F's family");
  });

  test("still reported: the same edit when F was not deleted", () => {
    assert.deepEqual(saveAndEdit(offeredAsNewFile(true), C3), ["G3:conflicting-link"]);
  });

  test("still reported: an edit of the new file carrying another file's bytes", () => {
    assert.deepEqual(saveAndEdit(offeredAsNewFile(), C4, Q), ["G3:conflicting-link"]);
  });

  test("still reported: an edit of the deleted file carrying the user's later save", () => {
    assert.deepEqual(saveAndEdit(offeredAsNewFile(), C3, P, F), ["G3:conflicting-link"]);
  });
});
