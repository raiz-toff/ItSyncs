import {
  type ContentHash,
  type RevisionId,
  type Seq,
  toSeq,
  type VaultId,
} from "@obsidockd/protocol";
import type { RetentionPort } from "../ports/index.js";

/**
 * Why a piece of content is kept. `expendable` content goes at the next maintenance, and a `base`
 * revision goes once the floor has passed the sequence that names it.
 */
export type RetainedRole = "current" | "conflict-copy" | "held-delete" | "base" | "expendable";

export interface RetainedContent {
  readonly hash: ContentHash;
  readonly role: RetainedRole;
  /** The revision holding this content, so an undo point can name it. */
  readonly revision?: RevisionId;
  /** For a `base`: the sequence of the revision a device may name. */
  readonly seq?: Seq;
}

interface VaultRetention {
  floor: Seq;
  proposedFloor: Seq | null;
  /** Maintenance runs so far. Each one ends a retention window. */
  window: number;
  readonly contents: Map<ContentHash, RetainedContent>;
  /** The window each pin was taken in. */
  readonly pins: Map<ContentHash, number>;
  readonly undoPoints: Map<string, readonly RevisionId[]>;
  quotaReached: boolean;
}

/** What outlives a crash of the double that writes to it. */
export interface RetentionDisk {
  readonly vaults: Map<VaultId, VaultRetention>;
}

export interface ScriptedRetentionOptions {
  /** Answers `contentHeld` from a store, when one holds the real bytes. */
  readonly source?: { contentHeld(vault: VaultId, hash: ContentHash): boolean };
  /**
   * Told about each piece of content maintenance may remove. Returning false means the store that
   * holds the bytes still protects them, so the content stays retained here as well.
   */
  readonly onRemove?: (vault: VaultId, hash: ContentHash) => boolean | undefined;
  /** Told each time the floor moves. */
  readonly onFloor?: (vault: VaultId, floor: Seq) => void;
  /**
   * Compacts the journal at the end of each maintenance run, as the retention feature's store
   * does inside `run-retention` (FR-012). The store decides what may go (Table H rule 9).
   */
  readonly compact?: (vault: VaultId) => void;
}

/**
 * The `RetentionPort` double (table-h-interfaces section 6). Each `runMaintenance` ends one retention
 * window and removes only what no rule protects. A pin or an undo point is written by a store
 * `commit` in production, so here the test records them through `pin` and `addUndoPoint`.
 */
export class ScriptedRetention implements RetentionPort {
  readonly #disk: RetentionDisk;
  readonly #options: ScriptedRetentionOptions;

  constructor(options: ScriptedRetentionOptions = {}, disk: RetentionDisk = { vaults: new Map() }) {
    this.#options = options;
    this.#disk = disk;
  }

  floor(vault: VaultId): Seq {
    return this.#vault(vault).floor;
  }

  contentHeld(vault: VaultId, hash: ContentHash): boolean {
    if (this.#options.source !== undefined) return this.#options.source.contentHeld(vault, hash);
    return this.#vault(vault).contents.has(hash);
  }

  runMaintenance(vault: VaultId): void {
    const state = this.#vault(vault);
    state.window++;
    if (state.proposedFloor !== null && state.proposedFloor > state.floor) {
      state.floor = state.proposedFloor;
      this.#options.onFloor?.(vault, state.floor);
    }
    state.proposedFloor = null;
    for (const content of [...state.contents.values()]) {
      if (!this.#mayRemove(state, content)) continue;
      if (this.#options.onRemove?.(vault, content.hash) !== false) {
        state.contents.delete(content.hash);
      }
    }
    for (const [hash, window] of state.pins) {
      if (state.window > window + 1) state.pins.delete(hash);
    }
    this.#options.compact?.(vault);
  }

  // The script.

  addContent(vault: VaultId, content: RetainedContent): void {
    this.#vault(vault).contents.set(content.hash, { ...content });
  }

  /** The next maintenance moves the floor here, unless that would lower it. */
  proposeFloor(vault: VaultId, floor: Seq): void {
    this.#vault(vault).proposedFloor = floor;
  }

  /** A new epoch starts a new floor, the only time the floor may fall. */
  startEpoch(vault: VaultId, floor: Seq = toSeq(0n)): void {
    const state = this.#vault(vault);
    state.floor = floor;
    state.proposedFloor = null;
    this.#options.onFloor?.(vault, floor);
  }

  pin(vault: VaultId, hash: ContentHash): void {
    const state = this.#vault(vault);
    state.pins.set(hash, state.window);
  }

  addUndoPoint(vault: VaultId, undoPointId: string, revisions: readonly RevisionId[]): void {
    this.#vault(vault).undoPoints.set(undoPointId, [...revisions]);
  }

  /** Only the owner ends an undo point (FR-129). */
  deleteUndoPoint(vault: VaultId, undoPointId: string): void {
    this.#vault(vault).undoPoints.delete(undoPointId);
  }

  setQuotaReached(vault: VaultId, reached: boolean): void {
    this.#vault(vault).quotaReached = reached;
  }

  /** Ends this instance and opens the same durable state again. */
  crash(): ScriptedRetention {
    return new ScriptedRetention(this.#options, this.#disk);
  }

  #mayRemove(state: VaultRetention, content: RetainedContent): boolean {
    const pinnedIn = state.pins.get(content.hash);
    if (pinnedIn !== undefined && state.window <= pinnedIn + 1) return false;
    const revision = content.revision;
    if (revision !== undefined) {
      for (const revisions of state.undoPoints.values()) {
        if (revisions.includes(revision)) return false;
      }
    }
    if (content.role === "expendable") return true;
    if (content.role === "base") return content.seq !== undefined && content.seq < state.floor;
    return false;
  }

  #vault(vault: VaultId): VaultRetention {
    let state = this.#disk.vaults.get(vault);
    if (state === undefined) {
      state = {
        floor: toSeq(0n),
        proposedFloor: null,
        window: 0,
        contents: new Map(),
        pins: new Map(),
        undoPoints: new Map(),
        quotaReached: false,
      };
      this.#disk.vaults.set(vault, state);
    }
    return state;
  }
}
