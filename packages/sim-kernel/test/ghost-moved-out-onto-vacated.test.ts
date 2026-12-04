/**
 * Decision F2 with FR-045 (user-choices seed 779, device C). In a folder A's rule excludes, the user deleted
 * F's file at P, which A never took in, and moved G's file there out of the synced set, which A took in
 * as G's delete. The rule ends, and A finds other bytes at the path it still binds to F: it sends them as
 * an edit of F, so the file there continues F.
 *
 * Still reported: A took F's delete in; F was not deleted; the file came there by a move inside the synced
 * set; other bytes; G's delete was never queued.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { A, C1, C2, C3, F, file, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const Q = path("archive/b.md");

interface Shape {
  readonly seen?: boolean;
  readonly deleted?: boolean;
  readonly out?: boolean;
  readonly sent?: typeof C2;
  readonly queued?: boolean;
}

function run(shape: Shape = {}): string[] {
  const { seen = false, deleted = true, out = true, sent = C2, queued = true } = shape;
  const w = new World();
  w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C1 });
  w.ledger.recordUserSave({
    device: A,
    path: Q,
    contentHash: C2,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C2 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OC"),
    kind: "create",
    file: null,
    path: Q,
    base: null,
    contentHash: C2,
  });
  w.commit({ op: "OC", rev: "RG", kind: "create", hash: C2, file: G, path: Q });
  w.acknowledge(A, "OC", "committed", rev("RG"), C2);
  if (!seen) {
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.judgeUnobserved(A);
  }
  if (deleted) w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  if (seen) {
    w.ledger.recordPathOperationQueued({ device: A, files: [F], queued: [], kind: "delete" });
  } else {
    w.ledger.recordDeviceRestart(A);
    w.ledger.judgeUnobserved(A);
  }
  w.ledger.recordUserMove({
    device: A,
    fromPath: Q,
    toPath: P,
    leavesSyncedSet: out,
    localHash: C2,
  });
  if (queued) {
    w.ledger.recordPathOperationQueued({
      device: A,
      files: [G],
      queued: [],
      kind: out ? "delete" : "move",
    });
  }
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OE"),
    contentHash: sent,
    target: { file: F },
  });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: F,
    path: null,
    base: R1,
    contentHash: sent,
  });
  return w.ledger.identity.findings.filter((f) => f.message.includes("OE")).map((f) => f.clause);
}

test("user-choices seed 779: the file moved out of the synced set there continues the one that left unseen", () => {
  assert.deepEqual(run(), []);
});

for (const [name, shape] of [
  ["A took F's delete in", { seen: true }],
  ["F was not deleted", { deleted: false }],
  ["a move inside the synced set", { out: false }],
  ["other bytes", { sent: C3 }],
  ["G's delete was never queued", { queued: false }],
] as [string, Shape][]) {
  test(`still reported: ${name}`, () => {
    assert.ok(run(shape).length > 0);
  });
}
