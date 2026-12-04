/**
 * The upgrade from the stand-in path rules to the real ones (specs/004-path-rules, rule 13): every
 * binding gets the key the real rules give its path, and nothing else of the store changes.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Binding, CanonicalKey, DeviceTransaction, VaultPath } from "@obsidockd/protocol";
import { KEY_RULES, pathKey, standInKey } from "@obsidockd/sync-rules";
import type { IdbDatabase } from "#src/idb.js";
import { SCHEMA_VERSION, withRealKeys } from "#src/index.js";
import { LOGICAL_STORES, ROW_TABLES, rowKey, storedRow } from "#src/tables.js";
import { decodeValue, encodeValue } from "#src/value-codec.js";
import { binding, FILL, queueItem, STAMP, state } from "./fixtures.js";
import { Device, isLost, loaded } from "./support.js";

const CONTROL = "obsidockd-vault-aaaaaaaa";
const GENERATION = "ab".repeat(16);
const DATABASE = `${CONTROL}.${GENERATION}`;
const HEX = "01".repeat(16);

/** Names whose key is another one under the real rules, and one whose key stays. */
const NAMES = [
  "Straße.md",
  "STRASSE.md",
  "emoji/\u2764\ufe0f.md",
  "emoji/\ud83d\udc68\u200d\ud83d\udc69\u200d\ud83d\udc67.md",
  "T\u00fcrk\u00e7e/\u0130stanbul.md",
  "T\u00fcrk\u00e7e/Diyarbak\u0131r.md",
  "\u0928\u0947\u092a\u093e\u0932\u0940/\u092a\u0930\u094d\u200d\u092f\u091f\u0928.md",
  "\u0395\u03bb\u03bb\u03b7\u03bd\u03b9\u03ba\u03ac/\u03bb\u03cc\u03b3\u03bf\u03c2.md",
  "pdf/\ufb01le.md",
  "Notes/Plain.md",
] as const;

/** A binding as a plugin with the stand-in rules stored it. */
function oldBinding(n: number, at: string): Binding {
  return {
    ...binding(n),
    path: at as VaultPath,
    canonicalKey: standInKey(at) as CanonicalKey,
  };
}

const OLD: readonly Binding[] = [
  ...NAMES.map((name, n) => oldBinding(n + 1, name)),
  // One whose rename waits to be applied: its coming path has a key too.
  {
    ...oldBinding(40, "Weiß/Gruß.md"),
    pending: {
      base: binding(40).base,
      baseHash: binding(40).baseHash,
      heldContentSeq: binding(40).heldContentSeq,
      appliedSeq: binding(40).appliedSeq,
      path: "Weiß/Grüße.md" as VaultPath,
      canonicalKey: standInKey("Weiß/Grüße.md") as CanonicalKey,
    },
  },
];

const FILLED: DeviceTransaction = { ...FILL, putBindings: OLD, putIntents: [] };

type Put = (table: string, value: unknown) => void;

function write(
  device: Device,
  name: string,
  version: number,
  fill: (db: IdbDatabase, put: Put) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = device.browser.open(name, version);
    request.onupgradeneeded = () => {
      const db = request.result as IdbDatabase;
      fill(db, (table, value) => {
        request.transaction?.objectStore(table).put(value);
      });
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result as IdbDatabase;
      const tx = db.transaction([name === CONTROL ? "control" : "meta"], "readwrite", {
        durability: "strict",
      });
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
    };
  });
}

