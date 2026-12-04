/**
 * G5 for FR-068 under owner decision P (2026-11-23, "keep it safe"; full-length seeds 996, 899, 1):
 * a device has queued work for a file, the user then deletes the file on that device, and a
 * cold-start reconcile discards the queued delete and offers the queued content. When no live file
 * is at the path any more (another device or the web moved or deleted the server's file), Table K
 * row 7 commits the offer as a new server file. The queued content is kept; the delete does not win.
 *
 * The rule is narrow. Still reported: the same revision with no queued work behind it, content that
 * is not the device's queued content, and a deleted file with nothing queued coming back.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, DeviceId, FileId, VaultPath } from "@obsidockd/protocol";
import { A, B, C1, C2, C3, F, file, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const G = file("G");
const Q = path("archive/a.md");

/** The user saves `hash` over F at P on `device`, and the device reads it. */
function saveAndRead(w: World, hash: ContentHash, from: ContentHash, device: DeviceId = A): void {
  w.ledger.recordUserSave({
    device,
    path: P,
    contentHash: hash,
    derivedFromHash: from,
    priorLocalHash: from,
  });
  w.ledger.recordVaultRead({ device, path: P, contentHash: hash });
}

function queueEdit(w: World, id: string, hash: ContentHash): void {
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op(id),
    contentHash: hash,
    target: { file: F },
  });
}

/** The web moves the server's F from P to Q, so no live file is at P. */
function movedAwayOnServer(w: World, hash: ContentHash = C1): void {
  w.commit({ op: "O-web", rev: "RM", kind: "move", hash, path: Q, origin: "web" });
}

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

/** Table K row 7: the offer is committed as brand-new server file G at P. */
function commitNew(w: World, id: string, hash: ContentHash): void {
  w.commit({ op: id, rev: "RG", kind: "create", hash, file: G, path: P });
}

function explained(w: World): boolean {
  return w.ledger.identity.explanationOf(rev("RG")) !== null;
}

function logicalOfF(w: World) {
  const logical = w.ledger.identity.linkOf(F);
  assert.ok(logical !== null);
  return w.ledger.identity.canonical(logical);
}

function inFamily(w: World, of: FileId, member: FileId): boolean {
  const logical = w.ledger.identity.linkOf(of);
  assert.ok(logical !== null);
  return w.ledger.identity.familyOf(logical).has(member);
}

