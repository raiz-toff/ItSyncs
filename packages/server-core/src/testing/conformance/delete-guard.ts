import {
  type FileId,
  fileIdFromBytes,
  type HoldId,
  holdIdFromBytes,
  type MaybePromise,
  type OperationId,
  operationIdFromBytes,
  type RevisionId,
  revisionIdFromBytes,
  type VaultId,
} from "@obsidockd/protocol";
import { type ConformanceHarness, type KitReport, runKit } from "@obsidockd/protocol/testing";
import type { DeleteGuardPort, DeleteRequest, DiskChangeBatch } from "../../ports/index.js";
import type { BatchAnswer, DeleteAnswer, GuardCounts } from "../scripted-delete-guard.js";

export interface DeleteGuardSubject {
  readonly guard: DeleteGuardPort;
  /** Decides what the guard answers to this operation the first time it is asked. */
  scriptOperation(operationId: OperationId, answer: DeleteAnswer): MaybePromise<void>;
  /** Decides what the guard answers to this batch the first time it is asked. */
  scriptBatch(batchId: string, answer: BatchAnswer): MaybePromise<void>;
  /** The owner decides the held operation. */
  ownerDecides(operationId: OperationId): MaybePromise<void>;
  /** A device of the vault pairs again. */
  devicePairsAgain(vault: VaultId, device: string): MaybePromise<void>;
  counted(vault: VaultId): MaybePromise<GuardCounts>;
}

const VAULT: VaultId = "vault-one";
const filled = (value: number): Uint8Array => new Uint8Array(16).fill(value);
const FILE: FileId = fileIdFromBytes(filled(1));
const BASE: RevisionId = revisionIdFromBytes(filled(2));
const HOLD: HoldId = holdIdFromBytes(filled(3));
const OTHER_HOLD: HoldId = holdIdFromBytes(filled(4));
const OPERATION: OperationId = operationIdFromBytes(filled(5));
const OTHER_OPERATION: OperationId = operationIdFromBytes(filled(6));

const request = (operationId: OperationId = OPERATION): DeleteRequest => ({
  vault: VAULT,
  device: "device-one",
  file: FILE,
  base: BASE,
  operationId,
  movedOutOfSyncedSet: false,
});

const batch = (batchId: string, edited = 2, created = 1): DiskChangeBatch => ({
  vault: VAULT,
  batchId,
  edited,
  created,
});

/** The rules of table-h-interfaces section 4. */
export function runDeleteGuardConformance(
  harness: ConformanceHarness<DeleteGuardSubject>,
): Promise<KitReport> {
  const { assert } = harness;

  return runKit(harness, "DeleteGuardPort", {
    "consult returns the scripted answer": async () => {
      const subject = await harness.make();
      await subject.scriptOperation(OPERATION, { kind: "hold", holdId: HOLD });
      assert.deepEqual(
        await subject.guard.consult(request()),
        { kind: "hold", holdId: HOLD },
        "the held operation",
      );
      assert.deepEqual(
        await subject.guard.consult(request(OTHER_OPERATION)),
        { kind: "apply" },
        "an operation with no script applies",
      );
    },
    "consult is idempotent per operation and counts once": async () => {
      const subject = await harness.make();
      await subject.scriptOperation(OPERATION, { kind: "hold", holdId: HOLD });
      const first = await subject.guard.consult(request());
      await subject.scriptOperation(OPERATION, { kind: "apply" });
      assert.deepEqual(await subject.guard.consult(request()), first, "a repeat gets the answer");
      assert.equal((await subject.counted(VAULT)).operations, 1, "and counts once");
    },
    "consultDiskChanges returns the scripted answer and applies with no script": async () => {
      const subject = await harness.make();
      await subject.scriptBatch("batch-held", { kind: "hold" });
      assert.deepEqual(
        await subject.guard.consultDiskChanges(batch("batch-held")),
        { kind: "hold" },
        "the held batch",
      );
      assert.deepEqual(
        await subject.guard.consultDiskChanges(batch("batch-free")),
        { kind: "apply" },
        "a batch with no script applies",
      );
    },
    "consultDiskChanges is idempotent per batch and counts once": async () => {
      const subject = await harness.make();
      await subject.scriptBatch("batch-one", { kind: "hold" });
      const first = await subject.guard.consultDiskChanges(batch("batch-one", 3, 2));
      await subject.scriptBatch("batch-one", { kind: "apply" });
      assert.deepEqual(
        await subject.guard.consultDiskChanges(batch("batch-one", 3, 2)),
        first,
        "a repeat gets the same answer",
      );
      const counts = await subject.counted(VAULT);
      assert.equal(counts.edited, 3, "edits counted once");
      assert.equal(counts.created, 2, "creations counted once");
    },
    "a crash and rescan never counts the same changes twice": async () => {
      const subject = await harness.make();
      await subject.scriptBatch("batch-one", { kind: "hold" });
      await subject.guard.consultDiskChanges(batch("batch-one", 3, 2));
      const reopened = await harness.crashAndReopen(subject);
      assert.deepEqual(
        await reopened.guard.consultDiskChanges(batch("batch-one", 3, 2)),
        { kind: "hold" },
        "the answer survives",
      );
      const counts = await reopened.counted(VAULT);
      assert.equal(counts.edited, 3, "the edits are not counted again");
      assert.equal(counts.created, 2, "the creations are not counted again");
    },
    "counts and hold answers survive a crash": async () => {
      const subject = await harness.make();
      await subject.scriptOperation(OPERATION, { kind: "hold", holdId: HOLD });
      await subject.guard.consult(request());
      const reopened = await harness.crashAndReopen(subject);
      assert.deepEqual(
        await reopened.guard.consult(request()),
        { kind: "hold", holdId: HOLD },
        "the hold answer survives",
      );
      assert.equal((await reopened.counted(VAULT)).operations, 1, "the count survives");
    },
    "a hold stays valid until the owner decides": async () => {
      const subject = await harness.make();
      await subject.scriptOperation(OPERATION, { kind: "hold", holdId: HOLD });
      await subject.guard.consult(request());
      await subject.scriptOperation(OPERATION, { kind: "hold", holdId: OTHER_HOLD });
      for (let repeat = 0; repeat < 3; repeat++) {
        assert.deepEqual(
          await subject.guard.consult(request()),
          { kind: "hold", holdId: HOLD },
          "the same hold",
        );
      }
      await subject.ownerDecides(OPERATION);
      assert.deepEqual(
        await subject.guard.consult(request()),
        { kind: "apply" },
        "the owner's decision ended the hold",
      );
    },
    "re-pairing a device never resets a count": async () => {
      const subject = await harness.make();
      await subject.guard.consult(request());
      await subject.guard.consultDiskChanges(batch("batch-one", 4, 1));
      await subject.devicePairsAgain(VAULT, "device-one");
      const counts = await subject.counted(VAULT);
      assert.equal(counts.operations, 1, "operations are still counted");
      assert.equal(counts.edited, 4, "edits are still counted");
      assert.equal(counts.created, 1, "creations are still counted");
    },
  });
}
