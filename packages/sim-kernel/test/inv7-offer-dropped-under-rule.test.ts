/**
 * INV-7 (user-choices seed 459): a cold-start offer of a local file was sent and its content not uploaded yet. The
 * user saved over the file, deleted it, and excluded its folder in the same reconcile. The device drops the
 * offer: nothing from a folder the user excluded is sent. Owner ruling (user-choices seeds 372, 1): the same
 * where the user only saved over it, and the rule stood to the end of that reconcile.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkInv7 } from "#src/invariants/device.js";
import { A, C2, C3, file, op, path, World } from "./invariant-fixtures.js";

const N = path("notes/n.md");
const M = path("notes/m.md");

interface Shape {
  readonly rule?: "after" | "before the delete" | "other" | "none" | "after the reconcile";
  readonly deleted?: boolean;
  readonly queued?: boolean;
  readonly movedAway?: boolean;
  readonly ended?: boolean;
  /** The rule ended and one began again in the same reconcile; the device read something between. */
  readonly again?: "unseen" | "seen";
  /** The later save: over the offered version after the offer, before it, or of another new file. */
  readonly saved?: "after" | "before" | "other" | "none";
  /** Seed 2606: a save over the offered version made once the reconcile had finished. */
  readonly later?: "under the rule" | "over other bytes" | "after the rule ended";
  /** Seed 2606: the device had queued the version, and then: its store was destroyed, or not. */
  readonly queuedFirst?: "store lost" | "store kept";
  /** Seed 5076: the device had also sent that queue item: never answered with an outcome, or committed. */
  readonly sentFirst?: "unanswered" | "committed";
  /** Seed 4058: the user saved the version at another path and moved it here, the device down. */
  readonly movedHere?: boolean;
}

