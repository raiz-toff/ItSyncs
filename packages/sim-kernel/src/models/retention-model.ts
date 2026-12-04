/**
 * The `RetentionPort` model used in random runs (simulation-kernel section 3, "Random workload").
 *
 * It keeps every rule of the `RetentionPort` conformance kit (Table H section 6) and adds what a
 * random run needs beyond `ScriptedRetention`: expendable history is kept for a number of
 * retention windows before it may go, a reached quota ends that grace early, and the floor can be
 * proposed from the lowest position a device has reported, so the floor follows the devices. Its
 * options match `ScriptedRetentionOptions`, so the kernel can put it in the same place.
 *
 * Each `runMaintenance` ends one retention window. Nothing is removed that a pin, an undo point,
 * the floor or the content's role protects.
 */
import {
  type ContentHash,
  type RevisionId,
  type Seq,
  toSeq,
  type VaultId,
} from "@obsidockd/protocol";
import type { RetentionPort } from "@obsidockd/server-core";
import type { RetainedContent, ScriptedRetentionOptions } from "@obsidockd/server-core/testing";

export interface RetentionModelOptions extends ScriptedRetentionOptions {
  /**
   * Windows expendable content outlives the window it was added in, while the quota is not
   * reached. The default, 0, lets it go at the next maintenance, as the conformance kit expects.
   */
  readonly historyWindows?: number;
}

interface HeldContent extends RetainedContent {
  /** The window the content was added in. */
  readonly addedIn: number;
}

interface VaultState {
  floor: Seq;
  proposedFloor: Seq | null;
  window: number;
  readonly contents: Map<ContentHash, HeldContent>;
  /** The window each pin was last taken in. */
  readonly pins: Map<ContentHash, number>;
  readonly undoPoints: Map<string, readonly RevisionId[]>;
  /** The lowest sequence each device may still name as a base. */
  readonly devicePositions: Map<string, Seq>;
  quotaReached: boolean;
}

/** What outlives a crash of the model. */
export interface RetentionModelDisk {
  readonly vaults: Map<VaultId, VaultState>;
}

export function newRetentionModelDisk(): RetentionModelDisk {
  return { vaults: new Map() };
}

/** The retention model of `RetentionPort` (table-h-interfaces section 6). */
export class RetentionModel implements RetentionPort {
  readonly #options: RetentionModelOptions;
  readonly #disk: RetentionModelDisk;
  readonly #historyWindows: number;

  constructor(
    options: RetentionModelOptions = {},
    disk: RetentionModelDisk = newRetentionModelDisk(),
  ) {
    const historyWindows = options.historyWindows ?? 0;
    if (!Number.isSafeInteger(historyWindows) || historyWindows < 0) {
      throw new RangeError("historyWindows must be a non-negative safe integer");
    }
    this.#options = options;
    this.#disk = disk;
    this.#historyWindows = historyWindows;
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
    const proposal = this.#proposal(state);
    if (proposal !== null && proposal > state.floor) {
      state.floor = proposal;
      this.#options.onFloor?.(vault, state.floor);
    }
    state.proposedFloor = null;
    const protectedRevisions = new Set<RevisionId>();
    for (const revisions of state.undoPoints.values()) {
      for (const revision of revisions) protectedRevisions.add(revision);
    }
    // Sorted by hash, so the order the store hears about removals does not depend on insertion.
    const candidates = [...state.contents.values()].sort((a, b) =>
      a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0,
    );
    for (const content of candidates) {
      if (!this.#mayRemove(state, content, protectedRevisions)) continue;
      if (this.#options.onRemove?.(vault, content.hash) !== false) {
        state.contents.delete(content.hash);
      }
    }
    for (const [hash, window] of [...state.pins]) {
      if (state.window > window + 1) state.pins.delete(hash);
    }
    this.#options.compact?.(vault);
  }

  // The workload's controls, which a store commit or the owner provides in production.

  /** Puts content under retention, or changes the role of content already held. */
  addContent(vault: VaultId, content: RetainedContent): void {
    const state = this.#vault(vault);
    const existing = state.contents.get(content.hash);
    state.contents.set(content.hash, { ...content, addedIn: existing?.addedIn ?? state.window });
  }

  /** The next maintenance moves the floor here, unless that would lower it. */
  proposeFloor(vault: VaultId, floor: Seq): void {
    this.#vault(vault).proposedFloor = floor;
  }

  /**
   * A device reports the lowest sequence it may still name. Maintenance never moves the floor
   * past the lowest reported position, so a device at or above the floor keeps its bases.
   */
  reportDevicePosition(vault: VaultId, device: string, position: Seq): void {
    this.#vault(vault).devicePositions.set(device, position);
  }

  /** A device is gone for good, so its position no longer holds the floor back. */
  forgetDevice(vault: VaultId, device: string): void {
    this.#vault(vault).devicePositions.delete(device);
  }

  /** A new epoch starts a new floor, the only time the floor may fall. */
  startEpoch(vault: VaultId, floor: Seq = toSeq(0n)): void {
    const state = this.#vault(vault);
    state.floor = floor;
    state.proposedFloor = null;
    state.devicePositions.clear();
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
  crash(): RetentionModel {
    return new RetentionModel(this.#options, this.#disk);
  }

  /**
   * The floor maintenance moves to: the proposal, or with no proposal the lowest reported device
   * position, and never above the lowest reported device position.
   */
  #proposal(state: VaultState): Seq | null {
    let lowest: Seq | null = null;
    for (const position of state.devicePositions.values()) {
      if (lowest === null || position < lowest) lowest = position;
    }
    const proposal = state.proposedFloor ?? lowest;
    if (proposal === null) return null;
    return lowest !== null && lowest < proposal ? lowest : proposal;
  }

  #mayRemove(
    state: VaultState,
    content: HeldContent,
    protectedRevisions: ReadonlySet<RevisionId>,
  ): boolean {
    const pinnedIn = state.pins.get(content.hash);
    if (pinnedIn !== undefined && state.window <= pinnedIn + 1) return false;
    if (content.revision !== undefined && protectedRevisions.has(content.revision)) return false;
    switch (content.role) {
      case "expendable":
        return state.quotaReached || state.window > content.addedIn + this.#historyWindows;
      case "base":
        return content.seq !== undefined && content.seq < state.floor;
      default:
        // Current revisions, conflict copies and deletes awaiting the owner always stay.
        return false;
    }
  }

  #vault(vault: VaultId): VaultState {
    let state = this.#disk.vaults.get(vault);
    if (state === undefined) {
      state = {
        floor: toSeq(0n),
        proposedFloor: null,
        window: 0,
        contents: new Map(),
        pins: new Map(),
        undoPoints: new Map(),
        devicePositions: new Map(),
        quotaReached: false,
      };
      this.#disk.vaults.set(vault, state);
    }
    return state;
  }
}
