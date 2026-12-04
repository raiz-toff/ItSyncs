import type { EpochId, HistoryCheck, Seq, VaultId } from "@obsidockd/protocol";
import type { RestoreEvidencePort, ServedState, StartupReport } from "../ports/index.js";
import type {
  InMemoryServerStore,
  RestoreSnapshotOptions,
  ServerStoreSnapshot,
} from "./in-memory-server-store.js";

type HoldReason = Extract<StartupReport, { kind: "hold" }>["reason"];

interface VaultPosition {
  readonly head: Seq;
  readonly headCheck: HistoryCheck;
}

/**
 * What outlives a crash. The evidence is held apart from the journal, so replacing the database with
 * an older copy leaves it in place (FR-082).
 */
export interface RestoreEvidenceDisk {
  readonly evidence: Map<VaultId, VaultPosition>;
  readonly journal: Map<VaultId, VaultPosition>;
  problem: HoldReason | null;
  volumeAdopted: boolean;
  /** Set while `rebuild-journal` runs, so a start in the middle of it holds sync (FR-084). */
  rebuildRunning?: boolean;
}

/**
 * The `RestoreEvidencePort` double (table-h-interfaces section 8). It compares the evidence of what
 * was served with the journal it is told about, and reports scripted volume and journal problems.
 */
export class ScriptedRestoreEvidence implements RestoreEvidencePort {
  readonly #disk: RestoreEvidenceDisk;

  constructor(
    disk: RestoreEvidenceDisk = {
      evidence: new Map(),
      journal: new Map(),
      problem: null,
      volumeAdopted: false,
    },
  ) {
    this.#disk = disk;
  }

  startupCheck(): StartupReport {
    const { problem, volumeAdopted } = this.#disk;
    if (problem !== null && !(problem === "wrong-volume" && volumeAdopted)) {
      return { kind: "hold", reason: problem };
    }
    if (this.#disk.rebuildRunning === true) return { kind: "hold", reason: "rebuild-running" };
    return this.#journalBehind() ? { kind: "journal-behind" } : { kind: "ok" };
  }

  recordServed(state: ServedState): void {
    for (const { vault, head, headCheck } of state.vaults) {
      this.#disk.evidence.set(vault, { head, headCheck });
    }
  }

  acceptJournal(state: ServedState): void {
    this.#disk.evidence.clear();
    this.commitJournal(state);
    this.recordServed(state);
  }

  adoptVolume(): void {
    this.#disk.volumeAdopted = true;
  }

  // The script.

  /** The journal now holds this state, as after a commit that has not been served yet. */
  commitJournal(state: ServedState): void {
    for (const { vault, head, headCheck } of state.vaults) {
      this.#disk.journal.set(vault, { head, headCheck });
    }
  }

  /** Replaces the journal with an older copy, and leaves the evidence where it is (SP-157). */
  restoreOlderJournal(state: ServedState): void {
    this.#disk.journal.clear();
    this.commitJournal(state);
  }

  /** `rebuild-journal` writes a new journal from the current files (SP-167, SP-213). */
  rebuildJournal(state: ServedState): void {
    this.beginRebuildJournal();
    this.finishRebuildJournal(state);
  }

  /** `rebuild-journal` starts, so `startupCheck` reports the `rebuild-running` hold (FR-084). */
  beginRebuildJournal(): void {
    this.#disk.rebuildRunning = true;
  }

  /** `rebuild-journal` ends with this journal written, and the hold is no longer reported. */
  finishRebuildJournal(state: ServedState): void {
    this.restoreOlderJournal(state);
    this.#disk.rebuildRunning = false;
  }

  rebuildRunning(): boolean {
    return this.#disk.rebuildRunning === true;
  }

  /** Scripts the volume or journal problem `startupCheck` reports first. */
  reportProblem(problem: HoldReason | null): void {
    // A wrong volume that is newly reported has not been adopted, and one still reported has.
    if (problem === "wrong-volume" && this.#disk.problem !== "wrong-volume") {
      this.#disk.volumeAdopted = false;
    }
    this.#disk.problem = problem;
  }

  /** Ends this instance and opens the same durable state again. */
  crash(): ScriptedRestoreEvidence {
    return new ScriptedRestoreEvidence(this.#disk);
  }

  #journalBehind(): boolean {
    for (const [vault, served] of this.#disk.evidence) {
      const journal = this.#disk.journal.get(vault);
      if (journal === undefined || journal.head < served.head) return true;
      if (journal.head === served.head && journal.headCheck !== served.headCheck) return true;
    }
    return false;
  }
}

// A restored or rebuilt server, played on the store and the evidence together (FR-077, FR-084).

/**
 * The operator restores an older copy of the server's state, or an external tool rolls it back. The
 * store comes back from the copy, and the evidence, kept apart from the database, stays as it was, so
 * the next `startupCheck` reports the journal behind what was served (SP-157). Returns the store that
 * opened over the restored state.
 */
export function restoreOlderServer(
  store: InMemoryServerStore,
  evidence: ScriptedRestoreEvidence,
  snapshot: ServerStoreSnapshot,
  options: RestoreSnapshotOptions = {},
): InMemoryServerStore {
  const restored = store.restoreSnapshot(snapshot, options);
  evidence.restoreOlderJournal(restored.journalState());
  return restored;
}

/** `rebuild-journal` starts: sync holds with `rebuild-running`, durably and at startup (FR-084). */
export function beginRebuildJournal(
  store: InMemoryServerStore,
  evidence: ScriptedRestoreEvidence,
): void {
  evidence.beginRebuildJournal();
  store.beginRebuildJournal();
}

export interface FinishRebuildOptions {
  /** The new epoch. By default the store makes up one it has never used. */
  readonly epoch?: EpochId;
  /**
   * `accepted`, the default, runs the whole ending: the new epoch, `accept-journal`, then the flag
   * cleared. `epoch-committed` stops after the new epoch, as a crash there would, and leaves
   * `evidenceAcceptPending` for startup step 2 to finish without assigning a second epoch.
   */
  readonly stopAfter?: "epoch-committed" | "accepted";
}

/**
 * `rebuild-journal` ends with a new epoch, tokens suspended and the hold ended, so a device recovers
 * only through a cold-start reconcile once the owner confirms the device list (FR-084, SP-167).
 * Returns the new epoch.
 */
export function finishRebuildJournal(
  store: InMemoryServerStore,
  evidence: ScriptedRestoreEvidence,
  options: FinishRebuildOptions = {},
): EpochId {
  const epoch = store.finishRebuildJournal(options.epoch);
  const state = store.journalState();
  evidence.finishRebuildJournal(state);
  if (options.stopAfter === "epoch-committed") return epoch;
  evidence.acceptJournal(state);
  store.finishEvidenceAccept();
  return epoch;
}
