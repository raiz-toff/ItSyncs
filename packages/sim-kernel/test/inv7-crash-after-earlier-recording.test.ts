/**
 * Near miss of audit-dropped-read-laundered-by-later-crash (decisions E and R; seeds 14 and 15): a
 * queue item for a later version of the file was recorded BEFORE the device last read the version,
 * and the crash came while that read was in memory and not yet recorded. The crash discarded a
 * recording under way, and the user's save after it, before any further read, passes the duty on,
 * so INV-7 stays silent about the version.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkInv7 } from "#src/invariants/device.js";
import { A, C1, C2, C3, C4, F, op, P, World } from "./invariant-fixtures.js";

describe("INV-7: a crash during an unrecorded read excuses it though an older recording exists", () => {
  test("the later version was recorded before the last read of the version", () => {
    const w = new World();
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C3,
      derivedFromHash: C2,
      priorLocalHash: C2,
    });
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C3 });
    w.ledger.recordContentStaged({ device: A, contentHash: C3 });
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("O3"),
      contentHash: C3,
      target: { file: F },
    });
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    w.ledger.recordContentStaged({ device: A, contentHash: C2 });
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C4,
      derivedFromHash: C3,
      priorLocalHash: C3,
    });
    w.ledger.recordDeviceRestart(A);
    w.dev(A).files = [{ path: P, contentHash: C4 }];
    const lost = checkInv7(w.state, w.ledger).filter(
      (f) => f.clause === "unacknowledged-lost" && f.message.includes(C2),
    );
    assert.deepEqual(lost, []);
  });
});
