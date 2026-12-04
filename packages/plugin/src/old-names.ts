/**
 * The names the plugin had before the product was called ItSyncs, and the places where they still
 * work (docs/RENAME.md). The rename script (tools/rename/itsyncs.mjs) leaves this file alone on
 * purpose: it is written so that it works both before and after the rename.
 */
import type { LocalStorageLike } from "./api.js";
import { ACTIVITY_KEY, DEVICE_KEY, LOG_KEY, PREFERENCES_KEY } from "./device-record.js";

/** The plugin's id and name before the rename. */
export const OLD_PLUGIN_ID = "obsidockd-lab-sync";
export const OLD_PLUGIN_NAME = "Sync prototype";

/** What the old plugin kept in Obsidian's local storage for this vault. */
const OLD_KEYS = {
  device: "obsidockd-lab-sync:device",
  preferences: "obsidockd-lab-sync:preferences",
  activity: "obsidockd-lab-sync:activity",
  log: "obsidockd-lab-sync:log",
} as const;

/** True in a build that carries the new names, false before the rename. */
export const RENAMED: boolean = (DEVICE_KEY as string) !== OLD_KEYS.device;

/**
 * The notes that mark a test vault. The new name, and for this one version still the old one; the
 * next version reads the new name alone.
 */
export const TEST_VAULT_NOTES: readonly string[] = [
  "ITSYNCS-TEST-VAULT.md",
  "OBSIDOCKD-TEST-VAULT.md",
];

/** Set once the old plugin's records were copied, so they are copied at most once. */
const COPIED_KEY = "itsyncs:copied-from-old-plugin";

/** Where the plugin keeps each record for this vault. */
export interface RecordKeys {
  readonly device: string;
  readonly preferences: string;
  readonly activity: string;
  readonly log: string;
}

const CURRENT_KEYS: RecordKeys = {
  device: DEVICE_KEY,
  preferences: PREFERENCES_KEY,
  activity: ACTIVITY_KEY,
  log: LOG_KEY,
};

/**
 * Copies what the old plugin kept for this vault (its connection to the server, the preferences,
 * the activity and the log) to the plugin's own names, once. Nothing is copied over a record the
 * plugin has already, and nothing of the old plugin is changed or deleted. The device's database
 * is found by the copied record, so it is used as it is. True when the connection was copied, so
 * the person can be told once.
 */
export function copyOldRecords(storage: LocalStorageLike): boolean {
  return RENAMED && copyRecords(storage, CURRENT_KEYS);
}

/** The copy itself, to the keys given. */
export function copyRecords(storage: LocalStorageLike, keys: RecordKeys): boolean {
  const has = (key: string): boolean => {
    const value = storage.loadLocalStorage(key);
    return value !== null && value !== undefined;
  };
  if (has(COPIED_KEY) || !has(OLD_KEYS.device)) return false;
  if (has(keys.device)) {
    storage.saveLocalStorage(COPIED_KEY, true);
    return false;
  }
  // The connection last, so a stop half way leaves it to be copied again next time.
  for (const name of ["preferences", "activity", "log", "device"] as const) {
    if (!has(keys[name]) && has(OLD_KEYS[name])) {
      storage.saveLocalStorage(keys[name], storage.loadLocalStorage(OLD_KEYS[name]));
    }
  }
  if (!has(keys.device)) return false;
  storage.saveLocalStorage(COPIED_KEY, true);
  return true;
}

/** Told once, after the copy, in a notice. */
export const COPIED_NOTICE = {
  title: "ItSyncs is connected",
  text: `ItSyncs took over the connection of the old plugin "${OLD_PLUGIN_NAME}". This device stays connected to your server, and nothing needs to sync again. Please turn the old plugin off and remove it: Settings, Community plugins.`,
} as const;

/** The old plugin, still turned on in this vault, as another sync tool. */
export const OLD_PLUGIN_FINDING = {
  id: `plugin:${OLD_PLUGIN_ID}`,
  name: `${OLD_PLUGIN_NAME} (the old version of ItSyncs)`,
  seen: `The old plugin "${OLD_PLUGIN_NAME}" is still turned on in this vault.`,
  risk: "The old plugin and ItSyncs would both sync this vault. Turn the old plugin off and remove it: Settings, Community plugins.",
} as const;
