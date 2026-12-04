/**
 * The control database of one vault. It says which generation of the store is in force and which
 * were set aside, and it holds nothing of the sync state itself. A generation is a database of its
 * own under a random name. A damaged one is set aside by pointing to a new one, in one transaction
 * that works even when the damaged database cannot be read any more. Nothing is ever deleted here
 * but what the host asks for.
 *
 * The generations have random names, so a vault whose control database was cleared never takes up an
 * old generation again.
 */

import { controlName, generationPrefix, type StoreEnvironment } from "./environment.js";
import { PluginStoreError } from "./errors.js";
import {
  type IdbDatabase,
  type IdbFactory,
  type IdbObjectStore,
  openDatabase,
  result,
  runTransaction,
} from "./idb.js";
import { hexOf } from "./meta.js";

const CONTROL = "control";
const CONTROL_VERSION = 1;
const QUARANTINE_PREFIX = "quarantine:";

/** How often the owner renews its heartbeat, and how old one must be to be taken for dead. */
export const BEAT_EVERY_MS = 10_000;
export const BEAT_STALE_MS = 30_000;

/** A generation that was set aside. Its database is kept until the host discards it. */
export interface QuarantineRecord {
  readonly generation: string;
  readonly reason: string;
  readonly at: number;
}

/** What the browser answered when it was asked to keep this app's storage. */
export interface PersistenceRecord {
  readonly at: number;
  /** Null where the browser cannot be asked, or where asking failed. */
  readonly granted: boolean | null;
  readonly persistedBefore: boolean | null;
  readonly usage: number | null;
  readonly quota: number | null;
  readonly error: string | null;
}

interface LockRecord {
  readonly key: "lock";
  readonly owner: string;
  readonly beatAt: number;
}

export type ClaimResult =
  | { readonly kind: "claimed"; readonly generation: string; readonly created: boolean }
  | { readonly kind: "in-use" }
  | { readonly kind: "wrong-vault" };

type Row = { readonly key: string } & Readonly<Record<string, unknown>>;

export function newGeneration(env: StoreEnvironment): string {
  return hexOf(env.random(16));
}

export class Control {
  readonly #db: IdbDatabase;
  readonly #env: StoreEnvironment;
  readonly #vaultId: string;
  readonly #owner: string;

  private constructor(db: IdbDatabase, env: StoreEnvironment, vaultId: string, owner: string) {
    this.#db = db;
    this.#env = env;
    this.#vaultId = vaultId;
    this.#owner = owner;
  }

  static async open(
    factory: IdbFactory,
    env: StoreEnvironment,
    vaultId: string,
    owner: string,
    onLost: (reason: string) => void,
  ): Promise<Control> {
    const db = await openDatabase(factory, controlName(vaultId), CONTROL_VERSION, async (made) => {
      if (!made.objectStoreNames.contains(CONTROL)) {
        made.createObjectStore(CONTROL, { keyPath: "key" });
      }
    });
    if (db === null) throw new PluginStoreError("failed", "the control database did not open");
    db.onversionchange = () => {
      db.close();
      onLost("another copy needs the control database");
    };
    db.onclose = () => onLost("the control database was closed by the browser");
    return new Control(db, env, vaultId, owner);
  }

  /**
   * Makes this copy the owner. A Web Lock that is held proves that no other copy runs. Without one,
   * the other copy's heartbeat decides, and a copy whose heartbeat stopped is replaced.
   */
  claim(lockHeld: boolean): Promise<ClaimResult> {
    return this.#run(async (store) => {
      const rows = await this.#rows(store);
      const identity = rows.get("identity");
      if (identity !== undefined && identity.vaultId !== this.#vaultId) {
        return { kind: "wrong-vault" };
      }
      const lock = rows.get("lock") as LockRecord | undefined;
      const now = this.#env.now();
      if (!lockHeld && lock !== undefined && lock.owner !== this.#owner) {
        // A heartbeat from far in the future was written under another clock, so it says nothing.
        if (Math.abs(now - lock.beatAt) < BEAT_STALE_MS) return { kind: "in-use" };
      }
      store.put({ key: "identity", vaultId: this.#vaultId });
      store.put({ key: "lock", owner: this.#owner, beatAt: now } satisfies LockRecord);
      const current = rows.get("current");
      if (typeof current?.generation === "string") {
        return { kind: "claimed", generation: current.generation, created: false };
      }
      const generation = newGeneration(this.#env);
      store.put({ key: "current", generation });
      return { kind: "claimed", generation, created: true };
    });
  }

  /** Renews the heartbeat. Rejects with `fenced` when another copy took over. */
  beat(): Promise<void> {
    return this.#owned(async (store) => {
      store.put({
        key: "lock",
        owner: this.#owner,
        beatAt: this.#env.now(),
      } satisfies LockRecord);
    });
  }

  /** Sets `generation` aside and puts a new, empty one in force. */
  quarantine(generation: string, reason: string): Promise<string> {
    return this.#owned(async (store, rows) => {
      if (rows.get("current")?.generation !== generation) {
        throw new PluginStoreError("fenced", "another generation is in force");
      }
      const next = newGeneration(this.#env);
      this.#setAside(store, generation, reason);
      store.put({ key: "current", generation: next });
      return next;
    });
  }

