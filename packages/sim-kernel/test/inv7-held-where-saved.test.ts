/**
 * INV-7 (seeds 858 and 446 at 20 actions, 2026-11-22): the file the user saved in stays at the
 * save's path when a machine's move (a conflict copy moving the local file to the copy's path,
 * FR-030) or a download of the same logical file elsewhere moves the ledger's `pathOf` away from
 * it. The version is still held there, and a latest version kept there for a recorded cause is
 * still kept. Other bytes at that path, or no cause, are still reported.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash } from "@obsidockd/protocol";
import { checkRunInvariants } from "#src/invariants/index.js";
import { A, C1, C2, C3, F, P, path, R1, World } from "./invariant-fixtures.js";

const Q = path("archive/a.md");

describe("INV-7: the save stays held where the user made it", () => {
  /**
   * A's conflict copy moved its local file from P to Q (a machine's move), the user saved Q, then
   * the device downloaded F's current bytes to P again, so `pathOf` names P.
   */
  const savedAfterMachineMove = (atQ: ContentHash, quiescent: boolean) => {
    const w = new World();
    w.state.quiescent = quiescent;
    w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: Q, contentHash: C1 });
    const saved = w.ledger.recordUserSave({
      device: A,
      path: Q,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    w.ledger.recordDelivery({ device: A, file: F, revision: R1, path: P });
    w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C1 });
    assert.equal(w.ledger.identity.pathOf(saved.logical, A), P);
    w.dev(A).files.push({ path: Q, contentHash: atQ });
    return w;
  };
  const lost = (w: World) =>
    checkRunInvariants(w.state, w.ledger).filter((f) => f.clause === "unacknowledged-lost");

  test("a save still in the file at its path is held, though pathOf names the other path", () => {
    assert.deepEqual(lost(savedAfterMachineMove(C2, false)), []);
  });

  test("still reported: the file at the save's path holds other bytes", () => {
    assert.equal(lost(savedAfterMachineMove(C3, false)).length, 1);
  });

  /** The user moved F into excluded folder `x/` and saved it there; a reconcile downloaded F to P. */
  const savedInExcluded = (rule: boolean) => {
    const w = new World();
    const X = path("x/a.md");
    if (rule) w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "x/" });
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: X, leavesSyncedSet: true });
    w.ledger.recordUserSave({
      device: A,
      path: X,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    w.ledger.recordDelivery({ device: A, file: F, revision: R1, path: P });
    w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C1 });
    w.dev(A).files.push({ path: X, contentHash: C2 });
    return checkRunInvariants(w.state, w.ledger).filter((f) => f.clause === "latest-at-quiescence");
  };

  test("a latest version kept in an excluded folder is held for its recorded cause", () => {
    assert.deepEqual(savedInExcluded(true), []);
  });

  test("still reported: the same file with no selective-sync rule", () => {
    assert.equal(savedInExcluded(false).length, 1);
  });
});
