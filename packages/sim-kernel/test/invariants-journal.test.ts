import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { type DeviceId, type Seq, utf8Encode, type VaultPath } from "@obsidockd/protocol";
import type { DeviceRecordView, PlainValue, ServerRecordsView } from "#src/ghost/ledger.js";
import { checkInv3, checkInv4, checkInv5, checkInv6, checkInv8 } from "#src/invariants/journal.js";
import { CheckpointMemo, type Memo, NO_MEMO } from "#src/memo.js";
import { ScriptedRun } from "#src/run.js";
import {
  A,
  assertClean,
  assertFinding,
  B,
  C1,
  C2,
  C3,
  C4,
  check,
  E1,
  E2,
  F,
  file,
  hold,
  op,
  P,
  path,
  R1,
  rev,
  World,
} from "./invariant-fixtures.js";

const HELD = path("held.md");

describe("INV-3 delete revisions", () => {
  test("passes for a user's delete that names the latest revision", () => {
    const w = new World();
    w.delete(A, "O2", "R2", R1);
    assertClean(checkInv3(w.state, w.ledger));
  });

  test("passes for a move out of the synced set decided as a delete", () => {
    const w = new World();
    w.ledger.recordUserMove({
      device: A,
      fromPath: P,
      toPath: path("outside/a.md"),
      leavesSyncedSet: true,
    });
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("O2"),
      kind: "move",
      file: F,
      path: P,
      base: R1,
      contentHash: null,
    });
    w.commit({ op: "O2", rev: "R2", kind: "delete", hash: C1, state: "deleted" });
    assertClean(checkInv3(w.state, w.ledger));
  });

  test("passes for a web delete the workload issued", () => {
    const w = new World();
    w.ledger.recordServerOriginDelete({ origin: "web", file: F, observedRevision: R1 });
    w.commit({ op: "O2", rev: "R2", kind: "delete", hash: C1, state: "deleted", origin: "web" });
    w.decide(null, "O2", "delete", "committed", { base: R1, revisions: [rev("R2")] });
    assertClean(checkInv3(w.state, w.ledger));
  });

  test("passes for an owner's Accept of a delete the user made", () => {
    const w = new World();
    w.userDelete(A, "O2", R1);
    w.decide(A, "O2", "delete", "delete-held", { base: R1, holdId: hold("H1") });
    w.ledger.recordOwnerAccept({ holdId: hold("H1"), operationId: op("O3"), observedRevision: R1 });
    w.commit({ op: "O3", rev: "R2", kind: "delete", hash: C1, state: "deleted" });
    assertClean(checkInv3(w.state, w.ledger));
  });

  test("fails for a delete no device sent", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "delete", hash: C1, state: "deleted" });
    assertFinding(checkInv3(w.state, w.ledger), "INV-3", "untraced-delete", /no device sent/);
  });

  test("fails for a delete the user never asked for", () => {
    const w = new World();
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("O2"),
      kind: "delete",
      file: F,
      path: P,
      base: R1,
      contentHash: null,
    });
    w.commit({ op: "O2", rev: "R2", kind: "delete", hash: C1, state: "deleted" });
    assertFinding(checkInv3(w.state, w.ledger), "INV-3", "untraced-delete", /never asked for/);
  });

  test("fails when the user deleted the file on another device than the sender", () => {
    const w = new World();
    w.ledger.recordUserDelete({ device: B, path: P, localHash: C1 });
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("O2"),
      kind: "delete",
      file: F,
      path: P,
      base: R1,
      contentHash: null,
    });
    w.commit({ op: "O2", rev: "R2", kind: "delete", hash: C1, state: "deleted" });
    assertFinding(checkInv3(w.state, w.ledger), "INV-3", "untraced-delete", /never asked for/);
  });

  test("fails when one user delete is used to explain two delete revisions", () => {
    const w = new World();
    w.delete(A, "O2", "R2", R1);
    w.commit({ op: "O3", rev: "R3", kind: "revival", hash: C2 });
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("O4"),
      kind: "delete",
      file: F,
      path: P,
      base: rev("R3"),
      contentHash: null,
    });
    w.commit({ op: "O4", rev: "R4", kind: "delete", hash: C2, state: "deleted" });
    assertFinding(checkInv3(w.state, w.ledger), "INV-3", "untraced-delete", /R4.*never asked for/);
  });

  test("fails when a move inside the synced set became a delete", () => {
    const w = new World();
    w.ledger.recordUserMove({
      device: A,
      fromPath: P,
      toPath: path("notes/b.md"),
      leavesSyncedSet: false,
    });
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("O2"),
      kind: "move",
      file: F,
      path: P,
      base: R1,
      contentHash: null,
    });
    w.commit({ op: "O2", rev: "R2", kind: "delete", hash: C1, state: "deleted" });
    assertFinding(checkInv3(w.state, w.ledger), "INV-3", "untraced-delete", /no move out of/);
  });

  test("fails when an edit operation produced a delete revision", () => {
    const w = new World();
    w.userEdit(A, "O2", C2, R1, C1);
    w.commit({ op: "O2", rev: "R2", kind: "delete", hash: C1, state: "deleted" });
    assertFinding(checkInv3(w.state, w.ledger), "INV-3", "untraced-delete", /edit operation/);
  });

  test("fails for a web delete the workload never issued", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "delete", hash: C1, state: "deleted", origin: "web" });
    w.decide(null, "O2", "delete", "committed", { base: R1 });
    assertFinding(checkInv3(w.state, w.ledger), "INV-3", "untraced-delete", /no web delete/);
  });

  test("fails when the workload issued the delete through another origin", () => {
    const w = new World();
    w.ledger.recordServerOriginDelete({ origin: "api", file: F, observedRevision: R1 });
    w.commit({ op: "O2", rev: "R2", kind: "delete", hash: C1, state: "deleted", origin: "web" });
    w.decide(null, "O2", "delete", "committed", { base: R1 });
    assertFinding(checkInv3(w.state, w.ledger), "INV-3", "untraced-delete", /no web delete/);
  });

  test("fails when the workload's delete named another file", () => {
    const w = new World();
    w.ledger.recordServerOriginDelete({ origin: "web", file: file("G"), observedRevision: R1 });
    w.commit({ op: "O2", rev: "R2", kind: "delete", hash: C1, state: "deleted", origin: "web" });
    w.decide(null, "O2", "delete", "committed", { base: R1 });
    assertFinding(checkInv3(w.state, w.ledger), "INV-3", "untraced-delete", /no web delete/);
  });

  test("fails for a delete revision created by the server's disk or a restore", () => {
    for (const origin of ["server-disk", "restore"] as const) {
      const w = new World();
      w.commit({ op: "O2", rev: "R2", kind: "delete", hash: C1, state: "deleted", origin });
      assertFinding(checkInv3(w.state, w.ledger), "INV-3", "untraced-delete", /no device sent/);
    }
  });

  test("fails for an Accept of a hold no delete was held for", () => {
    const w = new World();
    w.ledger.recordOwnerAccept({ holdId: hold("H1"), operationId: op("O3"), observedRevision: R1 });
    w.commit({ op: "O3", rev: "R2", kind: "delete", hash: C1, state: "deleted" });
    assertFinding(checkInv3(w.state, w.ledger), "INV-3", "untraced-delete", /no delete was held/);
  });

  test("fails when the delete's base is not the latest revision at commit", () => {
    const w = new World();
    w.edit(B, "O2", "R2", C2, R1, C1);
    w.delete(A, "O3", "R3", R1);
    assertFinding(
      checkInv3(w.state, w.ledger),
      "INV-3",
      "base-not-latest",
      /names base R1.*was R2/,
    );
  });

  test("fails when the delete names no base", () => {
    const w = new World();
    w.ledger.recordUserDelete({ device: A, path: P, localHash: C1 });
    w.ledger.recordOperationSent({
      device: A,
      operationId: op("O2"),
      kind: "delete",
      file: F,
      path: P,
      base: null,
      contentHash: null,
    });
    w.commit({ op: "O2", rev: "R2", kind: "delete", hash: C1, state: "deleted" });
    assertFinding(checkInv3(w.state, w.ledger), "INV-3", "no-base", /names no base/);
  });
});

