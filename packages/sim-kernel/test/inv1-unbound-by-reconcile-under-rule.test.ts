/**
 * INV-1, decisions I and M (user-choices seeds 49 and 691): a cold-start reconcile that began under a
 * standing rule ends device A's binding of F at Q, which the rule covers; the server has F at P. Content
 * the server has held stands at Q since before the reconcile, unbound, and nothing of it is owed.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkInv1 } from "#src/invariants/convergence.js";
import { A, B, C1, C2, C3, F, P, path, R1, rev, World } from "./invariant-fixtures.js";

const Q = path("archive/a.md");

interface Shape {
  readonly made?: "device" | "acknowledged save" | "unsent save";
  readonly rule?: "archive/" | "daily/";
  readonly ruleAfter?: boolean;
  readonly ruleInside?: boolean;
  readonly ended?: boolean;
  readonly reconcile?: typeof A | null;
  readonly arrives?: "before" | "after";
  readonly bytes?: typeof C1;
}

function unbound(shape: Shape = {}): number {
  const { made = "device", rule = "archive/", ruleAfter = false, ended = false } = shape;
  const { ruleInside = false } = shape;
  const { reconcile = A, arrives = "before", bytes } = shape;
  const w = new World();
  const put = () => {
    if (made === "device") {
      w.commit({ op: "OW", rev: "R2", kind: "edit", hash: C2, origin: "web" });
      w.ledger.recordDelivery({ device: A, file: F, revision: rev("R2"), path: P });
      w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C2 });
      w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: Q, contentHash: C2 });
      return;
    }
    w.userEdit(A, "OE", C2, R1, C1);
    if (made === "acknowledged save") w.commit({ op: "OE", rev: "R2", kind: "edit", hash: C2 });
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
  };
  const begin = () => w.ledger.recordSelectiveSyncRule({ device: A, pathRule: rule });
  if (arrives === "before") put();
  let cause = ruleAfter || ruleInside ? null : begin();
  if (reconcile !== null) w.ledger.recordReconcileStarted(reconcile);
  if (arrives === "after") put();
  if (ruleInside) cause = begin();
  if (reconcile !== null) w.ledger.recordReconcileFinished(reconcile);
  if (ruleAfter) cause = begin();
  if (ended && cause !== null) w.ledger.endCause(cause);
  w.syncDevices();
  w.dev(A).files.push({ path: Q, contentHash: bytes ?? C2 });
  return checkInv1(w.state, w.ledger).filter(
    (f) => f.clause === "device:unbound-local" && f.message.startsWith("device A"),
  ).length;
}

describe("a file a reconcile under a standing rule left unbound", () => {
  test("content the device wrote, and the user's acknowledged save, are explained", () => {
    assert.equal(unbound(), 0);
    assert.equal(unbound({ made: "acknowledged save" }), 0);
    assert.equal(unbound({ ruleInside: true }), 0, "the rule began in the reconcile (seed 898)");
  });

  for (const [name, shape] of [
    ["no reconcile", { reconcile: null }],
    ["another device's reconcile", { reconcile: B }],
    ["the rule began after the reconcile", { ruleAfter: true }],
    ["the rule has ended", { ended: true }],
    ["a rule for another folder", { rule: "daily/" }],
    ["a save the server never had", { made: "unsent save" }],
    [
      "the file came there after the reconcile began",
      { arrives: "after", made: "acknowledged save" },
    ],
    ["other bytes there", { bytes: C3 }],
  ] as [string, Shape][]) {
    test(`still reported: ${name}`, () => {
      assert.equal(unbound(shape), 1);
    });
  }
});
