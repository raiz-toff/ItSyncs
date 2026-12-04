/**
 * G5 for the ways the spec lets a device's work start a second server file for the same
 * logical file (random seeds 9, 197, 577, 677, 927 and 951 at 20 actions, 2026-11-22):
 *
 * - FR-085: a rollback that removed the file whole leaves the device's copy as the only one (577).
 * - FR-068: a cold-start reconcile offers a queued create's or edit's bytes at the path the queued
 *   moves took the file to, and Table K row 7 commits them as a new file (677, 197, 927).
 * - Decision F: a file the device never saw at a path (it got there by an unobserved move) is not
 *   continued by a new file the user saves there after deleting it (seed 9).
 * - Table C row 4 for a web or API create issued while its path was empty (seed 951).
 *
 * Each rule is narrow; the near misses beside it are still reported.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, DeviceId, FileId, Seq, VaultPath } from "@obsidockd/protocol";
import {
  A,
  C1,
  C2,
  C3,
  C4,
  check,
  E1,
  F,
  file,
  op,
  P,
  path,
  rev,
  World,
} from "./invariant-fixtures.js";

const G = file("G");
const H = file("H");
const Q = path("archive/a.md");
const COPY = path("archive/a-copy.md");

function send(
  w: World,
  id: string,
  kind: "create" | "reconcile-offer",
  at: VaultPath,
  hash: ContentHash,
  fromQueuedOperation = false,
): void {
  w.ledger.recordOperationSent({
    device: A,
    operationId: op(id),
    kind,
    file: null,
    path: at,
    base: null,
    contentHash: hash,
    ...(kind === "reconcile-offer" ? { fromQueuedOperation } : {}),
  });
}

/** Commits brand-new server file G at `at` holding `hash` for operation `id`. */
function commitNew(w: World, id: string, at: VaultPath, hash: ContentHash): void {
  w.commit({ op: id, rev: "RG", kind: "create", hash, file: G, path: at });
}

function explained(w: World, revision = "RG"): boolean {
  return w.ledger.identity.explanationOf(rev(revision)) !== null;
}

function inFamily(w: World, of: FileId, member: FileId): boolean {
  const logical = w.ledger.identity.linkOf(of);
  assert.ok(logical !== null);
  return w.ledger.identity.familyOf(logical).has(member);
}

describe("FR-085: a rollback that removed the file whole", () => {
  const rolledBack = (removed: readonly string[]) => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2 });
    w.ledger.recordRollback({
      removedRevisions: removed.map(rev),
      removedHashes: [],
      removedUndoPoints: [],
    });
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C1 });
    send(w, "OC", "create", P, C1);
    commitNew(w, "OC", P, C1);
    return w;
  };

  test("a create of the device's copy starts a new server file in the file's family", () => {
    const w = rolledBack(["R1", "R2"]);
    assert.ok(explained(w));
    assert.ok(inFamily(w, F, G));
  });

  test("still reported: the rollback removed only a later revision, so the file still exists", () => {
    const w = rolledBack(["R2"]);
    assert.equal(explained(w), false);
  });
});

describe("FR-068: an offer of queued work at the path the queued moves took it to", () => {
  /** A queued an edit of F at P, then the user moved the file to Q and deleted it there. */
  const queuedMovedDeleted = () => {
    const w = new World();
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("OE"),
      contentHash: C2,
      target: { file: F },
    });
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
    w.ledger.recordUserDelete({ device: A, path: Q, localHash: C2 });
    return w;
  };

  test("a reconcile offer from the queued operation is a new file in the file's family", () => {
    const w = queuedMovedDeleted();
    send(w, "OF", "reconcile-offer", Q, C2, true);
    commitNew(w, "OF", Q, C2);
    assert.ok(explained(w));
    assert.ok(inFamily(w, F, G));
  });

  test("still reported: the same offer not marked as coming from a queued operation", () => {
    const w = queuedMovedDeleted();
    send(w, "OF", "reconcile-offer", Q, C2, false);
    commitNew(w, "OF", Q, C2);
    assert.equal(explained(w), false);
  });

  test("still reported: a plain create at that later path", () => {
    const w = queuedMovedDeleted();
    send(w, "OC", "create", Q, C2);
    commitNew(w, "OC", Q, C2);
    assert.equal(explained(w), false);
  });
});

