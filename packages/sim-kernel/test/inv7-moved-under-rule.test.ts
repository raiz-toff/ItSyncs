/**
 * Decision U (2026-11-23, seed 927 at 20 actions, restore profile; decision M family). The device's
 * own selective-sync rule excludes a folder. The user saves a synced file and moves it into that
 * folder. From that move on the file is local only (FR-045): the device queues a delete of the
 * file's server file. A restore of the server then forces a cold start, which discards the delete
 * unsent (FR-068). The file stays in the excluded folder, local and unsynced, and its latest
 * version was never the server's to hold. INV-7 `latest-at-quiescence` accepts that version as
 * held by the excluded local file.
 *
 * Still reported: the folder was not excluded when the user moved the file; the rule has ended;
 * the file at that path holds other bytes; the user moved the file on; and a move that did not
 * leave the synced set.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash, VaultPath } from "@obsidockd/protocol";
import { checkInv7 } from "#src/invariants/device.js";
import type { InvariantFinding } from "#src/invariants/types.js";
import { A, C1, C2, C3, F, P, path, World } from "./invariant-fixtures.js";

const KEPT = path("private/a.md");
const ELSEWHERE = path("archive/a.md");

function latest(w: World): InvariantFinding[] {
  return checkInv7(w.state, w.ledger).filter(
    (f) => f.clause === "latest-at-quiescence" && f.message.includes(C2),
  );
}

function rule(w: World, pathRule = "private/") {
  return w.ledger.recordSelectiveSyncRule({ device: A, pathRule });
}

/** The user saves C2 in F at P on A; the device never reads it. */
function saved(w: World): void {
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
}

/** The user moves the file out of the synced set, and the device queues the delete FR-045 asks. */
function movedOut(w: World, to: VaultPath = KEPT, leavesSyncedSet = true): void {
  w.ledger.recordUserMove({
    device: A,
    fromPath: P,
    toPath: to,
    leavesSyncedSet,
    localHash: leavesSyncedSet ? C2 : null,
  });
  if (leavesSyncedSet) {
    w.ledger.recordPathOperationQueued({ device: A, files: [F], queued: [], kind: "delete" });
  }
}

/** After the cold start: the queued delete is gone, the server's F is back at P, the file is kept. */
function afterColdStart(w: World, at: VaultPath = KEPT, hash: ContentHash = C2): void {
  w.dev(A).files = [
    { path: P, contentHash: C1 },
    { path: at, contentHash: hash },
  ];
}

describe("INV-7 decision U: a file the user moved into a folder the device excluded at that time", () => {
  test("seed 927 shape: the version is held by the excluded local file", () => {
    const w = new World();
    rule(w);
    saved(w);
    movedOut(w);
    afterColdStart(w);
    assert.deepEqual(latest(w), []);
  });

  test("still reported: the folder was not excluded when the user moved the file", () => {
    const w = new World();
    saved(w);
    movedOut(w);
    rule(w);
    afterColdStart(w);
    assert.equal(latest(w).length, 1);
  });

  test("still reported: the rule has ended", () => {
    const w = new World();
    const r = rule(w);
    saved(w);
    movedOut(w);
    afterColdStart(w);
    w.ledger.endCause(r);
    assert.equal(latest(w).length, 1);
  });

  test("still reported: a rule for another folder", () => {
    const w = new World();
    rule(w, "daily/");
    saved(w);
    movedOut(w);
    afterColdStart(w);
    assert.equal(latest(w).length, 1);
  });

  test("still reported: the file in the excluded folder holds other bytes", () => {
    const w = new World();
    rule(w);
    saved(w);
    movedOut(w);
    afterColdStart(w, KEPT, C3);
    assert.equal(latest(w).length, 1);
  });

  test("still reported: the user moved the file on, out of the excluded folder", () => {
    const w = new World();
    rule(w);
    saved(w);
    movedOut(w);
    w.ledger.recordUserMove({
      device: A,
      fromPath: KEPT,
      toPath: ELSEWHERE,
      leavesSyncedSet: false,
    });
    afterColdStart(w, ELSEWHERE);
    assert.equal(latest(w).length, 1);
  });

  test("still reported: the excluded folder no longer holds the file", () => {
    const w = new World();
    rule(w);
    saved(w);
    movedOut(w);
    w.dev(A).files = [{ path: P, contentHash: C1 }];
    assert.equal(latest(w).length, 1);
  });
});