/** A store of schema 3, which is schema 4 without the record of its key rules. */
async function writeSchema3(
  device: Device,
  tx: DeviceTransaction,
  spoil: (put: Put) => void = () => {},
): Promise<void> {
  await write(device, CONTROL, 1, (db, put) => {
    db.createObjectStore("control", { keyPath: "key" });
    put("control", { key: "identity", vaultId: "vault-aaaaaaaa" });
    put("control", { key: "current", generation: GENERATION });
  });
  await write(device, DATABASE, 3, (db, put) => {
    for (const name of ["meta", "state", ...ROW_TABLES, "staged"]) {
      db.createObjectStore(name, { keyPath: "key" });
    }
    db.createObjectStore("pieces");
    const tables: Record<string, { count: number; sum: number }> = {};
    for (const name of [...ROW_TABLES, "staged"]) tables[name] = { count: 0, sum: 0 };
    const puts = {
      bindings: tx.putBindings,
      queue: tx.putQueue,
      blocked: tx.putBlocked,
      held: tx.putHeld,
      missing: tx.putMissing,
      exclusions: tx.putExclusions,
    };
    for (const [name, values] of Object.entries(puts)) {
      const digest = { count: 0, sum: 0 };
      for (const value of values ?? []) {
        const row = storedRow(HEX, name, rowKey(name as never, value as never), encodeValue(value));
        put(name, row);
        digest.count += 1;
        digest.sum = (digest.sum + row.sum) >>> 0;
      }
      tables[name] = digest;
    }
    let sum: number | null = null;
    if (tx.state !== undefined) {
      const row = storedRow(HEX, "state", "state", encodeValue(tx.state));
      put("state", row);
      sum = row.sum;
      for (const name of LOGICAL_STORES) {
        put("meta", { key: `stamp:${name}`, stamp: Uint8Array.from(STAMP).buffer });
      }
    }
    put("meta", { key: "digests", state: sum, tables });
    spoil(put);
  });
}

const byFile = (bindings: readonly Binding[]): Binding[] =>
  [...bindings].sort((a, b) => (a.fileId < b.fileId ? -1 : 1));

test("every binding gets the key of the real rules, and nothing else of the store changes", async () => {
  const device = new Device();
  await writeSchema3(device, FILLED);
  let store = await device.store();
  assert.equal(store.info().upgradedFrom, 3);
  assert.equal(store.info().schemaVersion, SCHEMA_VERSION);
  const now = await loaded(store);
  const bindings = byFile(now.bindings);
  assert.equal(bindings.length, OLD.length, "no binding is lost or there twice");
  for (const old of byFile(OLD)) {
    const found = bindings.find((one) => one.fileId === old.fileId);
    assert.ok(found !== undefined, old.path);
    assert.equal(found.path, old.path, "the path is the person's own spelling, and stays");
    assert.equal(found.canonicalKey, pathKey(old.path), `the key of ${old.path}`);
    const pending = found.pending === null ? null : { ...found.pending, canonicalKey: null };
    const oldPending = old.pending === null ? null : { ...old.pending, canonicalKey: null };
    assert.deepEqual(
      { ...found, canonicalKey: null, pending },
      { ...old, canonicalKey: null, pending: oldPending },
      "every other field is as it was",
    );
  }
  const key = new Map(bindings.map((one) => [one.path as string, one.canonicalKey as string]));
  // Keys that must never change again, spelled out.
  assert.equal(key.get("Straße.md"), "strasse.md");
  assert.equal(key.get("STRASSE.md"), "strasse.md", "two files of one name both stay bound");
  assert.equal(key.get("emoji/\u2764\ufe0f.md"), "emoji/\u2764.md");
  assert.equal(key.get("T\u00fcrk\u00e7e/\u0130stanbul.md"), "t\u00fcrk\u00e7e/istanbul.md");
  assert.equal(key.get("T\u00fcrk\u00e7e/Diyarbak\u0131r.md"), "t\u00fcrk\u00e7e/diyarbakir.md");
  assert.equal(key.get("pdf/\ufb01le.md"), "pdf/file.md");
  assert.equal(key.get("Notes/Plain.md"), "notes/plain.md");
  const renamed = bindings.find((one) => one.path === "Weiß/Gruß.md");
  assert.equal(renamed?.canonicalKey, "weiss/gruss.md");
  assert.equal(renamed?.pending?.canonicalKey, "weiss/gr\u00fcsse.md", "the coming path too");
  const inOrder = [...(FILL.putQueue ?? [])].sort((a, b) => a.position - b.position);
  assert.deepEqual(now.queue, inOrder, "the queue is as it was");
  assert.deepEqual(now.state, FILL.state);
  assert.deepEqual(
    device.disk.row(DATABASE, "meta", "key-rules"),
    { key: "key-rules", ...KEY_RULES },
    "the store says which rules made its keys",
  );

  device.restart();
  store = await device.store();
  assert.equal(store.info().upgradedFrom, null, "once");
  assert.deepEqual(byFile((await loaded(store)).bindings), bindings);
  await store.commit({ state: state(9n), putQueue: [queueItem(77)] });
  device.restart();
  store = await device.store();
  assert.equal((await loaded(store)).bindings.length, OLD.length);
  assert.deepEqual(await store.quarantined(), []);
});