describe("FR-068, owner decision P: queued work of a file the user then deleted is offered", () => {
  /** A queued an edit C2 of F; the server's F moved away; the user deleted the file on A. */
  const queuedThenDeleted = () => {
    const w = new World();
    saveAndRead(w, C2, C1);
    queueEdit(w, "OE", C2);
    movedAwayOnServer(w);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
    return w;
  };

  test("the reconcile offer of the queued content is a new file in the file's family", () => {
    const w = queuedThenDeleted();
    send(w, "OF", "reconcile-offer", P, C2, true);
    commitNew(w, "OF", C2);
    assert.ok(explained(w));
    assert.ok(inFamily(w, F, G));
  });

  test("the user deleted the file while the reconcile ran, before the offer was committed", () => {
    const w = new World();
    saveAndRead(w, C2, C1);
    queueEdit(w, "OE", C2);
    movedAwayOnServer(w);
    send(w, "OF", "reconcile-offer", P, C2, true);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
    commitNew(w, "OF", C2);
    assert.ok(explained(w));
    assert.ok(inFamily(w, F, G));
  });

  test("still reported: the same revision with no queued work behind it", () => {
    const w = new World();
    saveAndRead(w, C2, C1);
    movedAwayOnServer(w);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
    send(w, "OF", "reconcile-offer", P, C2, true);
    commitNew(w, "OF", C2);
    assert.equal(explained(w), false);
  });

  test("still reported: the queued work was acknowledged before the offer, none is behind it", () => {
    const w = new World();
    saveAndRead(w, C2, C1);
    queueEdit(w, "OE", C2);
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OE"),
      kind: "edit",
      file: F,
      path: P,
      base: R1,
      contentHash: C2,
    });
    w.commit({ op: "OE", rev: "R2", kind: "edit", hash: C2 });
    w.acknowledge(A, "OE", "committed", rev("R2"), C2);
    movedAwayOnServer(w, C2);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
    send(w, "OF", "reconcile-offer", P, C2, true);
    commitNew(w, "OF", C2);
    assert.equal(explained(w), false);
  });

  test("the queued work was answered `stale` and waits to be resolved: it is still queued", () => {
    const w = new World();
    saveAndRead(w, C2, C1);
    queueEdit(w, "OE", C2);
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OE"),
      kind: "edit",
      file: F,
      path: P,
      base: R1,
      contentHash: C2,
    });
    movedAwayOnServer(w);
    w.acknowledge(A, "OE", "stale", rev("RM"), C2, { revisionHash: C1 });
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
    send(w, "OF", "reconcile-offer", P, C2, true);
    commitNew(w, "OF", C2);
    assert.ok(explained(w));
    assert.ok(inFamily(w, F, G));
  });

  test("still reported: content that is not the device's queued content", () => {
    const w = new World();
    saveAndRead(w, C2, C1);
    queueEdit(w, "OE", C2);
    saveAndRead(w, C3, C2);
    movedAwayOnServer(w);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C3 });
    send(w, "OF", "reconcile-offer", P, C3, true);
    commitNew(w, "OF", C3);
    assert.equal(explained(w), false);
  });

  test("still reported: a file the user deleted with nothing queued coming back", () => {
    for (const fromQueuedOperation of [true, false]) {
      const w = new World();
      w.ledger.recordVaultRead({ device: A, path: P, contentHash: C1 });
      movedAwayOnServer(w);
      w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
      send(w, "OF", "reconcile-offer", P, C1, fromQueuedOperation);
      commitNew(w, "OF", C1);
      assert.equal(explained(w), false, `fromQueuedOperation=${fromQueuedOperation}`);
    }
  });

  test("still reported: the same offer not marked as coming from a queued operation", () => {
    const w = queuedThenDeleted();
    send(w, "OF", "reconcile-offer", P, C2, false);
    commitNew(w, "OF", C2);
    assert.equal(explained(w), false);
  });

  test("still reported: a plain create of the queued content after the delete", () => {
    const w = queuedThenDeleted();
    send(w, "OC", "create", P, C2);
    commitNew(w, "OC", C2);
    assert.equal(explained(w), false);
  });

  test("still reported: the user deleted the file on another device only", () => {
    const w = new World();
    saveAndRead(w, C2, C1);
    queueEdit(w, "OE", C2);
    movedAwayOnServer(w);
    w.ledger.recordUserDelete({ device: B, path: P, localHash: C1 });
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
    send(w, "OF", "reconcile-offer", P, C2, true);
    commitNew(w, "OF", C2);
    assert.equal(explained(w), false);
  });

  test("still reported: the user deleted the file only after the offer was committed", () => {
    const w = new World();
    saveAndRead(w, C2, C1);
    queueEdit(w, "OE", C2);
    movedAwayOnServer(w);
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
    send(w, "OF", "reconcile-offer", P, C2, true);
    commitNew(w, "OF", C2);
    w.ledger.recordUserDelete({ device: A, path: Q, localHash: C2 });
    assert.equal(explained(w), false);
  });
});

/**
 * Decision AB (2026-11-23, seed 680): decision P also covers a delete the user made while the
 * device was down, which the device never took in. It restarts with the queued work and no file,
 * and its reconcile offers the queued content.
 */