describe("INV-3 local removals by a journaled delete", () => {
  /** B's delete of F committed as R2, with the entry delivered to device A. */
  const delivered = (): World => {
    const w = new World();
    w.delete(B, "O2", "R2", R1);
    w.ledger.recordEntryDelivered({
      device: A,
      epoch: E1,
      seq: 101n as Seq,
      kind: "delete",
      file: F,
      revision: rev("R2"),
      path: P,
    });
    return w;
  };

  test("passes when the device removes the file after the delete reaches it", () => {
    const w = delivered();
    w.removal(A, P, C1);
    assertClean(checkInv3(w.state, w.ledger));
  });

  test("passes when the removal is matched by path because no binding names the file", () => {
    const w = delivered();
    w.removal(A, P, C1);
    assertClean(checkInv3(w.state, w.ledger));
  });

  test("fails when a file vanishes with no delete at all", () => {
    const w = new World();
    w.removal(A, P, C1);
    assertFinding(checkInv3(w.state, w.ledger), "INV-3", "local-removal", /no journaled delete/);
  });

  test("fails when the removal happens before the delete reaches the device", () => {
    const w = new World();
    w.delete(B, "O2", "R2", R1);
    w.removal(A, P, C1);
    w.ledger.recordEntryDelivered({
      device: A,
      epoch: E1,
      seq: 101n as Seq,
      kind: "delete",
      file: F,
      revision: rev("R2"),
      path: P,
    });
    assertFinding(checkInv3(w.state, w.ledger), "INV-3", "local-removal", /no journaled delete/);
  });

  test("fails when the delete reached another device only", () => {
    const w = delivered();
    w.removal(B, P, C1);
    assertFinding(checkInv3(w.state, w.ledger), "INV-3", "local-removal", /device B removed/);
  });

  test("seed 4036: a device-clone copy removes the file for the delete its source had been delivered", () => {
    const w = delivered();
    w.ledger.recordClonedQueue(A, B, []);
    w.removal(B, P, C1);
    assertClean(checkInv3(w.state, w.ledger));
  });

  test("near miss: a delete delivered to the source only after the copy is not the clone's", () => {
    const w = new World();
    w.delete(B, "O2", "R2", R1);
    w.ledger.recordClonedQueue(A, B, []);
    w.ledger.recordEntryDelivered({
      device: A,
      epoch: E1,
      seq: 101n as Seq,
      kind: "delete",
      file: F,
      revision: rev("R2"),
      path: P,
    });
    w.removal(B, P, C1);
    assertFinding(checkInv3(w.state, w.ledger), "INV-3", "local-removal", /device B removed/);
  });

  test("near miss: nor is it once the clone's store was destroyed", () => {
    const w = delivered();
    w.ledger.recordClonedQueue(A, B, []);
    w.ledger.recordStoreDestroyed({
      device: B,
      localFiles: [],
      storeHashes: [],
      serverDurableHashes: [],
    });
    w.removal(B, P, C1);
    assertFinding(checkInv3(w.state, w.ledger), "INV-3", "local-removal", /device B removed/);
  });

  test("fails when the entry that reached the device was not a delete", () => {
    const w = new World();
    w.delete(B, "O2", "R2", R1);
    w.ledger.recordEntryDelivered({
      device: A,
      epoch: E1,
      seq: 101n as Seq,
      kind: "edit",
      file: F,
      revision: rev("R2"),
      path: P,
    });
    w.removal(A, P, C1);
    assertFinding(checkInv3(w.state, w.ledger), "INV-3", "local-removal", /no journaled delete/);
  });

  test("fails when the delivered entry matches no committed delete", () => {
    const w = new World();
    w.ledger.recordEntryDelivered({
      device: A,
      epoch: E1,
      seq: 101n as Seq,
      kind: "delete",
      file: F,
      revision: rev("FORGED"),
      path: P,
    });
    w.removal(A, P, C1);
    assertFinding(checkInv3(w.state, w.ledger), "INV-3", "local-removal", /no committed delete/);
  });

  test("fails when the removal destroys content the server never had for that file", () => {
    const w = delivered();
    w.removal(A, P, C3);
    assertFinding(
      checkInv3(w.state, w.ledger),
      "INV-3",
      "local-removal",
      /no revision of the deleted/,
    );
  });

  test("fails when another file's delete is used to justify the removal", () => {
    const w = delivered();
    w.removal(A, path("notes/other.md"), C1);
    assertFinding(checkInv3(w.state, w.ledger), "INV-3", "local-removal", /no journaled delete/);
  });

  test("fails for any removal during a cold-start reconcile", () => {
    const w = delivered();
    w.ledger.recordReconcileStarted(A);
    w.removal(A, P, C1);
    assertFinding(
      checkInv3(w.state, w.ledger),
      "INV-3",
      "reconcile-removal",
      /cold-start reconcile/,
    );
  });

  test("passes for a removal after the reconcile has finished", () => {
    const w = delivered();
    w.ledger.recordReconcileStarted(A);
    w.ledger.recordReconcileFinished(A);
    w.removal(A, P, C1);
    assertClean(checkInv3(w.state, w.ledger));
  });

  test("another device's reconcile does not affect this device", () => {
    const w = delivered();
    w.ledger.recordReconcileStarted(B);
    w.removal(A, P, C1);
    assertClean(checkInv3(w.state, w.ledger));
  });
});

