/**
 * INV-11 `base-content` for a new file saved where the user deleted a file during a cold-start
 * reconcile, when the reconcile's offer made a new server file of that local file (seed 3910 at
 * full length, device A; FR-130, FR-066, decision AS). The device offered the queued C2; the user
 * then saved C3 and deleted the file, both inside the reconcile, which takes in no vault event. The
 * offer is committed as new server file G, and the device, whose delete check finds the user's new
 * file there, sends that file as an edit of G on G's own revision. The delete removed the unsent C3, so the change goes on from the
 * last content the server held before it, C2, the content of the base.
 *
 * Still reported: the same edit on a base holding other content, and the same edit when the saved
 * C3 reached G before it was sent.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContentHash, RevisionId } from "@obsidockd/protocol";
import { checkInv11 } from "#src/invariants/device.js";
import { A, B, C1, C2, C3, C4, file, h, op, P, path, rev, World } from "./invariant-fixtures.js";

const C5 = h("c5");
const G = file("G");
const Q = path("archive/a.md");
const RG = rev("RG");

function save(w: World, hash: ContentHash, from: ContentHash | null): void {
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: hash,
    derivedFromHash: from,
    priorLocalHash: from,
  });
}

/**
 * A saved C2 over F at P and queued it; the web moved F away. In A's reconcile the queued C2 is
 * offered, the user saves C3 and deletes the file, the offer is committed as file G, and the user
 * saves a new file C4 at P. After the reconcile A sends C4 as an edit of G on `base`.
 */
function savedAfterDelete(base: RevisionId, extra?: (w: World) => void): World {
  const w = new World();
  save(w, C2, C1);
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OE"),
    contentHash: C2,
    target: { file: file("F") },
  });
  w.commit({ op: "O-web", rev: "RM", kind: "move", hash: C1, path: Q, origin: "web" });
  w.ledger.recordReconcileStarted(A);
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OF"),
    kind: "reconcile-offer",
    file: null,
    path: P,
    base: null,
    contentHash: C2,
    fromQueuedOperation: true,
  });
  save(w, C3, C2);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C3 });
  w.commit({ op: "OF", rev: "RG", kind: "create", hash: C2, file: G, path: P });
  w.acknowledge(A, "OF", "committed", RG, C2);
  extra?.(w);
  save(w, C4, null);
  w.ledger.recordReconcileFinished(A);
  // The delete's check, run after the reconcile, finds the new file there (FR-130).
  w.ledger.recordVaultHash({ device: A, path: P, contentHash: C4 });
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C4 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OS"),
    contentHash: C4,
    target: { file: G },
  });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OS"),
    kind: "edit",
    file: G,
    path: null,
    base,
    contentHash: C4,
  });
  w.commit({ op: "OS", rev: "RG9", kind: "edit", hash: C4, file: G, path: P });
  w.decide(A, "OS", "edit", "committed", { base, file: G, path: P, revisions: [rev("RG9")] });
  return w;
}

function clauses(w: World): string[] {
  return checkInv11(w.state, w.ledger)
    .filter((f) => f.message.includes("OS"))
    .map((f) => f.clause);
}

test("seed 3910: the new file saved over the unseen delete goes on from the offered content", () => {
  assert.deepEqual(clauses(savedAfterDelete(RG)), []);
});

test("near miss: the same edit on a base holding other content stays reported", () => {
  const w = savedAfterDelete(rev("RG2"), (world) => {
    world.commit({ op: "O-other", rev: "RG2", kind: "edit", hash: C5, file: G, path: P });
    world.decide(B, "O-other", "edit", "committed", {
      base: RG,
      file: G,
      path: P,
      revisions: [rev("RG2")],
    });
  });
  assert.deepEqual(clauses(w), ["base-content"]);
});
