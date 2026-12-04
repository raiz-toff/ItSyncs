/**
 * FR-073 with FR-030 (seed 4976, device B): a cold-start offer of the user's file was answered with
 * a conflict copy, the device adopted the local file as that copy and moved it to the copy's path
 * itself. The user then moved it on, so the device sends a move of the copy file, while the ledger
 * keeps the local file under the logical file it was saved in.
 *
 * Still reported: a copy the device did not move the file to, a move of the user's made before the
 * device adopted the copy, a move to another path, one made on another device, and a move sent
 * before the user made it.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { A, B, C1, C2, file, op, P, path, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const COPY = path("notes/a-copy.md");
const Q = path("notes/q.md");
const R = path("notes/r.md");

interface Shape {
  readonly adopts?: boolean;
  /** The user's move: after the device's own (the default), before it, or after the send. */
  readonly userMoves?: "after" | "before" | "late" | "never";
  readonly by?: typeof A;
  readonly sentTo?: typeof Q;
}

function run(shape: Shape): string[] {
  const w = new World();
  const when = shape.userMoves ?? "after";
  const save = (at: typeof P): void => {
    w.ledger.recordUserSave({
      device: A,
      path: at,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
  };
  const userMoves = (from: typeof P): void => {
    const device = shape.by ?? A;
    w.ledger.recordUserMove({ device, fromPath: from, toPath: Q, leavesSyncedSet: false });
  };
  save(P);
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OO"),
    kind: "reconcile-offer",
    file: null,
    path: P,
    base: null,
    contentHash: C2,
  });
  w.commit({ op: "OO", rev: "RG", kind: "conflict-copy", hash: C2, file: G, path: COPY });
  w.decide(A, "OO", "reconcile-offer", "conflict-copy", {
    path: P,
    hash: C2,
    revisions: [rev("RG")],
  });
  w.acknowledge(A, "OO", "conflict-copy", rev("RG"), C2);
  if (when === "before") {
    // Moved away and brought back, so the device still finds the file where it offered it.
    userMoves(P);
    w.ledger.recordUserMove({ device: A, fromPath: Q, toPath: P, leavesSyncedSet: false });
  }
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  if (shape.adopts !== false) {
    w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: COPY, contentHash: C2 });
  }
  if (when === "after") userMoves(shape.adopts === false ? P : COPY);
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OM"),
    kind: "move",
    file: G,
    path: shape.sentTo ?? Q,
    base: rev("RG"),
    contentHash: null,
  });
  if (when === "late") userMoves(COPY);
  return w.ledger.identity.findings.map((finding) => finding.clause);
}

describe("a move of the copy a device adopted after its cold-start offer (FR-073, seed 4976)", () => {
  test("the user's move of the file the device moved to the copy's path is the copy's move", () => {
    assert.deepEqual(run({}), []);
  });

  const reported = ["G4:no-provenance"];

  test("near miss: the device never moved the file to the copy's path", () => {
    assert.deepEqual(run({ adopts: false }), reported);
  });

  test("near miss: the user's move came before the device adopted the copy", () => {
    assert.deepEqual(run({ userMoves: "before" }), reported);
  });

  test("near miss: the user never moved it", () => {
    assert.deepEqual(run({ userMoves: "never" }), reported);
  });

  test("near miss: the user moved it only after the move was sent", () => {
    assert.deepEqual(run({ userMoves: "late" }), reported);
  });

  test("near miss: the move sent is to another path", () => {
    assert.deepEqual(run({ sentTo: R }), reported);
  });

  test("near miss: the user's move was made on another device", () => {
    assert.deepEqual(run({ by: B }), reported);
  });
});
