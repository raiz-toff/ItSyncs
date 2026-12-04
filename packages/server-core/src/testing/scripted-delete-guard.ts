import type { HoldId, OperationId, VaultId } from "@obsidockd/protocol";
import type { DeleteGuardPort, DeleteRequest, DiskChangeBatch } from "../ports/index.js";

export type DeleteAnswer = { kind: "apply" } | { kind: "hold"; holdId: HoldId };
export type BatchAnswer = { kind: "apply" } | { kind: "hold" };

/** What the guard has counted for one vault. Re-pairing a device never resets it. */
export interface GuardCounts {
  operations: number;
  edited: number;
  created: number;
}

/** What outlives a crash of the double that writes to it. */
export interface DeleteGuardDisk {
  readonly operations: Map<OperationId, DeleteAnswer>;
  readonly batches: Map<string, BatchAnswer>;
  readonly counts: Map<VaultId, GuardCounts>;
}

/**
 * The `DeleteGuardPort` double (table-h-interfaces section 4). The first answer to an operation or a
 * batch is recorded durably, so a repeat returns it and counts nothing, even if the script has since
 * changed. A hold stays valid until the owner decides. With no script the answer is `apply`.
 */
export class ScriptedDeleteGuard implements DeleteGuardPort {
  readonly #disk: DeleteGuardDisk;
  readonly #operationScript = new Map<OperationId, DeleteAnswer>();
  readonly #batchScript = new Map<string, BatchAnswer>();

  constructor(
    disk: DeleteGuardDisk = { operations: new Map(), batches: new Map(), counts: new Map() },
  ) {
    this.#disk = disk;
  }

  consult(request: DeleteRequest): DeleteAnswer {
    const known = this.#disk.operations.get(request.operationId);
    if (known !== undefined) return { ...known };
    const answer = this.#operationScript.get(request.operationId) ?? { kind: "apply" };
    this.#disk.operations.set(request.operationId, answer);
    this.#counts(request.vault).operations++;
    return { ...answer };
  }

  consultDiskChanges(batch: DiskChangeBatch): BatchAnswer {
    const known = this.#disk.batches.get(batch.batchId);
    if (known !== undefined) return { ...known };
    const answer = this.#batchScript.get(batch.batchId) ?? { kind: "apply" };
    this.#disk.batches.set(batch.batchId, answer);
    const counts = this.#counts(batch.vault);
    counts.edited += batch.edited;
    counts.created += batch.created;
    return { ...answer };
  }

  // The script.

  scriptOperation(operationId: OperationId, answer: DeleteAnswer): void {
    this.#operationScript.set(operationId, { ...answer });
  }

  scriptBatch(batchId: string, answer: BatchAnswer): void {
    this.#batchScript.set(batchId, { ...answer });
  }

  /** The owner decided, so this operation's recorded answer no longer stands. */
  ownerDecides(operationId: OperationId): void {
    this.#disk.operations.delete(operationId);
    this.#operationScript.delete(operationId);
  }

  counted(vault: VaultId): GuardCounts {
    return { ...this.#counts(vault) };
  }

  /** Ends this instance and opens the same durable state again. The script is not durable. */
  crash(): ScriptedDeleteGuard {
    return new ScriptedDeleteGuard(this.#disk);
  }

  #counts(vault: VaultId): GuardCounts {
    let counts = this.#disk.counts.get(vault);
    if (counts === undefined) {
      counts = { operations: 0, edited: 0, created: 0 };
      this.#disk.counts.set(vault, counts);
    }
    return counts;
  }
}
