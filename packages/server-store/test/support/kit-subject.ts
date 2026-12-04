import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { VaultId, VaultPath } from "@obsidockd/protocol";
import { ScriptedPathPolicy } from "@obsidockd/protocol/testing";
import type { PendingPlainChange } from "@obsidockd/server-core";
import type { ServerStoreSubject } from "@obsidockd/server-core/testing";
import { plainName } from "#src/names.js";
import { PlainTree } from "#src/plain-tree.js";
import { DurableDirectories, NodeStoreIo, type StoreIo } from "#src/storage.js";
import { SqliteServerStore } from "#src/store.js";
import { FaultyIo } from "./kit-io.js";

export const ROOMY = { free: 2 ** 40, total: 2 ** 41 };

const OPEN_STORES = 12;

/** Directories and stores of one test run, so that all of them go when it ends. */
export class Workspace {
  readonly #base = mkdtempSync(path.join(tmpdir(), "itsyncs-store-"));
  readonly #open: SqliteServerStore[] = [];
  #made = 0;

  directory(): string {
    this.#made++;
    return path.join(this.#base, `${this.#made}`);
  }

  /** Keeps the newest stores open. A kit never goes back to one much older. */
  opened(store: SqliteServerStore): void {
    this.#open.push(store);
    while (this.#open.length > OPEN_STORES) this.#open.shift()?.close();
  }

  end(): void {
    for (const store of this.#open) store.close();
    rmSync(this.#base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

export interface Subject extends ServerStoreSubject {
  readonly store: SqliteServerStore;
  readonly directory: string;
  readonly io: FaultyIo;
  reopen(): Subject;
}

const editKey = (vault: VaultId, at: VaultPath): string => `${vault}\u0000${at}`;

/** A store and the hooks the kit needs, on a real database and the given storage. */
export function openSubject(workspace: Workspace, directory: string, storage: StoreIo): Subject {
  const io = new FaultyIo(storage);
  const tree = new PlainTree(storage, new DurableDirectories(storage));
  const diskWrite = (vault: VaultId, at: VaultPath, bytes: Uint8Array): void => {
    tree.ensureFolders(vault, at);
    storage.write(plainName(vault, at), bytes);
    tree.flush(vault, at);
  };
  const afterCheck = new Map<string, Uint8Array>();
  const afterAside = new Map<string, Uint8Array>();
  const land = (edits: Map<string, Uint8Array>, change: PendingPlainChange): void => {
    for (const at of [change.fromPath, change.toPath]) {
      if (at === null) continue;
      const bytes = edits.get(editKey(change.vaultId, at));
      if (bytes === undefined) continue;
      edits.delete(editKey(change.vaultId, at));
      diskWrite(change.vaultId, at, bytes);
    }
  };
  const store = SqliteServerStore.open({
    directory,
    paths: new ScriptedPathPolicy(),
    nowMs: () => 0,
    diskSpace: () => ROOMY,
    io,
    transactionPoint: io.point,
    moments: {
      checked: (change) => land(afterCheck, change),
      displaced: (change) => land(afterAside, change),
    },
  });
  workspace.opened(store);
  return {
    store,
    directory,
    io,
    reopen: () => {
      store.close();
      return openSubject(workspace, directory, storage);
    },
    diskWrite,
    diskRemove: (vault, at) => {
      if (tree.look(vault, at) !== "file") return;
      const name = plainName(vault, at);
      storage.remove(name);
      storage.flushDirectory(name.split("/").slice(0, -1).join("/"));
    },
    diskRead: (vault, at) => {
      if (tree.look(vault, at) !== "file") return null;
      const name = plainName(vault, at);
      return storage.readRange(name, 0, storage.size(name) ?? 0);
    },
    compact: (vault) => store.retention.compact(vault),
    crashInsideNextWrite: (writes) => io.crashAfter(writes),
    startHeldCommit: (transaction) => {
      const held = store.prepareCommit(transaction);
      return { release: () => (typeof held === "string" ? held : held.release()) };
    },
    landEditAfterCheck: (vault, at, bytes) => {
      afterCheck.set(editKey(vault, at), Uint8Array.from(bytes));
    },
    landEditAfterAside: (vault, at, bytes) => {
      afterAside.set(editKey(vault, at), Uint8Array.from(bytes));
    },
    displacedContents: (vault) => store.displacedContents(vault),
    findings: (vault) => store.findingRecords(vault),
    releaseContent: (vault, hash) => store.retention.releaseContent(vault, hash),
    prunePositions: (vault, floor) => store.retention.prunePositionsBelow(vault, floor),
    setRetentionFloor: (vault, floor) => store.retention.setFloor(vault, floor),
    expireSnapshots: (vault, below) => store.retention.expireSnapshotsBelow(vault, below),
    failNextStep: (vault, at) => io.failNext(plainName(vault, at), "EIO"),
    replaceSecret: () => store.replaceSecret(),
    reachQuota: (vault) => store.setQuota(vault, 0),
    entries: (vault) => store.entryRecords(vault),
    restoreJobs: (vault) => store.restoreJobs(vault),
  };
}

export function openOnDisk(workspace: Workspace, directory = workspace.directory()): Subject {
  return openSubject(workspace, directory, new NodeStoreIo(directory));
}
