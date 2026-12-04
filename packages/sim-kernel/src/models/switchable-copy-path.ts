/**
 * The server's conflict-copy path interface in scripted runs (table-h-interfaces section 2, FR-133).
 *
 * It proposes the candidates of `RevisionSuffixCopyPath` until a scenario switches it to occupied
 * (SP-347). While occupied, every candidate it proposes is a path a live file already blocks, so the
 * server's own freeness check finds none of the 16 free: the first 8 are the original path itself,
 * which the file in conflict holds, and the rest are the original's top-level directory at the
 * vault root, an ancestor of that file. The shape still leaves the original directory after the
 * first 8 and reaches the vault root by the last. A scripted step switches it back, so a device that
 * was told `retry-later` can finish and the run can settle.
 *
 * `RevisionSuffixCopyPath({ allOccupied })` cannot stand in for this: the server never asks the
 * interface whether a candidate is free, only for the candidates, and checks freeness itself.
 */
import type { ConflictCopyPathPolicy, RevisionId, VaultPath } from "@obsidockd/protocol";
import { RevisionSuffixCopyPath } from "@obsidockd/protocol/testing";

const ATTEMPTS_IN_ORIGINAL_DIRECTORY = 8;

export class SwitchableCopyPath implements ConflictCopyPathPolicy {
  readonly #free = new RevisionSuffixCopyPath();
  #occupied: boolean;

  constructor(occupied = false) {
    this.#occupied = occupied;
  }

  /** Whether every candidate is occupied. */
  get occupied(): boolean {
    return this.#occupied;
  }

  /** Every candidate is occupied from now on, or proposed as by `RevisionSuffixCopyPath` again. */
  setOccupied(occupied: boolean): void {
    this.#occupied = occupied;
  }

  candidate(original: VaultPath, copyRevision: RevisionId, attempt: number): VaultPath {
    // The double checks the attempt is one of the 16.
    const free = this.#free.candidate(original, copyRevision, attempt);
    if (!this.#occupied) return free;
    const top = original.split("/")[0] ?? original;
    return (attempt < ATTEMPTS_IN_ORIGINAL_DIRECTORY ? original : top) as VaultPath;
  }
}
