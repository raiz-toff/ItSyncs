/**
 * FR-068 (seed 627, restore, 13 actions): on a cold-start reconcile the device offers the content of
 * every queued merge, marked as coming from a queued operation. A merge's content is the merged
 * output the merge double computed from the device's own version, which no vault read ever returned.
 * Such an offer traces to the device's own version that the merge this device sent was computed
 * from (G4). An offer of those bytes not marked as coming from a queued operation, or bytes no merge
 * of this device produced, still has no provenance.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash } from "@obsidockd/protocol";
import { A, B, C1, C2, C3, C4, F, op, P, R1, rev, World } from "./invariant-fixtures.js";

/** A's edit to C2 is stale against B's C3, and A sends merge O3 of C2 and C3, merged as C4. */
function mergeSent(w: World, recordInput = true): void {
  w.edit(B, "OB", "R2", C3, R1, C1);
  w.userEdit(A, "O2", C2, R1, C1);
  w.decide(A, "O2", "edit", "stale", { base: R1, hash: C2 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("O3"),
    kind: "merge",
    file: F,
    path: null,
    base: rev("R2"),
    contentHash: C4,
    deviceVersionHash: C2,
  });
  if (recordInput) {
    w.ledger.recordMergeInput({ operationId: op("O3"), serverHash: C3, deviceHash: C2 });
  }
}

function offer(w: World, hash: ContentHash, fromQueued = true): string[] {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OF"),
    kind: "reconcile-offer",
    file: null,
    path: P,
    base: null,
    contentHash: hash,
    fromQueuedOperation: fromQueued,
  });
  return w.ledger.identity.findings.map((f) => f.clause);
}

describe("FR-068: an offer of a queued merge's content traces to the merge's device version", () => {
  test("seed 627 shape: the merged bytes are offered from the queued merge", () => {
    const w = new World();
    mergeSent(w);
    assert.deepEqual(offer(w, C4), []);
  });

  test("near miss: the same bytes offered as a plain local file have no provenance", () => {
    const w = new World();
    mergeSent(w);
    assert.deepEqual(offer(w, C4, false), ["G4:no-provenance"]);
  });

  test("near miss: a merge the merge double never computed explains nothing", () => {
    const w = new World();
    mergeSent(w, false);
    assert.deepEqual(offer(w, C4), ["G4:no-provenance"]);
  });

  test("near miss: bytes no merge of this device produced have no provenance", () => {
    const w = new World();
    mergeSent(w);
    assert.deepEqual(offer(w, "sha256:ffff" as ContentHash), ["G4:no-provenance"]);
  });
});
