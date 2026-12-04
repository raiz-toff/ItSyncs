/** Opening a vault's store, and the `DeviceStore` port over the generation in force. */
import type {
  ByteRange,
  ContentHash,
  DeviceStore,
  DeviceStoreSnapshot,
  DeviceTransaction,
} from "@obsidockd/protocol";
import {
  BEAT_EVERY_MS,
  BEAT_STALE_MS,
  Control,
  type PersistenceRecord,
  type QuarantineRecord,
} from "./control.js";
import { checkVaultId, generationName, lockName, type StoreEnvironment } from "./environment.js";
import { Damage, MustReplace, PluginStoreError, type StoreFailure, storeError } from "./errors.js";
import { Generation } from "./generation.js";
import { deleteDatabase, type IdbFactory, openDatabase } from "./idb.js";
import { takeWebLock } from "./lock.js";
import { hexOf } from "./meta.js";
import { planCommit } from "./plan.js";
import { type SalvagedContent, salvageList, salvageRead } from "./salvage.js";
import { missingStore, SCHEMA_VERSION, upgradeSchema } from "./schema.js";

export const PIECE_BYTES = 1024 * 1024;

export interface OpenOptions {
  /** Random, made once per vault and device, and kept outside the vault by the host. */
  readonly vaultId: string;
  readonly environment: StoreEnvironment;
  /** The size of one stored piece of staged content. */
  readonly pieceBytes?: number;
  /**
   * What to do with a database the browser cannot open. A failure to open may pass, so the store is
   * left alone by default. `set-aside` keeps it under its name and starts with an empty store.
   */
  readonly unreadable?: "refuse" | "set-aside";
}

export interface StoreInfo {
  readonly vaultId: string;
  readonly generation: string;
  readonly schemaVersion: number;
  /** The schema version found, when it was older and was upgraded by this open. */
  readonly upgradedFrom: number | null;
  /** What the transaction says it got: `strict`, another mode, or `unknown` without the option. */
  readonly durability: string;
  readonly lock: "web-lock" | "heartbeat";
}

export type OpenResult =
  | { readonly kind: "opened"; readonly store: PluginStore }
  /** Another copy of the plugin runs on this vault. Nothing was changed. */
  | { readonly kind: "in-use"; readonly retryAfterMs: number | null }
  /** A newer plugin wrote this store. Nothing was changed. */
  | { readonly kind: "newer-version"; readonly found: number | null; readonly supported: number }
  /** The database under this vault's name names another vault. Nothing was changed. */
  | { readonly kind: "wrong-vault" }
  | { readonly kind: "unavailable"; readonly failure: StoreFailure; readonly detail: string };

interface OpenGeneration {
  readonly generation: Generation;
  readonly durability: string;
  readonly upgradedFrom: number | null;
}

class WrongVault extends Error {}

async function openGeneration(
  factory: IdbFactory,
  vaultId: string,
  owner: string,
  generation: string,
  pieceBytes: number,
  onLost: (reason: string) => void,
): Promise<OpenGeneration> {
  let upgradedFrom: number | null = null;
  const db = await openDatabase(
    factory,
    generationName(vaultId, generation),
    SCHEMA_VERSION,
    (made, tx, oldVersion) => {
      if (oldVersion > 0) upgradedFrom = oldVersion;
      return upgradeSchema(made, tx, oldVersion);
    },
  );
  if (db === null) throw new PluginStoreError("failed", "the store's database did not open");
  db.onversionchange = () => {
    db.close();
    onLost("another copy needs the store's database");
  };
  db.onclose = () => onLost("the store's database was closed by the browser");
  try {
    const missing = missingStore(db);
    if (missing !== null) throw new Damage(`the table ${missing} is missing`);
    const opened = new Generation(generation, db, owner, pieceBytes);
    const claimed = await opened.claim(vaultId);
    if (claimed === "wrong-vault") throw new WrongVault();
    return { generation: opened, durability: claimed.durability, upgradedFrom };
  } catch (error) {
    db.close();
    throw error;
  }
}