describe("INV-3 remove-local-copy exemption", () => {
  const heldOnA = (): World => {
    const w = new World();
    w.heldItem(A, "O2", HELD, C2);
    return w;
  };

  test("applies with the user's choice and a confirmation in the current epoch", () => {
    const w = heldOnA();
    w.confirmRemoval(A, HELD, C2);
    w.removal(A, HELD, C2);
    assertClean(checkInv3(w.state, w.ledger));
  });

  test("near miss: no choice was recorded", () => {
    const w = heldOnA();
    w.ledger.recordHeldConfirmation({
      device: A,
      contentHash: C2,
      epoch: E1,
      answer: "held",
      pinnedUntilMs: 5000,
    });
    w.removal(A, HELD, C2);
    assertFinding(checkInv3(w.state, w.ledger), "INV-3", "local-removal", /no remove-local-copy/);
  });

  test("near miss: the choice was made on another device", () => {
    const w = heldOnA();
    w.confirmRemoval(B, HELD, C2);
    w.removal(A, HELD, C2);
    assertFinding(checkInv3(w.state, w.ledger), "INV-3", "local-removal", /no remove-local-copy/);
  });

  test("near miss: the choice came after the removal", () => {
    const w = heldOnA();
    w.removal(A, HELD, C2);
    w.confirmRemoval(A, HELD, C2);
    assertFinding(checkInv3(w.state, w.ledger), "INV-3", "local-removal", /no remove-local-copy/);
  });

  test("near miss: the file no longer held the hash the user chose to remove", () => {
    const w = heldOnA();
    w.confirmRemoval(A, HELD, C2);
    w.removal(A, HELD, C3);
    assertFinding(
      checkInv3(w.state, w.ledger),
      "INV-3",
      "local-removal",
      /no longer held the hash/,
    );
  });

  test("near miss: the item was never held", () => {
    const w = new World();
    w.dev(A).files.push({ path: HELD, contentHash: C2 });
    w.confirmRemoval(A, HELD, C2);
    w.removal(A, HELD, C2);
    assertFinding(checkInv3(w.state, w.ledger), "INV-3", "local-removal", /no held-local outcome/);
  });

  test("near miss: the server gave no confirmation", () => {
    const w = heldOnA();
    w.ledger.recordRemoveLocalCopyChoice({ device: A, path: HELD, contentHash: C2 });
    w.removal(A, HELD, C2);
    assertFinding(checkInv3(w.state, w.ledger), "INV-3", "local-removal", /no confirmation/);
  });

  test("near miss: the server answered that it does not hold the content", () => {
    const w = heldOnA();
    w.ledger.recordRemoveLocalCopyChoice({ device: A, path: HELD, contentHash: C2 });
    w.ledger.recordHeldConfirmation({
      device: A,
      contentHash: C2,
      epoch: E1,
      answer: "not-held",
      pinnedUntilMs: 0,
    });
    w.removal(A, HELD, C2);
    assertFinding(checkInv3(w.state, w.ledger), "INV-3", "local-removal", /no confirmation/);
  });

  test("near miss: the confirmation names another hash", () => {
    const w = heldOnA();
    w.ledger.recordRemoveLocalCopyChoice({ device: A, path: HELD, contentHash: C2 });
    w.ledger.recordHeldConfirmation({
      device: A,
      contentHash: C3,
      epoch: E1,
      answer: "held",
      pinnedUntilMs: 5000,
    });
    w.removal(A, HELD, C2);
    assertFinding(checkInv3(w.state, w.ledger), "INV-3", "local-removal", /no confirmation/);
  });

  test("near miss: the confirmation came before the choice", () => {
    const w = heldOnA();
    w.ledger.recordHeldConfirmation({
      device: A,
      contentHash: C2,
      epoch: E1,
      answer: "held",
      pinnedUntilMs: 5000,
    });
    w.ledger.recordRemoveLocalCopyChoice({ device: A, path: HELD, contentHash: C2 });
    w.removal(A, HELD, C2);
    assertFinding(checkInv3(w.state, w.ledger), "INV-3", "local-removal", /no confirmation/);
  });

  test("near miss: the confirmation came after the removal", () => {
    const w = heldOnA();
    w.ledger.recordRemoveLocalCopyChoice({ device: A, path: HELD, contentHash: C2 });
    w.removal(A, HELD, C2);
    w.ledger.recordHeldConfirmation({
      device: A,
      contentHash: C2,
      epoch: E1,
      answer: "held",
      pinnedUntilMs: 5000,
    });
    assertFinding(checkInv3(w.state, w.ledger), "INV-3", "local-removal", /no confirmation/);
  });

  test("near miss: the confirmation is from an earlier epoch", () => {
    const w = heldOnA();
    w.confirmRemoval(A, HELD, C2);
    w.ledger.recordEpoch(E2);
    w.removal(A, HELD, C2);
    assertFinding(
      checkInv3(w.state, w.ledger),
      "INV-3",
      "local-removal",
      /not in the current epoch/,
    );
  });

  test("near miss: the item was held under an earlier epoch than the choice", () => {
    const w = heldOnA();
    w.ledger.recordEpoch(E2);
    w.state.server.currentEpoch = E2;
    w.confirmRemoval(A, HELD, C2);
    w.removal(A, HELD, C2);
    assertFinding(checkInv3(w.state, w.ledger), "INV-3", "local-removal", /no held-local outcome/);
  });

  test("near miss: the confirmation went to another device", () => {
    const w = heldOnA();
    w.ledger.recordRemoveLocalCopyChoice({ device: A, path: HELD, contentHash: C2 });
    w.ledger.recordHeldConfirmation({
      device: B,
      contentHash: C2,
      epoch: E1,
      answer: "held",
      pinnedUntilMs: 5000,
    });
    w.removal(A, HELD, C2);
    assertFinding(checkInv3(w.state, w.ledger), "INV-3", "local-removal", /no confirmation/);
  });

  test("near miss: one choice cannot justify a second removal", () => {
    const w = heldOnA();
    w.confirmRemoval(A, HELD, C2);
    w.removal(A, HELD, C2);
    w.removal(A, HELD, C2);
    const findings = checkInv3(w.state, w.ledger);
    assert.equal(findings.length, 1);
    assertFinding(findings, "INV-3", "local-removal", /no remove-local-copy/);
  });
});