describe("FR-068, decision AB: the user deleted the file while the device was down", () => {
  function crash(w: World): void {
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.judgeUnobserved(A);
  }

  function restart(w: World): void {
    w.ledger.recordDeviceRestart(A);
    w.ledger.judgeUnobserved(A);
  }

  /** A queued an edit C2 of F and went down; the user deleted the file; the server's F moved away. */
  const queuedThenDeletedWhileDown = () => {
    const w = new World();
    saveAndRead(w, C2, C1);
    queueEdit(w, "OE", C2);
    movedAwayOnServer(w);
    crash(w);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
    restart(w);
    return w;
  };

  test("seed 680 shape: the reconcile offer of the queued content is a new file in the file's family", () => {
    const w = queuedThenDeletedWhileDown();
    const deleted = w.ledger.log.deletes.at(-1);
    assert.ok(deleted !== undefined && w.ledger.isUnobserved(deleted), "never taken in");
    send(w, "OF", "reconcile-offer", P, C2, true);
    commitNew(w, "OF", C2);
    assert.ok(explained(w));
    assert.ok(inFamily(w, F, G));
  });

  test("still reported: the same with no queued work behind the offer", () => {
    const w = new World();
    saveAndRead(w, C2, C1);
    movedAwayOnServer(w);
    crash(w);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
    restart(w);
    send(w, "OF", "reconcile-offer", P, C2, true);
    commitNew(w, "OF", C2);
    assert.equal(explained(w), false);
  });

  test("still reported: the same offer not marked as coming from a queued operation", () => {
    const w = queuedThenDeletedWhileDown();
    send(w, "OF", "reconcile-offer", P, C2, false);
    commitNew(w, "OF", C2);
    assert.equal(explained(w), false);
  });

  test("still reported: a plain create of the queued content after the delete", () => {
    const w = queuedThenDeletedWhileDown();
    send(w, "OC", "create", P, C2);
    commitNew(w, "OC", C2);
    assert.equal(explained(w), false);
  });

  test("still reported: content that is not the device's queued content", () => {
    const w = new World();
    saveAndRead(w, C2, C1);
    queueEdit(w, "OE", C2);
    saveAndRead(w, C3, C2);
    movedAwayOnServer(w);
    crash(w);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C3 });
    restart(w);
    send(w, "OF", "reconcile-offer", P, C3, true);
    commitNew(w, "OF", C3);
    assert.equal(explained(w), false);
  });

  test("still reported: the file was deleted while down on another device only", () => {
    const w = new World();
    saveAndRead(w, C2, C1);
    queueEdit(w, "OE", C2);
    movedAwayOnServer(w);
    w.ledger.recordDeviceCrash({ device: B });
    w.ledger.judgeUnobserved(B);
    w.ledger.recordUserDelete({ device: B, path: P, localHash: C1 });
    w.ledger.recordDeviceRestart(B);
    w.ledger.judgeUnobserved(B);
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
    send(w, "OF", "reconcile-offer", P, C2, true);
    commitNew(w, "OF", C2);
    assert.equal(explained(w), false);
  });
  test("still reported: a delete made while the device ran, which a crash kept it from taking in", () => {
    const w = new World();
    saveAndRead(w, C2, C1);
    queueEdit(w, "OE", C2);
    movedAwayOnServer(w);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
    crash(w);
    restart(w);
    const deleted = w.ledger.log.deletes.at(-1);
    assert.ok(deleted !== undefined && w.ledger.isUnobserved(deleted), "never taken in");
    send(w, "OF", "reconcile-offer", P, C2, true);
    commitNew(w, "OF", C2);
    assert.equal(explained(w), false);
  });
});

/**
 * Decision AB as extended on 2026-11-27 (FR-068, FR-136, FR-119; seed 709): decision P also covers a
 * delete the user made while the device was up that a crash discarded before the device took it in,
 * when the restarted device durably reports the file missing where the user deleted it.
 */
