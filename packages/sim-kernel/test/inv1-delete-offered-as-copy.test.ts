/**
 * INV-1, checker audit D finding 1, with FR-068 and FR-073 (user-choices seed 698). Device A's reconcile offer
 * of its local file at P, which the ledger keeps under F, was answered with a conflict copy K. The user
 * then deleted that file: the copy's, not F's. F waits for P behind another file's refused move.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkInv1 } from "#src/invariants/convergence.js";
import { A, B, C1, C2, C3, C4, F, file, op, P, path, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const K = file("K");
const G_OLD = path("notes/g-old.md");
const AT_K = path("notes/a-copy.md");

interface Shape {
  readonly outcome?: "conflict-copy" | "committed" | null;
  readonly deleted?: typeof C3;
  readonly late?: boolean;
  readonly by?: typeof A;
  readonly at?: typeof P;
}

function reported(shape: Shape = {}): number {
  const { outcome = "conflict-copy", deleted = C3, late = false, by = A, at = P } = shape;
  const w = new World();
  w.commit({ op: "OG", rev: "RG", kind: "create", hash: C2, file: G, path: G_OLD });
  w.syncDevices();
  w.ledger.recordSeedFile({ device: A, path: G_OLD, contentHash: C2 });
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C3,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  w.ledger.recordReconcileStarted(A);
  // So the rule for a file the device did not hold again (seed 686) explains none of these.
  w.ledger.recordContentStaged({ device: A, contentHash: C1 });
  w.ledger.recordVaultRead({ device: by, path: at, contentHash: C3 });
  w.ledger.recordOperationSent({
    device: by,
    operationId: op("OF"),
    kind: "reconcile-offer",
    file: null,
    path: at,
    base: null,
    contentHash: C3,
    fromQueuedOperation: false,
  });
  const answered = () => {
    if (outcome === null) return;
    const kind = outcome === "conflict-copy" ? "conflict-copy" : "create";
    w.commit({ op: "OF", rev: "RK", kind, hash: C3, file: K, path: AT_K });
    w.acknowledge(by, "OF", outcome, rev("RK"), C3);
  };
  if (!late) answered();
  if (deleted !== C3) {
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: deleted,
      derivedFromHash: C3,
      priorLocalHash: C3,
    });
  }
  w.ledger.recordUserDelete({ device: A, path: P, localHash: deleted });
  if (late) answered();
  w.ledger.recordUserMove({ device: A, fromPath: G_OLD, toPath: P, leavesSyncedSet: false });
  w.ledger.recordPathOperationQueued({ device: A, files: [G], queued: [], kind: "move" });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OM"),
    kind: "move",
    file: G,
    path: P,
    base: rev("RG"),
    contentHash: null,
  });
  w.decide(A, "OM", "move", "path-collision", { file: null, path: null });
  const a = w.dev(A);
  a.files = [{ path: P, contentHash: C2 }];
  a.bindings = [
    { file: G, path: P, baseHash: C2 },
    { file: F, path: P, baseHash: C1, unheld: true },
  ];
  a.items.push({ kind: "blocked", path: P, file: G, contentHash: null, targetPath: null });
  return checkInv1(w.state, w.ledger).filter(
    (f) => f.clause === "device:content" && f.message.startsWith("device A: file F "),
  ).length;
}

describe("a delete of a local file whose offer had become a conflict copy", () => {
  test("owes the file it was offered beside no delete", () => {
    assert.equal(reported(), 0);
  });

  for (const [name, shape] of [
    ["the offer was committed as a new file", { outcome: "committed" }],
    ["the offer was never answered", { outcome: null }],
    ["it was answered after the delete", { late: true }],
    ["the user deleted other bytes", { deleted: C4 }],
    ["another device's offer", { by: B }],
    ["an offer at another path", { at: G_OLD }],
  ] as [string, Shape][]) {
    test(`still reported: ${name}`, () => {
      assert.equal(reported(shape), 1);
    });
  }
});