describe("INV-4 corrupted output", () => {
  const merged = (verdict?: "valid" | "invalid" | "opaque"): World => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "merge", hash: C2, role: "merged" });
    if (verdict) w.ledger.recordMergeVerdict({ revision: rev("R2"), verdict });
    return w;
  };

  test("passes for ordinary revisions and a merge the oracle accepts", () => {
    const w = merged("valid");
    assertClean(checkInv4(w.state, w.ledger));
  });

  test("a device-version revision of a merge is not itself merge output", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "merge", hash: C2, role: "device-version" });
    assertClean(checkInv4(w.state, w.ledger));
  });

  test("fails for a merge that fails the validator", () => {
    const w = merged("invalid");
    assertFinding(checkInv4(w.state, w.ledger), "INV-4", "merge-invalid", /R2.*validator/);
  });

  test("fails for merged text of an opaque file type", () => {
    const w = merged("opaque");
    assertFinding(checkInv4(w.state, w.ledger), "INV-4", "merge-opaque", /opaque file type/);
  });

  test("fails for a merge the oracle never judged", () => {
    const w = merged();
    assertFinding(checkInv4(w.state, w.ledger), "INV-4", "merge-unjudged", /never judged/);
  });

  test("a merge entry revision with the current role is still judged", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "merge", hash: C2 });
    assertFinding(checkInv4(w.state, w.ledger), "INV-4", "merge-unjudged", /never judged/);
  });

  test("fails when stored bytes differ from the content hash", () => {
    const w = new World();
    const blob = w.state.server.blobs[0];
    assert.ok(blob);
    blob.bytesHash = C3;
    assertFinding(checkInv4(w.state, w.ledger), "INV-4", "bytes-differ", /sha256:c3/);
  });

  test("fails for a revision holding a partial transfer", () => {
    const w = new World();
    w.ledger.recordPartialTransfer(C1);
    assertFinding(checkInv4(w.state, w.ledger), "INV-4", "partial-transfer", /partial transfer/);
  });

  test("a later version cut off at the length of a whole merge it grew from (seed 1069)", () => {
    const w = merged("valid");
    w.ledger.recordPartialTransfer(C2);
    assertClean(checkInv4(w.state, w.ledger));
  });

  test("near miss: the bytes were a partial transfer before the merge was committed", () => {
    const w = new World();
    w.ledger.recordPartialTransfer(C2);
    w.commit({ op: "O2", rev: "R2", kind: "merge", hash: C2, role: "merged" });
    w.ledger.recordMergeVerdict({ revision: rev("R2"), verdict: "valid" });
    assertFinding(checkInv4(w.state, w.ledger), "INV-4", "partial-transfer", /partial transfer/);
  });

  test("near miss: the oracle refused the merge", () => {
    const w = merged("invalid");
    w.ledger.recordPartialTransfer(C2);
    assertFinding(checkInv4(w.state, w.ledger), "INV-4", "partial-transfer", /partial transfer/);
  });

  test("fails for torn bytes committed as an edit", () => {
    const w = new World();
    w.ledger.recordTornWrite({ device: A, path: P, contentHash: C2 });
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2 });
    assertFinding(checkInv4(w.state, w.ledger), "INV-4", "torn-write", /torn write.*edit/);
  });

  test("exemption: torn bytes may appear in a conflict copy", () => {
    const w = new World();
    w.ledger.recordTornWrite({ device: A, path: P, contentHash: C2 });
    w.commit({ op: "O2", rev: "R2", kind: "conflict-copy", hash: C2, file: file("G") });
    assertClean(checkInv4(w.state, w.ledger));
  });

  test("near miss: a later edit of a conflict copy holding torn bytes is not exempt", () => {
    const w = new World();
    w.ledger.recordTornWrite({ device: A, path: P, contentHash: C2 });
    w.commit({ op: "O2", rev: "R2", kind: "conflict-copy", hash: C3, file: file("G") });
    w.commit({ op: "O3", rev: "R3", kind: "edit", hash: C2, file: file("G") });
    assertFinding(checkInv4(w.state, w.ledger), "INV-4", "torn-write", /R3/);
  });

  test("near miss: a conflict copy whose stored bytes differ is still corrupted", () => {
    const w = new World();
    w.ledger.recordTornWrite({ device: A, path: P, contentHash: C2 });
    w.commit({ op: "O2", rev: "R2", kind: "conflict-copy", hash: C2, file: file("G") });
    const blob = w.state.server.blobs.find((b) => b.contentHash === C2);
    assert.ok(blob);
    blob.bytesHash = C3;
    assertFinding(checkInv4(w.state, w.ledger), "INV-4", "bytes-differ", /R2/);
  });
});

describe("INV-5 exactly-once effect", () => {
  test("passes for one outcome and one journal effect", () => {
    const w = new World();
    w.edit(A, "O2", "R2", C2, R1, C1);
    assertClean(checkInv5(w.state, w.ledger));
  });

  test("passes when a retry is answered with the same outcome", () => {
    const w = new World();
    w.edit(A, "O2", "R2", C2, R1, C1);
    w.decide(A, "O2", "edit", "committed", { base: R1, hash: C2 });
    assertClean(checkInv5(w.state, w.ledger));
  });

  test("a deferred answer before the decision is not a second outcome", () => {
    const w = new World();
    w.decide(A, "O2", "edit", "content-missing", { hash: C2 });
    w.decide(A, "O2", "edit", "retry-later", { hash: C2 });
    w.edit(A, "O2", "R2", C2, R1, C1);
    assertClean(checkInv5(w.state, w.ledger));
  });

  test("fails when an operation has two operation records", () => {
    const w = new World();
    w.state.server.operationRecords.push({ operationId: op("O1"), outcome: "committed" });
    assertFinding(checkInv5(w.state, w.ledger), "INV-5", "duplicate-record", /O1/);
  });

  test("fails when an operation record holds an outcome that is never recorded", () => {
    const w = new World();
    w.state.server.operationRecords.push({ operationId: op("O2"), outcome: "retry-later" });
    assertFinding(checkInv5(w.state, w.ledger), "INV-5", "unrecordable-outcome", /retry-later/);
  });

  test("fails when one operation is decided two ways", () => {
    const w = new World();
    w.decide(A, "O2", "edit", "committed", { hash: C2 });
    w.decide(A, "O2", "edit", "stale", { hash: C2 });
    assertFinding(
      checkInv5(w.state, w.ledger),
      "INV-5",
      "two-outcomes",
      /committed and then stale/,
    );
  });

  test("fails when the stored record disagrees with the decision", () => {
    const w = new World();
    w.decide(A, "O1", "create", "stale", { hash: C1 });
    assertFinding(checkInv5(w.state, w.ledger), "INV-5", "record-differs", /decided stale/);
  });

  test("fails when one operation commits twice", () => {
    const w = new World();
    w.commit({ op: "O1", rev: "R2", kind: "edit", hash: C2 });
    assertFinding(checkInv5(w.state, w.ledger), "INV-5", "two-effects", /O1.*101.*102/);
  });

  test("fails when the journal holds one operation twice", () => {
    const w = new World();
    const entry = w.state.server.journal[0];
    assert.ok(entry);
    w.state.server.journal.push({ ...entry, seq: 500n as Seq });
    assertFinding(checkInv5(w.state, w.ledger), "INV-5", "two-entries", /O1.*500/);
  });

  test("a rollback starts a new history, so the operation may be decided again", () => {
    const w = new World();
    w.decide(A, "O2", "edit", "committed", { hash: C2 });
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2 });
    w.state.server.journal.pop();
    w.state.server.operationRecords.pop();
    w.ledger.recordRollback({
      removedRevisions: [rev("R2")],
      removedHashes: [],
      removedUndoPoints: [],
    });
    w.decide(A, "O2", "edit", "stale", { hash: C2 });
    assertClean(checkInv5(w.state, w.ledger));
  });
});

