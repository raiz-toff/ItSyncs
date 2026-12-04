/**
 * Decision T (2026-11-23; seeds 177, 57, 367 for INV-7 and 127, 217, 437, 747, 167, 457, 647 for
 * INV-10). Restoring an older server store removes revisions no machine chose to remove. INV-2
 * already says what is owed afterwards: a device that held the removed content at the rollback, in
 * a local file or its queue, must offer it again, and a holder is released only when the user
 * overwrote or deleted that content before the device offered it, or a fault destroyed that
 * device's store. INV-7's latest version and INV-10's diverged versions and conflict copies follow
 * the same rules.
 *
 * Still reported: a holder that remains with the content not reachable, a version no rollback
 * removed, a rollback that took the bytes only from an unrelated file, and a rollback from before
 * the version existed.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { VaultPath } from "@obsidockd/protocol";
import { checkInv2, checkInv10 } from "#src/invariants/convergence.js";
import { checkInv7 } from "#src/invariants/device.js";
import type { InvariantFinding } from "#src/invariants/types.js";
import { A, C1, C2, file, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const Q = path("archive/a.md");
const COPY = path("notes/a-copy.md");

type Holder = { device: string; path: VaultPath | null; inQueue: boolean };

function latest(findings: readonly InvariantFinding[]): InvariantFinding[] {
  return findings.filter((f) => f.clause === "latest-at-quiescence" && f.message.includes(C2));
}

function divergedLost(findings: readonly InvariantFinding[]): InvariantFinding[] {
  return findings.filter((f) => f.clause === "diverged-version" && f.message.includes(C2));
}

/** The server no longer holds C2 anywhere, as after a restore of an older store. */
function dropFromServer(w: World): void {
  w.state.server.revisions = w.state.server.revisions.filter((r) => r.contentHash !== C2);
  w.state.server.blobs = w.state.server.blobs.filter((b) => b.contentHash !== C2);
}

function rollback(w: World, removed: readonly string[], holders: readonly Holder[]): void {
  dropFromServer(w);
  w.ledger.recordRollback({
    removedRevisions: removed.map(rev),
    removedHashes: [{ contentHash: C2, holders }],
    removedUndoPoints: [],
  });
}

/** A's reconcile offers C2 again and the server commits it as a new file G at Q. */
function offeredAgain(w: World): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("O9"),
    kind: "reconcile-offer",
    file: null,
    path: Q,
    base: null,
    contentHash: C2,
  });
  w.commit({ op: "O9", rev: "R9", kind: "create", hash: C2, file: G, path: Q });
  w.ledger.recordReconcileFinished(A);
}

describe("INV-7 decision T: the latest version after a restore of an older server store", () => {
  /** A's edit C2 of F was committed and acknowledged; A's local file went back to C1 since. */
  function acknowledgedLatest(): World {
    const w = new World();
    w.edit(A, "O2", "R2", C2, R1, C1);
    return w;
  }

  test("no device held it at the rollback: nothing can bring it back, nothing is owed", () => {
    const w = acknowledgedLatest();
    rollback(w, ["R2"], []);
    assert.deepEqual(latest(checkInv7(w.state, w.ledger)), []);
    assert.deepEqual(checkInv2(w.state, w.ledger), []);
  });

  test("a holder the user released by overwriting the content is no holder", () => {
    const w = acknowledgedLatest();
    rollback(w, ["R2"], [{ device: "B", path: P, inQueue: false }]);
    w.ledger.recordUserSave({
      device: "B",
      path: P,
      contentHash: C1,
      derivedFromHash: C2,
      priorLocalHash: C2,
    });
    assert.deepEqual(latest(checkInv7(w.state, w.ledger)), []);
  });

  test("a holder offered it again: reachable on the file its offer created", () => {
    const w = acknowledgedLatest();
    rollback(w, ["R2"], [{ device: A, path: P, inQueue: false }]);
    offeredAgain(w);
    assert.deepEqual(latest(checkInv7(w.state, w.ledger)), []);
    assert.deepEqual(checkInv2(w.state, w.ledger), []);
  });

  test("still reported: a holder remains and the content is not reachable", () => {
    const w = acknowledgedLatest();
    rollback(w, ["R2"], [{ device: A, path: P, inQueue: false }]);
    assert.equal(latest(checkInv7(w.state, w.ledger)).length, 1);
    assert.ok(checkInv2(w.state, w.ledger).some((f) => f.clause === "rollback-holder"));
  });

  test("still reported: the version is gone from the server and no rollback removed it", () => {
    const w = acknowledgedLatest();
    dropFromServer(w);
    assert.equal(latest(checkInv7(w.state, w.ledger)).length, 1);
  });

  test("still reported: the rollback took these bytes only from an unrelated file", () => {
    const w = acknowledgedLatest();
    w.commit({ op: "OU", rev: "RU", kind: "create", hash: C2, file: G, path: Q });
    rollback(w, ["RU"], []);
    assert.equal(latest(checkInv7(w.state, w.ledger)).length, 1);
  });

  test("still reported: the rollback came before the version was saved", () => {
    const w = new World();
    w.commit({ op: "O0", rev: "R0", kind: "edit", hash: C2 });
    rollback(w, ["R0"], []);
    w.edit(A, "O2", "R2", C2, R1, C1);
    dropFromServer(w);
    assert.equal(latest(checkInv7(w.state, w.ledger)).length, 1);
  });
});

describe("INV-10 decision T: a diverged version or conflict copy after a restore of an older store", () => {
  /** A's C2 diverged and became a conflict copy G of F, which the result acknowledged. */
  function copyMade(): World {
    const w = new World();
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    w.sendConflictCopy(A, "OC", C2, R1);
    w.commit({
      op: "OC",
      rev: "RC",
      kind: "conflict-copy",
      hash: C2,
      file: G,
      path: COPY,
      outcome: "conflict-copy",
    });
    w.diverged(A, C2, "conflict");
    w.acknowledge(A, "OC", "conflict-copy", rev("RC"), C2);
    return w;
  }

  test("control: the copy is on the server, nothing is reported", () => {
    const w = copyMade();
    assert.deepEqual(divergedLost(checkInv10(w.state, w.ledger)), []);
  });

  test("no device held the copy at the rollback: nothing is owed", () => {
    const w = copyMade();
    rollback(w, ["RC"], []);
    assert.deepEqual(divergedLost(checkInv10(w.state, w.ledger)), []);
  });

  test("a holder offered it again: reachable on the file its offer created", () => {
    const w = copyMade();
    rollback(w, ["RC"], [{ device: A, path: COPY, inQueue: false }]);
    offeredAgain(w);
    assert.deepEqual(divergedLost(checkInv10(w.state, w.ledger)), []);
  });

  test("still reported: a holder remains and the copy is not reachable", () => {
    const w = copyMade();
    rollback(w, ["RC"], [{ device: A, path: COPY, inQueue: false }]);
    assert.equal(divergedLost(checkInv10(w.state, w.ledger)).length, 1);
  });

  test("still reported: the copy is gone and no rollback removed it", () => {
    const w = copyMade();
    dropFromServer(w);
    assert.equal(divergedLost(checkInv10(w.state, w.ledger)).length, 1);
  });

  test("still reported: the rollback came before the version diverged", () => {
    const w = new World();
    w.commit({ op: "O0", rev: "R0", kind: "edit", hash: C2 });
    rollback(w, ["R0"], []);
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    w.diverged(A, C2, "conflict");
    assert.equal(divergedLost(checkInv10(w.state, w.ledger)).length, 1);
  });
});