test("a store with no changed key is upgraded without a binding written again", async () => {
  const device = new Device();
  const plain = [1, 2, 3].map((n) => oldBinding(n, `Notes/Plain ${n}.md`));
  await writeSchema3(device, { ...FILLED, putBindings: plain });
  const before = structuredClone(new Map(device.disk.table(DATABASE, "bindings")));
  const store = await device.store();
  assert.equal(store.info().upgradedFrom, 3);
  assert.deepEqual(new Map(device.disk.table(DATABASE, "bindings")), before);
  assert.deepEqual(byFile((await loaded(store)).bindings), byFile(plain));
});

test("a store that was never committed to, and a new one, say which rules make their keys", async () => {
  const old = new Device();
  await writeSchema3(old, {});
  const store = await old.store();
  assert.ok(await isLost(store));
  await store.commit({ state: state(1n) });
  assert.equal((await loaded(store)).state.counter, 1n);
  const fresh = new Device();
  const made = await fresh.store();
  const rules = fresh.disk.row(fresh.database(made), "meta", "key-rules");
  assert.deepEqual(rules, { key: "key-rules", ...KEY_RULES });
});

test("a death at any step of the upgrade to the real keys leaves the old store or the new one", async () => {
  const versions = new Set<number>();
  let deaths = 0;
  for (let steps = 0; ; steps++) {
    assert.ok(steps < 1000, "the upgrade ends");
    const device = new Device();
    await writeSchema3(device, FILLED);
    device.browser.killAfterSteps(steps);
    const opened = await device.open();
    device.browser.killAfterSteps(null);
    if (opened.kind === "opened") break;
    deaths++;
    device.restart();
    const version = device.disk.file(DATABASE).version;
    versions.add(version);
    if (version === 3) {
      // Not one key of the half-made upgrade is there.
      const rows = [...device.disk.table(DATABASE, "bindings").values()];
      const keys = rows
        .map((row) => decodeValue((row.value as { data: string }).data) as Binding)
        .map((one) => one.canonicalKey)
        .sort();
      assert.deepEqual(keys, OLD.map((one) => one.canonicalKey).sort(), `a death at step ${steps}`);
    }
    const store = await device.store();
    const bindings = (await loaded(store)).bindings;
    assert.equal(bindings.length, OLD.length);
    for (const one of bindings) assert.equal(one.canonicalKey, pathKey(one.path));
    assert.deepEqual(await store.quarantined(), []);
  }
  assert.ok(deaths > 5, `${deaths} deaths`);
  assert.deepEqual([...versions].sort(), [3, SCHEMA_VERSION]);
});

const SPOILS: Readonly<Record<string, (put: Put) => void>> = {
  "a binding of another commit": (put) =>
    put("bindings", storedRow(HEX, "bindings", "zzzz", encodeValue(oldBinding(90, "x.md")))),
  "a binding that does not match its checksum": (put) =>
    put("bindings", { key: "zzzz", data: "{}", sum: 1 }),
  "no record of the tables": (put) => put("meta", { key: "digests", state: 1 }),
};
for (const [name, spoil] of Object.entries(SPOILS)) {
  test(`a damaged store of schema 3 is set aside as it is: ${name}`, async () => {
    const device = new Device();
    await writeSchema3(device, FILLED, spoil);
    const store = await device.store();
    assert.ok(await isLost(store));
    assert.equal((await store.quarantined()).length, 1);
    assert.equal(device.disk.file(DATABASE).version, 3, "it was not changed");
  });
}

test("the keys of a binding: the same record when they are the real ones already", () => {
  const real = binding(1);
  assert.equal(withRealKeys(real), real);
  const old = oldBinding(2, "Straße.md");
  assert.notEqual(old.canonicalKey, "strasse.md");
  assert.deepEqual(withRealKeys(old), { ...old, canonicalKey: "strasse.md" });
  assert.equal(withRealKeys(withRealKeys(old)).canonicalKey, "strasse.md");
});
