/**
 * Seeds 4613 (mixed, device B) and 5546 (recovery, device B): a device sends the content of the user's
 * kept file as a create or an offer; before the server commits it as a second server file G, the user
 * deletes the file and saves a new one at the path. The ledger follows the delete to G (decision AS).
 * The device binds the path to G; its check of the delete finds the new file there, so it queues no
 * delete (FR-130, decision BH) and records the new file as G's edit. The new file continues G's.
 *
 * Still reported: a check that found the path empty, no check at all, a delete of G the device
 * queued, a new file saved at another path, one saved at the path before the delete's file left it by
 * the device's own removal, and an edit of another server file.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { A, B, C1, C2, C3, C4, file, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const H = file("H");
const Q = path("archive/c.md");
const HP = path("daily/h.md");

interface Options {
  /** What the delete's check finds at the path, or that it is not made. */
  readonly check?: typeof C3 | null | "none";
  readonly deleteQueued?: boolean;
  readonly savedAt?: typeof P;
  readonly removedBy?: "user" | "machine";
  readonly edits?: typeof G;
}

function run({
  check = C3,
  deleteQueued = false,
  savedAt = P,
  removedBy = "user",
  edits = G,
}: Options = {}): string[] {
  const w = new World();
  w.delete(B, "OD", "R2", R1);
  // An unrelated file of device B's.
  w.ledger.recordUserSave({
    device: B,
    path: HP,
    contentHash: C4,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  w.ledger.recordVaultRead({ device: B, path: HP, contentHash: C4 });
  w.ledger.recordOperationSent({
    device: B,
    operationId: op("OH"),
    kind: "create",
    file: null,
    path: HP,
    base: null,
    contentHash: C4,
  });
  w.commit({ op: "OH", rev: "RH", kind: "create", hash: C4, file: H, path: HP });
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OC"),
    kind: "create",
    file: null,
    path: P,
    base: null,
    contentHash: C2,
  });
  if (removedBy === "user") w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
  else w.ledger.recordLocalRemoval(A, P);
  w.ledger.recordUserSave({
    device: A,
    path: savedAt,
    contentHash: C3,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  w.commit({ op: "OC", rev: "RG", kind: "create", hash: C2, file: G, path: P });
  w.acknowledge(A, "OC", "committed", rev("RG"), C2);
  if (check !== "none") w.ledger.recordVaultHash({ device: A, path: P, contentHash: check });
  if (deleteQueued)
    w.ledger.recordPathOperationQueued({ device: A, kind: "delete", files: [G], queued: [] });
  w.ledger.recordVaultRead({ device: A, path: savedAt, contentHash: C3 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OE"),
    contentHash: C3,
    target: { file: edits },
  });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: edits,
    path: null,
    base: rev("RG"),
    contentHash: C3,
  });
  return w.ledger.identity.findings.filter((f) => f.message.includes("OE")).map((f) => f.clause);
}

test("seeds 4613, 5546: the file saved where the followed delete's check found it is the new file's", () => {
  assert.deepEqual(run(), []);
});

for (const [name, options] of [
  ["the check found the path empty", { check: null }],
  ["the device made no check", { check: "none" }],
  ["the device queued a delete of the new file", { deleteQueued: true }],
  ["the new file is at another path", { savedAt: Q }],
  ["the edit names another server file", { edits: H }],
] as const) {
  test(`still reported: ${name}`, () => {
    assert.deepEqual(run(options), ["G3:conflicting-link"]);
  });
}

test("still reported: the device itself removed the first file, so nothing explains its create", () => {
  assert.deepEqual(run({ removedBy: "machine" }), ["G3:unknown-target"]);
});