/** The version a newer plugin gave the store, for the message to the user only. */
async function foundVersion(
  factory: IdbFactory,
  vaultId: string,
  generation: string,
): Promise<number | null> {
  try {
    const db = await openDatabase(factory, generationName(vaultId, generation));
    const version = db?.version ?? null;
    db?.close();
    return version;
  } catch {
    return null;
  }
}

/**
 * Opens the store of one vault. Every answer but `opened` leaves the stored data as it was, and holds
 * no lock and no connection.
 */
export async function openPluginStore(options: OpenOptions): Promise<OpenResult> {
  const { vaultId, environment: env } = options;
  const pieceBytes = options.pieceBytes ?? PIECE_BYTES;
  checkVaultId(vaultId);
  if (!Number.isSafeInteger(pieceBytes) || pieceBytes < 1) {
    throw new RangeError("pieceBytes must be a whole number above 0");
  }
  const factory = env.indexedDB;
  if (factory === null) {
    return { kind: "unavailable", failure: "failed", detail: "the platform has no IndexedDB" };
  }
  const owner = hexOf(env.random(16));
  const lock = await takeWebLock(env.locks, lockName(vaultId));
  if (lock.kind === "taken") return { kind: "in-use", retryAfterMs: null };
  const lost = new ConnectionLoss();
  let control: Control | null = null;
  let generation: string | null = null;
  let opened: OpenGeneration | null = null;
  const giveUp = async (): Promise<void> => {
    opened?.generation.close();
    if (generation !== null) await control?.release().catch(() => undefined);
    control?.close();
    if (lock.kind === "held") lock.release();
  };
  try {
    control = await Control.open(factory, env, vaultId, owner, lost.note);
    const claim = await control.claim(lock.kind === "held");
    if (claim.kind !== "claimed") {
      await giveUp();
      return claim.kind === "in-use"
        ? { kind: "in-use", retryAfterMs: BEAT_STALE_MS }
        : { kind: "wrong-vault" };
    }
    generation = claim.generation;
    const open = (name: string): Promise<OpenGeneration> =>
      openGeneration(factory, vaultId, owner, name, pieceBytes, lost.note);
    try {
      opened = await open(claim.generation);
    } catch (error) {
      const reason = setAsideReason(error, options.unreadable ?? "refuse");
      if (reason === null) throw error;
      opened = await open(await control.quarantine(claim.generation, reason));
    }
    await control.adoptOrphans(factory);
    const store = new PluginStore({
      factory,
      env,
      vaultId,
      control,
      opened,
      open,
      lost,
      release: lock.kind === "held" ? lock.release : null,
    });
    return { kind: "opened", store };
  } catch (error) {
    await giveUp();
    if (error instanceof WrongVault) return { kind: "wrong-vault" };
    const failed = storeError(error);
    if (!(failed instanceof PluginStoreError)) throw failed;
    if (failed.failure === "newer-version") {
      const found = generation === null ? null : await foundVersion(factory, vaultId, generation);
      return { kind: "newer-version", found, supported: SCHEMA_VERSION };
    }
    return { kind: "unavailable", failure: failed.failure, detail: failed.message };
  }
}

/**
 * The store of an open that worked. Any other answer is thrown under its failure, as a call of the
 * store would be, so a host that opens a store inside `load-durable` sees a full disk as `full`.
 */
export function requireStore(result: OpenResult): PluginStore {
  switch (result.kind) {
    case "opened":
      return result.store;
    case "in-use":
      throw new PluginStoreError("blocked", "another copy of the plugin runs on this vault");
    case "newer-version":
      throw new PluginStoreError("newer-version", "a newer plugin wrote the store");
    case "wrong-vault":
      throw new PluginStoreError("failed", "the store is another vault's");
    case "unavailable":
      throw new PluginStoreError(result.failure, result.detail);
    default:
      return result satisfies never;
  }
}