describe("INV-6 total order", () => {
  test("passes for strictly increasing sequences and in-order applies", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2 });
    w.ledger.recordEntryApplied({ device: A, epoch: E1, seq: 101n as Seq });
    w.ledger.recordEntryApplied({ device: A, epoch: E1, seq: 102n as Seq });
    assertClean(checkInv6(w.state, w.ledger));
  });

  test("fails when a sequence goes backwards within an epoch", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2, seq: 90n });
    assertFinding(
      checkInv6(w.state, w.ledger),
      "INV-6",
      "sequence-order",
      /90 was issued after 101/,
    );
  });

  test("fails when a sequence is reused within an epoch", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2, seq: 101n });
    assertFinding(
      checkInv6(w.state, w.ledger),
      "INV-6",
      "sequence-order",
      /101 was issued after 101/,
    );
  });

  test("exemption: a restore may issue a sequence again with a different history check", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2, seq: 150n, check: "lost" });
    w.state.server.journal.pop();
    w.ledger.recordRollback({
      removedRevisions: [rev("R2")],
      removedHashes: [],
      removedUndoPoints: [],
    });
    w.state.server.currentEpoch = E2;
    w.commit({ op: "O3", rev: "R3", kind: "edit", hash: C3, seq: 150n, check: "fresh" });
    assertClean(checkInv6(w.state, w.ledger));
  });

  test("exemption: a rollback within one epoch restarts the sequence order", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2, seq: 150n, check: "lost" });
    w.state.server.journal.pop();
    w.ledger.recordRollback({
      removedRevisions: [rev("R2")],
      removedHashes: [],
      removedUndoPoints: [],
    });
    w.commit({ op: "O3", rev: "R3", kind: "edit", hash: C3, seq: 120n, check: "fresh" });
    assertClean(checkInv6(w.state, w.ledger));
  });

  test("near miss: a sequence issued again after a restore with the same history check", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2, seq: 150n, check: "same" });
    w.state.server.journal.pop();
    w.ledger.recordRollback({
      removedRevisions: [rev("R2")],
      removedHashes: [],
      removedUndoPoints: [],
    });
    w.state.server.currentEpoch = E2;
    w.commit({ op: "O3", rev: "R3", kind: "edit", hash: C3, seq: 150n, check: "same" });
    assertFinding(checkInv6(w.state, w.ledger), "INV-6", "position-reused", /same history check/);
  });

  test("near miss: without a rollback, a new epoch does not excuse a repeated position", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2, seq: 150n, check: "same" });
    w.state.server.currentEpoch = E2;
    w.commit({ op: "O3", rev: "R3", kind: "edit", hash: C3, seq: 150n, check: "same" });
    assertFinding(checkInv6(w.state, w.ledger), "INV-6", "position-reused", /150/);
  });

  test("fails when the stored journal is out of order", () => {
    const w = new World();
    const entry = w.state.server.journal[0];
    assert.ok(entry);
    w.state.server.journal.push({ ...entry, operationId: op("O9"), seq: 5n as Seq });
    assertFinding(
      checkInv6(w.state, w.ledger),
      "INV-6",
      "journal-order",
      /holds sequence 5 after 101/,
    );
  });

  test("fails when a device applies entries out of order", () => {
    const w = new World();
    w.ledger.recordEntryApplied({ device: A, epoch: E1, seq: 102n as Seq });
    w.ledger.recordEntryApplied({ device: A, epoch: E1, seq: 101n as Seq });
    assertFinding(
      checkInv6(w.state, w.ledger),
      "INV-6",
      "apply-order",
      /device A applied sequence 101/,
    );
  });

  test("fails when a device applies one entry twice in one run", () => {
    const w = new World();
    w.ledger.recordEntryApplied({ device: A, epoch: E1, seq: 101n as Seq });
    w.ledger.recordEntryApplied({ device: A, epoch: E1, seq: 101n as Seq });
    assertFinding(checkInv6(w.state, w.ledger), "INV-6", "apply-order", /101 after 101/);
  });

  test("exemption: a reconcile lets a device apply a page again", () => {
    const w = new World();
    w.ledger.recordEntryApplied({ device: A, epoch: E1, seq: 102n as Seq });
    w.ledger.recordReconcileStarted(A);
    w.ledger.recordReconcileFinished(A);
    w.ledger.recordEntryApplied({ device: A, epoch: E1, seq: 101n as Seq });
    assertClean(checkInv6(w.state, w.ledger));
  });

  test("exemption: a reconcile binds the manifest's files under the old epoch, in any order", () => {
    const w = new World();
    w.ledger.recordEntryApplied({ device: A, epoch: E1, seq: 103n as Seq });
    w.ledger.recordReconcileStarted(A);
    for (const seq of [101n, 103n, 102n]) {
      w.ledger.recordEntryApplied({ device: A, epoch: E1, seq: seq as Seq });
    }
    w.ledger.recordReconcileFinished(A);
    w.ledger.recordEntryApplied({ device: A, epoch: E1, seq: 104n as Seq });
    assertClean(checkInv6(w.state, w.ledger));
  });

  test("near miss: another device's open reconcile does not excuse this device", () => {
    const w = new World();
    w.ledger.recordEntryApplied({ device: A, epoch: E1, seq: 102n as Seq });
    w.ledger.recordReconcileStarted(B);
    w.ledger.recordEntryApplied({ device: A, epoch: E1, seq: 101n as Seq });
    assertFinding(checkInv6(w.state, w.ledger), "INV-6", "apply-order", /101 after 102/);
  });

  test("R2-m1: a crash and restart do not reset the durable applied position", () => {
    const w = new World();
    w.ledger.recordEntryApplied({ device: A, epoch: E1, seq: 102n as Seq });
    w.ledger.recordDeviceCrash({ device: A });
    w.ledger.recordDeviceRestart(A);
    w.ledger.recordEntryApplied({ device: A, epoch: E1, seq: 101n as Seq });
    assertFinding(checkInv6(w.state, w.ledger), "INV-6", "apply-order", /101 after 102/);
  });

  test("exemption: an entry first applied when its page is delivered again from the cursor (seeds 109, 560)", () => {
    const w = new World();
    w.ledger.recordEntryDelivered(delivered(101n));
    w.ledger.recordEntryDelivered(delivered(102n));
    w.ledger.recordEntryApplied({ device: A, epoch: E1, seq: 102n as Seq });
    // The page was cut short; the cursor stayed at 100 and the page comes again.
    w.ledger.recordEntryDelivered(delivered(101n));
    w.ledger.recordEntryApplied({ device: A, epoch: E1, seq: 101n as Seq });
    assertClean(checkInv6(w.state, w.ledger));
  });

  test("near miss: an entry delivered again but already applied is not applied again", () => {
    const w = new World();
    w.ledger.recordEntryDelivered(delivered(101n));
    w.ledger.recordEntryApplied({ device: A, epoch: E1, seq: 101n as Seq });
    w.ledger.recordEntryApplied({ device: A, epoch: E1, seq: 102n as Seq });
    w.ledger.recordEntryDelivered(delivered(101n));
    w.ledger.recordEntryApplied({ device: A, epoch: E1, seq: 101n as Seq });
    assertFinding(checkInv6(w.state, w.ledger), "INV-6", "apply-order", /101 after 102/);
  });

  test("near miss: an older entry not delivered again since is not excused", () => {
    const w = new World();
    w.ledger.recordEntryDelivered(delivered(101n));
    w.ledger.recordEntryDelivered(delivered(102n));
    w.ledger.recordEntryApplied({ device: A, epoch: E1, seq: 102n as Seq });
    w.ledger.recordEntryApplied({ device: A, epoch: E1, seq: 101n as Seq });
    assertFinding(checkInv6(w.state, w.ledger), "INV-6", "apply-order", /101 after 102/);
  });

  test("near miss: another device's restart does not excuse this device", () => {
    const w = new World();
    w.ledger.recordEntryApplied({ device: A, epoch: E1, seq: 102n as Seq });
    w.ledger.recordDeviceRestart(B);
    w.ledger.recordEntryApplied({ device: A, epoch: E1, seq: 101n as Seq });
    assertFinding(checkInv6(w.state, w.ledger), "INV-6", "apply-order", /device A/);
  });

  test("two devices apply independently", () => {
    const w = new World();
    w.ledger.recordEntryApplied({ device: A, epoch: E1, seq: 102n as Seq });
    w.ledger.recordEntryApplied({ device: B, epoch: E1, seq: 101n as Seq });
    assertClean(checkInv6(w.state, w.ledger));
  });
});

