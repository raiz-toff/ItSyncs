/** The same answers as the port's double, and what the port says nothing about. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryDeviceStore } from "@obsidockd/device-core/testing";
import {
  type ContentHash,
  type DeviceStore,
  type DeviceTransaction,
  type SafeCount,
  toByteSize,
} from "@obsidockd/protocol";
import type { IdbFactory } from "#src/idb.js";
import type { OpenOptions, StoreEnvironment } from "#src/index.js";
import {
  binding,
  blocked,
  exclusion,
  FILL,
  fileId,
  fullBinding,
  held,
  intent,
  markedCreate,
  missing,
  OTHER_STAMP,
  oldIntent,
  operationId,
  path,
  queueItem,
  state,
} from "./fixtures.js";
import { content, Device, failureOf, hashOf, isLost, loaded, OTHER_VAULT } from "./support.js";

test("a browser's own objects fit the interfaces the store asks for", () => {
  // Checked by the compiler, against the DOM's own types.
  const fits = (browser: {
    indexedDB: IDBFactory;
    locks: LockManager;
    storage: StorageManager;
  }): Pick<StoreEnvironment, "indexedDB" | "locks" | "storage"> => browser;
  const factory = (found: IDBFactory): IdbFactory => found;
  assert.equal(typeof fits, typeof factory);
});

test("a commit that names one key twice changes nothing", async () => {
  const store = await new Device().store();
  await assert.rejects(
    store.commit({ state: state(1n), putHeld: [held(1)], removeHeld: [held(1).path] }),
    RangeError,
  );
  assert.ok(await isLost(store));
});

test("a commit on a lost store needs the state that creates it again", async () => {
  const store = await new Device().store();
  await assert.rejects(store.commit({ removeHeld: [] }), RangeError);
});

test("an intact store refuses a commit that changes its stamp", async () => {
  const store = await new Device().store();
  await store.commit({ state: state(1n) });
  await assert.rejects(store.commit({ state: state(2n, OTHER_STAMP) }), RangeError);
  assert.equal((await loaded(store)).state.counter, 1n);
});

test("bytes staged before the first commit survive that commit", async () => {
  const store = await new Device().store();
  await store.stage(hashOf(content(5)), content(5));
  await store.commit({ state: state(1n) });
  assert.deepEqual(await store.readStaged(hashOf(content(5))), content(5));
});

test("a record that would not load back is refused, and nothing of its commit is kept", async () => {
  const store = await new Device().store();
  await store.commit({ state: state(1n) });
  const wrong = { ...binding(1), appliedSeq: 3 as unknown as bigint } as never;
  await assert.rejects(store.commit({ state: state(2n), putBindings: [wrong] }), TypeError);
  assert.equal((await loaded(store)).state.counter, 1n);
});

test("fields the store has no name for come back, and fields a record never had stay absent", async () => {
  const device = new Device();
  let store = await device.store();
  const newer = { ...binding(1), fieldOfALaterCore: { at: 5n, $kind: ["x", null] } };
  await store.commit({ ...FILL, putBindings: [newer, fullBinding(2)] });
  device.restart();
  store = await device.store();
  const snapshot = await loaded(store);
  assert.deepEqual(snapshot.bindings, [newer, fullBinding(2)]);
  assert.deepEqual(snapshot.queue, [markedCreate(2), queueItem(1, 5)]);
  assert.ok(!("local" in (snapshot.bindings[0] as object)), "absent is not null");
  assert.ok(!("fileId" in (snapshot.intents[0] as object)), "an old intent stays without a file");
  assert.deepEqual(snapshot.intents, [oldIntent(9), intent(10), intent(100)], "in number order");
});

test("calls made at once run one after another", async () => {
  const store = await new Device().store();
  const calls = [store.commit({ state: state(0n) })];
  for (let i = 1; i <= 20; i++) {
    calls.push(store.commit({ state: state(BigInt(i)), putQueue: [queueItem(i)] }));
  }
  await Promise.all(calls);
  const snapshot = await loaded(store);
  assert.equal(snapshot.state.counter, 20n);
  assert.equal(snapshot.queue.length, 20);
});

test("what a caller changes after its call is not stored", async () => {
  const store = await new Device().store();
  const stamp = new Uint8Array(16).fill(9);
  const transaction = { state: state(1n, stamp), putQueue: [{ ...queueItem(1) }] };
  const call = store.commit(transaction);
  (transaction.putQueue[0] as { kind: string }).kind = "delete";
  stamp.fill(0);
  await call;
  const snapshot = await loaded(store);
  assert.equal(snapshot.queue[0]?.kind, "edit");
  assert.deepEqual(snapshot.state.storeStamp, new Uint8Array(16).fill(9));
});

test("two vaults on one device share nothing", async () => {
  const device = new Device();
  const one = await device.store();
  const two = await device.store({ vaultId: OTHER_VAULT });
  await one.commit({ state: state(1n), putQueue: [queueItem(1)] });
  await one.stage(hashOf(content(9)), content(9));
  assert.ok(await isLost(two));
  assert.equal(await two.readStaged(hashOf(content(9))), null);
  await two.commit({ state: state(7n, OTHER_STAMP) });
  assert.equal((await loaded(one)).state.counter, 1n);
  assert.equal((await loaded(two)).queue.length, 0);
});

test("no vault id can name a database of another vault", async () => {
  for (const vaultId of [
    "",
    "short",
    "has.a.dot.in.it",
    "has space in it",
    "a/b/c/d/e/f",
    "x".repeat(65),
  ]) {
    await assert.rejects(new Device().open({ vaultId }), RangeError, vaultId);
  }
});

test("a database copied under another vault's name is refused and kept", async () => {
  const device = new Device();
  const store = await device.store();
  await store.commit(FILL);
  await store.close();
  const { files } = device.disk;
  for (const [name, file] of [...files]) {
    files.set(name.replace("vault-aaaaaaaa", OTHER_VAULT), file);
  }
  const before = files.size;
  assert.equal((await device.open({ vaultId: OTHER_VAULT })).kind, "wrong-vault");
  assert.equal(files.size, before);
  assert.equal((await loaded(await device.store())).bindings.length, 3);
});

test("the store reports the durability it was given", async () => {
  const device = new Device();
  assert.equal((await device.store()).info().durability, "strict");
  const old = new Device();
  old.browser.knowsDurability = false;
  assert.equal((await old.store()).info().durability, "unknown");
});

test("the browser's answer to the request to keep the storage is recorded", async () => {
  const device = new Device();
  const storage = {
    persist: async () => false,
    persisted: async () => false,
    estimate: async () => ({ usage: 10, quota: 100 }),
  };
  const store = await device.store({}, { storage });
  const expected = {
    at: device.clock.ms,
    granted: false,
    persistedBefore: false,
    usage: 10,
    quota: 100,
    error: null,
  };
  assert.deepEqual(await store.persistence(), expected);
  const row = device.disk.row("obsidockd-vault-aaaaaaaa", "control", "persistence");
  assert.deepEqual(row.record, expected);
});

test("a browser that cannot be asked, fails or never answers does not hold the store up", async () => {
  const none = await new Device().store();
  assert.equal((await none.persistence())?.granted, null);
  const failing = await new Device().store(
    {},
    { storage: { persist: () => Promise.reject(new DOMException("no", "SecurityError")) } },
  );
  assert.match((await failing.persistence())?.error ?? "", /SecurityError/);
  const silent = await new Device().store(
    {},
    { storage: { persist: () => new Promise(() => {}) } },
  );
  await silent.commit({ state: state(1n) });
  await silent.close();
});

test("a store that was closed takes no more calls, and opens again", async () => {
  const device = new Device();
  const store = await device.store();
  const last = store.commit({ state: state(1n) });
  await store.close();
  await last;
  await store.close();
  assert.equal(await failureOf(() => store.load()), "closed");
  assert.equal((await loaded(await device.store())).state.counter, 1n);
});

test("a connection the browser closes ends the store with a typed error", async () => {
  const device = new Device();
  const store = await device.store();
  await store.commit({ state: state(1n) });
  device.browser.forceCloseAll();
  assert.equal(await failureOf(() => store.commit({ state: state(2n) })), "closed");
  await store.close();
  assert.equal((await loaded(await device.store())).state.counter, 1n);
});

test("a platform without IndexedDB, or one that refuses to open it, is told apart from a lost store", async () => {
  const device = new Device();
  const without = await device.open({}, { indexedDB: null });
  assert.equal(without.kind, "unavailable");
  await (await device.store()).commit({ state: state(1n) });
  device.restart();
  for (const failures of [["UnknownError"], ["none", "UnknownError"]]) {
    if (failures[0] === "none") {
      // The control database opens and the store's does not.
      const { browser } = device;
      const open = browser.open.bind(browser);
      let calls = 0;
      const indexedDB = {
        open: (name: string, version?: number) => {
          calls++;
          if (calls === 2) browser.failOpens("UnknownError");
          return open(name, version);
        },
        deleteDatabase: browser.deleteDatabase.bind(browser),
      };
      const refused = await device.open({}, { indexedDB });
      assert.equal(refused.kind === "unavailable" && refused.failure, "failed");
    } else {
      device.browser.failOpens(...failures);
      assert.equal((await device.open()).kind, "unavailable");
    }
  }
  const store = await device.store();
  assert.equal((await loaded(store)).state.counter, 1n, "nothing was lost by the failures");
  assert.deepEqual(await store.quarantined(), []);
});

/** Random transactions, the same to both. Ids repeat often, so puts replace and removes hit. */
function randomStep(next: (below: number) => number): (store: DeviceStore) => Promise<void> {
  const some = <T>(make: (n: number) => T): T[] =>
    Array.from({ length: next(4) }, () => make(next(12)));
  if (next(5) === 0) {
    const bytes = content(next(100), next(5));
    return async (store) => store.stage(hashOf(bytes), bytes);
  }
  const drop: ContentHash[] = some((n) => hashOf(content(n * 8, n % 5)));
  const transaction: DeviceTransaction = {
    ...(next(2) === 0 ? { state: state(BigInt(next(1000))) } : {}),
    putBindings: some((n) => (n % 3 === 0 ? fullBinding(n) : binding(n, BigInt(next(99))))),
    removeBindings: some((n) => fileId(n + 6)),
    putQueue: some((n) => queueItem(n, next(9))),
    removeQueue: some((n) => operationId(n + 6)),
    dropStaged: drop,
    putBlocked: some((n) => blocked(n, n % 2 === 0 ? null : fileId(n))),
    putHeld: some(held),
    removeHeld: some((n) => path(n + 6)),
    putMissing: some(missing),
    removeMissing: some((n) => fileId(n + 6)),
    putExclusions: some(exclusion),
    removeExclusions: some((n) => fileId(n + 6)),
    putIntents: some(intent),
    removeIntents: some((n) => (n + 6) as SafeCount),
  };
  return async (store) => store.commit(transaction);
}