  /**
   * After the control database was lost, its generations are still there under names nothing points
   * to. They are listed, so that the host can show them and what they hold can be rescued.
   */
  async adoptOrphans(factory: IdbFactory): Promise<void> {
    if (factory.databases === undefined) return;
    let names: readonly { name?: string }[];
    try {
      names = await factory.databases();
    } catch {
      return;
    }
    const prefix = generationPrefix(this.#vaultId);
    await this.#owned(async (store, rows) => {
      for (const { name } of names) {
        if (name === undefined || !name.startsWith(prefix)) continue;
        const generation = name.slice(prefix.length);
        if (rows.get("current")?.generation === generation) continue;
        if (rows.has(`${QUARANTINE_PREFIX}${generation}`)) continue;
        this.#setAside(store, generation, "nothing named this generation");
      }
    });
  }

  quarantined(): Promise<readonly QuarantineRecord[]> {
    return this.#run(async (store) => {
      const out: QuarantineRecord[] = [];
      for (const [key, row] of await this.#rows(store)) {
        if (!key.startsWith(QUARANTINE_PREFIX)) continue;
        const { generation, reason, at } = row as unknown as QuarantineRecord;
        out.push({ generation, reason, at });
      }
      return out.sort((a, b) => a.at - b.at || (a.generation < b.generation ? -1 : 1));
    });
  }

  forget(generation: string): Promise<void> {
    return this.#owned(async (store) => {
      store.delete(`${QUARANTINE_PREFIX}${generation}`);
    });
  }

  recordPersistence(record: PersistenceRecord): Promise<void> {
    return this.#owned(async (store) => {
      store.put({ key: "persistence", record });
    });
  }

  persistence(): Promise<PersistenceRecord | null> {
    return this.#run(async (store) => {
      const row = (await this.#rows(store)).get("persistence");
      return (row?.record as PersistenceRecord | undefined) ?? null;
    });
  }

  /** Gives the lock up. A copy that was replaced changes nothing. */
  release(): Promise<void> {
    return this.#owned(async (store) => {
      store.delete("lock");
    });
  }

  close(): void {
    this.#db.close();
  }

  #setAside(store: IdbObjectStore, generation: string, reason: string): void {
    const record: QuarantineRecord = { generation, reason, at: this.#env.now() };
    store.put({ key: `${QUARANTINE_PREFIX}${generation}`, ...record });
  }

  async #rows(store: IdbObjectStore): Promise<ReadonlyMap<string, Row>> {
    const rows = await result<Row[]>(store.getAll());
    return new Map(rows.map((row) => [row.key, row]));
  }

  #owned<T>(
    body: (store: IdbObjectStore, rows: ReadonlyMap<string, Row>) => Promise<T>,
  ): Promise<T> {
    return this.#run(async (store) => {
      const rows = await this.#rows(store);
      if (rows.get("lock")?.owner !== this.#owner) {
        throw new PluginStoreError("fenced", "another copy of the plugin took this store over");
      }
      return body(store, rows);
    });
  }

  #run<T>(body: (store: IdbObjectStore) => Promise<T>): Promise<T> {
    return runTransaction(this.#db, [CONTROL], "readwrite", (tx) => body(tx.objectStore(CONTROL)));
  }
}