describe("FR-068: an offer of queued work the user saved after moving the file (seed 62)", () => {
  /** The user moved F from P to Q on A, saved C2 there, then deleted it there. */
  const movedSavedDeleted = (queue = true) => {
    const w = new World();
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
    w.ledger.recordUserSave({
      device: A,
      path: Q,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C2 });
    if (queue) {
      w.ledger.recordEditRecorded({
        device: A,
        operationId: op("OE"),
        contentHash: C2,
        target: { file: F },
      });
    }
    w.ledger.recordUserDelete({ device: A, path: Q, localHash: C2 });
    return w;
  };

  test("a reconcile offer from the queued operation is a new file in the file's family", () => {
    const w = movedSavedDeleted();
    send(w, "OF", "reconcile-offer", Q, C2, true);
    commitNew(w, "OF", Q, C2);
    assert.ok(explained(w));
    assert.ok(inFamily(w, F, G));
  });

  test("still reported: the same offer not marked as coming from a queued operation", () => {
    const w = movedSavedDeleted();
    send(w, "OF", "reconcile-offer", Q, C2, false);
    commitNew(w, "OF", Q, C2);
    assert.equal(explained(w), false);
  });

  test("still reported: the save was never queued", () => {
    const w = movedSavedDeleted(false);
    send(w, "OF", "reconcile-offer", Q, C2, true);
    commitNew(w, "OF", Q, C2);
    assert.equal(explained(w), false);
  });

  test("still reported: a plain create at that path", () => {
    const w = movedSavedDeleted();
    send(w, "OC", "create", Q, C2);
    commitNew(w, "OC", Q, C2);
    assert.equal(explained(w), false);
  });
});

describe("decision F: a new file where a file the device never saw there was deleted", () => {
  const down = (w: World, device: DeviceId = A) => {
    w.ledger.recordDeviceCrash({ device });
    w.ledger.judgeUnobserved(device);
  };
  const up = (w: World, device: DeviceId = A) => {
    w.ledger.recordDeviceRestart(device);
    w.ledger.judgeUnobserved(device);
  };

  test("a file moved there unobserved: the new save is a new file, and its create explained", () => {
    const w = new World();
    down(w);
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
    w.ledger.recordUserDelete({ device: A, path: Q, localHash: C1 });
    const saved = w.ledger.recordUserSave({
      device: A,
      path: Q,
      contentHash: C2,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    up(w);
    assert.notEqual(w.ledger.identity.canonical(saved.logical), w.ledger.identity.linkOf(F));
    w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C2 });
    send(w, "OC", "create", Q, C2);
    commitNew(w, "OC", Q, C2);
    assert.ok(explained(w));
  });

  test("unchanged: a file deleted where the device saw it is continued by the new save", () => {
    const w = new World();
    down(w);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    const saved = w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C2,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    up(w);
    assert.equal(w.ledger.identity.canonical(saved.logical), w.ledger.identity.linkOf(F));
  });
});

describe("Table C row 4: a web or API create issued while its path was empty", () => {
  /** The API create of Q is issued; a device's file G reaches Q first; the create becomes a copy. */
  const copied = (hash: ContentHash, of: FileId) => {
    const w = new World();
    w.ledger.recordServerOriginChange({
      origin: "api",
      action: "create",
      path: Q,
      base: null,
      contentHash: C3,
      toPath: null,
    });
    w.commit({ op: "O-device", rev: "RG", kind: "create", hash: C2, file: G, path: Q });
    w.ledger.recordCommit({
      epoch: E1,
      seq: 500n as Seq,
      check: check("check-copy"),
      kind: "conflict-copy",
      operationId: op("O-api"),
      revisions: [
        {
          revisionId: rev("RH"),
          file: H,
          ordinal: 1,
          contentHash: hash,
          path: COPY,
          state: "live",
          origin: "api",
          role: "current",
          conflictCopyOf: of,
        },
      ],
      plainChangePaths: [COPY],
    });
    return w;
  };

  test("its bytes kept as a copy of the file now at its path are explained", () => {
    assert.ok(explained(copied(C3, G), "RH"));
  });

  test("still reported: other bytes", () => {
    assert.equal(explained(copied(C4, G), "RH"), false);
  });

  test("still reported: a copy of a file at another path", () => {
    assert.equal(explained(copied(C3, F), "RH"), false);
  });
});