/** Damage sets a generation aside. A failure to open does so only when the host asked for it. */
function setAsideReason(error: unknown, unreadable: "refuse" | "set-aside"): string | null {
  if (error instanceof Damage) return error.message;
  if (
    unreadable === "set-aside" &&
    error instanceof PluginStoreError &&
    (error.failure === "failed" || error.failure === "aborted")
  ) {
    return error.message;
  }
  return null;
}

/** Remembers that the browser or another copy closed a connection. */
class ConnectionLoss {
  #reason: string | null = null;

  readonly note = (reason: string): void => {
    this.#reason ??= reason;
  };

  get reason(): string | null {
    return this.#reason;
  }
}

interface StoreParts {
  readonly factory: IdbFactory;
  readonly env: StoreEnvironment;
  readonly vaultId: string;
  readonly control: Control;
  readonly opened: OpenGeneration;
  readonly open: (generation: string) => Promise<OpenGeneration>;
  readonly lost: ConnectionLoss;
  readonly release: (() => void) | null;
}

/** The `DeviceStore` port over IndexedDB. Calls run one after another, in the order they are made. */
export class PluginStore implements DeviceStore {
  readonly #parts: StoreParts;
  #opened: OpenGeneration;
  #tail: Promise<unknown> = Promise.resolve();
  #ended: PluginStoreError | null = null;
  readonly #stopBeat: () => void;
  readonly #persistence: Promise<PersistenceRecord | null>;

