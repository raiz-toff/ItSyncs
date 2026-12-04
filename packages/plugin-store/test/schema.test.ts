/** Upgrades from every older schema, whole or not at all, and a store from a newer plugin. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryDeviceStore } from "@obsidockd/device-core/testing";
import { type DeviceTransaction, toSafeCount } from "@obsidockd/protocol";
import type { IdbDatabase } from "#src/idb.js";
import { SCHEMA_VERSION } from "#src/index.js";
import { LOGICAL_STORES, rowKey, storedRow } from "#src/tables.js";
import { encodeValue, toPlain } from "#src/value-codec.js";
import { EPOCH, FILL, fileId, hash, path, queueItem, STAMP, state } from "./fixtures.js";
import { content, Device, hashOf, isLost, loaded } from "./support.js";

const BYTES = content(1024 * 1024 + 17);
const HASH = hashOf(BYTES);
const CONTROL = "obsidockd-vault-aaaaaaaa";
const GENERATION = "ab".repeat(16);
const DATABASE = `${CONTROL}.${GENERATION}`;

/** Writes a database of a given version, as that version's code did. */
function write(
  device: Device,
  name: string,
  version: number,
  fill: (
    db: IdbDatabase,
    put: (table: string, value: unknown, key?: [string, number]) => void,
  ) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = device.browser.open(name, version);
    request.onupgradeneeded = () => {
      const db = request.result as IdbDatabase;
      fill(db, (table, value, key) => {
        request.transaction?.objectStore(table).put(value, key);
      });
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result as IdbDatabase;
      // A strict commit makes the version change before it durable.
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

async function writeControl(device: Device): Promise<void> {
  await write(device, CONTROL, 1, (db, put) => {
    db.createObjectStore("control", { keyPath: "key" });
    put("control", { key: "identity", vaultId: "vault-aaaaaaaa" });
    put("control", { key: "current", generation: GENERATION });
  });
}

const TABLES_1 = [
  "bindings",
  "queue",
  "blocked",
  "held",
  "missing",
  "exclusions",
  "intents",
] as const;

/** A store of schema 1, with the rows of `tx` and one staged content. */
async function writeSchema1(
  device: Device,
  tx: DeviceTransaction,
  spoil: (put: (table: string, value: unknown, key?: [string, number]) => void) => void = () => {},
): Promise<void> {
  await writeControl(device);
  await write(device, DATABASE, 1, (db, put) => {
    for (const name of ["meta", ...TABLES_1, "staged"]) {
      db.createObjectStore(name, { keyPath: "key" });
    }
    db.createObjectStore("pieces");
    const stamp = Uint8Array.from(STAMP).buffer;
    const tables = {
      bindings: tx.putBindings,
      queue: tx.putQueue,
      blocked: tx.putBlocked,
      held: tx.putHeld,
      missing: tx.putMissing,
      exclusions: tx.putExclusions,
      intents: tx.putIntents,
    };
    for (const name of TABLES_1) {
      for (const value of tables[name] ?? []) {
        put(name, { key: rowKey(name, value as never), stamp, value: toPlain(value) });
      }
    }
    if (tx.state !== undefined) {
      put("meta", { key: "state", stamp, value: toPlain(tx.state) });
      for (const name of LOGICAL_STORES) put("meta", { key: `stamp:${name}`, stamp });
    }
    put("staged", { key: HASH, size: BYTES.length, pieces: 2 });
    put("pieces", BYTES.slice(0, 1024 * 1024).buffer, [HASH, 0]);
    put("pieces", BYTES.slice(1024 * 1024).buffer, [HASH, 1]);
    spoil(put);
  });
}

test("a store of schema 1 is upgraded with everything it holds, and old records stay as they were", async () => {
  const device = new Device();
  await writeSchema1(device, FILL);
  let store = await device.store();
  assert.equal(store.info().upgradedFrom, 1);
  assert.equal(store.info().schemaVersion, SCHEMA_VERSION);
  const double = new InMemoryDeviceStore();
  double.stage(HASH, BYTES);
  double.commit(FILL);
  assert.deepEqual(await store.load(), double.load());
  assert.deepEqual(await store.readStaged(HASH), BYTES);

  device.restart();
  store = await device.store();
  assert.equal(store.info().upgradedFrom, null, "once");
  await store.commit({ state: state(2n), putQueue: [queueItem(7)], dropStaged: [HASH] });
  double.commit({ state: state(2n), putQueue: [queueItem(7)], dropStaged: [HASH] });
  device.restart();
  store = await device.store();
  assert.deepEqual(await store.load(), double.load());
  assert.equal(device.disk.table(DATABASE, "pieces").size, 0);
  assert.deepEqual(await store.quarantined(), []);
});

test("a store of schema 1 that was never committed to keeps what was staged", async () => {
  const device = new Device();
  await writeSchema1(device, {});
  const store = await device.store();
  assert.ok(await isLost(store));
  await store.commit({ state: state(1n) });
  assert.deepEqual(await store.readStaged(HASH), BYTES);
});

test("a death at any step of an upgrade leaves the old store or the new one", async () => {
  const double = new InMemoryDeviceStore();
  double.stage(HASH, BYTES);
  double.commit(FILL);
  const versions = new Set<number>();
  let deaths = 0;
  for (let steps = 0; ; steps++) {
    assert.ok(steps < 1000, "the upgrade ends");
    const device = new Device();
    await writeSchema1(device, FILL);
    device.browser.killAfterSteps(steps);
    const opened = await device.open();
    device.browser.killAfterSteps(null);
    if (opened.kind === "opened") break;
    deaths++;
    device.restart();
    versions.add(device.disk.file(DATABASE).version);
    const store = await device.store();
    assert.deepEqual(await store.load(), double.load(), `a death at step ${steps}`);
    assert.deepEqual(await store.quarantined(), []);
  }
  assert.ok(deaths > 20, `${deaths} deaths`);
  assert.deepEqual([...versions].sort(), [1, SCHEMA_VERSION]);
});

test("a full disk during an upgrade leaves the old store for the next try", async () => {
  const device = new Device();
  await writeSchema1(device, FILL);
  device.disk.quota = device.disk.usage + 500;
  const opened = await device.open();
  assert.equal(opened.kind === "unavailable" && opened.failure, "full");
  assert.equal(device.disk.file(DATABASE).version, 1);
  device.disk.quota = Number.POSITIVE_INFINITY;
  assert.equal((await loaded(await device.store())).bindings.length, 3);
});

const stampOf = (value: number): ArrayBuffer => new Uint8Array(16).fill(value).buffer;
const SPOILS: Readonly<Record<string, (put: (table: string, value: unknown) => void) => void>> = {
  "a row with another stamp": (put) =>
    put("queue", {
      key: queueItem(40).operationId,
      stamp: stampOf(9),
      value: toPlain(queueItem(40)),
    }),
  "a row that is no record": (put) => put("queue", { key: "x", stamp: stampOf(1), value: 5 }),
  "a stamp that disagrees": (put) => put("meta", { key: "stamp:items", stamp: stampOf(9) }),
  "a row with no stamp": (put) => put("held", { key: "x", value: {} }),
  "staged content with no size": (put) => put("staged", { key: "x" }),
};
for (const [name, spoil] of Object.entries(SPOILS)) {
  test(`a damaged store of schema 1 is set aside as it is: ${name}`, async () => {
    const device = new Device();
    await writeSchema1(device, FILL, spoil);
    const store = await device.store();
    assert.ok(await isLost(store));
    assert.equal((await store.quarantined()).length, 1);
    assert.equal(device.disk.file(DATABASE).version, 1, "it was not changed");
    assert.deepEqual(await store.salvage(GENERATION, HASH), { bytes: BYTES, verified: true });
  });
}

/** A store in the middle of a reconcile and of a folder move. */
const BUSY: DeviceTransaction = {
  ...FILL,
  state: {
    ...state(5n),
    coldStart: {
      coldStartId: "AQEBAQEBAQEBAQEBAQEBAQ" as never,
      beganUnder: EPOCH,
      lineage: null,
      snapshot: null,
      seen: null,
      manifestPage: null,
      decidedOffers: [1, 2, 3].map((n) => ({
        path: path(n),
        hash: hash(n),
        outcome: "committed" as const,
      })),
      frozenOffers: [],
    },
  },
  putIntents: [
    ...(FILL.putIntents ?? []),
    {
      intentId: toSafeCount(900),
      action: "group-move",
      started: true,
      awaitingCopy: false,
      waiting: false,
      steps: [1, 2, 3].map((n) => ({
        fileId: fileId(n),
        fromPath: path(n),
        toPath: path(n + 10),
        temporaryPath: null,
        memberIndex: toSafeCount(n),
        expectedSource: hash(n),
        expectedTarget: "absent" as const,
        state: n === 1 ? ("done" as const) : ("pending" as const),
      })),
      nextStep: toSafeCount(1),
      fileId: null,
      path: path(1),
      toPath: path(11),
      contentHash: null,
      expectedSource: hash(1),
      expectedTarget: "absent",
    },
  ],
};

/** A store of schema 2, with the rows of `tx`. */
async function writeSchema2(
  device: Device,
  tx: DeviceTransaction,
  spoil: (put: (table: string, value: unknown) => void) => void = () => {},
): Promise<void> {
  const hex = "01".repeat(16);
  await writeControl(device);
  await write(device, DATABASE, 2, (db, put) => {
    for (const name of ["meta", "state", ...TABLES_1, "staged"]) {
      db.createObjectStore(name, { keyPath: "key" });
    }
    db.createObjectStore("pieces");
    const tables: Record<string, { count: number; sum: number }> = {
      staged: { count: 0, sum: 0 },
    };
    const puts = {
      bindings: tx.putBindings,
      queue: tx.putQueue,
      blocked: tx.putBlocked,
      held: tx.putHeld,
      missing: tx.putMissing,
      exclusions: tx.putExclusions,
      intents: tx.putIntents,
    };
    for (const name of TABLES_1) {
      const digest = { count: 0, sum: 0 };
      for (const value of puts[name] ?? []) {
        const row = storedRow(hex, name, rowKey(name, value as never), encodeValue(value));
        put(name, row);
        digest.count += 1;
        digest.sum = (digest.sum + row.sum) >>> 0;
      }
      tables[name] = digest;
    }
    let sum: number | null = null;
    if (tx.state !== undefined) {
      const row = storedRow(hex, "state", "state", encodeValue(tx.state));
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

function asDouble(tx: DeviceTransaction): InMemoryDeviceStore {
  const double = new InMemoryDeviceStore();
  double.commit(tx);
  return double;
}

test("a store of schema 2 keeps the decisions and steps it held inside its records", async () => {
  const device = new Device();
  await writeSchema2(device, BUSY);
  let store = await device.store();
  assert.equal(store.info().upgradedFrom, 2);
  const double = asDouble(BUSY);
  assert.deepEqual(await store.load(), double.load());
  assert.equal(device.disk.table(DATABASE, "decided").size, 3);
  assert.equal(device.disk.table(DATABASE, "steps").size >= 3, true);
  const state = BUSY.state as NonNullable<DeviceTransaction["state"]>;
  const coldStart = state.coldStart as NonNullable<typeof state.coldStart>;
  const more: DeviceTransaction = {
    state: { ...state, coldStart: { ...coldStart, decidedOffers: [] } },
    keepDecided: toSafeCount(2),
    removeIntents: [toSafeCount(900)],
  };
  await store.commit(more);
  double.commit(more);
  device.restart();
  store = await device.store();
  assert.equal(store.info().upgradedFrom, null, "once");
  assert.deepEqual(await store.load(), double.load());
  assert.equal(device.disk.table(DATABASE, "decided").size, 2);
  assert.deepEqual(await store.quarantined(), []);
});

test("a store of schema 2 with no reconcile and no intent, or never committed to, is upgraded", async () => {
  for (const tx of [FILL, { state: state(3n) }]) {
    const device = new Device();
    await writeSchema2(device, tx);
    assert.deepEqual(await (await device.store()).load(), asDouble(tx).load());
  }
  const device = new Device();
  await writeSchema2(device, {});
  const store = await device.store();
  assert.ok(await isLost(store));
  await store.commit({ state: state(1n) });
  assert.equal((await loaded(store)).state.counter, 1n);
  assert.deepEqual(await store.quarantined(), []);
});

test("a death at any step of an upgrade from schema 2 leaves the old store or the new one", async () => {
  const expected = asDouble(BUSY).load();
  const versions = new Set<number>();
  let deaths = 0;
  for (let steps = 0; ; steps++) {
    assert.ok(steps < 1000, "the upgrade ends");
    const device = new Device();
    await writeSchema2(device, BUSY);
    device.browser.killAfterSteps(steps);
    const opened = await device.open();
    device.browser.killAfterSteps(null);
    if (opened.kind === "opened") break;
    deaths++;
    device.restart();
    versions.add(device.disk.file(DATABASE).version);
    const store = await device.store();
    assert.deepEqual(await store.load(), expected, `a death at step ${steps}`);
    assert.deepEqual(await store.quarantined(), []);
  }
  assert.ok(deaths > 10, `${deaths} deaths`);
  assert.deepEqual([...versions].sort(), [2, SCHEMA_VERSION]);
});

test("a full disk during an upgrade from schema 2 leaves the old store for the next try", async () => {
  const device = new Device();
  await writeSchema2(device, BUSY);
  device.disk.quota = device.disk.usage + 300;
  const opened = await device.open();
  assert.equal(opened.kind === "unavailable" && opened.failure, "full");
  assert.equal(device.disk.file(DATABASE).version, 2);
  device.disk.quota = Number.POSITIVE_INFINITY;
  assert.deepEqual(await (await device.store()).load(), asDouble(BUSY).load());
});

const SPOILS_2: Readonly<Record<string, (put: (table: string, value: unknown) => void) => void>> = {
  "an intent of another commit": (put) =>
    put("intents", storedRow("01".repeat(16), "intents", "0000000000000950", "{}")),
  "a state that does not match its checksum": (put) =>
    put("state", { key: "state", data: "{}", sum: 1 }),
  "decided offers that are no list": (put) => {
    const coldStart = { ...BUSY.state?.coldStart, decidedOffers: 5 };
    const data = encodeValue({ ...BUSY.state, coldStart });
    const row = storedRow("01".repeat(16), "state", "state", data);
    put("state", row);
    const digests = Object.fromEntries(
      [...TABLES_1, "staged"].map((name) => [name, { count: 0, sum: 0 }]),
    );
    const intents = (BUSY.putIntents ?? []).map((intent) =>
      storedRow(
        "01".repeat(16),
        "intents",
        rowKey("intents", intent as never),
        encodeValue(intent),
      ),
    );
    const sum = intents.reduce((all, one) => (all + one.sum) >>> 0, 0);
    const tables = { ...digests, intents: { count: intents.length, sum } };
    put("meta", { key: "digests", state: row.sum, tables });
  },
  "no record of the tables": (put) => put("meta", { key: "digests", state: 1 }),
};
for (const [name, spoil] of Object.entries(SPOILS_2)) {
  test(`a damaged store of schema 2 is set aside as it is: ${name}`, async () => {
    const device = new Device();
    await writeSchema2(device, BUSY, spoil);
    const store = await device.store();
    assert.ok(await isLost(store));
    assert.equal((await store.quarantined()).length, 1);
    assert.equal(device.disk.file(DATABASE).version, 2, "it was not changed");
  });
}

test("one decision more and one step done write a few small rows, however many there are", async () => {
  const device = new Device();
  const store = await device.store();
  const database = device.database(store);
  const { state: base } = BUSY;
  const coldStart = base?.coldStart as NonNullable<NonNullable<typeof base>["coldStart"]>;
  const [one] = coldStart.decidedOffers;
  const group = BUSY.putIntents?.at(-1) as NonNullable<DeviceTransaction["putIntents"]>[number];
  const [step] = group.steps ?? [];
  const many = 400;
  const full = {
    ...(base as NonNullable<typeof base>),
    coldStart: { ...coldStart, decidedOffers: Array.from({ length: many }, () => one as never) },
  };
  const steps = Array.from({ length: many }, () => step as never);
  await store.commit({ state: full, putIntents: [{ ...group, steps }] });
  const rows = (name: string) => new Map(device.disk.table(database, name));
  const before = new Map(
    ["state", "intents", "decided", "steps"].map((name) => [name, rows(name)]),
  );
  await store.commit({
    state: { ...full, coldStart: { ...coldStart, decidedOffers: [one as never] } },
    keepDecided: toSafeCount(many),
    putIntents: [{ ...group, steps: [], nextStep: toSafeCount(8) }],
    keepSteps: [group.intentId],
    putSteps: [{ intentId: group.intentId, index: toSafeCount(7), step: step as never }],
  });
  let written = 0;
  for (const [name, old] of before) {
    for (const [key, row] of rows(name)) {
      if (old.get(key) !== row) written += JSON.stringify(row).length;
    }
  }
  assert.ok(written < 4_000, `${written} characters`);
  const snapshot = await loaded(store);
  assert.equal(snapshot.state.coldStart?.decidedOffers.length, many + 1);
  assert.equal(snapshot.intents[0]?.steps?.length, many);
});

test("a store from a newer plugin is not opened, not changed and not set aside", async () => {
  const device = new Device();
  await writeControl(device);
  await write(device, DATABASE, SCHEMA_VERSION + 3, (db, put) => {
    db.createObjectStore("meta", { keyPath: "key" });
    put("meta", { key: "of-the-future", value: 1 });
  });
  const expected = {
    kind: "newer-version",
    found: SCHEMA_VERSION + 3,
    supported: SCHEMA_VERSION,
  };
  assert.deepEqual(await device.open(), expected);
  assert.deepEqual(await device.open({ unreadable: "set-aside" }), expected);
  assert.equal(device.disk.file(DATABASE).version, SCHEMA_VERSION + 3);
  assert.equal(device.disk.row(DATABASE, "meta", "of-the-future").value, 1);
  assert.equal(device.disk.row(CONTROL, "control", "current").generation, GENERATION);
});

test("a control database from a newer plugin is not opened either", async () => {
  const device = new Device();
  await write(device, CONTROL, 9, (db) => {
    db.createObjectStore("control", { keyPath: "key" });
  });
  const opened = await device.open();
  assert.equal(opened.kind, "newer-version");
});

test("a copy that still holds the old version open blocks the upgrade, and nothing is lost", async () => {
  const device = new Device();
  await writeSchema1(device, FILL);
  const other = device.beside();
  const held = await new Promise<IdbDatabase>((resolve) => {
    const request = other.browser.open(DATABASE);
    request.onsuccess = () => resolve(request.result as IdbDatabase);
  });
  const opened = await device.open();
  assert.equal(opened.kind === "unavailable" && opened.failure, "blocked");
  held.close();
  device.restart();
  assert.equal((await loaded(await device.store())).bindings.length, 3);
});