function lost(shape: Shape = {}): number {
  const { rule = "after", deleted = true, queued = false, saved = "after" } = shape;
  const w = new World();
  const save = (hash: typeof C2, from: typeof C2 | null) =>
    w.ledger.recordUserSave({
      device: A,
      path: N,
      contentHash: hash,
      derivedFromHash: from,
      priorLocalHash: from,
    });
  const begins = (pathRule = "notes/") => w.ledger.recordSelectiveSyncRule({ device: A, pathRule });
  if (shape.queuedFirst !== undefined) {
    save(C2, null);
    w.ledger.recordVaultRead({ device: A, path: N, contentHash: C2 });
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("OQ"),
      contentHash: C2,
      target: { path: N },
    });
    if (shape.sentFirst !== undefined) {
      w.ledger.recordOperationSent({
        device: A,
        operationId: op("OQ"),
        kind: "create",
        file: null,
        path: N,
        base: null,
        contentHash: C2,
      });
    }
    if (shape.sentFirst === "committed") {
      w.commit({ op: "OQ", rev: "RQ", kind: "create", hash: C2, file: file("Q"), path: N });
    }
    if (shape.queuedFirst === "store lost") {
      w.ledger.recordStoreDestroyed({
        device: A,
        localFiles: [{ path: N, contentHash: C2 }],
        storeHashes: [C2],
        serverDurableHashes: [],
      });
    }
  }
  w.ledger.recordReconcileStarted(A);
  if (shape.movedHere) {
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.recordUserSave({
      device: A,
      path: M,
      contentHash: C2,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    w.ledger.recordUserMove({ device: A, fromPath: M, toPath: N, leavesSyncedSet: false });
    w.ledger.recordDeviceRestart(A);
    w.ledger.judgeUnobserved(A);
  } else if (shape.queuedFirst === undefined) save(C2, null);
  if (saved === "before") {
    w.ledger.recordLocalRemoval(A, N);
    save(C3, null);
  }
  w.ledger.recordVaultRead({ device: A, path: N, contentHash: C2 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OO"),
    kind: "reconcile-offer",
    file: null,
    path: N,
    base: null,
    contentHash: C2,
    fromQueuedOperation: queued,
  });
  if (saved === "after") save(C3, C2);
  if (saved === "other") {
    w.ledger.recordLocalRemoval(A, N);
    save(C3, null);
  }
  if (rule === "before the delete") begins();
  if (deleted) w.ledger.recordUserDelete({ device: A, path: N, localHash: C3 });
  if (shape.movedAway) {
    w.ledger.recordUserMove({
      device: A,
      fromPath: N,
      toPath: path("notes/on.md"),
      leavesSyncedSet: false,
    });
  }
  if (rule === "after") begins();
  if (rule === "other") begins("daily/");
  if (shape.again !== undefined) {
    for (const cause of [...w.ledger.log.causes]) w.ledger.endCause(cause);
    if (shape.again === "seen") {
      w.ledger.recordVaultHash({ device: A, path: path("inbox.md"), contentHash: null });
    }
    begins();
  }
  if (shape.ended) for (const cause of [...w.ledger.log.causes]) w.ledger.endCause(cause);
  w.ledger.recordReconcileFinished(A);
  if (rule === "after the reconcile") begins();
  if (shape.later === "after the rule ended") {
    for (const cause of [...w.ledger.log.causes]) w.ledger.endCause(cause);
  }
  if (shape.later === "over other bytes") {
    w.ledger.recordLocalRemoval(A, N);
    save(C3, null);
  } else if (shape.later !== undefined) save(C3, C2);
  w.dev(A).files = [];
  w.state.server.revisions = w.state.server.revisions.filter((r) => r.contentHash !== C2);
  return checkInv7(w.state, w.ledger).filter(
    (f) => f.clause === "unacknowledged-lost" && f.message.includes(C2),
  ).length;
}

describe("an offer dropped because its folder was excluded", () => {
  test("leaves a version the user saved over and deleted before that unowed", () => {
    assert.equal(lost(), 0);
  });

  test("also when the user only saved over it there (owner ruling; user-choices seeds 372, 1)", () => {
    assert.equal(lost({ deleted: false }), 0);
  });

  test("also when the rule lapsed while the device did nothing (user-choices seed 1418)", () => {
    assert.equal(lost({ deleted: false, again: "unseen" }), 0);
  });

  test("also when the rule began first, or the user moved the file away (user-choices seeds 891, 1336)", () => {
    assert.equal(lost({ rule: "before the delete" }), 0);
    assert.equal(lost({ deleted: false, movedAway: true }), 0);
  });

  test("also when the user saved over it after the reconcile, the rule still standing (seed 2606)", () => {
    assert.equal(lost({ deleted: false, saved: "none", later: "under the rule" }), 0);
    assert.equal(
      lost({ deleted: false, saved: "none", later: "under the rule", queuedFirst: "store lost" }),
      0,
    );
  });

  test("also when the lost queue item had been sent and never answered (seed 5076)", () => {
    const shape: Shape = { deleted: false, movedAway: true, queuedFirst: "store lost" };
    assert.equal(lost({ ...shape, sentFirst: "unanswered" }), 0);
  });

  test("also where the user's move took the version before it was offered (seed 4058)", () => {
    assert.equal(lost({ movedHere: true, deleted: false, movedAway: true }), 0);
    assert.equal(lost({ movedHere: true }), 0);
  });

  for (const [name, shape] of [
    [
      "sent before, the store kept (seed 5076)",
      { deleted: false, movedAway: true, queuedFirst: "store kept", sentFirst: "unanswered" },
    ],
    [
      "sent before and committed, the store lost (seed 5076)",
      { deleted: false, movedAway: true, queuedFirst: "store lost", sentFirst: "committed" },
    ],
    [
      "moved here and taken away with no save over it (seed 4058)",
      { movedHere: true, deleted: false, movedAway: true, saved: "none" },
    ],
    [
      "moved here, another file started there and taken away (seed 4058)",
      { movedHere: true, deleted: false, movedAway: true, saved: "other" },
    ],
    [
      "moved here and saved over, the file there, the rule ended in the reconcile (seed 4058)",
      { movedHere: true, deleted: false, ended: true },
    ],
    ["moved here, no rule (seed 4058)", { movedHere: true, deleted: false, rule: "none" }],
    [
      "saved over after the reconcile only once the rule had ended (seed 2606)",
      { deleted: false, saved: "none", later: "after the rule ended" },
    ],
    [
      "other bytes saved there after the reconcile (seed 2606)",
      { deleted: false, saved: "none", later: "over other bytes" },
    ],
    [
      "queued before, the store kept (seed 2606)",
      { deleted: false, saved: "none", later: "under the rule", queuedFirst: "store kept" },
    ],
    ["no rule", { rule: "none" }],
    ["a rule for another folder", { rule: "other" }],
    ["the rule began after the reconcile", { rule: "after the reconcile" }],
    [
      "a rule the user ended in the same reconcile, the file there",
      { deleted: false, ended: true },
    ],
    ["a rule that lapsed while the device worked", { deleted: false, again: "seen" }],
    ["the user did not save over it since the offer", { deleted: false, saved: "before" }],
    ["another file was started there", { deleted: false, saved: "other" }],
    ["the offer was of queued work", { queued: true }],
  ] as [string, Shape][]) {
    test(`still reported: ${name}`, () => {
      assert.equal(lost(shape), 1);
    });
  }
});
