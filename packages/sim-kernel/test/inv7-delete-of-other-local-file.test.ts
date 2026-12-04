/**
 * INV-7, INV-10 (checker audit A2 finding 1). The user's explicit delete of a file supersedes the
 * versions saved in it (spec INV-7, decisions E and F). A device can hold two local files that the
 * ledger keeps under one logical file, or under a file and the file an unobserved move left of it:
 * the original and its adopted conflict copy (FR-030), or a file the user moved unobserved and the
 * same server file fetched again at the old path. The audit's tests hold that a delete of the
 * OTHER local file no longer supersedes a save (`removedLocalFileOf`). These are the cases next to
 * them that must still be exempt: the user deleted the very file the save was made in.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash } from "@obsidockd/protocol";
import type { UserSave } from "#src/ghost/ledger.js";
import { checkInv7 } from "#src/invariants/device.js";
import { userDeleteBetween, versionLossExempt } from "#src/invariants/shared.js";
import {
  A,
  B,
  C1,
  C2,
  C3,
  C4,
  F,
  file,
  op,
  P,
  path,
  R1,
  rev,
  World,
} from "./invariant-fixtures.js";

const G = file("G");
const Q = path("notes/a-copy.md");
const X = path("notes/x.md");
const RG1 = rev("RG1");

/** A's C2 ends as copy G at Q; A moves its file there and fetches F's current C3 at P. */
function adopted(w: World): void {
  w.userEdit(A, "O2", C2, R1, C1);
  w.edit(B, "OB", "R2", C3, R1, C1);
  w.decide(A, "O2", "edit", "stale", { base: R1, hash: C2 });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("O3"),
    kind: "conflict-copy",
    file: F,
    path: null,
    base: R1,
    contentHash: C2,
  });
  w.commit({ op: "O3", rev: "RG1", kind: "conflict-copy", hash: C2, file: G, path: Q });
  w.decide(A, "O3", "conflict-copy", "conflict-copy", { base: R1, hash: C2, revisions: [RG1] });
  w.acknowledge(A, "O3", "conflict-copy", RG1, C2);
  w.ledger.recordLocalMove({ device: A, fromPath: P, toPath: Q, contentHash: C2 });
  w.ledger.recordDelivery({ device: A, file: F, revision: rev("R2"), path: P });
  w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C3 });
}

/** A is down; the user moves the file P to Q, never taken in; A restarts and fetches F again at P. */
function movedUnobservedAndFetchedAgain(w: World): void {
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
  w.ledger.recordDelivery({ device: A, file: F, revision: R1, path: P });
  w.ledger.recordLocalWrite({ device: A, path: P, contentHash: C1 });
}

function save(w: World, at: typeof P, hash: ContentHash, from: ContentHash): UserSave {
  return w.ledger.recordUserSave({
    device: A,
    path: at,
    contentHash: hash,
    derivedFromHash: from,
    priorLocalHash: from,
  });
}

function inv7About(w: World, hash: ContentHash): string[] {
  return checkInv7(w.state, w.ledger)
    .filter((f) => f.message.includes(hash))
    .map((f) => f.clause);
}

describe("INV-7: the user's delete of the file a save was made in still supersedes it", () => {
  test("near miss: a save in the adopted copy at Q, then the user deletes the copy at Q", () => {
    const w = new World();
    adopted(w);
    const lost = save(w, Q, C4, C2);
    w.ledger.recordUserDelete({ device: A, path: Q, localHash: C4 });
    w.syncDevices();
    assert.notEqual(userDeleteBetween(w.ledger, lost, lost.at, Number.POSITIVE_INFINITY), null);
    assert.equal(versionLossExempt(w.state, w.ledger, lost), true);
    assert.deepEqual(inv7About(w, C4), []);
  });

  test("near miss: a save in the original at P, then the user deletes the original at P", () => {
    const w = new World();
    adopted(w);
    const lost = save(w, P, C4, C3);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C4 });
    w.syncDevices();
    assert.notEqual(userDeleteBetween(w.ledger, lost, lost.at, Number.POSITIVE_INFINITY), null);
    assert.equal(versionLossExempt(w.state, w.ledger, lost), true);
    assert.deepEqual(inv7About(w, C4), []);
  });

  test("near miss: the user renames the copy to X and deletes it there", () => {
    const w = new World();
    adopted(w);
    const lost = save(w, Q, C4, C2);
    w.ledger.recordUserMove({ device: A, fromPath: Q, toPath: X, leavesSyncedSet: false });
    w.ledger.recordUserDelete({ device: A, path: X, localHash: C4 });
    w.syncDevices();
    assert.equal(versionLossExempt(w.state, w.ledger, lost), true);
    assert.deepEqual(inv7About(w, C4), []);
  });

  test("near miss: a save at P after the file was fetched again there, then the user deletes it at P", () => {
    const w = new World();
    movedUnobservedAndFetchedAgain(w);
    const lost = save(w, P, C2, C1);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
    w.syncDevices();
    assert.notEqual(userDeleteBetween(w.ledger, lost, lost.at, Number.POSITIVE_INFINITY), null);
    assert.equal(versionLossExempt(w.state, w.ledger, lost), true);
    assert.deepEqual(inv7About(w, C2), []);
  });

  test("near miss: a save in the file the unobserved move left at Q, then the user deletes it at Q", () => {
    const w = new World();
    movedUnobservedAndFetchedAgain(w);
    const lost = save(w, Q, C2, C1);
    w.ledger.recordUserDelete({ device: A, path: Q, localHash: C2 });
    w.syncDevices();
    assert.equal(versionLossExempt(w.state, w.ledger, lost), true);
    assert.deepEqual(inv7About(w, C2), []);
  });

  test("still owed: a save in the file at Q, and the user deletes the file fetched again at P", () => {
    const w = new World();
    movedUnobservedAndFetchedAgain(w);
    const lost = save(w, Q, C2, C1);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C2 });
    w.syncDevices();
    assert.equal(userDeleteBetween(w.ledger, lost, lost.at, Number.POSITIVE_INFINITY), null);
    assert.equal(versionLossExempt(w.state, w.ledger, lost), false);
    assert.ok(inv7About(w, C2).includes("unacknowledged-lost"));
  });
});
