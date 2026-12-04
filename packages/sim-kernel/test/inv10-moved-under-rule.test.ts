/**
 * INV-10 with decision U (user-choices seed 426). The device's edit was answered stale, so its version diverged;
 * the user then moved the file out of the synced set under a standing rule, and a cold start discarded the
 * queue. The version lies in that local file, where INV-7 accepts it, so it is not lost.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { VaultPath } from "@obsidockd/protocol";
import { checkInv10 } from "#src/invariants/convergence.js";
import { A, C1, C2, C3, P, path, World } from "./invariant-fixtures.js";

const KEPT = path("private/a.md");
const ON = path("archive/a.md");

interface Shape {
  readonly rule?: string | null;
  readonly late?: boolean;
  readonly ended?: boolean;
  readonly leaves?: boolean;
  readonly at?: VaultPath | null;
  readonly bytes?: typeof C2;
  readonly on?: boolean;
}

function lost(shape: Shape = {}): number {
  const { rule = "private/", late = false, ended = false, leaves = true } = shape;
  const { at = KEPT, bytes = C2, on = false } = shape;
  const w = new World();
  const begin = () =>
    rule === null ? null : w.ledger.recordSelectiveSyncRule({ device: A, pathRule: rule });
  let cause = late ? null : begin();
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  w.diverged(A, C2, "stale");
  w.ledger.recordUserMove({
    device: A,
    fromPath: P,
    toPath: KEPT,
    leavesSyncedSet: leaves,
    localHash: leaves ? C2 : null,
  });
  if (late) cause = begin();
  if (on)
    w.ledger.recordUserMove({ device: A, fromPath: KEPT, toPath: ON, leavesSyncedSet: false });
  if (ended && cause !== null) w.ledger.endCause(cause);
  w.dev(A).files = [{ path: P, contentHash: C1 }];
  if (at !== null) w.dev(A).files.push({ path: at, contentHash: bytes });
  return checkInv10(w.state, w.ledger).filter(
    (f) => f.clause === "diverged-version" && f.message.includes(C2),
  ).length;
}

describe("a diverged version in a file moved out of the synced set", () => {
  test("is held there", () => {
    assert.equal(lost(), 0);
  });

  for (const [name, shape] of [
    ["no rule", { rule: null }],
    ["a rule for another folder", { rule: "daily/" }],
    ["the rule began after the move", { late: true }],
    ["the rule has ended", { ended: true }],
    ["a move inside the synced set", { leaves: false }],
    ["no file there", { at: null }],
    ["other bytes there", { bytes: C3 }],
    ["moved on from there", { on: true }],
  ] as [string, Shape][]) {
    test(`still reported: ${name}`, () => {
      assert.equal(lost(shape), 1);
    });
  }
});
