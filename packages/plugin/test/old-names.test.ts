/**
 * What the plugin kept under its name from before the product's rename still works (docs/RENAME.md):
 * the connection and the settings in Obsidian's local storage, the note that marks a test vault, and
 * the old plugin is seen when it is still turned on. The rename script leaves this file alone, so it
 * says the same before and after the rename.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { VaultPath } from "@obsidockd/protocol";
import {
  checkTestVault,
  copyOldRecords,
  copyRecords,
  DEVICE_KEY,
  findOtherSync,
  GUARD_FILE,
  GUARD_FILES,
  GUARD_LINE,
  isGuardFile,
  OLD_PLUGIN_ID,
  RENAMED,
  staysHere,
  TEST_VAULT_NOTES,
} from "#src/index.js";

class Storage {
  readonly kept = new Map<string, string>();
  loadLocalStorage(key: string): unknown {
    const text = this.kept.get(key);
    return text === undefined ? null : JSON.parse(text);
  }
  saveLocalStorage(key: string, data: unknown): void {
    if (data === null) this.kept.delete(key);
    else this.kept.set(key, JSON.stringify(data));
  }
}

const NEW_KEYS = {
  device: "itsyncs:device",
  preferences: "itsyncs:preferences",
  activity: "itsyncs:activity",
  log: "itsyncs:log",
};

function oldPlugin(): Storage {
  const storage = new Storage();
  storage.saveLocalStorage("obsidockd-lab-sync:device", { version: 1, storeId: "s1", token: "t" });
  storage.saveLocalStorage("obsidockd-lab-sync:preferences", { closingAnimation: false });
  storage.saveLocalStorage("obsidockd-lab-sync:activity", [{ at: 1 }]);
  storage.saveLocalStorage("obsidockd-lab-sync:log", [{ line: "a" }]);
  return storage;
}

test("the old plugin's records are copied once, and nothing of the old plugin is changed", () => {
  const storage = oldPlugin();
  const before = new Map(storage.kept);
  assert.equal(copyRecords(storage, NEW_KEYS), true);
  for (const name of ["device", "preferences", "activity", "log"] as const) {
    assert.equal(storage.kept.get(NEW_KEYS[name]), before.get(`obsidockd-lab-sync:${name}`), name);
  }
  for (const [key, value] of before) assert.equal(storage.kept.get(key), value, key);
  // Once only: a connection the person ended later is not brought back.
  storage.saveLocalStorage(NEW_KEYS.device, null);
  assert.equal(copyRecords(storage, NEW_KEYS), false);
  assert.equal(storage.loadLocalStorage(NEW_KEYS.device), null);
});

test("nothing is copied over the plugin's own records, nor without an old connection", () => {
  const own = oldPlugin();
  own.saveLocalStorage(NEW_KEYS.device, { version: 1, storeId: "mine" });
  own.saveLocalStorage(NEW_KEYS.preferences, { closingAnimation: true });
  assert.equal(copyRecords(own, NEW_KEYS), false);
  assert.deepEqual(own.loadLocalStorage(NEW_KEYS.device), { version: 1, storeId: "mine" });
  assert.deepEqual(own.loadLocalStorage(NEW_KEYS.preferences), { closingAnimation: true });
  assert.equal(own.loadLocalStorage(NEW_KEYS.log), null);

  const someOld = oldPlugin();
  someOld.saveLocalStorage(NEW_KEYS.log, [{ line: "new" }]);
  assert.equal(copyRecords(someOld, NEW_KEYS), true);
  assert.deepEqual(someOld.loadLocalStorage(NEW_KEYS.log), [{ line: "new" }]);

  const none = new Storage();
  assert.equal(copyRecords(none, NEW_KEYS), false);
  assert.equal(none.kept.size, 0);
});

test("the plugin copies to its own names after the rename, and does nothing before it", () => {
  const storage = oldPlugin();
  assert.equal(copyOldRecords(storage), RENAMED);
  const copied = storage.loadLocalStorage(DEVICE_KEY);
  assert.deepEqual(copied, { version: 1, storeId: "s1", token: "t" });
  assert.equal(RENAMED, (DEVICE_KEY as string) !== "obsidockd-lab-sync:device");
});

test("a test vault is marked by the note under its new name or, for one version, its old one", async () => {
  assert.deepEqual([...TEST_VAULT_NOTES], ["ITSYNCS-TEST-VAULT.md", "OBSIDOCKD-TEST-VAULT.md"]);
  assert.equal(GUARD_FILES[0], GUARD_FILE, "the name the plugin itself says comes first");
  const vault = (files: Record<string, string>) => ({
    async list() {
      return { files: Object.keys(files), folders: [] };
    },
    async read(path: string) {
      const text = files[path];
      if (text === undefined) throw new Error("no such file");
      return text;
    },
  });
  for (const note of TEST_VAULT_NOTES) {
    assert.deepEqual(await checkTestVault(vault({ [note]: GUARD_LINE })), { ok: true }, note);
    assert.equal(isGuardFile(note), true, note);
    assert.equal(staysHere(note as VaultPath), true, "the note itself is never synced");
  }
  const wrong = { "ITSYNCS-TEST-VAULT.md": "no", "OBSIDOCKD-TEST-VAULT.md": GUARD_LINE };
  const answer = await checkTestVault(vault(wrong));
  // The note under the name this build says is the one read.
  const current: string = GUARD_FILE;
  const expected =
    current === "ITSYNCS-TEST-VAULT.md" ? { ok: false, why: "first-line" } : { ok: true };
  assert.deepEqual(answer, expected);
  assert.equal(isGuardFile("sub/ITSYNCS-TEST-VAULT.md"), false);
});

test("the old plugin, still turned on, is another sync tool after the rename", async () => {
  const files: Record<string, string> = {
    ".obsidian/community-plugins.json": JSON.stringify([OLD_PLUGIN_ID, "itsyncs"]),
  };
  const found = await findOtherSync({
    vaultFolder: "/home/ana/Notes",
    settingsFolder: ".obsidian",
    adapter: {
      exists: async (path) => files[path] !== undefined,
      read: async (path) => files[path] ?? "",
    },
  });
  assert.deepEqual(
    found.map((each) => each.id),
    RENAMED ? [`plugin:${OLD_PLUGIN_ID}`] : [],
  );
  for (const each of found) assert.match(each.risk, /^The old plugin and ItSyncs would both sync/);
});
