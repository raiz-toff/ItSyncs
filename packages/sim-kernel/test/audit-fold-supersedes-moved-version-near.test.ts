/**
 * Near misses of `audit-fold-supersedes-moved-version.test.ts` and
 * `audit-moved-file-superseded-at-old-path.test.ts` (checker audit F1 finding 2, B finding 4).
 * INV-7 takes a later save for one that replaced a version only when it was made in the version's
 * own file. A file the user started where that file had been moved from replaced nothing: the
 * version's bytes went with the moved file.
 *
 * Accepted (nothing about the version is reported): the user saved the new content over the file
 * instead of moving it away; the user deleted the file and started another at the path (decision
 * F, same path); the audit's own sequence when the device sends the moved file as a create.
 * Still reported: the audit's sequence when the user saved the started file a second time.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ContentHash } from "@obsidockd/protocol";
import { checkInv7 } from "#src/invariants/index.js";
import {
  A,
  assertFinding,
  C1,
  C2,
  C3,
  F,
  file,
  op,
  P,
  path,
  R1,
  rev,
  World,
} from "./invariant-fixtures.js";

const Q = path("archive/a.md");
const G = file("G");

function crash(w: World): void {
  w.ledger.recordDeviceCrash({ device: A });
  w.ledger.judgeUnobserved(A);
}

function restart(w: World): void {
  w.ledger.recordDeviceRestart(A);
  w.ledger.judgeUnobserved(A);
}

function saveAtP(w: World, hash: ContentHash, over: ContentHash | null): void {
  w.ledger.recordUserSave({
    device: A,
    path: P,
    contentHash: hash,
    derivedFromHash: over,
    priorLocalHash: over,
  });
}

/** A reads the file at P and sends its bytes as an edit of F; committed and acknowledged. */
function editOfF(w: World): void {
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
}

const aboutC2 = (w: World) => checkInv7(w.state, w.ledger).filter((f) => f.message.includes(C2));

describe("INV-7: a later save replaces a version only in the version's own file", () => {
  test("accepted: the new content saved over the file, which was never moved away", () => {
    const w = new World();
    crash(w);
    saveAtP(w, C2, C1);
    saveAtP(w, C3, C2);
    restart(w);
    editOfF(w);
    w.syncDevices();
    assert.deepEqual(w.ledger.identity.findings, []);
    assert.deepEqual(aboutC2(w), [], "the user replaced c2 before any read returned it");
  });

  test("accepted: the file deleted and another started at the path (decision F, same path)", () => {
    const w = new World();
    crash(w);
    saveAtP(w, C2, C1);
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C2 });
    saveAtP(w, C3, null);
    restart(w);
    editOfF(w);
    w.syncDevices();
    assert.deepEqual(w.ledger.identity.findings, []);
    assert.deepEqual(aboutC2(w), [], "the user deleted c2's file before any read returned it");
  });

  /** A is down; the user saves c2 in F at P, moves the file to Q, and starts another file at P. */
  const movedAwayAndStartedAnother = (): World => {
    const w = new World();
    crash(w);
    saveAtP(w, C2, C1);
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
    saveAtP(w, C3, null);
    return w;
  };

  test("accepted: the audit's sequence when the device sends the moved file as a create", () => {
    const w = movedAwayAndStartedAnother();
    restart(w);
    editOfF(w);
    w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C2 });
    w.ledger.recordEditRecorded({
      device: A,
      operationId: op("OC"),
      contentHash: C2,
      target: { path: Q },
    });
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("OC"),
      kind: "create",
      file: null,
      path: Q,
      base: null,
      contentHash: C2,
    });
    w.commit({ op: "OC", rev: "RG", kind: "create", hash: C2, file: G, path: Q });
    w.decide(A, "OC", "create", "committed", {
      file: G,
      path: Q,
      hash: C2,
      revisions: [rev("RG")],
    });
    w.acknowledge(A, "OC", "committed", rev("RG"), C2);
    w.syncDevices();
    assert.deepEqual(w.ledger.identity.findings, []);
    assert.deepEqual(checkInv7(w.state, w.ledger), []);
  });

  test("still reported: the started file saved a second time excuses the loss no more than once", () => {
    const w = movedAwayAndStartedAnother();
    saveAtP(w, C3, C3);
    restart(w);
    // A reads the moved file at Q and removes it, sending nothing for it.
    w.ledger.recordVaultRead({ device: A, path: Q, contentHash: C2 });
    w.ledger.recordLocalRemoval(A, Q);
    editOfF(w);
    w.syncDevices();
    assert.deepEqual(w.ledger.identity.findings, [], "set-up: the edit of F is accepted");
    assertFinding(checkInv7(w.state, w.ledger), "INV-7", "unacknowledged-lost", /sha256:c2/);
  });
});

describe("INV-7 decisions E and R: a version a crash discarded, and what the user did while down", () => {
  /** A is up: the user saves c2 in F at P, A reads it, and a crash discards the recording. */
  const readThenCrashed = (): World => {
    const w = new World();
    saveAtP(w, C2, C1);
    w.ledger.recordVaultRead({ device: A, path: P, contentHash: C2 });
    crash(w);
    return w;
  };

  test("accepted: the user saved other content over the file while the device was down", () => {
    const w = readThenCrashed();
    saveAtP(w, C3, C2);
    restart(w);
    editOfF(w);
    w.syncDevices();
    assert.deepEqual(w.ledger.identity.findings, []);
    assert.deepEqual(aboutC2(w), [], "the user overwrote c2 before the device read it again");
  });

  test("still reported: the user moved the file away and started another at the path", () => {
    const w = readThenCrashed();
    w.ledger.recordUserMove({ device: A, fromPath: P, toPath: Q, leavesSyncedSet: false });
    saveAtP(w, C3, null);
    restart(w);
    // A removes the moved file at Q, which it never read after the crash, and sends nothing for it.
    w.ledger.recordLocalRemoval(A, Q);
    editOfF(w);
    w.syncDevices();
    assert.deepEqual(w.ledger.identity.findings, [], "set-up: the edit of F is accepted");
    assert.ok(
      aboutC2(w).length >= 1,
      "c2 went with the moved file: a move alone supersedes nothing",
    );
  });
});
