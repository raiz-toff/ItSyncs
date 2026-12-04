/**
 * AUDIT: expected to FAIL on this branch (the test named "AUDIT"; the control passes).
 *
 * Targets the same-path fold of owner decision F, `GhostIdentity.foldIntoVacated` and the folds
 * built on it in this batch (`foldIntoVacatedBefore` f5ea37e, the chain of 94fd7aa, `#leftBefore`
 * 7994abd/2b10ffd, `#noteStarted` 8d5f89c; packages/sim-kernel/src/ghost/identity.ts), as INV-7
 * reads it: `replacingSave` / `supersededBeforeAnyRead` (invariants/shared.ts) and
 * `latestVersions` (invariants/device.ts) take ANY later save in the same canonical logical file
 * for a save that replaced the version.
 *
 * Wrong behaviour: while device A is down the user saves a new version V1 (c2) of file F at P,
 * moves that file to Q, and starts ANOTHER file (c3) at P. Decision F folds the new file at P into
 * F's logical file, and the moved file at Q becomes a new logical file of F's family. V1's bytes
 * still stand at Q: the user never replaced or deleted them. After the restart the device reads
 * the file at Q and then removes it without ever sending it: the user's version V1 is on no
 * server file and on no device. The fold makes the save of the other file at P count as "a later
 * save that replaced V1 before any read returned it", so V1 is exempt.
 * Expected: INV-7 `unacknowledged-lost` for c2. Actual: nothing.
 * The control is the same run without the other file at P: there INV-7 does fire.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkInv7 } from "#src/invariants/index.js";
import { A, assertFinding, C2, C3, F, op, P, path, R1, rev, World } from "./invariant-fixtures.js";

const Q = path("archive/a.md");

/** A is down; the user saves V1 (c2) in F's file at P and moves the file to Q. */
function savedAndMovedWhileDown(w: World): void {
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
}

function restart(w: World): void {
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
}

/** After the restart A reads the moved file at Q and removes it, sending nothing for it. */
function readsThenRemovesQ(w: World): void {
  w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C2 });
  w.ledger.recordLocalRemoval(A, Q);
}

describe("AUDIT decision F fold and INV-7: a moved file's unsent version, removed by the device", () => {
  test("control: with nothing saved at the old path, the lost version is reported", () => {
    const w = new World();
    savedAndMovedWhileDown(w);
    restart(w);
    readsThenRemovesQ(w);
    // True state: F still bound at P with no local file; nothing at Q; nothing queued.
    w.dev(A).files = [];
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "unacknowledged-lost", /sha256:c2/);
  });

  test("AUDIT: another file started at the old path must not excuse the loss", () => {
    const w = new World();
    savedAndMovedWhileDown(w);
    const other = w.ledger.recordUserSave({
      device: A,
      path: P,
      contentHash: C3,
      derivedFromHash: null,
      priorLocalHash: null,
    });
    restart(w);
    assert.equal(
      w.ledger.identity.canonical(other.logical),
      w.ledger.identity.linkOf(F),
      "set-up: decision F folded the file started at P into F",
    );
    assert.notEqual(
      w.ledger.identity.occupant(A, Q)?.logical,
      w.ledger.identity.linkOf(F),
      "set-up: the moved file at Q is a file of its own, still holding V1's bytes",
    );
    readsThenRemovesQ(w);
    // The honest part: A sends the file now at P as an edit of F (decision F), acknowledged.
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C3 });
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("OE"),
      contentHash: C3,
      target: { file: F },
    });
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OE"),
      kind: "edit",
      file: F,
      path: P,
      base: R1,
      contentHash: C3,
    });
    w.commit({ op: "OE", rev: "R2", kind: "edit", hash: C3 });
    w.decide(A, "OE", "edit", "committed", { base: R1, hash: C3, revisions: [rev("R2")] });
    w.acknowledge(A, "OE", "committed", rev("R2"), C3);
    // True state: c3 at P on every device and on the server; nothing at Q; nothing queued.
    w.syncDevices();
    assert.deepEqual(w.ledger.identity.findings, [], "set-up: the edit of F is accepted");
    const findings = checkInv7(w.state, w.ledger);
    console.log("INV-7 findings:", JSON.stringify(findings));
    assertFinding(findings, "INV-7", "unacknowledged-lost", /sha256:c2/);
  });
});
