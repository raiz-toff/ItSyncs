/** A full disk: a typed error, nothing of the call kept, and a store that goes on afterwards. */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type IdbFactory,
  type PluginStore,
  PluginStoreError,
  requireStore,
  roomLeft,
} from "#src/index.js";
import { change, FILL, OTHER_STAMP, queueItem, state } from "./fixtures.js";
import { content, Device, failureOf, hashOf, isLost, loaded } from "./support.js";

const KEPT = content(300);
const many = Array.from({ length: 30 }, (_, i) => queueItem(i + 20));
const SMALL = { pieceBytes: 64 };

async function filled(): Promise<{ device: Device; store: PluginStore }> {
  const device = new Device();
  const store = await device.store(SMALL);
  await store.stage(hashOf(KEPT), KEPT);
  await store.commit(FILL);
  return { device, store };
}

for (const showsAt of ["request", "commit"] as const) {
  test(`a commit that does not fit is refused whole (the ${showsAt} says so)`, async () => {
    const { device, store } = await filled();
    const before = await loaded(store);
    device.disk.quotaShowsAt = showsAt;
    device.disk.quota = device.disk.usage + 100;
    const commit = () => store.commit({ ...change(hashOf(KEPT)), putQueue: many });
    assert.equal(await failureOf(commit), "full");
    assert.deepEqual(await loaded(store), before, "nothing of it was kept");
    assert.deepEqual(await store.readStaged(hashOf(KEPT)), KEPT);
    device.disk.quota = Number.POSITIVE_INFINITY;
    await commit();
    assert.equal((await loaded(store)).state.counter, 2n, "it fits once there is space");
  });

  test(`content that does not fit leaves no piece of it (the ${showsAt} says so)`, async () => {
    const { device, store } = await filled();
    const usage = device.disk.usage;
    device.disk.quotaShowsAt = showsAt;
    device.disk.quota = usage + 1000;
    const large = content(5000, 1);
    assert.equal(await failureOf(() => store.stage(hashOf(large), large)), "full");
    assert.equal(device.disk.usage, usage);
    assert.equal(await store.readStaged(hashOf(large)), null);
    const small = content(200, 2);
    await store.stage(hashOf(small), small);
    device.restart();
    const after = await device.store(SMALL);
    assert.equal((await loaded(after)).staged.length, 2);
    assert.deepEqual(await after.readStaged(hashOf(small)), small);
  });

  test(`a full disk during an open is no loss (the ${showsAt} says so)`, async () => {
    const { device } = await filled();
    device.restart();
    device.disk.quotaShowsAt = showsAt;
    device.disk.quota = 0;
    const opened = await device.open(SMALL);
    assert.equal(opened.kind === "unavailable" && opened.failure, "full");
    device.disk.quota = Number.POSITIVE_INFINITY;
    const store = await device.store(SMALL);
    assert.equal((await loaded(store)).bindings.length, 3);
    assert.deepEqual(await store.quarantined(), []);
  });

  test(`a damaged store on a full disk stays where it is (the ${showsAt} says so)`, async () => {
    const { device, store } = await filled();
    device.disk.deleteRow(device.database(store), "meta", "stamp:items");
    device.disk.quotaShowsAt = showsAt;
    device.disk.quota = 0;
    assert.equal(await failureOf(() => store.load()), "full");
    device.disk.quota = Number.POSITIVE_INFINITY;
    device.restart();
    const after = await device.store(SMALL);
    assert.ok(await isLost(after));
    assert.equal((await after.quarantined()).length, 1);
    await after.commit({ state: state(1n, OTHER_STAMP), putQueue: [queueItem(1)] });
    assert.equal((await loaded(after)).queue.length, 1);
  });
}

test("content can be dropped while the disk is full", async () => {
  const { device, store } = await filled();
  device.disk.quota = device.disk.usage;
  await store.commit({ dropStaged: [hashOf(KEPT)] });
  assert.equal(await store.readStaged(hashOf(KEPT)), null);
  assert.equal(device.disk.table(device.database(store), "pieces").size, 0);
});

test("every refused open on a full disk leaves no connection open", async () => {
  const { device } = await filled();
  device.restart();
  const { browser } = device;
  let refuseFrom = 0;
  let opened = 0;
  // The disk becomes full after a given number of databases were opened.
  const factory: IdbFactory = {
    open: (name, version) => {
      if (opened++ >= refuseFrom) device.disk.quota = 0;
      return browser.open(name, version);
    },
    deleteDatabase: (name) => browser.deleteDatabase(name),
    databases: async () => {
      // The last write of an open is the list of forgotten generations.
      if (refuseFrom === 9) device.disk.quota = 0;
      return [{ name: "obsidockd-vault-aaaaaaaa.forgotten" }, ...(await browser.databases())];
    },
  };
  for (refuseFrom of [0, 1, 9]) {
    for (let n = 0; n < 3; n++) {
      opened = 0;
      device.disk.quota = Number.POSITIVE_INFINITY;
      const result = await device.open(SMALL, { indexedDB: factory });
      assert.equal(result.kind === "unavailable" && result.failure, "full", `from ${refuseFrom}`);
      assert.throws(
        () => requireStore(result),
        (error) => error instanceof PluginStoreError && error.failure === "full",
      );
    }
    for (const file of device.disk.files.values()) {
      assert.ok(
        file.connections.every((db) => db.idle),
        `from ${refuseFrom}`,
      );
    }
  }
  device.disk.quota = Number.POSITIVE_INFINITY;
  assert.equal((await loaded(await device.store(SMALL))).bindings.length, 3);
});

test("an open that did not work is thrown under its failure", async () => {
  const { device, store } = await filled();
  const failure = (run: () => unknown): string | null => {
    try {
      run();
      return null;
    } catch (error) {
      return error instanceof PluginStoreError ? error.failure : "untyped";
    }
  };
  const second = await device.beside().open(SMALL);
  assert.equal(
    failure(() => requireStore(second)),
    "blocked",
  );
  assert.equal(
    failure(() => requireStore({ kind: "newer-version", found: 9, supported: 1 })),
    "newer-version",
  );
  assert.equal(
    failure(() => requireStore({ kind: "wrong-vault" })),
    "failed",
  );
  assert.equal(requireStore({ kind: "opened", store }), store);
});

test("the room left is the browser's word, and null where it has none", async () => {
  assert.equal(await roomLeft(null), null);
  assert.equal(await roomLeft({}), null);
  assert.equal(await roomLeft({ estimate: async () => ({ usage: 3, quota: 10 }) }), 7);
  assert.equal(await roomLeft({ estimate: async () => ({ usage: 30, quota: 10 }) }), 0);
  assert.equal(await roomLeft({ estimate: async () => ({ usage: 3 }) }), null);
  assert.equal(await roomLeft({ estimate: () => Promise.reject(new Error("no")) }), null);
});
