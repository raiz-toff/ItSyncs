/**
 * Decision F on a running device (FR-130; user-choices seed 1002). The user deletes F at P and saves a new file
 * there before the device's delete check runs: the check finds a file, so the device records the new file as
 * an edit of F. The user deleted the new file too, after the device read it and before the edit was queued.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { A, C1, C2, C3, F, op, P, R1, World } from "./invariant-fixtures.js";

interface Shape {
  readonly check?: "found" | "empty";
  readonly read?: "before the second delete" | "never";
  readonly savedAgain?: boolean;
}

function edited(shape: Shape = {}): string[] {
  const { check = "found", read = "before the second delete" } = shape;
  const w = new World();
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  const save = (hash: typeof C2) =>
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: hash,
      derivedFromHash: null,
      priorLocalHash: null,
    });
  save(C2);
  w.ledger.recordVaultHash({ device: A, path: P, contentHash: check === "found" ? C2 : null });
  if (read === "before the second delete") {
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  }
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
  if (shape.savedAgain) save(C3);
  const edit = { device: A, operationId: op("OE"), contentHash: C2, target: { file: F } };
  w.ledger.recordEditRecorded(edit);
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: F,
    path: P,
    base: R1,
    contentHash: C2,
  });
  return w.ledger.identity.findings.map((f) => f.clause);
}

describe("a new file saved over an unseen delete and deleted again", () => {
  test("is the edit of the file the device still binds there", () => {
    assert.deepEqual(edited(), []);
  });

  for (const [name, shape] of [
    ["the delete check found the path empty", { check: "empty" }],
    ["the device never read the new file there", { read: "never" }],
    ["the user saved another file there since", { savedAgain: true }],
  ] as [string, Shape][]) {
    test(`still reported: ${name}`, () => {
      assert.notDeepEqual(edited(shape), []);
    });
  }
});