/** The path the rollback test of INV-8 saves at. */
const P_REJ = "notes/a.md" as VaultPath;

describe("INV-8 rejection is pure", () => {
  const view = (changes: Partial<Record<string, PlainValue>> = {}): ServerRecordsView => ({
    journal: changes.journal ?? [{ seq: 101n }],
    revisions: changes.revisions ?? ["R1"],
    operations: changes.operations ?? ["O1"],
    deviceRecords: [
      {
        device: A,
        nonce: changes.nonce ?? { lineage: "L1", counter: 7n },
        cursor: changes.cursor ?? { declared: 101n },
        other: changes.other ?? { flags: [] },
        contact: changes.contact ?? { lastContactAt: 1, lastRejection: null },
      },
    ],
  });
  const reject = (w: World, after: ServerRecordsView): void => {
    w.ledger.recordRejection({ device: A, code: "nonce-regressed", before: view(), after });
  };

  test("passes when nothing changed", () => {
    const w = new World();
    reject(w, view());
    assertClean(checkInv8(w.state, w.ledger));
  });

  test("passes when only the contact time and last rejection changed", () => {
    const w = new World();
    reject(w, view({ contact: { lastContactAt: 9, lastRejection: "nonce-regressed" } }));
    assertClean(checkInv8(w.state, w.ledger));
  });

  const clauses = [
    ["journal", { journal: [{ seq: 101n }, { seq: 102n }] }, /journal at \$\.length/],
    ["revisions", { revisions: ["R1", "R2"] }, /revisions/],
    ["operations", { operations: ["O1", "O2"] }, /operations/],
    ["nonce", { nonce: { lineage: "L1", counter: 8n } }, /nonce record of A at \$\.counter/],
    ["cursor", { cursor: { declared: 102n } }, /cursor record of A at \$\.declared/],
    ["device-record", { other: { flags: ["behind"] } }, /device record of A/],
  ] as const;

  for (const [clause, changes, reason] of clauses) {
    test(`fails when a rejection changes the ${clause}`, () => {
      const w = new World();
      reject(w, view(changes));
      assertFinding(checkInv8(w.state, w.ledger), "INV-8", clause, reason);
    });
  }

  test("fails when a rejection removes a device record", () => {
    const w = new World();
    reject(w, { ...view(), deviceRecords: [] });
    assertFinding(
      checkInv8(w.state, w.ledger),
      "INV-8",
      "device-record",
      /removed the record of A/,
    );
  });

  test("fails when a rejection adds a device record", () => {
    const w = new World();
    const after = view();
    const record = after.deviceRecords[0];
    assert.ok(record);
    reject(w, { ...after, deviceRecords: [record, { ...record, device: B }] });
    assertFinding(checkInv8(w.state, w.ledger), "INV-8", "device-record", /added a record for B/);
  });

  /** A rejection of A when the server held no record of A yet, adding this record of `device`. */
  const rejectUnknown = (w: World, device: DeviceId, record: Partial<DeviceRecordView>) => {
    const before: ServerRecordsView = { ...view(), deviceRecords: [] };
    const added: DeviceRecordView = {
      device,
      nonce: { currentLineage: null, lastCounter: null, lastRequestDigest: null },
      cursor: { lastDeclaredCursor: null, cursorAdvancedAt: null },
      other: { vaultId: "V", reconcileOpen: false, lastAckAt: null, report: null, flags: [] },
      contact: { lastContactAt: 9, lastRejection: "epoch-mismatch" },
      ...record,
    };
    w.ledger.recordRejection({
      device: A,
      code: "epoch-mismatch",
      before,
      after: { ...before, deviceRecords: [added] },
    });
  };

  test("passes when a rejection of an unknown device adds its record of contact alone", () => {
    const w = new World();
    rejectUnknown(w, A, {});
    assertClean(checkInv8(w.state, w.ledger));
  });

  const unknownClauses = [
    ["another device", B, {}],
    [
      "a lineage",
      A,
      { nonce: { currentLineage: "L1", lastCounter: null, lastRequestDigest: null } },
    ],
    ["a cursor", A, { cursor: { lastDeclaredCursor: 100n, cursorAdvancedAt: null } }],
    ["a flag", A, { other: { vaultId: "V", reconcileOpen: false, flags: ["behind"] } }],
    ["an open reconcile", A, { other: { vaultId: "V", reconcileOpen: true, flags: [] } }],
  ] as const;

  for (const [what, device, record] of unknownClauses) {
    test(`fails when a rejection of an unknown device adds a record with ${what}`, () => {
      const w = new World();
      rejectUnknown(w, device, record);
      assertFinding(checkInv8(w.state, w.ledger), "INV-8", "device-record", /added a record/);
    });
  }

  test("every recorded rejection is judged, not only the latest", () => {
    const w = new World();
    reject(w, view({ journal: [] }));
    reject(w, view());
    assertFinding(checkInv8(w.state, w.ledger), "INV-8", "journal", /nonce-regressed/);
  });

  /** A memo that counts how many times it really judged a rejection. */
  function countingMemo(): { memo: Memo; judged: () => number } {
    const real = new CheckpointMemo();
    let judged = 0;
    const memo: Memo = {
      ...NO_MEMO,
      row: (name, record, inputs, compute) =>
        real.row(name, record, inputs, () => {
          judged += 1;
          return compute();
        }),
    };
    return { memo, judged: () => judged };
  }

  test("with the kernel's memo each rejection is judged once, and the findings are the same", () => {
    const w = new World();
    const { memo, judged } = countingMemo();
    const changes = [{}, ...clauses.map(([, change]) => change)];
    for (let i = 0; i < 210; i += 1) {
      reject(w, view(changes[i % changes.length]));
      const cached = checkInv8(w.state, w.ledger, memo);
      assert.deepEqual(cached, checkInv8(w.state, w.ledger));
      assert.deepEqual(checkInv8(w.state, w.ledger, memo), cached);
    }
    assert.equal(judged(), 210);
    // Every clause is among the findings, 30 times each: the memo dropped none.
    assert.equal(checkInv8(w.state, w.ledger, memo).length, 180);
  });

  test("on a run with many rejections the memo's findings are those of judging every rejection", () => {
    // After a rollback the devices stay suspended until the owner confirms the device list (FR-083),
    // so every check they make for half an hour is rejected.
    const run = new ScriptedRun({ twin: false });
    run.apply({ kind: "settle" });
    const content = utf8Encode("one");
    run.apply({ kind: "save", device: A, path: P_REJ, content, derived: "none" });
    run.apply({ kind: "settle" });
    run.apply({ kind: "rollback-server", toSeq: 0n as Seq });
    run.apply({ kind: "restart", node: "server" });
    for (let minute = 0; minute < 30; minute += 1) {
      for (const device of run.devices) {
        run.apply({ kind: "app-state", device, state: "returned-to-app" });
      }
      run.apply({ kind: "advance", ms: 60_000 });
    }
    const rejections = run.ledger.log.rejections.length;
    assert.ok(rejections >= 20, `${rejections} rejections`);
    const { memo, judged } = countingMemo();
    const state = run.truth();
    const full = checkInv8(state, run.ledger, NO_MEMO);
    assert.deepEqual(checkInv8(state, run.ledger, memo), full);
    assert.deepEqual(checkInv8(state, run.ledger, memo), full);
    assert.equal(judged(), rejections);
  });
});

