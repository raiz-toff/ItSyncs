/**
 * Table K row 7 at the path of an adopted conflict copy another device deleted (seed 851 at 134
 * actions; FR-030, FR-068). A device's create is answered `conflict-copy`, so its local file is
 * that copy, and it sends the user's later save as the copy's edit. Another device deletes the
 * copy. A cold-start reconcile then offers the queued edit's bytes where the copy was, and with
 * nothing live there the server commits a new file. The ledger has the logical file's own server
 * file as that copy, deleted, so the new file continues the logical file's work.
 *
 * Still reported: the same offer when this device's copy was never acknowledged, so it never
 * adopted the copy.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { A, B, C2, C3, file, op, path, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const H = file("H");
const Q = path("daily/b.md");
const COPY = path("daily/b-copy.md");

/** A creates C2 at Q, answered as copy G at COPY; A saves C3 and queues it; B deletes G. */
function world(options: { readonly adopted?: boolean } = {}): World {
  const w = new World();
  w.ledger.recordUserSave({
    device: A,
    path: Q,
    contentHash: C2,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C2 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OC"),
    contentHash: C2,
    target: { path: Q },
  });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OC"),
    kind: "create",
    file: null,
    path: Q,
    base: null,
    contentHash: C2,
  });
  w.commit({ op: "OC", rev: "RG1", kind: "conflict-copy", hash: C2, file: G, path: COPY });
  w.decide(A, "OC", "create", "conflict-copy", {
    hash: C2,
    revisions: [rev("RG1")],
    file: null,
    path: Q,
  });
  if (options.adopted ?? true) w.acknowledge(A, "OC", "conflict-copy", rev("RG1"), C2);
  w.ledger.recordUserSave({
    device: A,
    path: Q,
    contentHash: C3,
    derivedFromHash: C2,
    priorLocalHash: C2,
  });
  w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C3 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OE"),
    contentHash: C3,
    target: { file: G },
  });
  w.ledger.recordOperationSent({
    device: B,
    operationId: op("OD"),
    kind: "delete",
    file: G,
    path: COPY,
    base: rev("RG1"),
    contentHash: null,
  });
  w.commit({
    op: "OD",
    rev: "RG2",
    kind: "delete",
    hash: C2,
    file: G,
    path: COPY,
    state: "deleted",
  });
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.recordDeviceRestart(A);
  w.ledger.recordReconcileStarted(A);
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "reconcile-offer",
    file: null,
    path: COPY,
    base: null,
    contentHash: C3,
    fromQueuedOperation: true,
  });
  w.commit({ op: "OE", rev: "RH1", kind: "create", hash: C3, file: H, path: COPY });
  return w;
}

const unexplained = (w: World) =>
  w.ledger.identity.findings
    .filter((f) => f.clause === "G5:unexplained-revision")
    .map((f) => f.clause);

describe("Table K row 7: an offer of queued work where this device's adopted copy was deleted", () => {
  test("seed 851: the new file at the deleted copy's path continues the logical file", () => {
    const w = world();
    assert.deepEqual(unexplained(w), []);
    assert.ok(w.ledger.identity.explanationOf(rev("RH1")) !== null, "the new file is explained");
  });

  test("near miss: this device never adopted the copy", () => {
    assert.deepEqual(unexplained(world({ adopted: false })), ["G5:unexplained-revision"]);
  });
});
