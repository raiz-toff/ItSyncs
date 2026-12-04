/**
 * INV-1, FR-045 (seed 5658 at 140 actions, high-sequence, device A). While the device is down the user
 * saves a new file at daily/b.md, moves it to daily/c.md, and excludes daily/. The device starts under
 * the rule, so it first meets the file inside a folder it excludes and rightly sends nothing. The save
 * explains the unbound file where the user's own move took it, as it would where it was saved.
 *
 * Still reported: the device recorded the file before the rule; no move, another file's move and a move
 * elsewhere; another device's save; other bytes there; no rule; and a rule of another folder.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkInv1 } from "#src/invariants/convergence.js";
import { A, B, C2, C3, op, path, World } from "./invariant-fixtures.js";

const D = path("daily/b.md");
const E = path("daily/c.md");
const OTHER = path("daily/d.md");

interface Shape {
  readonly recorded?: boolean;
  readonly moves?: "file" | "none" | "other" | "elsewhere";
  readonly by?: typeof A;
  readonly local?: typeof C2;
  readonly rule?: string | null;
}

function reported(shape: Shape = {}): number {
  const { recorded = false, moves = "file", by = A, local = C2, rule = "daily/" } = shape;
  const w = new World();
  for (const at of moves === "other" ? [D, OTHER] : [D]) {
    w.ledger.recordUserSave({
      device: by,
      path: at,
      contentHash: at === D ? C2 : C3,
      derivedFromHash: null,
      priorLocalHash: null,
    });
  }
  if (recorded) {
    w.ledger.recordVaultRead({ device: A, path: D, contentHash: C2 });
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("OC"),
      contentHash: C2,
      target: { path: D },
    });
  }
  if (moves !== "none") {
    w.ledger.recordUserMove({
      device: by,
      fromPath: moves === "other" ? OTHER : D,
      toPath: moves === "elsewhere" ? OTHER : E,
      leavesSyncedSet: false,
    });
  }
  if (rule !== null) w.ledger.recordSelectiveSyncRule({ device: A, pathRule: rule });
  w.dev(A).files.push({ path: E, contentHash: local });
  return checkInv1(w.state, w.ledger).filter((f) => f.clause === "device:unbound-local").length;
}

test("seed 5658: a new file moved on before the rule, first met under it, is explained", () => {
  assert.equal(reported(), 0);
});

test("still reported: the device had recorded the file when the rule began", () => {
  assert.equal(reported({ recorded: true }), 1);
});

test("still reported: no move, another file's move, and a move elsewhere", () => {
  assert.equal(reported({ moves: "none" }), 1);
  assert.equal(reported({ moves: "other" }), 1);
  assert.equal(reported({ moves: "elsewhere" }), 1);
});

test("still reported: another device's save and move", () => {
  assert.equal(reported({ by: B }), 1);
});

test("still reported: other bytes stand there", () => {
  assert.equal(reported({ local: C3 }), 1);
});

test("still reported: no rule covers the path", () => {
  assert.equal(reported({ rule: null }), 1);
  assert.equal(reported({ rule: "notes/" }), 1);
});
