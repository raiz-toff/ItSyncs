/**
 * G5 for FR-074 (official seed 474, device B). F is deleted on the server while device A keeps other
 * content of it. A reads the file at P, the user saves over it and deletes it, and A then durably
 * queues a create at P holding what it read, with the delete of it behind the create. The create starts
 * a new file, and the user's delete is that file's.
 *
 * Still reported: no queued delete, one queued before the create, a delete the device never took in, a
 * version the device did not read there, a create at another path, the server file live, the deleted
 * file's own unchanged content, and a second delete.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { A, B, C1, C2, C3, file, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const Q = path("archive/c.md");

interface Shape {
  readonly queued?: "behind" | "before" | "none";
  readonly userDeletes?: boolean;
  readonly readAgain?: boolean;
  readonly createdAt?: typeof P;
  readonly live?: boolean;
  readonly unchanged?: boolean;
  readonly twice?: boolean;
}

function run(shape: Shape = {}): string[] {
  const { queued = "behind", createdAt = P, userDeletes = true } = shape;
  const w = new World();
  if (shape.live !== true) w.delete(B, "OD", "R2", R1);
  const carried = shape.unchanged === true ? C1 : C2;
  if (carried === C2) {
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
  }
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: carried });
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C3,
    derivedFromHash: carried,
    priorLocalHash: carried,
  });
  if (shape.readAgain === true) w.ledger.recordVaultRead({ device: A, path: P, contentHash: C3 });
  if (userDeletes) w.ledger.recordUserDelete({ device: A, path: P, localHash: C3 });
  else w.ledger.recordLocalRemoval(A, P);
  const queue = (): void =>
    w.ledger.recordPathOperationQueued({
      device: A,
      files: [],
      queued: [op("OC")],
      kind: "delete",
    });
  if (queued === "before") queue();
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OC"),
    contentHash: carried,
    target: { path: createdAt },
  });
  if (queued === "behind") queue();
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OC"),
    kind: "create",
    file: null,
    path: createdAt,
    base: null,
    contentHash: carried,
  });
  w.commit({ op: "OC", rev: "RG", kind: "create", hash: carried, file: G, path: createdAt });
  w.acknowledge(A, "OC", "committed", rev("RG"), carried);
  for (const id of shape.twice === true ? ["OE", "OE2"] : ["OE"]) {
    w.ledger.recordOperationSent({
      device: A,
      operationId: op(id),
      kind: "delete",
      file: G,
      path: null,
      base: rev("RG"),
      contentHash: null,
    });
  }
  return w.ledger.identity.findings.map((f) => f.clause);
}

test("seed 474: a create of what the device read before the user's delete, and its delete", () => {
  assert.deepEqual(run(), []);
});

for (const [name, shape] of [
  ["the device queued no delete behind the create", { queued: "none" }],
  ["the delete was queued before the create", { queued: "before" }],
  ["the user deleted nothing", { userDeletes: false }],
  ["the device last read another version there", { readAgain: true }],
  ["the create names another path", { createdAt: Q }],
  ["the server file is live", { live: true }],
  ["the deleted file's own unchanged content", { unchanged: true }],
] as [string, Shape][]) {
  test(`still reported: ${name}`, () => {
    assert.ok(run(shape).some((c) => c === "G5:unexplained-revision" || c === "G4:no-provenance"));
  });
}

test("still reported: a second delete of the new file", () => {
  assert.deepEqual(run({ twice: true }), ["G4:unrequested-delete"]);
});
