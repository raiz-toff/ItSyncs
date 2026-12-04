/**
 * The `DeleteGuardPort` model used in random runs (simulation-kernel section 3, "Random workload").
 *
 * A guard with real per-device and per-vault delete thresholds and a disk-change threshold per
 * batch. `delete-safety` owns the production numbers and this feature defines none (Table H
 * section 4, FR-132), so the numbers here are model parameters a profile may change.
 *
 * Like `ScriptedDeleteGuard`, the first answer to an operation or a batch is recorded durably, so a
 * repeat returns it and counts nothing, and a crash keeps answers and counts. A scenario or a
 * conformance kit may still script an answer, which takes the place of the thresholds for that one
 * operation or batch. The script is not durable.
 */
import {
  type DeviceId,
  type HoldId,
  holdIdFromBytes,
  type OperationId,
  sha256,
  utf8Encode,
  type VaultId,
} from "@obsidockd/protocol";
import type { DeleteGuardPort, DeleteRequest, DiskChangeBatch } from "@obsidockd/server-core";
import type { BatchAnswer, DeleteAnswer, GuardCounts } from "@obsidockd/server-core/testing";

export interface ThresholdGuardLimits {
  /** Unreviewed deletes one device may make in a vault before its next delete is held. */
  readonly deletesPerDevice: number;
  /** Unreviewed deletes all devices may make in a vault before the next delete is held. */
  readonly deletesPerVault: number;
  /** A batch whose edited plus created findings exceed this is held. */
  readonly changesPerBatch: number;
}

export const DEFAULT_THRESHOLD_GUARD_LIMITS: ThresholdGuardLimits = {
  deletesPerDevice: 3,
  deletesPerVault: 5,
  changesPerBatch: 8,
};

interface RecordedOperation {
  answer: DeleteAnswer;
  readonly vault: VaultId;
  readonly device: DeviceId | "server";
}

/** Deletes counted since the owner last decided a hold in the vault. */
interface Unreviewed {
  vault: number;
  readonly byDevice: Map<DeviceId | "server", number>;
}

/** What outlives a crash of the model. */
export interface ThresholdGuardDisk {
  readonly operations: Map<OperationId, RecordedOperation>;
  readonly batches: Map<string, BatchAnswer>;
  readonly counts: Map<VaultId, GuardCounts>;
  readonly unreviewed: Map<VaultId, Unreviewed>;
}

export function newThresholdGuardDisk(): ThresholdGuardDisk {
  return { operations: new Map(), batches: new Map(), counts: new Map(), unreviewed: new Map() };
}

/** A hold ID drawn from the operation ID alone, so a twin run holds under the same ID. */
export function thresholdHoldId(operationId: OperationId): HoldId {
  return holdIdFromBytes(
    sha256(utf8Encode(`threshold-guard-hold\n${operationId}`)).subarray(0, 16),
  );
}

function checkLimit(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer`);
  }
}

/** The threshold model of `DeleteGuardPort` (table-h-interfaces section 4). */
export class ThresholdDeleteGuard implements DeleteGuardPort {
  readonly limits: ThresholdGuardLimits;
  readonly #disk: ThresholdGuardDisk;
  readonly #operationScript = new Map<OperationId, DeleteAnswer>();
  readonly #batchScript = new Map<string, BatchAnswer>();

  constructor(
    limits: Partial<ThresholdGuardLimits> = {},
    disk: ThresholdGuardDisk = newThresholdGuardDisk(),
  ) {
    const merged = { ...DEFAULT_THRESHOLD_GUARD_LIMITS, ...limits };
    checkLimit("deletesPerDevice", merged.deletesPerDevice);
    checkLimit("deletesPerVault", merged.deletesPerVault);
    checkLimit("changesPerBatch", merged.changesPerBatch);
    this.limits = merged;
    this.#disk = disk;
  }

  consult(request: DeleteRequest): DeleteAnswer {
    const known = this.#disk.operations.get(request.operationId);
    if (known !== undefined) return { ...known.answer };
    this.#counts(request.vault).operations++;
    const unreviewed = this.#unreviewed(request.vault);
    unreviewed.vault++;
    const byDevice = (unreviewed.byDevice.get(request.device) ?? 0) + 1;
    unreviewed.byDevice.set(request.device, byDevice);
    const over =
      byDevice > this.limits.deletesPerDevice || unreviewed.vault > this.limits.deletesPerVault;
    const answer: DeleteAnswer =
      this.#operationScript.get(request.operationId) ??
      (over ? { kind: "hold", holdId: thresholdHoldId(request.operationId) } : { kind: "apply" });
    this.#disk.operations.set(request.operationId, {
      answer: { ...answer },
      vault: request.vault,
      device: request.device,
    });
    return { ...answer };
  }

  consultDiskChanges(batch: DiskChangeBatch): BatchAnswer {
    const known = this.#disk.batches.get(batch.batchId);
    if (known !== undefined) return { ...known };
    const counts = this.#counts(batch.vault);
    counts.edited += batch.edited;
    counts.created += batch.created;
    const over = batch.edited + batch.created > this.limits.changesPerBatch;
    const answer: BatchAnswer =
      this.#batchScript.get(batch.batchId) ?? (over ? { kind: "hold" } : { kind: "apply" });
    this.#disk.batches.set(batch.batchId, { ...answer });
    return { ...answer };
  }

  /**
   * The owner decided a held operation. Its recorded answer becomes `apply`, so a repeat is not
   * held again, and the vault's and that device's unreviewed deletes start again from zero. Totals
   * in `counted` never fall.
   */
  ownerDecides(operationId: OperationId): void {
    this.#operationScript.delete(operationId);
    const recorded = this.#disk.operations.get(operationId);
    if (recorded === undefined) return;
    recorded.answer = { kind: "apply" };
    const unreviewed = this.#unreviewed(recorded.vault);
    unreviewed.vault = 0;
    unreviewed.byDevice.set(recorded.device, 0);
  }

  /** Re-pairing a device resets nothing (Table H section 4). */
  devicePairsAgain(_vault: VaultId, _device: DeviceId): void {}

  // The script, for a scenario or a kit. It overrides the thresholds for one operation or batch.

  scriptOperation(operationId: OperationId, answer: DeleteAnswer): void {
    this.#operationScript.set(operationId, { ...answer });
  }

  scriptBatch(batchId: string, answer: BatchAnswer): void {
    this.#batchScript.set(batchId, { ...answer });
  }

  counted(vault: VaultId): GuardCounts {
    return { ...this.#counts(vault) };
  }

  /** Deletes counted toward the thresholds since the owner last decided a hold. */
  unreviewed(vault: VaultId, device?: DeviceId | "server"): number {
    const state = this.#unreviewed(vault);
    return device === undefined ? state.vault : (state.byDevice.get(device) ?? 0);
  }

  /** Ends this instance and opens the same durable state again. The script is not durable. */
  crash(): ThresholdDeleteGuard {
    return new ThresholdDeleteGuard(this.limits, this.#disk);
  }

  #counts(vault: VaultId): GuardCounts {
    let counts = this.#disk.counts.get(vault);
    if (counts === undefined) {
      counts = { operations: 0, edited: 0, created: 0 };
      this.#disk.counts.set(vault, counts);
    }
    return counts;
  }

  #unreviewed(vault: VaultId): Unreviewed {
    let state = this.#disk.unreviewed.get(vault);
    if (state === undefined) {
      state = { vault: 0, byDevice: new Map() };
      this.#disk.unreviewed.set(vault, state);
    }
    return state;
  }
}
