/**
 * INV-7 (seed 432, device A): A's edit of F is committed and its answer never arrives. A begins a
 * cold-start reconcile while that revision is F's current one, so the reconcile takes the queue item
 * and binds F by its bytes with no offer. A web edit then replaces F, and A takes it in. The version
 * is a retained revision of its own file, put there by A's own operation. Still reported: no
 * reconcile, one begun before the send, one begun when the revision was no longer current, another
 * device's reconcile, and a revision no longer retained.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DeviceId } from "@obsidockd/protocol";
import { checkInv7 } from "#src/invariants/device.js";
import { A, B, C1, C2, C3, F, op, P, R1, rev, World } from "./invariant-fixtures.js";

interface Options {
  readonly reconcile?: "after-send" | "before-send" | "after-web-edit" | "none";
  readonly by?: DeviceId;
  readonly retained?: boolean;
}

function lost(options: Options = {}): string[] {
  const { reconcile = "after-send", by = A, retained = true } = options;
  const w = new World();
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  w.recordEdit(A, C2, "OA");
  if (reconcile === "before-send") w.ledger.recordReconcileStarted(by);
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OA"),
    kind: "edit",
    file: F,
    path: P,
    base: R1,
    contentHash: C2,
  });
  w.commit({ op: "OA", rev: "R2", kind: "edit", hash: C2 });
  if (reconcile === "after-send") w.ledger.recordReconcileStarted(by);
  w.commit({ op: "OW", rev: "R3", kind: "edit", hash: C3, origin: "web" });
  if (reconcile === "after-web-edit") w.ledger.recordReconcileStarted(by);
  w.ledger.recordDelivery({ device: A, file: F, revision: rev("R3"), path: P });
  w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C3 });
  w.syncDevices();
  if (!retained) {
    w.state.server.revisions = w.state.server.revisions.filter((r) => r.revisionId !== rev("R2"));
  }
  return checkInv7(w.state, w.ledger)
    .filter((f) => f.clause === "unacknowledged-lost")
    .map((f) => f.clause);
}

test("a version the device's own operation committed before its reconcile is not lost", () => {
  assert.deepEqual(lost(), []);
});

for (const [name, options] of [
  ["no reconcile took the queue item", { reconcile: "none" }],
  ["the reconcile began before the send", { reconcile: "before-send" }],
  ["the revision was no longer current when the reconcile began", { reconcile: "after-web-edit" }],
  ["the reconcile is another device's", { by: B }],
  ["the revision is no longer retained", { retained: false }],
] as [string, Options][]) {
  test(`still reported: ${name}`, () => {
    assert.deepEqual(lost(options), ["unacknowledged-lost"]);
  });
}