describe("INV-6 journal compaction (FR-012)", () => {
  const G = file("G");
  const OTHER = path("notes/other.md");

  /** The store compacted the entry at this sequence, and the kernel told the ledger. */
  function compact(w: World, seq: bigint, operation: string): void {
    w.state.server.journal = w.state.server.journal.filter((entry) => entry.seq !== seq);
    w.ledger.recordJournalCompaction({ seq: seq as Seq, operationId: op(operation) });
  }

  test("passes when compaction removes an edit that a later edit supersedes", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2 });
    w.commit({ op: "O3", rev: "R3", kind: "edit", hash: C3 });
    compact(w, 102n, "O2");
    assert.deepEqual(
      w.ledger.log.compactions.map((compaction) => compaction.lawful),
      [true],
    );
    assertClean(checkInv6(w.state, w.ledger));
  });

  test("SP-056: passes when a later delete supersedes the edit", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2 });
    w.commit({ op: "O3", rev: "R3", kind: "delete", hash: C2, state: "deleted" });
    compact(w, 102n, "O2");
    assertClean(checkInv6(w.state, w.ledger));
  });

  test("passes when a later move supersedes the edit", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2 });
    w.commit({ op: "O3", rev: "R3", kind: "move", hash: C2, path: OTHER });
    compact(w, 102n, "O2");
    assertClean(checkInv6(w.state, w.ledger));
  });

  test("fails when compaction removes a file's latest edit, which only another file follows", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2 });
    w.commit({ op: "O3", rev: "R3", kind: "create", hash: C3, file: G, path: OTHER });
    compact(w, 102n, "O2");
    assertFinding(checkInv6(w.state, w.ledger), "INV-6", "unlawful-compaction", /sequence 102/);
  });

  test("fails when compaction removes a create", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2 });
    compact(w, 101n, "O1");
    assertFinding(checkInv6(w.state, w.ledger), "INV-6", "unlawful-compaction", /sequence 101/);
  });

  test("fails when compaction removes a restore, even one that changed only content", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "restore", hash: C2 });
    w.commit({ op: "O3", rev: "R3", kind: "edit", hash: C3 });
    compact(w, 102n, "O2");
    assertFinding(checkInv6(w.state, w.ledger), "INV-6", "unlawful-compaction", /sequence 102/);
  });

  test("passes when compaction removes any entry below the harness floor", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2 });
    w.ledger.recordRetentionFloor(102n as Seq);
    compact(w, 101n, "O1");
    assertClean(checkInv6(w.state, w.ledger));
  });

  test("near miss: an entry at the floor itself is held to FR-012", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2 });
    w.ledger.recordRetentionFloor(101n as Seq);
    compact(w, 101n, "O1");
    assertFinding(checkInv6(w.state, w.ledger), "INV-6", "unlawful-compaction", /sequence 101/);
  });

  test("fails for an edit entry whose revision also moved the file", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2, path: OTHER });
    w.commit({ op: "O3", rev: "R3", kind: "edit", hash: C3, path: OTHER });
    compact(w, 102n, "O2");
    assertFinding(checkInv6(w.state, w.ledger), "INV-6", "unlawful-compaction", /sequence 102/);
  });

  test("fails for an edit entry that brought a deleted file back", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "delete", hash: C1, state: "deleted" });
    w.commit({ op: "O3", rev: "R3", kind: "edit", hash: C2 });
    w.commit({ op: "O4", rev: "R4", kind: "edit", hash: C3 });
    compact(w, 103n, "O3");
    assertFinding(checkInv6(w.state, w.ledger), "INV-6", "unlawful-compaction", /sequence 103/);
  });

  test("fails for an edit entry whose revision is a delete", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C1, state: "deleted" });
    w.commit({ op: "O3", rev: "R3", kind: "revival", hash: C2 });
    compact(w, 102n, "O2");
    assertFinding(checkInv6(w.state, w.ledger), "INV-6", "unlawful-compaction", /sequence 102/);
  });

  test("fails for an edit entry with two revisions", () => {
    const w = new World();
    const revision = (name: string, ordinal: number, hash: typeof C2) => ({
      revisionId: rev(name),
      file: F,
      ordinal,
      contentHash: hash,
      path: P,
      state: "live" as const,
      origin: "device" as const,
      role: "current" as const,
    });
    w.ledger.recordCommit({
      epoch: E1,
      seq: 102n as Seq,
      check: check("check-102"),
      kind: "edit",
      operationId: op("O2"),
      revisions: [revision("R2", 2, C2), revision("R3", 3, C3)],
      plainChangePaths: [P],
    });
    w.commit({ op: "O4", rev: "R4", kind: "edit", hash: C4, seq: 103n });
    compact(w, 102n, "O2");
    assertFinding(checkInv6(w.state, w.ledger), "INV-6", "unlawful-compaction", /sequence 102/);
  });

  test("fails when the compacted edit is no longer in this history", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2 });
    w.commit({ op: "O3", rev: "R3", kind: "edit", hash: C3 });
    w.state.server.journal = w.state.server.journal.filter((entry) => entry.seq < 102n);
    w.ledger.recordRollback({
      removedRevisions: [rev("R2"), rev("R3")],
      removedHashes: [],
      removedUndoPoints: [],
    });
    compact(w, 102n, "O2");
    assertFinding(checkInv6(w.state, w.ledger), "INV-6", "unlawful-compaction", /sequence 102/);
  });

  test("fails when an entry leaves the journal without a compaction", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2 });
    w.commit({ op: "O3", rev: "R3", kind: "edit", hash: C3 });
    w.state.server.journal = w.state.server.journal.filter((entry) => entry.seq !== 102n);
    assertFinding(checkInv6(w.state, w.ledger), "INV-6", "entry-lost", /102 of operation O2/);
  });

  test("near miss: a compaction of another operation does not excuse a lost entry", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2 });
    w.commit({ op: "O3", rev: "R3", kind: "edit", hash: C3 });
    compact(w, 102n, "O9");
    const findings = checkInv6(w.state, w.ledger);
    assertFinding(findings, "INV-6", "entry-lost", /102 of operation O2/);
    assertFinding(findings, "INV-6", "unlawful-compaction", /sequence 102/);
  });

  test("fails when an entry from before a rollback, still in this history, goes missing", () => {
    const w = new World();
    w.commit({ op: "O2", rev: "R2", kind: "edit", hash: C2 });
    w.commit({ op: "O3", rev: "R3", kind: "edit", hash: C3 });
    w.state.server.journal = w.state.server.journal.filter((entry) => entry.seq < 102n);
    w.ledger.recordRollback({
      removedRevisions: [rev("R3")],
      removedHashes: [],
      removedUndoPoints: [],
    });
    assertFinding(checkInv6(w.state, w.ledger), "INV-6", "entry-lost", /102 of operation O2/);
  });

  test("exemption: a rollback takes an entry with no revisions out of this history", () => {
    const w = new World();
    w.ledger.recordCommit({
      epoch: E1,
      seq: 102n as Seq,
      check: check("check-102"),
      kind: "conflict-note",
      operationId: op("O2"),
      revisions: [],
      plainChangePaths: [],
    });
    w.ledger.recordRollback({ removedRevisions: [], removedHashes: [], removedUndoPoints: [] });
    assertClean(checkInv6(w.state, w.ledger));
  });
});