describe("FR-068, decision AB extended: a crash discarded the user's delete", () => {
  function crash(w: World, device: DeviceId = A): void {
    w.ledger.recordDeviceCrash({ device });
    w.ledger.judgeUnobserved(device);
  }

  function restart(w: World, device: DeviceId = A): void {
    w.ledger.recordDeviceRestart(device);
    w.ledger.judgeUnobserved(device);
  }

  /** A queued an edit C2 of F; the server's F moved away; the user deleted the file on A. */
  const queuedThenDeletedUp = () => {
    const w = new World();
    saveAndRead(w, C2, C1);
    queueEdit(w, "OE", C2);
    movedAwayOnServer(w);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
    return w;
  };

  /** The same, with the crash that discarded the delete and the missing item put after it. */
  const lostToCrash = () => {
    const w = queuedThenDeletedUp();
    crash(w);
    restart(w);
    w.ledger.noteMissingItem(A, F, P);
    return w;
  };

  function offer(w: World): void {
    send(w, "OF", "reconcile-offer", P, C2, true);
    commitNew(w, "OF", C2);
  }

  test("seed 709 shape: the reconcile offer of the queued content is a new file in the file's family", () => {
    const w = lostToCrash();
    const deleted = w.ledger.log.deletes.at(-1);
    assert.ok(deleted !== undefined && w.ledger.isUnobserved(deleted), "never taken in");
    // The reconcile rebuilds the store, so the item has ended when the offer is sent.
    w.ledger.noteMissingItem(A, F, null);
    offer(w);
    assert.ok(explained(w));
    assert.ok(inFamily(w, F, G));
  });

  test("still reported: the restarted device reported no missing file", () => {
    const w = queuedThenDeletedUp();
    crash(w);
    restart(w);
    offer(w);
    assert.equal(explained(w), false);
  });

  test("still reported: it reported the file missing at another path", () => {
    const w = queuedThenDeletedUp();
    crash(w);
    restart(w);
    w.ledger.noteMissingItem(A, F, Q);
    offer(w);
    assert.equal(explained(w), false);
  });

  test("still reported: it reported another file missing there", () => {
    const w = queuedThenDeletedUp();
    crash(w);
    restart(w);
    w.ledger.noteMissingItem(A, G, P);
    offer(w);
    assert.equal(explained(w), false);
  });

  test("still reported: the missing item was put before the restart", () => {
    const w = queuedThenDeletedUp();
    w.ledger.noteMissingItem(A, F, P);
    crash(w);
    restart(w);
    offer(w);
    assert.equal(explained(w), false);
  });

  test("still reported: the missing item was put only after the offer was committed", () => {
    const w = queuedThenDeletedUp();
    crash(w);
    restart(w);
    offer(w);
    w.ledger.noteMissingItem(A, F, P);
    assert.equal(explained(w), false);
  });

  test("still reported: another device crashed and reported the file missing", () => {
    const w = queuedThenDeletedUp();
    crash(w, B);
    restart(w, B);
    w.ledger.noteMissingItem(B, F, P);
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
    offer(w);
    assert.equal(
      w.ledger.userDeleteLostToCrashBetween(A, logicalOfF(w), 0, w.ledger.stamp()),
      false,
    );
  });

  test("still reported: no user delete stands behind the missing file", () => {
    const w = new World();
    saveAndRead(w, C2, C1);
    queueEdit(w, "OE", C2);
    movedAwayOnServer(w);
    crash(w);
    restart(w);
    w.ledger.noteMissingItem(A, F, P);
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
    offer(w);
    assert.equal(
      w.ledger.userDeleteLostToCrashBetween(A, logicalOfF(w), 0, w.ledger.stamp()),
      false,
    );
    assert.equal(explained(w), false);
  });

  test("still reported: the same with no queued work, other bytes, no queued mark, or a plain create", () => {
    const unqueued = new World();
    saveAndRead(unqueued, C2, C1);
    movedAwayOnServer(unqueued);
    unqueued.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
    crash(unqueued);
    restart(unqueued);
    unqueued.ledger.noteMissingItem(A, F, P);
    offer(unqueued);
    assert.equal(explained(unqueued), false, "no queued work");

    const bytes = lostToCrash();
    send(bytes, "OF", "reconcile-offer", P, C3, true);
    commitNew(bytes, "OF", C3);
    assert.equal(explained(bytes), false, "other bytes");

    const unmarked = lostToCrash();
    send(unmarked, "OF", "reconcile-offer", P, C2, false);
    commitNew(unmarked, "OF", C2);
    assert.equal(explained(unmarked), false, "not marked as queued");

    const create = lostToCrash();
    send(create, "OC", "create", P, C2);
    commitNew(create, "OC", C2);
    assert.equal(explained(create), false, "a plain create");
  });
});

