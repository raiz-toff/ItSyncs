/**
 * INV-11 and a delete of a file beside its adopted conflict copy (seed 2301 at 32 actions, device
 * B). The ledger keeps the adopted copy's local file under the original's logical file. The user
 * deletes the original, then the adopted copy, and the device sends the delete of the original. It
 * is derived from what the original held, not from the copy the user deleted later: the copy's
 * removal asked for no delete of the original (FR-030).
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { RevisionId } from "@obsidockd/protocol";
import { checkInv11 } from "#src/invariants/device.js";
import { A, B, C1, C2, C3, F, file, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const Q = path("notes/a-copy.md");
const RG1 = rev("RG1");

/** A's C2 ends as copy G, adopted at Q; A fetches F's current C3 at P. */
function adopted(): World {
  const w = new World();
  w.userEdit(A, "O2", C2, R1, C1);
  w.edit(B, "OB", "R2", C3, R1, C1);
  w.decide(A, "O2", "edit", "stale", { base: R1, hash: C2 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("O3"),
    kind: "conflict-copy",
    file: F,
    path: null,
    base: R1,
    contentHash: C2,
  });
  w.commit({ op: "O3", rev: "RG1", kind: "conflict-copy", hash: C2, file: G, path: Q });
  w.decide(A, "O3", "conflict-copy", "conflict-copy", { base: R1, hash: C2, revisions: [RG1] });
  w.acknowledge(A, "O3", "conflict-copy", RG1, C2);
  w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: Q, contentHash: C2 });
  w.ledger.recordDelivery({ device: A, file: F, revision: rev("R2"), path: P });
  w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C3 });
  return w;
}

function deleteOfF(w: World, base: RevisionId): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("O5"),
    kind: "delete",
    file: F,
    path: P,
    base,
    contentHash: null,
  });
  w.commit({ op: "O5", rev: "R3", kind: "delete", hash: C3, state: "deleted" });
  w.decide(A, "O5", "delete", "committed", { base, revisions: [rev("R3")] });
}

const inv11 = (w: World) => checkInv11(w.state, w.ledger).map((f) => f.clause);

describe("INV-11: a delete of the original beside its adopted copy", () => {
  test("seed 2301: the copy deleted later is not what the original's delete was derived from", () => {
    const w = adopted();
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C3 });
    w.ledger.recordUserDelete({ device: A, path: Q, localHash: C2 });
    deleteOfF(w, rev("R2"));
    assert.deepEqual(inv11(w), []);
  });

  test("near miss: the same delete on a base that holds other content is reported", () => {
    const w = adopted();
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C3 });
    w.ledger.recordUserDelete({ device: A, path: Q, localHash: C2 });
    deleteOfF(w, R1);
    assert.ok(inv11(w).includes("base-content"), JSON.stringify(inv11(w)));
  });

  test("near miss: with only the copy deleted, the original's delete has no derivation", () => {
    const w = adopted();
    w.ledger.recordUserDelete({ device: A, path: Q, localHash: C2 });
    deleteOfF(w, rev("R2"));
    assert.notDeepEqual(inv11(w), []);
  });
});
