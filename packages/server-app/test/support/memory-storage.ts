/** A storage that keeps everything in memory, for tests of everything but the storage. */
import { epochIdFromBytes, toSafeCount, type VaultId } from "@obsidockd/protocol";
import type {
  ChunkResult,
  OpenUpload,
  PutChunk,
  RestoreEvidencePort,
  ServedState,
  ServerStore,
  StartupReport,
  UploadStatus,
} from "@obsidockd/server-core";
import { InMemoryServerStore } from "@obsidockd/server-core/testing";
import { freshBytes, NodeCrypto } from "#src/runtime-ports.js";
import { KeepEverything } from "#src/standins.js";
import type { Storage } from "#src/storage.js";
import { DeviceTokens } from "#src/tokens.js";

/** The store double, with the real clock for the age of an upload session. */
class ClockedMemoryStore extends InMemoryServerStore {
  override openUpload(command: OpenUpload): UploadStatus {
    this.setNow(Date.now());
    return super.openUpload(command);
  }

  override putChunk(command: PutChunk): ChunkResult {
    this.setNow(Date.now());
    return super.putChunk(command);
  }
}

/** What was last served, kept apart from the journal and compared with it at start (FR-082). */
export class ServedEvidence implements RestoreEvidencePort {
  readonly #store: Pick<ServerStore, "loadBoot">;
  #served = new Map<VaultId, ServedState["vaults"][number]>();

  constructor(store: Pick<ServerStore, "loadBoot">) {
    this.#store = store;
  }

  async startupCheck(): Promise<StartupReport> {
    const boot = await this.#store.loadBoot();
    for (const served of this.#served.values()) {
      const vault = boot.vaults.find((known) => known.vaultId === served.vault);
      const behind = vault === undefined || vault.head < served.head;
      const differs = vault?.head === served.head && vault.headCheck !== served.headCheck;
      if (behind || differs) return { kind: "journal-behind" };
    }
    return { kind: "ok" };
  }

  recordServed(state: ServedState): void {
    for (const vault of state.vaults) this.#served.set(vault.vault, vault);
  }

  acceptJournal(state: ServedState): void {
    this.#served = new Map(state.vaults.map((vault) => [vault.vault, vault]));
  }

  adoptVolume(): void {}
}

/** Keeps everything in memory. A restart loses it, device tokens included. */
export function openMemoryStorage(): Storage {
  const store = new ClockedMemoryStore({
    nowMs: Date.now(),
    meta: {
      currentEpoch: epochIdFromBytes(freshBytes(16)),
      secretGeneration: toSafeCount(1),
      secretReplaced: false,
      syncHold: null,
      evidenceAcceptPending: false,
      devicesSuspendedSince: null,
    },
  });
  return {
    store,
    retention: new KeepEverything((vault, hash) => store.contentHeld(vault, hash)),
    evidence: new ServedEvidence(store),
    crypto: new NodeCrypto(freshBytes(32)),
    tokens: new DeviceTokens(),
    records: null,
    uploads: null,
    overview: null,
    admin: null,
    adminProblem: null,
    watchProblems: () => {},
    close: () => {},
  };
}
