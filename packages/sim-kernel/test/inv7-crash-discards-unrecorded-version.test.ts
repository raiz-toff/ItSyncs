/**
 * Near miss of audit-dropped-read-laundered-by-later-crash (FR-042, decision R): the same two
 * saves and reads, but the device had recorded no queue item for the later save when it crashed.
 * The crash then discarded a recording that was under way for the replaced version, which the
 * later save carries, so INV-7 stays silent about it.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkInv7 } from "#src/invariants/device.js";
import { A, C1, C2, C3, P, World } from "./invariant-fixtures.js";

describe("INV-7: a crash that discards an unrecorded, replaced version excuses it", () => {
  test("no queue item for the later save before the crash", () => {
    const w = new World();
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C2,
      derivedFromHash: C1,
      priorLocalHash: C1,
    });
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C3,
      derivedFromHash: C2,
      priorLocalHash: C2,
    });
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.recordDeviceRestart(A);
    w.dev(A).files = [{ path: P, contentHash: C3 }];
    const lost = checkInv7(w.state, w.ledger).filter(
      (f) => f.clause === "unacknowledged-lost" && f.message.includes(C2),
    );
    assert.deepEqual(lost, []);
  });
});
