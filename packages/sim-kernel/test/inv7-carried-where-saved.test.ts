/**
 * INV-7 under a standing rule (user-choices seeds 410, 606, 742, 896, 925 and 999). The version still lies
 * where the user saved it, at a path the rule covers, in a file the ledger has meanwhile given an identity
 * of its own (the file left the synced set, or an unobserved move left it). It is held there as the same
 * file would be.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkInv7 } from "#src/invariants/device.js";
import { A, C1, C2, C3, F, P, path, World } from "./invariant-fixtures.js";

const Q = path("archive/a.md");

interface Shape {
  readonly rule?: "notes/" | "archive/" | null;
  readonly ended?: boolean;
  readonly bytes?: typeof C2 | null;
  readonly movedOn?: boolean;
}

function lost(shape: Shape = {}): number {
  const { rule = "notes/", ended = false, bytes = C2 } = shape;
  const { movedOn = false } = shape;
  const w = new World();
  const cause =
    rule === null ? null : w.ledger.recordSelectiveSyncRule({ device: A, pathRule: rule });
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  const logical = w.ledger.identity.linkOf(F);
  assert.ok(logical !== null);
  const left = w.ledger.identity.leftSyncedSet(A, logical, 500 as never);
  assert.notEqual(left?.logical, logical, "the local file is one of its own from here on");
  if (movedOn) {
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
  }
  if (ended && cause !== null) w.ledger.endCause(cause);
  w.dev(A).files = bytes === null ? [] : [{ path: P, contentHash: bytes }];
  return checkInv7(w.state, w.ledger).filter(
    (f) => f.clause === "latest-at-quiescence" && f.message.includes(C2),
  ).length;
}

describe("a version that lies where it was saved, under a rule, in a file of its own", () => {
  test("is held there", () => {
    assert.equal(lost(), 0);
  });

  for (const [name, shape] of [
    ["no rule", { rule: null }],
    ["a rule for another folder", { rule: "archive/" }],
    ["the rule has ended", { ended: true }],
    ["other bytes there", { bytes: C3 }],
    ["no file there", { bytes: null }],
    ["the ledger has the file elsewhere", { movedOn: true }],
  ] as [string, Shape][]) {
    test(`still reported: ${name}`, () => {
      assert.equal(lost(shape), 1);
    });
  }
});
