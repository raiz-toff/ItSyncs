/**
 * FR-041 with FR-066 (user-choices seed 1246, device D, a clone). The server had F at P first and has it at
 * Q since, where the user's file is. An acknowledgement that named P made A move the local file there itself,
 * and a cold-start reconcile then offers it where it lies. The offer carries the user's version.
 *
 * Still reported: A moved nothing, other bytes, or from another path; it moved the file on; the server never
 * had F at that path; the bytes were last read elsewhere; a create instead of an offer.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { A, B, C1, C2, C4, op, P, path, R1, World } from "./invariant-fixtures.js";

const Q = path("notes/c.md");
const X = path("todo.md");

interface Shape {
  readonly from?: typeof P | null;
  readonly to?: typeof P;
  readonly bytes?: typeof C2;
  readonly on?: boolean;
  readonly readAt?: typeof P;
  readonly kind?: "reconcile-offer" | "create";
  readonly queued?: boolean;
  /** Whose acknowledgement named F at P, if any. */
  readonly told?: typeof A | null;
  /** The server still has F at P. */
  readonly still?: boolean;
}

function run(shape: Shape = {}): string[] {
  const { from = Q, to = P, bytes = C2, on = false, readAt = to } = shape;
  const { queued = true, told = A, still = false } = shape;
  const w = new World();
  if (told !== null) w.acknowledge(told, "O1", "committed", R1, C1);
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
  w.ledger.recordPathOperationQueued({
    device: A,
    files: ["F" as never],
    queued: [],
    kind: "move",
    toPaths: [Q],
  });
  if (!still) w.commit({ op: "OM", rev: "R2", kind: "move", hash: C1, path: Q });
  w.ledger.recordUserSave({
    device: A,
    path: Q,
    contentHash: C2,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C2 });
  w.ledger.recordReconcileStarted(A);
  if (from !== null) {
    w.ledger.recordLocalMove({ device: A, fromPath: from, toPath: to, contentHash: bytes });
  }
  w.ledger.recordVaultRead({ device: A, path: readAt, contentHash: C2 });
  if (on) w.ledger.recordLocalMove({ device: A, fromPath: to, toPath: X, contentHash: C2 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OO"),
    kind: shape.kind ?? "reconcile-offer",
    file: null,
    path: to,
    base: null,
    contentHash: C2,
    fromQueuedOperation: queued && shape.kind !== "create",
  });
  return w.ledger.identity.findings.map((f) => f.clause);
}

test("user-choices seed 1246: the file is offered where the device's own move had put it", () => {
  assert.deepEqual(run(), []);
});

for (const [name, shape] of [
  ["the device moved nothing", { from: null }],
  ["the device moved other bytes", { bytes: C4 }],
  ["the device moved it from another path", { from: X }],
  ["the device moved it on", { on: true }],
  ["the server never had the file there", { to: X }],
  ["the bytes were last read elsewhere", { readAt: Q }],
  ["a create", { kind: "create" }],
  ["an offer not of queued work", { queued: false }],
  ["only another device was told of that path", { told: B }],
  ["nobody was told of it", { told: null }],
  ["the server still has it there", { still: true }],
] as [string, Shape][]) {
  test(`still reported: ${name}`, () => {
    assert.ok(run(shape).includes("G4:no-provenance"), JSON.stringify(run(shape)));
  });
}