for (const options of [{}, { pieceBytes: 16 }] satisfies Partial<OpenOptions>[]) {
  test(`600 random steps give the same as the port's double (${JSON.stringify(options)})`, async () => {
    let random = 99;
    const next = (below: number): number => {
      random = (Math.imul(random, 1103515245) + 12345) >>> 0;
      return (random >>> 8) % below;
    };
    const device = new Device();
    let store = await device.store(options);
    let double = new InMemoryDeviceStore();
    let refused = 0;
    for (let i = 0; i < 600; i++) {
      const step = randomStep(next);
      const error = async (run: () => Promise<void>): Promise<string> =>
        run().then(
          () => "done",
          (failure: Error) => failure.name,
        );
      const expected = await error(() => step(double));
      assert.equal(await error(() => step(store)), expected, `step ${i}`);
      if (expected !== "done") refused++;
      if (i % 20 === 0) {
        device.restart();
        store = await device.store(options);
        double = double.crash();
      }
      if (i % 5 === 0) {
        const snapshot = double.load();
        assert.deepEqual(await store.load(), snapshot, `after step ${i}`);
        if (!("kind" in snapshot)) {
          for (const { contentHash } of snapshot.staged) {
            const range = { offset: toByteSize(next(120)), length: toByteSize(next(120)) };
            assert.deepEqual(
              await store.readStaged(contentHash, range),
              double.readStaged(contentHash, range),
            );
          }
        }
      }
    }
    assert.ok(refused > 20 && refused < 400, `${refused} steps were refused by both`);
  });
}