function delivered(seq: bigint) {
  return {
    device: A,
    epoch: E1,
    seq: seq as Seq,
    kind: "edit" as const,
    file: null,
    revision: null,
    path: null,
  };
}

// Seeds 399 and 949: a DeleteHold does not record whether the held delete came from the web UI or
// the API (data-model 2.12), so the server writes the accepted revision's origin as `web` for both.
describe("INV-3 a held server-origin delete the owner accepted", () => {
  function heldThenAccepted(issued: "web" | "api" | null, held = true): World {
    const w = new World();
    if (issued !== null) {
      w.ledger.recordServerOriginDelete({ origin: issued, file: F, observedRevision: R1 });
    }
    if (held) w.decide(null, "O2", "delete", "delete-held", { base: R1, holdId: hold("H1") });
    w.commit({ op: "O2", rev: "R2", kind: "delete", hash: C1, state: "deleted", origin: "web" });
    if (!held) w.decide(null, "O2", "delete", "committed", { base: R1, revisions: [rev("R2")] });
    return w;
  }

  test("passes for a held API delete committed with origin web", () => {
    assertClean(checkInv3(heldThenAccepted("api").state, heldThenAccepted("api").ledger));
  });

  test("passes for a held web delete", () => {
    const w = heldThenAccepted("web");
    assertClean(checkInv3(w.state, w.ledger));
  });

  test("near miss: an accepted held delete nobody issued is still reported", () => {
    const w = heldThenAccepted(null);
    assertFinding(checkInv3(w.state, w.ledger), "INV-3", "untraced-delete", /no web delete/);
  });

  test("near miss: a web delete revision that was never held does not trace to an API delete", () => {
    const w = heldThenAccepted("api", false);
    assertFinding(checkInv3(w.state, w.ledger), "INV-3", "untraced-delete", /no web delete/);
  });

  test("near miss: a hold held for a device's delete does not make it a server-origin delete", () => {
    const w = new World();
    w.ledger.recordServerOriginDelete({ origin: "api", file: F, observedRevision: R1 });
    w.decide(A, "O2", "delete", "delete-held", { base: R1, holdId: hold("H1") });
    w.commit({ op: "O2", rev: "R2", kind: "delete", hash: C1, state: "deleted", origin: "web" });
    assertFinding(checkInv3(w.state, w.ledger), "INV-3", "untraced-delete", /no web delete/);
  });

  test("near miss: one issued API delete explains one accepted delete only", () => {
    const w = heldThenAccepted("api");
    w.commit({ op: "O3", rev: "R3", kind: "create", hash: C2 });
    w.decide(null, "O4", "delete", "delete-held", { base: rev("R3"), holdId: hold("H2") });
    w.commit({ op: "O4", rev: "R4", kind: "delete", hash: C2, state: "deleted", origin: "web" });
    assertFinding(checkInv3(w.state, w.ledger), "INV-3", "untraced-delete", /R4.*no web delete/);
  });
});
