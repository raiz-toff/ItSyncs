/**
 * INV-7 under a standing rule (user-choices seed 1176). The device moved the local file of a save to the path
 * of the conflict copy its operation became, the user then excluded the folder, and the store was destroyed with
 * what the device had queued. The file lies there, unsent while the rule stands.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkInv7 } from "#src/invariants/device.js";
import { A, C1, C2, C3, P, path, World } from "./invariant-fixtures.js";

const COPY = path("notes/a-copy.md");

interface Shape {
  readonly rule?: "notes/" | "archive/" | null;
  readonly ended?: boolean;
  readonly bytes?: typeof C2 | null;
  readonly movedBytes?: typeof C2;
  readonly destroyed?: "after" | "before" | "never";
}

function lost(shape: Shape = {}): number {
  const { rule = "notes/", ended = false, bytes = C2, movedBytes = C2 } = shape;
  const { destroyed = "after" } = shape;
  const w = new World();
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: COPY, contentHash: movedBytes });
  const destroy = () =>
    w.ledger.recordStoreDestroyed({
      device: A,
      localFiles: [],
      storeHashes: [],
      serverDurableHashes: [],
    });
  if (destroyed === "before") destroy();
  const cause =
    rule === null ? null : w.ledger.recordSelectiveSyncRule({ device: A, pathRule: rule });
  if (destroyed === "after") destroy();
  if (ended && cause !== null) w.ledger.endCause(cause);
  w.dev(A).files = bytes === null ? [] : [{ path: COPY, contentHash: bytes }];
  return checkInv7(w.state, w.ledger).filter(
    (f) => f.clause === "latest-at-quiescence" && f.message.includes(C2),
  ).length;
}

describe("a version the device's own move took to a copy's path, under a rule", () => {
  test("is held there once the store was destroyed under the rule", () => {
    assert.equal(lost(), 0);
  });

  for (const [name, shape] of [
    ["no rule", { rule: null }],
    ["a rule for another folder", { rule: "archive/" }],
    ["the rule has ended", { ended: true }],
    ["the store never destroyed", { destroyed: "never" }],
    ["the store destroyed before the rule", { destroyed: "before" }],
    ["other bytes there", { bytes: C3 }],
    ["no file there", { bytes: null }],
    ["a move of other bytes", { movedBytes: C3 }],
  ] as [string, Shape][]) {
    test(`near miss: ${name}`, () => {
      assert.equal(lost(shape), 1);
    });
  }
});

describe("a version in a file the user moved, under a rule", () => {
  function moved(shape: { destroyed?: boolean; rule?: boolean; on?: boolean; bytes?: typeof C2 }) {
    const { destroyed = true, rule = true, on = false, bytes = C2 } = shape;
    const w = new World();
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: COPY, leavesSyncedSet: false });
    if (on) {
      w.ledger.recordUserMove({
        device: A,
        fromPath: COPY,
        toPath: path("daily/on.md"),
        leavesSyncedSet: false,
      });
    }
    if (rule) w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
    if (destroyed) {
      w.ledger.recordStoreDestroyed({
        device: A,
        localFiles: [],
        storeHashes: [],
        serverDurableHashes: [],
      });
    }
    w.dev(A).files = [{ path: COPY, contentHash: bytes }];
    return checkInv7(w.state, w.ledger).filter(
      (f) => f.clause === "latest-at-quiescence" && f.message.includes(C2),
    ).length;
  }

  test("is held there once the store was destroyed under the rule (user-choices seeds 76, 116)", () => {
    assert.equal(moved({}), 0);
  });

  test("near miss: no rule, the user moved it on, or other bytes there", () => {
    for (const shape of [{ rule: false }, { on: true }, { bytes: C3 }]) {
      assert.equal(moved(shape), 1, JSON.stringify(shape));
    }
  });
});
