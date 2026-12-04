/**
 * Seed 122 at 14 actions (device A). The device is down when the user saves a new file under a
 * folder, then excludes that folder by selective sync and moves the file to another path inside it.
 * The device took the move in never (decision F): at its restart the moved file becomes a new
 * logical file where it now is (`unobservedMove`), holding the moved version's bytes. The device
 * meets those bytes first under its rule, so INV-7 `latest-at-quiescence` accepts them where the
 * move carried them while the rule stands (`carriedVersionKeptUnderRule`, seed 776). Still
 * reported: a rule that does not cover that path, a rule that has ended, other bytes in the local
 * file there, and a version the device had recorded in its queue before the rule began.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash } from "@obsidockd/protocol";
import { checkInv7 } from "#src/invariants/device.js";
import { A, C2, C3, op, path, World } from "./invariant-fixtures.js";

const SAVED = path("draft/b.md");
const MOVED = path("draft/c.md");

function savedExcludedMoved(
  rule: string,
  localHash: ContentHash = C2,
  ended = false,
  recordedFirst = false,
): World {
  const w = new World();
  if (!recordedFirst) {
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.judgeUnobserved(A);
  }
  w.ledger.recordUserSave({
    device: A,
    path: SAVED,
    contentHash: C2,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  if (recordedFirst) {
    w.ledger.recordVaultRead({ device: A, path: SAVED, contentHash: C2 });
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("OC"),
      contentHash: C2,
      target: { path: SAVED },
    });
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.judgeUnobserved(A);
  }
  const cause = w.ledger.recordSelectiveSyncRule({ device: A, pathRule: rule });
  w.ledger.recordUserMove({ device: A, fromPath: SAVED, toPath: MOVED, leavesSyncedSet: true });
  if (ended) w.ledger.endCause(cause);
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
  w.dev(A).files.push({ path: MOVED, contentHash: localHash });
  return w;
}

function latestAtQuiescence(w: World): string[] {
  return checkInv7(w.state, w.ledger)
    .filter((f) => f.clause === "latest-at-quiescence")
    .map((f) => f.message);
}

describe("a file moved unobserved inside a folder the device excludes (decision F, FR-049)", () => {
  test("is kept for the standing rule where the move carried it", () => {
    assert.deepEqual(latestAtQuiescence(savedExcludedMoved("draft/")), []);
  });

  test("still reported: a rule that does not cover the path it was carried to", () => {
    assert.equal(latestAtQuiescence(savedExcludedMoved("other/")).length, 1);
  });

  test("still reported: a rule that has ended", () => {
    assert.equal(latestAtQuiescence(savedExcludedMoved("draft/", C2, true)).length, 1);
  });

  test("still reported: other bytes in the local file there", () => {
    assert.equal(latestAtQuiescence(savedExcludedMoved("draft/", C3)).length, 1);
  });

  test("still reported: a version the device had queued before the rule began", () => {
    assert.equal(latestAtQuiescence(savedExcludedMoved("draft/", C2, false, true)).length, 1);
  });
});