/**
 * Decisions P and AC together (seed 303, mixed, 218 actions): the user deleted the file at a path a
 * selective-sync rule of the device excluded then. The device sends no delete for it (FR-045,
 * decision AC) and keeps the queued work, so the ledger judges the delete never taken in at the
 * device's next crash. After the rule ended, its reconcile offers the queued content, and the
 * delete does not win.
 */
describe("FR-068, decisions P and AC: the user deleted the file under the device's own exclusion", () => {
  function crashAndRestart(w: World): void {
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.judgeUnobserved(A);
    w.ledger.recordDeviceRestart(A);
    w.ledger.judgeUnobserved(A);
  }

  /** A queued an edit C2 of F; `device` excludes `folder`; the user deleted the file on A. */
  const queuedThenDeletedUnderRule = (device: DeviceId = A, folder = "notes/") => {
    const w = new World();
    saveAndRead(w, C2, C1);
    queueEdit(w, "OE", C2);
    const rule = w.ledger.recordSelectiveSyncRule({ device, pathRule: folder });
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
    movedAwayOnServer(w);
    crashAndRestart(w);
    w.ledger.endCause(rule);
    return w;
  };

  test("seed 303 shape: the reconcile offer of the queued content is a new file in the file's family", () => {
    const w = queuedThenDeletedUnderRule();
    const deleted = w.ledger.log.deletes.at(-1);
    assert.ok(deleted !== undefined && w.ledger.isUnobserved(deleted), "never taken in");
    send(w, "OF", "reconcile-offer", P, C2, true);
    commitNew(w, "OF", C2);
    assert.ok(explained(w));
    assert.ok(inFamily(w, F, G));
  });

  test("still reported: the same delete with no rule of the device covering the path", () => {
    const w = new World();
    saveAndRead(w, C2, C1);
    queueEdit(w, "OE", C2);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
    movedAwayOnServer(w);
    crashAndRestart(w);
    send(w, "OF", "reconcile-offer", P, C2, true);
    commitNew(w, "OF", C2);
    assert.equal(explained(w), false);
  });

  test("still reported: the rule was another device's", () => {
    const w = queuedThenDeletedUnderRule(B);
    send(w, "OF", "reconcile-offer", P, C2, true);
    commitNew(w, "OF", C2);
    assert.equal(explained(w), false);
  });

  test("still reported: the rule covered another folder", () => {
    const w = queuedThenDeletedUnderRule(A, "archive/");
    send(w, "OF", "reconcile-offer", P, C2, true);
    commitNew(w, "OF", C2);
    assert.equal(explained(w), false);
  });

  test("still reported: the rule had ended before the user deleted the file", () => {
    const w = new World();
    saveAndRead(w, C2, C1);
    queueEdit(w, "OE", C2);
    const rule = w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
    w.ledger.endCause(rule);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
    movedAwayOnServer(w);
    crashAndRestart(w);
    send(w, "OF", "reconcile-offer", P, C2, true);
    commitNew(w, "OF", C2);
    assert.equal(explained(w), false);
  });

  test("still reported: the same with no queued work behind the offer", () => {
    const w = new World();
    saveAndRead(w, C2, C1);
    w.ledger.recordSelectiveSyncRule({ device: A, pathRule: "notes/" });
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
    movedAwayOnServer(w);
    crashAndRestart(w);
    send(w, "OF", "reconcile-offer", P, C2, true);
    commitNew(w, "OF", C2);
    assert.equal(explained(w), false);
  });

  test("still reported: the same offer not marked as coming from a queued operation", () => {
    const w = queuedThenDeletedUnderRule();
    send(w, "OF", "reconcile-offer", P, C2, false);
    commitNew(w, "OF", C2);
    assert.equal(explained(w), false);
  });

  test("still reported: a plain create of the queued content after the delete", () => {
    const w = queuedThenDeletedUnderRule();
    send(w, "OC", "create", P, C2);
    commitNew(w, "OC", C2);
    assert.equal(explained(w), false);
  });
});
