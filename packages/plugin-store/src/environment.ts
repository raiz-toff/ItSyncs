/** What the host gives the store. The package reaches no global by itself. */
import type { IdbFactory } from "./idb.js";

/** The part of `navigator.locks` this package uses. */
export interface LockManagerLike {
  request(
    name: string,
    options: { ifAvailable: boolean },
    callback: (lock: unknown) => Promise<void> | undefined,
  ): Promise<unknown>;
}

/** The part of `navigator.storage` this package uses. */
export interface StorageManagerLike {
  persist?(): Promise<boolean>;
  persisted?(): Promise<boolean>;
  estimate?(): Promise<{ usage?: number; quota?: number }>;
}

/**
 * The room the browser says this app has left, in bytes, or null when it does not say. It is the
 * browser's quota, which need not follow the disk, so it is a hint and never an answer.
 */
export async function roomLeft(storage: StorageManagerLike | null): Promise<number | null> {
  if (storage?.estimate === undefined) return null;
  try {
    const { usage, quota } = await storage.estimate();
    if (usage === undefined || quota === undefined) return null;
    return Math.max(0, quota - usage);
  } catch {
    return null;
  }
}

export interface StoreEnvironment {
  /** `window.indexedDB`, or null where the platform has none. */
  readonly indexedDB: IdbFactory | null;
  /** `navigator.locks`, or null where the platform has none. */
  readonly locks: LockManagerLike | null;
  /** `navigator.storage`, or null where the platform has none. */
  readonly storage: StorageManagerLike | null;
  /** Wall-clock milliseconds. Used for the heartbeat and for the dates of records, nothing else. */
  now(): number;
  /** Calls `run` again and again until the returned function is called. */
  every(milliseconds: number, run: () => void): () => void;
  random(bytes: number): Uint8Array;
}

/** A vault's own id on this device. It is part of every database name, so its alphabet is small. */
const VAULT_ID = /^[A-Za-z0-9_-]{8,64}$/;

export function checkVaultId(vaultId: string): void {
  if (!VAULT_ID.test(vaultId)) {
    throw new RangeError("a vault id has 8 to 64 letters, digits, '-' or '_'");
  }
}

/** No vault id holds a dot, so no database of one vault has a name of another's. */
export function controlName(vaultId: string): string {
  return `obsidockd-${vaultId}`;
}

export function generationPrefix(vaultId: string): string {
  return `obsidockd-${vaultId}.`;
}

export function generationName(vaultId: string, generation: string): string {
  return `${generationPrefix(vaultId)}${generation}`;
}

export function lockName(vaultId: string): string {
  return `obsidockd-${vaultId}`;
}
