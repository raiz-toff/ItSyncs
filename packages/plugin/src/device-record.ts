/**
 * What this device remembers of its pairing, in Obsidian's per-vault local storage: outside the vault
 * folder, so no other sync tool and no copy of the folder carries the token anywhere (FR-064).
 * `data.json` is not used at all.
 */
import type { LocalStorageLike } from "./api.js";

export const DEVICE_KEY = "itsyncs:device";
export const PREFERENCES_KEY = "itsyncs:preferences";
export const ACTIVITY_KEY = "itsyncs:activity";
export const LOG_KEY = "itsyncs:log";

export interface DeviceRecord {
  readonly version: 1;
  /** Names this device's database. A new pairing gets a new one, so it begins as a new device. */
  readonly storeId: string;
  readonly address: string;
  readonly vault: string;
  readonly device: string;
  readonly token: string;
  readonly deviceName: string;
  readonly pairedAtMs: number;
  /** The server was started with its test flag. */
  readonly testServer: boolean;
  /** The owner said in the settings that this test vault may sync. */
  readonly consent: boolean;
  readonly firstSyncDone: boolean;
  readonly chunkSize: number | null;
}

const text = (value: unknown): value is string => typeof value === "string" && value !== "";

function readRecord(raw: unknown): DeviceRecord | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Partial<Record<keyof DeviceRecord, unknown>>;
  if (r.version !== 1) return null;
  const { storeId, address, vault, device, token, deviceName, pairedAtMs, chunkSize } = r;
  if (!text(storeId) || !text(address) || !text(vault) || !text(device) || !text(token))
    return null;
  if (!text(deviceName) || typeof pairedAtMs !== "number") return null;
  return {
    version: 1,
    storeId,
    address,
    vault,
    device,
    token,
    deviceName,
    pairedAtMs,
    testServer: r.testServer === true,
    consent: r.consent === true,
    firstSyncDone: r.firstSyncDone === true,
    chunkSize: typeof chunkSize === "number" ? chunkSize : null,
  };
}

export class DeviceRecords {
  readonly #storage: LocalStorageLike;

  constructor(storage: LocalStorageLike) {
    this.#storage = storage;
  }

  load(): DeviceRecord | null {
    return readRecord(this.#storage.loadLocalStorage(DEVICE_KEY));
  }

  /** Throws when the platform did not keep it, so a pairing never stands on nothing. */
  save(record: DeviceRecord): void {
    this.#storage.saveLocalStorage(DEVICE_KEY, record);
    if (this.load()?.token !== record.token) throw new Error("the local storage kept nothing");
  }

  forget(): void {
    this.#storage.saveLocalStorage(DEVICE_KEY, null);
  }
}

export interface Preferences {
  readonly closingAnimation: boolean;
  readonly singleKeys: boolean;
  readonly dismissed: readonly string[];
  /** The address of the last pairing, to fill the field in. */
  readonly lastAddress: string;
  /**
   * Folders this device does not sync (FR-045): this device's own rule, kept outside the vault, and
   * kept when the device connects again. The core reads it through `selectiveSyncRules`.
   */
  readonly skippedFolders: readonly string[];
  /**
   * The largest file this device downloads, as the person chose it: bytes, or null for no limit.
   * Absent: the platform's own limit. Never more than a phone can read.
   */
  readonly sizeLimit: { readonly bytes: number | null } | null;
  /**
   * The device this vault was at that address, kept after a disconnect: a new pairing there names it,
   * so the server's page shows one entry with its name instead of two that look the same.
   */
  readonly lastDevice: LastDevice | null;
  /** The person paused sync on this device. It stays paused over a restart (specs/005, S16). */
  readonly paused: boolean;
  /** The signs of another sync tool the person chose to sync beside, by their IDs (specs/005, S8). */
  readonly otherSyncAccepted: readonly string[];
  /** When the person agreed to use an early version in this vault, or null (specs/005, S21). */
  readonly earlyVersionAcceptedMs: number | null;
}

export interface LastDevice {
  readonly address: string;
  readonly device: string;
  readonly name: string;
}

function lastDeviceOf(value: unknown): LastDevice | null {
  if (typeof value !== "object" || value === null) return null;
  const { address, device, name } = value as Record<string, unknown>;
  if (!text(address) || !text(device) || !text(name)) return null;
  return { address, device, name };
}

const DEFAULTS: Preferences = {
  closingAnimation: true,
  singleKeys: true,
  dismissed: [],
  lastAddress: "",
  skippedFolders: [],
  sizeLimit: null,
  lastDevice: null,
  paused: false,
  otherSyncAccepted: [],
  earlyVersionAcceptedMs: null,
};

function sizeLimitOf(raw: unknown): Preferences["sizeLimit"] {
  if (typeof raw !== "object" || raw === null) return null;
  const { bytes } = raw as { bytes?: unknown };
  if (bytes === null) return { bytes: null };
  return Number.isSafeInteger(bytes) && (bytes as number) > 0 ? { bytes: bytes as number } : null;
}

export class PreferenceStore {
  readonly #storage: LocalStorageLike;
  #now: Preferences;

  constructor(storage: LocalStorageLike) {
    this.#storage = storage;
    const raw = storage.loadLocalStorage(PREFERENCES_KEY);
    const r = (typeof raw === "object" && raw !== null ? raw : {}) as Partial<
      Record<keyof Preferences, unknown>
    >;
    this.#now = {
      closingAnimation: r.closingAnimation !== false,
      singleKeys: r.singleKeys !== false,
      dismissed: Array.isArray(r.dismissed) ? r.dismissed.filter(text) : DEFAULTS.dismissed,
      lastAddress: typeof r.lastAddress === "string" ? r.lastAddress : "",
      skippedFolders: Array.isArray(r.skippedFolders)
        ? [...new Set(r.skippedFolders.filter(text))]
        : DEFAULTS.skippedFolders,
      sizeLimit: sizeLimitOf(r.sizeLimit),
      lastDevice: lastDeviceOf(r.lastDevice),
      paused: r.paused === true,
      otherSyncAccepted: Array.isArray(r.otherSyncAccepted)
        ? [...new Set(r.otherSyncAccepted.filter(text))]
        : DEFAULTS.otherSyncAccepted,
      earlyVersionAcceptedMs:
        typeof r.earlyVersionAcceptedMs === "number" ? r.earlyVersionAcceptedMs : null,
    };
  }

  get(): Preferences {
    return this.#now;
  }

  set(change: Partial<Preferences>): void {
    this.#now = { ...this.#now, ...change };
    this.#storage.saveLocalStorage(PREFERENCES_KEY, this.#now);
  }

  /** Like `set`, and throws when the platform did not keep it: a rule never stands on nothing. */
  setKept(change: Partial<Preferences>): void {
    const before = this.#now;
    this.set(change);
    const kept = JSON.stringify(this.#storage.loadLocalStorage(PREFERENCES_KEY));
    if (kept !== JSON.stringify(this.#now)) {
      this.#now = before;
      throw new Error("the local storage kept nothing");
    }
  }
}