  /** Made by `openPluginStore` only. */
  constructor(parts: StoreParts) {
    this.#parts = parts;
    this.#opened = parts.opened;
    // A Web Lock says by itself that its holder lives. A heartbeat costs a durable write each time.
    this.#stopBeat =
      parts.release !== null
        ? () => undefined
        : parts.env.every(BEAT_EVERY_MS, () => {
            parts.control.beat().catch((error: unknown) => this.#beatFailed(error));
          });
    this.#persistence = this.#requestPersistence();
  }

  info(): StoreInfo {
    return {
      vaultId: this.#parts.vaultId,
      generation: this.#opened.generation.name,
      schemaVersion: SCHEMA_VERSION,
      upgradedFrom: this.#opened.upgradedFrom,
      durability: this.#opened.durability,
      lock: this.#parts.release === null ? "heartbeat" : "web-lock",
    };
  }

  /**
   * Everything the store holds, after checking all of it but the bytes of staged content, which are
   * checked as they are read. A damaged store is set aside first, so `lost` always means that the
   * store now in force is empty.
   */
  load(): Promise<DeviceStoreSnapshot | { kind: "lost" }> {
    return this.#inTurn(async () => {
      const loaded = await this.#opened.generation.load();
      if (loaded.kind === "loaded") return loaded.snapshot;
      if (loaded.damage !== null) await this.#replace(loaded.damage);
      return { kind: "lost" };
    });
  }

  async commit(transaction: DeviceTransaction): Promise<void> {
    const plan = planCommit(transaction);
    await this.#inTurn(async () => {
      try {
        await this.#opened.generation.commit(plan);
      } catch (error) {
        if (!(error instanceof MustReplace)) throw error;
        await this.#replace(error.message);
        await this.#opened.generation.commit(plan);
      }
    });
  }

  /** The caller must not change `bytes` before this resolves. */
  stage(hash: ContentHash, bytes: Uint8Array): Promise<void> {
    return this.#inTurn(() => this.#opened.generation.stage(hash, bytes));
  }

  readStaged(hash: ContentHash, range?: ByteRange): Promise<Uint8Array | null> {
    return this.#inTurn(async () => {
      const { generation } = this.#opened;
      try {
        return await generation.readStaged(hash, range);
      } catch (error) {
        // A null would say the content was never staged, and the core would drop the user's change.
        if (error instanceof Damage) await generation.markSuspect(error.message);
        throw error;
      }
    });
  }

  /** What the browser answered when it was asked to keep this app's storage. Null if unrecorded. */
  persistence(): Promise<PersistenceRecord | null> {
    return this.#persistence;
  }

  /** The generations that were set aside. They are kept until they are discarded. */
  quarantined(): Promise<readonly QuarantineRecord[]> {
    return this.#inTurn(() => this.#parts.control.quarantined());
  }

  /** The staged contents a generation that was set aside still has, whole or in part. */
  salvageable(generation: string): Promise<readonly ContentHash[]> {
    return this.#inTurn(async () =>
      salvageList(this.#parts.factory, await this.#quarantinedName(generation)),
    );
  }

  salvage(generation: string, hash: ContentHash): Promise<SalvagedContent | null> {
    return this.#inTurn(async () =>
      salvageRead(this.#parts.factory, await this.#quarantinedName(generation), hash),
    );
  }

  /** Deletes a generation that was set aside, for ever. Only on the user's word. */
  discard(generation: string): Promise<void> {
    return this.#inTurn(async () => {
      await deleteDatabase(this.#parts.factory, await this.#quarantinedName(generation));
      await this.#parts.control.forget(generation);
    });
  }

  /** Ends this copy: it waits for the calls under way, then gives up the lock. */
  async close(): Promise<void> {
    await this.#tail;
    if (this.#ended?.failure === "closed" && this.#ended.message === CLOSED) return;
    this.#end(new PluginStoreError("closed", CLOSED));
    await this.#parts.control.release().catch(() => undefined);
    this.#opened.generation.close();
    this.#parts.control.close();
    this.#parts.release?.();
  }

  async #inTurn<T>(run: () => Promise<T>): Promise<T> {
    const turn = this.#tail.then(() => {
      if (this.#ended !== null) throw this.#ended;
      const reason = this.#parts.lost.reason;
      if (reason !== null) throw new PluginStoreError("closed", reason);
      return run();
    });
    this.#tail = turn.catch(() => undefined);
    try {
      return await turn;
    } catch (error) {
      const failed = storeError(error);
      if (failed instanceof Damage) throw new PluginStoreError("damaged", failed.message);
      if (failed instanceof PluginStoreError && failed.failure === "fenced") this.#end(failed);
      throw failed;
    }
  }

  /** Sets the generation in force aside and opens an empty one. */
  async #replace(reason: string): Promise<void> {
    const before = this.#opened.generation;
    const next = await this.#parts.control.quarantine(before.name, reason);
    before.close();
    try {
      this.#opened = await this.#parts.open(next);
    } catch (error) {
      // The next open finds the new generation in force. This copy has none to work with.
      this.#end(new PluginStoreError("closed", "the new generation did not open"));
      throw error;
    }
  }

  async #quarantinedName(generation: string): Promise<string> {
    const records = await this.#parts.control.quarantined();
    if (!records.some((record) => record.generation === generation)) {
      throw new RangeError("no such generation was set aside");
    }
    return generationName(this.#parts.vaultId, generation);
  }

  #beatFailed(error: unknown): void {
    if (error instanceof PluginStoreError && error.failure === "fenced") this.#end(error);
  }

  #end(reason: PluginStoreError): void {
    this.#ended ??= reason;
    this.#stopBeat();
  }

  /** Never fails and never holds up the store: an answer is a help, not a need. */
  async #requestPersistence(): Promise<PersistenceRecord | null> {
    const { env, control } = this.#parts;
    const storage = env.storage;
    let granted: boolean | null = null;
    let persistedBefore: boolean | null = null;
    let usage: number | null = null;
    let quota: number | null = null;
    let error: string | null = null;
    try {
      if (storage?.persisted !== undefined) persistedBefore = await storage.persisted();
      if (storage?.persist !== undefined) granted = await storage.persist();
      if (storage?.estimate !== undefined) {
        const estimate = await storage.estimate();
        usage = estimate.usage ?? null;
        quota = estimate.quota ?? null;
      }
    } catch (failure) {
      error = storeError(failure).message;
    }
    const record = { at: env.now(), granted, persistedBefore, usage, quota, error };
    try {
      await control.recordPersistence(record);
      return record;
    } catch {
      return null;
    }
  }
}

const CLOSED = "the store was closed";
