/**
 * Checker audit F1, finding 1 (owner decision AA; decision F2 as AA keeps it): the ledger folds
 * the user's file at a missing file's path into that file, when the device ends its missing item
 * and keeps the binding, only if the harness started the device again after that file came to
 * stand there. Only a startup scan takes a file for the missing one returning; content the user
 * puts there while the device has run ever since is a new file, a create.
 *
 * The two reported cases are the sequences of `audit-returned-while-running.test.ts`. That file
 * also asserts, as a set-up step, that the ledger makes the fold (the leniency itself), which no
 * longer holds, so the sequences are asserted here with the fold refused. The accepted cases are
 * the same sequences with a crash and a restart before the device ends the item.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { DeviceId } from "@obsidockd/protocol";
import { A, assertFinding, C1, C2, F, op, P, path, R1, World } from "./invariant-fixtures.js";

const X = path("daily/x.md");

function crash(w: World, device: DeviceId = A): void {
  w.ledger.recordDeviceCrash({ device });
  w.ledger.judgeUnobserved(device);
}

function restart(w: World, device: DeviceId = A): void {
  w.ledger.recordDeviceRestart(device);
  w.ledger.judgeUnobserved(device);
}

/** F's local file is deleted while A is down; A restarts and reports F missing at P. */
function missingAfterDeleteWhileDown(w: World): void {
  crash(w);
  w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
  restart(w);
  w.ledger.noteMissingItem(A, F, P);
}

/** The harness makes F's local file disappear with no vault event; A reports it missing. */
function missingAfterDisappearance(w: World): void {
  w.ledger.recordScriptedDisappearance({ device: A, path: P, file: F });
  w.ledger.noteMissingItem(A, F, P);
}

function saveNewAtP(w: World): void {
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: C2,
    derivedFromHash: null,
    priorLocalHash: null,
  });
}

function moveNewOntoP(w: World): void {
  w.ledger.recordUserSave({
    device: A,
    path: X,
    contentHash: C2,
    derivedFromHash: null,
    priorLocalHash: null,
  });
  w.ledger.recordUserMove({ device: A, fromPath: X, toPath: P, leavesSyncedSet: false });
}

/** A ends F's missing item, keeps F bound at P, and sends the bytes at P as an edit of F. */
function endsItemAndEditsF(w: World): boolean {
  const folded = w.ledger.noteMissingFileReturned(A, F);
  w.ledger.noteMissingItem(A, F, null);
  w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
  w.ledger.recordEditRecorded({
    device: A,
    operationId: op("OE"),
    contentHash: C2,
    target: { file: F },
  });
  w.ledger.recordOperationSent({
    device: A,
    operationId: op("OE"),
    kind: "edit",
    file: F,
    path: P,
    base: R1,
    contentHash: C2,
  });
  return folded;
}

describe("decision AA: only a start after the file came there makes it the missing file returning", () => {
  test("reported: a file saved at the missing file's path while the device runs, no crash since", () => {
    const w = new World();
    missingAfterDeleteWhileDown(w);
    saveNewAtP(w);
    assert.equal(endsItemAndEditsF(w), false, "the new file is not folded into F");
    assertFinding(
      w.ledger.identity.findings,
      "INV-7",
      "G3:conflicting-link",
      /another logical file/,
    );
  });

  test("reported: a file moved onto a vanished file's path while the device runs, no crash at all", () => {
    const w = new World();
    missingAfterDisappearance(w);
    moveNewOntoP(w);
    assert.equal(endsItemAndEditsF(w), false, "the moved-in file is not folded into F");
    assertFinding(
      w.ledger.identity.findings,
      "INV-7",
      "G3:conflicting-link",
      /another logical file/,
    );
  });

  test("accepted: the same save, then a crash and a restart before the device ends the item", () => {
    const w = new World();
    missingAfterDeleteWhileDown(w);
    saveNewAtP(w);
    // The crash lost the save's event; the startup scan finds the file at P.
    crash(w);
    restart(w);
    assert.equal(endsItemAndEditsF(w), true);
    assert.deepEqual(w.ledger.identity.findings, []);
  });

  test("accepted: the same move made while the device was down, found by the startup scan", () => {
    const w = new World();
    missingAfterDisappearance(w);
    crash(w);
    moveNewOntoP(w);
    restart(w);
    assert.equal(endsItemAndEditsF(w), true);
    assert.deepEqual(w.ledger.identity.findings, []);
  });

  test("reported: a start before the file came there does not count", () => {
    const w = new World();
    missingAfterDisappearance(w);
    crash(w);
    restart(w);
    moveNewOntoP(w);
    assert.equal(endsItemAndEditsF(w), false);
    assertFinding(
      w.ledger.identity.findings,
      "INV-7",
      "G3:conflicting-link",
      /another logical file/,
    );
  });
});
