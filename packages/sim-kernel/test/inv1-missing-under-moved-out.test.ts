/**
 * INV-1, FR-045 with FR-119 (user-choices seeds 411, 665 and 870): device A reports F missing at a path its
 * standing rule covers, and the user has since moved another file out of the synced set onto that path.
 * The bytes there are the other file's, so F's missing item explains the difference. A `download-again` of
 * F waits while they stand there: the device writes nothing over them.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkInv1 } from "#src/invariants/convergence.js";
import { A, C2, C3, F, P, path, World } from "./invariant-fixtures.js";

const Q = path("inbox.md");
const R = path("todo.md");

interface Shape {
  readonly rule?: "notes/" | "daily/" | null;
  readonly ruleLate?: boolean;
  readonly ended?: boolean;
  readonly leaves?: boolean;
  readonly to?: typeof P;
  readonly bytes?: typeof C2;
  readonly item?: boolean;
  readonly cause?: boolean;
  readonly chosen?: boolean;
  readonly gone?: boolean;
  readonly reconcile?: boolean;
}

function content(shape: Shape = {}): number {
  const { rule = "notes/", ruleLate = false, ended = false, leaves = true, to = P } = shape;
  const {
    bytes = C2,
    item = true,
    cause = true,
    chosen = false,
    gone = false,
    reconcile = false,
  } = shape;
  const w = new World();
  const begin = () =>
    rule === null ? null : w.ledger.recordSelectiveSyncRule({ device: A, pathRule: rule });
  if (cause) w.ledger.recordScriptedDisappearance({ device: A, path: P, file: F });
  w.ledger.recordUserSave({
    device: A,
    path: Q,
    contentHash: C2,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  if (reconcile) w.ledger.recordReconcileStarted(A);
  let began = ruleLate ? null : begin();
  w.ledger.recordUserMove({
    device: A,
    fromPath: Q,
    toPath: to,
    leavesSyncedSet: leaves,
    localHash: C2,
  });
  if (ruleLate) began = begin();
  if (chosen) w.ledger.recordDownloadAgainChoice({ device: A, file: F });
  if (gone) w.ledger.recordUserMove({ device: A, fromPath: to, toPath: R, leavesSyncedSet: false });
  if (ended && began !== null) w.ledger.endCause(began);
  const a = w.dev(A);
  a.files = [{ path: P, contentHash: bytes }];
  if (item) a.items.push({ kind: "missing", path: P, file: F, contentHash: null });
  return checkInv1(w.state, w.ledger).filter(
    (f) => f.clause === "device:content" && f.message.startsWith("device A"),
  ).length;
}

describe("INV-1: another file the user moved out of the synced set stands at a missing file's path", () => {
  test("the missing item explains the difference, also with a download again that waits", () => {
    assert.equal(content(), 0);
    assert.equal(content({ chosen: true }), 0);
  });

  test("user-choices seed 3: so it is when the move and the rule fell in one reconcile", () => {
    assert.equal(content({ ruleLate: true, reconcile: true }), 0);
  });

  test("user-choices seed 411: with no missing item, when the move fell in the reconcile the rule began in", () => {
    assert.equal(content({ item: false, reconcile: true }), 0);
    assert.equal(content({ item: false, reconcile: true, ruleLate: true }), 0);
  });

  test("still reported: that with a move inside the synced set, other bytes, or the rule ended", () => {
    for (const shape of [{ leaves: false }, { bytes: C3 }, { ended: true }, { rule: null }]) {
      assert.equal(content({ item: false, reconcile: true, ...shape }), 1);
    }
  });

  for (const [name, shape] of [
    ["no rule", { rule: null }],
    ["the rule covers another folder", { rule: "daily/" }],
    ["the rule began after the move", { ruleLate: true }],
    ["the rule has ended", { ended: true }],
    ["a move inside the synced set", { leaves: false }],
    ["a move to another path", { to: R }],
    ["other bytes there", { bytes: C3 }],
    ["no missing item", { item: false }],
    ["a missing item with no cause", { cause: false }],
    ["a download again once the other file is gone", { chosen: true, gone: true }],
  ] as [string, Shape][]) {
    test(`still reported: ${name}`, () => {
      assert.equal(content(shape), 1);
    });
  }
});
