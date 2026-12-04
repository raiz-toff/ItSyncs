/**
 * AUDIT: expected to FAIL on this branch (the second and third tests; the first is a passing control).
 *
 * Target: `crashBeforeRecordingExempts` (commit d1b9e0b) and `discardedAfterMovingOn` (commit
 * 20725a5, decision R) in `src/invariants/shared.ts`, both resting on
 * `GhostLedger.recordDeviceCrash`'s `discardedVersions`, with `recordingInProgress`
 * (`src/invariants/device.ts`, d1b9e0b) covering the time before the crash.
 *
 * `discardedVersions` lists EVERY version of the device that no queue item has recorded, however
 * long ago the device read it and whatever the device has recorded since. It does not ask that a
 * recording of the version was under way when the crash came. Any later crash of the device,
 * for any reason, therefore exempts every superseded version the running device read and dropped.
 * Until that crash `recordingInProgress` keeps the checker silent with no bound, because it only
 * asks that no item of the version was recorded since its last read.
 *
 * Wrong behaviour: the user saves C2 in F; A reads C2 from the vault and drops it (nothing staged,
 * nothing queued). The user saves C3; A reads it, queues it, sends it, and it is committed and
 * acknowledged, so A is plainly past C2. Much later A crashes for an unrelated reason and
 * restarts. INV-7: "Once a read returned the bytes they must be staged and queued"; "a running
 * device that drops the bytes with no crash keep[s] the duty". C2 is on no device and not on the
 * server, so `unacknowledged-lost` must be reported, as it is when no crash follows.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkInv7 } from "#src/invariants/device.js";
import { A, B, C1, C2, C3, F, op, P, R1, rev, World } from "./invariant-fixtures.js";

function run(after: "nothing" | "crash" | "crash-and-restart") {
  const w = new World();
  // The user saves C2 and A reads it. A records nothing for it.
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: C1,
    priorLocalHash: C1,
  });
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  // The user saves C3. A reads, stages, queues and sends it; it is committed and acknowledged.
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
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("O3"),
    kind: "edit",
    file: F,
    path: P,
    base: R1,
    contentHash: C3,
  });
  w.commit({ op: "O3", rev: "R3", kind: "edit", hash: C3 });
  w.decide(A, "O3", "edit", "committed", { base: R1, hash: C3, revisions: [rev("R3")] });
  w.acknowledge(A, "O3", "committed", rev("R3"), C3);
  for (const device of [A, B]) {
    w.dev(device).files = [{ path: P, contentHash: C3 }];
    w.dev(device).bindings = [{ file: F, path: P, baseHash: C3 }];
  }
  // Much later, an unrelated crash of A.
  if (after !== "nothing") {
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.judgeUnobserved(A);
  }
  if (after === "crash-and-restart") {
    w.ledger.recordDeviceRestart(A);
    w.ledger.judgeUnobserved(A);
  }
  const findings = checkInv7(w.state, w.ledger);
  return {
    findings,
    lost: findings.filter((f) => f.clause === "unacknowledged-lost" && f.message.includes(C2)),
  };
}

describe("AUDIT d1b9e0b/20725a5: a later crash does not excuse a version a running device dropped", () => {
  test("control (passes): read and dropped, no crash afterwards: reported at quiescence", () => {
    assert.equal(run("nothing").lost.length, 1);
  });

  test("read and dropped, the next save synced, then an unrelated crash: reported", () => {
    const { findings, lost } = run("crash");
    assert.equal(
      lost.length,
      1,
      `expected INV-7 unacknowledged-lost for ${C2}, got ${JSON.stringify(findings)}`,
    );
  });

  test("the same, after the restart: reported", () => {
    const { findings, lost } = run("crash-and-restart");
    assert.equal(
      lost.length,
      1,
      `expected INV-7 unacknowledged-lost for ${C2}, got ${JSON.stringify(findings)}`,
    );
  });
});
