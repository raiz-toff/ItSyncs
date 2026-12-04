/**
 * FR-119 with FR-030 and decision F (user-choices seed 183, device A). The user moved F's file from P
 * to X, and A, which never took the move in, found it at X and queued a create of it there. The create
 * was sent, answered with a conflict copy G and acknowledged, so the local file at X is G. Then A
 * crashed and the move is judged never taken in. The file at X is G's, not another new one: what the
 * user saves and deletes there after the restart is an edit and a delete of G.
 *
 * Still reported: the same when the create was never acknowledged, carried another file's bytes or
 * named another path; the edit of G carrying a file the user started elsewhere; a delete of G for a
 * delete of that file; a second delete.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { VaultPath } from "@obsidockd/protocol";
import { A, C1, C2, C3, C4, F, file, op, P, path, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const Q = path("inbox-copy.md");
const X = path("archive/a.md");
const S = path("notes/s.md");
const RG = rev("RG");

interface Shape {
  readonly acknowledged?: boolean;
  /** The path the create names. */
  readonly createdAt?: VaultPath;
  /** Where the user saves and deletes after the restart. */
  readonly at?: VaultPath;
  readonly twice?: boolean;
}

function save(w: World, at: VaultPath, hash: typeof C2, prior: typeof C1 | null): void {
  w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: prior,
    priorLocalHash: prior,
  });
  w.ledger.recordVaultRead({ device: A, path: at, contentHash: hash });
}

function run(shape: Shape = {}): string[] {
  const { acknowledged = true, createdAt = X, at = X, twice = false } = shape;
  const w = new World();
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: X, leavesSyncedSet: false });
  save(w, X, C2, C1);
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OC"),
    contentHash: C2,
    target: { path: createdAt },
  });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OC"),
    kind: "create",
    file: null,
    path: createdAt,
    base: null,
    contentHash: C2,
  });
  w.commit({ op: "OC", rev: "RG", kind: "conflict-copy", hash: C2, file: G, path: Q });
  w.decide(A, "OC", "create", "conflict-copy", {
    hash: C2,
    revisions: [RG],
    file: F,
    path: createdAt,
  });
  if (acknowledged) w.acknowledge(A, "OC", "conflict-copy", RG, C2);
  save(w, S, C3, null);
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
  if (!acknowledged) w.acknowledge(A, "OC", "conflict-copy", RG, C2);
  save(w, at, C4, at === X ? C2 : C3);
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OE"),
    contentHash: C4,
    target: { file: G },
  });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: G,
    path: null,
    base: RG,
    contentHash: C4,
  });
  w.commit({ op: "OE", rev: "RG2", kind: "edit", hash: C4, file: G, path: Q });
  w.ledger.recordUserDelete({ device: A, path: at, localHash: C4 });
  w.ledger.recordPathOperationQueued({ device: A, files: [G], queued: [], kind: "delete" });
  for (const id of twice ? ["OD", "OD2"] : ["OD"]) {
    w.ledger.recordOperationSent({
      device: A,
      operationId: op(id),
      kind: "delete",
      file: G,
      path: null,
      base: rev("RG2"),
      contentHash: null,
    });
  }
  return w.ledger.identity.findings.map((f) => f.clause);
}

test("seed 183: the file there is the acknowledged copy's, saved and deleted on", () => {
  assert.deepEqual(run(), []);
});

for (const [name, shape] of [
  ["the copy was not acknowledged before the judgement", { acknowledged: false }],
  ["the edit carries another file, whose delete is sent", { at: S }],
] as [string, Shape][]) {
  test(`still reported: ${name}`, () => {
    const clauses = run(shape);
    assert.ok(clauses.includes("G3:conflicting-link"), JSON.stringify(clauses));
    assert.ok(clauses.includes("G4:unrequested-delete"), JSON.stringify(clauses));
  });
}

test("still reported: a second delete of the copy", () => {
  assert.deepEqual(run({ twice: true }), ["G4:unrequested-delete"]);
});

test("still reported: the create named another path", () => {
  assert.ok(run({ createdAt: Q }).includes("G4:no-provenance"));
});
