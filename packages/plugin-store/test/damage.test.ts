/** A damaged store is noticed, reported as lost and set aside. It is never repaired or deleted. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { toSafeCount, type VaultIntent } from "@obsidockd/protocol";
import type { PluginStore } from "#src/index.js";
import { stepKey, storedRow } from "#src/tables.js";
import { encodeValue } from "#src/value-codec.js";
import { binding, FILL, fileId, OTHER_STAMP, path, queueItem, STAMP, state } from "./fixtures.js";
import { content, Device, failureOf, hashOf, isLost, loaded } from "./support.js";

const BYTES = content(300);
const HASH = hashOf(BYTES);
const SMALL = { pieceBytes: 64 };
const STAMP_HEX = "01".repeat(16);

async function filled(): Promise<{ device: Device; store: PluginStore; database: string }> {
  const device = new Device();
  const store = await device.store(SMALL);
  await store.stage(HASH, BYTES);
  await store.commit(FILL);
  return { device, store, database: device.database(store) };
}

const DAMAGES: Readonly<Record<string, (device: Device, database: string) => void>> = {
  "a binding is gone": ({ disk }, db) => disk.deleteRow(db, "bindings", fileId(1)),
  "a queue item is gone": ({ disk }, db) => {
    const [key] = disk.table(db, "queue").keys();
    disk.table(db, "queue").delete(key as string);
  },
  "a binding is a whole row of an earlier commit": ({ disk }, db) => {
    const row = storedRow(STAMP_HEX, "bindings", fileId(1), encodeValue(binding(1, 2n)));
    disk.putRow(db, "bindings", fileId(1), row);
  },
  "a binding is there that no commit wrote": ({ disk }, db) => {
    const row = storedRow(STAMP_HEX, "bindings", fileId(50), encodeValue(binding(50)));
    disk.putRow(db, "bindings", fileId(50), row);
  },
  "a binding is a row of another store": ({ disk }, db) => {
    const row = storedRow("02".repeat(16), "bindings", fileId(1), encodeValue(binding(1)));
    disk.putRow(db, "bindings", fileId(1), row);
  },
  "one letter of a row changed": ({ disk }, db) => {
    const row = disk.row(db, "bindings", fileId(1));
    const data = `${row.data}`.replace("Notiz", "Notix");
    disk.putRow(db, "bindings", fileId(1), { ...row, data });
  },
  "a row is cut short": ({ disk }, db) => {
    const row = disk.row(db, "bindings", fileId(1));
    disk.putRow(db, "bindings", fileId(1), { ...row, data: `${row.data}`.slice(0, 40) });
  },
  "a row is no row": ({ disk }, db) => disk.putRow(db, "bindings", fileId(1), 5),
  "a row with a right checksum lacks a field": ({ disk }, db) => {
    const { path: _path, ...rest } = binding(1);
    const row = storedRow(STAMP_HEX, "bindings", fileId(1), encodeValue(rest));
    disk.putRow(db, "bindings", fileId(1), row);
  },
  "the sync state is of an earlier commit": ({ disk }, db) => {
    disk.putRow(
      db,
      "state",
      "state",
      storedRow(STAMP_HEX, "state", "state", encodeValue(state(0n))),
    );
  },
  "the sync state is gone": ({ disk }, db) => disk.deleteRow(db, "state", "state"),
  "the record of the tables is gone": ({ disk }, db) => disk.deleteRow(db, "meta", "digests"),
  "every record of the store is gone, and its rows are not": ({ disk }, db) => {
    disk.table(db, "meta").clear();
  },
  "only the record of the tables is left": ({ disk }, db) => {
    for (const key of [...disk.table(db, "meta").keys()]) {
      if (!key.includes("digests")) disk.table(db, "meta").delete(key);
    }
  },
  "a piece of staged content is gone": ({ disk }, db) => disk.deleteRow(db, "pieces", [HASH, 2]),
  "the list of staged content is empty, and its pieces are there": ({ disk }, db) => {
    disk.table(db, "staged").clear();
  },
  "staged content is gone with all its pieces": ({ disk }, db) => {
    disk.table(db, "staged").clear();
    disk.table(db, "pieces").clear();
  },
  "staged content has a piece too many": ({ disk }, db) => {
    disk.putRow(db, "pieces", [HASH, 5], new ArrayBuffer(64));
  },
  "a piece belongs to no staged content": ({ disk }, db) => {
    disk.putRow(db, "pieces", [hashOf(content(2)), 0], new ArrayBuffer(2));
  },
  "a decided offer is there with no reconcile": ({ disk }, db) => {
    const row = storedRow(STAMP_HEX, "decided", "0000000000000000", encodeValue({ index: 0 }));
    disk.putRow(db, "decided", "0000000000000000", row);
  },
  "a whole table is gone": ({ disk }, db) => {
    disk.file(db).tables.delete("intents");
  },
};

for (const [name, damage] of Object.entries(DAMAGES)) {
  test(`lost and set aside: ${name}`, async () => {
    const { device, database } = await filled();
    device.restart();
    damage(device, database);
    const store = await device.store(SMALL);
    assert.ok(await isLost(store));
    const aside = await store.quarantined();
    assert.equal(aside.length, 1);
    assert.equal(database.endsWith(aside[0]?.generation ?? "?"), true);
    assert.notEqual(aside[0]?.reason, "");
    assert.ok(device.disk.files.has(database), "the database is kept");
    await store.commit({ state: state(1n, OTHER_STAMP), putQueue: [queueItem(1)] });
    device.restart();
    const snapshot = await loaded(await device.store(SMALL));
    assert.equal(snapshot.bindings.length, 0, "nothing from before");
    assert.equal(snapshot.staged.length, 0);
    assert.deepEqual(snapshot.state.storeStamp, OTHER_STAMP);
  });
}

const STEP_DAMAGES: Readonly<Record<string, (device: Device, database: string) => void>> = {
  "a step is gone": ({ disk }, db) => disk.deleteRow(db, "steps", stepKey(900, 1)),
  "a step is under another place": ({ disk }, db) => {
    const row = disk.row(db, "steps", stepKey(900, 1));
    disk.deleteRow(db, "steps", stepKey(900, 1));
    disk.putRow(db, "steps", stepKey(900, 5), { ...row, key: stepKey(900, 5) });
  },
  "an intent is gone and its steps are not": ({ disk }, db) =>
    disk.deleteRow(db, "intents", "0000000000000900"),
  "a step is of an earlier commit": ({ disk }, db) => {
    const row = storedRow(STAMP_HEX, "steps", stepKey(900, 1), encodeValue(stepRow(1)));
    disk.putRow(db, "steps", stepKey(900, 1), row);
  },
};

const stepRow = (index: number, state: "pending" | "done" = "pending") => ({
  intentId: toSafeCount(900),
  index: toSafeCount(index),
  step: {
    fileId: fileId(index),
    fromPath: path(index),
    toPath: path(index + 10),
    temporaryPath: null,
    memberIndex: toSafeCount(index),
    expectedSource: hashOf(content(index + 1)),
    expectedTarget: "absent" as const,
    state,
  },
});

for (const [name, damage] of Object.entries(STEP_DAMAGES)) {
  test(`lost and set aside: ${name}`, async () => {
    const { device, store, database } = await filled();
    const [intent] = FILL.putIntents ?? [];
    const steps = [0, 1, 2].map((n) => stepRow(n, "done").step);
    await store.commit({
      putIntents: [{ ...(intent as VaultIntent), intentId: toSafeCount(900), steps }],
    });
    device.restart();
    damage(device, database);
    const again = await device.store(SMALL);
    assert.ok(await isLost(again));
    assert.equal((await again.quarantined()).length, 1);
  });
}

const PIECE_DAMAGES: Readonly<Record<string, (device: Device, database: string) => void>> = {
  "other bytes": ({ disk }, db) => {
    disk.putRow(db, "pieces", [HASH, 1], new Uint8Array(64).buffer);
  },
  "fewer bytes": ({ disk }, db) => {
    disk.putRow(db, "pieces", [HASH, 1], new Uint8Array(3).buffer);
  },
  "no bytes at all": ({ disk }, db) => disk.putRow(db, "pieces", [HASH, 1], "text"),
};
for (const [name, damage] of Object.entries(PIECE_DAMAGES)) {
  test(`a piece with ${name} is never read as content or as nothing staged`, async () => {
    const { device, store, database } = await filled();
    damage(device, database);
    assert.equal(await failureOf(() => store.readStaged(HASH)), "damaged");
    // A core that goes on writes to a store it can no longer trust.
    assert.equal(await failureOf(() => store.commit({ putQueue: [queueItem(9)] })), "RangeError");
    device.restart();
    const after = await device.store(SMALL);
    assert.ok(await isLost(after), "the next load says so");
    assert.equal((await after.quarantined()).length, 1);
  });
}

test("a running core cannot make a damaged store again under the stamp it had", async () => {
  // The double allows this. The new store would hold the rows of one transaction under a stamp that
  // says it is whole.
  for (const key of ["stamp:items", "digests"]) {
    const { device, store, database } = await filled();
    device.disk.deleteRow(database, "meta", key);
    const call = () => store.commit({ state: state(2n, STAMP), putQueue: [queueItem(9)] });
    assert.equal(await failureOf(call), "damaged", key);
    assert.ok(await isLost(store));
  }
});

test("a running core cannot go on in a store that was emptied under it", async () => {
  const { device, store, database } = await filled();
  for (const table of device.disk.file(database).tables.keys()) {
    if (table !== "meta") device.disk.table(database, table).clear();
  }
  const digests = device.disk.row(database, "meta", "digests") as { tables: object };
  for (const key of [...device.disk.table(database, "meta").keys()]) {
    if (key.includes("stamp:")) device.disk.table(database, "meta").delete(key);
  }
  const tables = Object.fromEntries(
    Object.keys(digests.tables).map((name) => [name, { count: 0, sum: 0 }]),
  );
  device.disk.putRow(database, "meta", "digests", { key: "digests", state: null, tables });
  const call = () => store.commit({ state: state(2n, STAMP), putQueue: [queueItem(9)] });
  assert.equal(await failureOf(call), "damaged");
});

test("a new store is never made among rows that nothing records", async () => {
  const device = new Device();
  const store = await device.store();
  const database = device.database(store);
  const row = storedRow(STAMP_HEX, "bindings", fileId(1), encodeValue(binding(1)));
  device.disk.putRow(database, "bindings", fileId(1), row);
  await store.commit({ state: state(1n) });
  assert.equal((await loaded(store)).bindings.length, 0);
  assert.equal((await store.quarantined()).length, 1);
  assert.ok(device.disk.files.has(database));
});

test("what a set-aside store still holds can be read, and is deleted only when asked", async () => {
  const { device, store, database } = await filled();
  const other = content(100, 3);
  await store.stage(hashOf(other), other);
  device.disk.deleteRow(database, "pieces", [HASH, 2]);
  device.restart();
  const after = await device.store(SMALL);
  assert.ok(await isLost(after));
  const [aside] = await after.quarantined();
  const generation = aside?.generation ?? assert.fail("nothing was set aside");
  assert.deepEqual([...(await after.salvageable(generation))].sort(), [HASH, hashOf(other)].sort());
  assert.deepEqual(await after.salvage(generation, hashOf(other)), {
    bytes: other,
    verified: true,
  });
  const partial = await after.salvage(generation, HASH);
  assert.equal(partial?.verified, false, "what is left of it is said to be incomplete");
  assert.equal(partial?.bytes.length, 300 - 64);
  assert.equal(await after.salvage(generation, hashOf(content(1))), null);

  const current = after.info().generation;
  await assert.rejects(after.discard(current), RangeError, "the store in force is never deleted");
  await after.discard(generation);
  assert.deepEqual(await after.quarantined(), []);
  assert.ok(!device.disk.files.has(database));
  await assert.rejects(after.salvage(generation, HASH), RangeError);
});

test("a database that does not open is left alone, or set aside when the host asks", async () => {
  const { device, database } = await filled();
  device.restart();
  const { browser } = device;
  const open = browser.open.bind(browser);
  const indexedDB = {
    open: (name: string, version?: number) => {
      if (name === database) browser.failOpens("UnknownError");
      return open(name, version);
    },
    deleteDatabase: browser.deleteDatabase.bind(browser),
  };
  const refused = await device.open(SMALL, { indexedDB });
  assert.equal(refused.kind, "unavailable");
  const store = await device.store({ ...SMALL, unreadable: "set-aside" }, { indexedDB });
  assert.ok(await isLost(store));
  assert.equal((await store.quarantined()).length, 1);
  assert.ok(device.disk.files.has(database));
});

test("a vault whose control database was cleared starts empty and lists what nothing names", async () => {
  const { device, database } = await filled();
  device.restart();
  device.disk.files.delete("obsidockd-vault-aaaaaaaa");
  const store = await device.store(SMALL);
  assert.ok(await isLost(store), "an old generation is never taken up again");
  const [aside] = await store.quarantined();
  assert.equal(database.endsWith(aside?.generation ?? "?"), true);
  assert.deepEqual((await store.salvage(aside?.generation ?? "", HASH))?.bytes, BYTES);
});
