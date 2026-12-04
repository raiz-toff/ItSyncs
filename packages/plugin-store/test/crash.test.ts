/** The process dies at every step of every write. What is found after is all of it or none of it. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { dataEqual } from "@obsidockd/protocol/testing";
import type { PluginStore } from "#src/index.js";
import { change, FILL, OTHER_STAMP, queueItem, STAMP, state } from "./fixtures.js";
import { content, Device, hashOf, loaded } from "./support.js";

const PIECE = 64;
const FIRST = content(300);
const SECOND = content(200, 5);
const THIRD = content(1);
const SMALL = { pieceBytes: PIECE };

/** Everything a reader can see, the bytes of staged content included. */
async function visible(store: PluginStore): Promise<unknown> {
  const snapshot = await store.load();
  if ("kind" in snapshot) return "lost";
  const bytes: unknown[] = [];
  for (const { contentHash } of snapshot.staged) bytes.push(await store.readStaged(contentHash));
  return { snapshot, bytes };
}

async function filled(): Promise<{ device: Device; store: PluginStore }> {
  const device = new Device();
  const store = await device.store(SMALL);
  await store.stage(hashOf(FIRST), FIRST);
  await store.commit(FILL);
  return { device, store };
}

/** Runs `write` once to the end, then once for each step it has, dying at that step. */
async function dieEverywhere(
  prepare: () => Promise<{ device: Device; store: PluginStore }>,
  write: (store: PluginStore) => Promise<void>,
): Promise<{ crashes: number; before: number; after: number }> {
  const whole = await prepare();
  const none = await visible(whole.store);
  await write(whole.store);
  const all = await visible(whole.store);
  assert.ok(!dataEqual(none, all), "the write changes something");
  let before = 0;
  let after = 0;
  for (let steps = 0; ; steps++) {
    assert.ok(steps < 1000, "the write ends");
    const { device, store } = await prepare();
    device.browser.killAfterSteps(steps);
    const died = await write(store).then(
      () => false,
      () => true,
    );
    if (!died) return { crashes: steps, before, after };
    device.restart();
    const found = await visible(await device.store(SMALL));
    if (dataEqual(found, none)) before++;
    else if (dataEqual(found, all)) after++;
    else assert.fail(`a death at step ${steps} left part of the write`);
    const again = await visible(await reopen(device));
    assert.ok(dataEqual(again, found), "a second restart finds the same");
  }
}

async function reopen(device: Device): Promise<PluginStore> {
  device.restart();
  return device.store(SMALL);
}

const WRITES: Readonly<Record<string, (store: PluginStore) => Promise<void>>> = {
  "a commit over every table": (store) => store.commit(change(hashOf(FIRST))),
  "a commit of the state alone": (store) => store.commit({ state: state(3n) }),
  "a commit of one row": (store) => store.commit({ putQueue: [queueItem(8)] }),
  "staging content in several pieces": (store) => store.stage(hashOf(SECOND), SECOND),
  "staging content of one piece": (store) => store.stage(hashOf(THIRD), THIRD),
  "staging empty content": (store) => store.stage(hashOf(new Uint8Array()), new Uint8Array()),
  "dropping content": (store) => store.commit({ dropStaged: [hashOf(FIRST)] }),
};

for (const [name, write] of Object.entries(WRITES)) {
  test(`${name} happens whole or not at all`, async (t) => {
    const { crashes, before, after } = await dieEverywhere(filled, write);
    t.diagnostic(`${crashes} deaths: ${before} before, ${after} after the change`);
    assert.ok(before > 0 && after > 0, "both sides of the commit were reached");
  });
}

test("the first commit of a store happens whole or not at all", async () => {
  const { before, after } = await dieEverywhere(
    async () => {
      const device = new Device();
      const store = await device.store(SMALL);
      await store.stage(hashOf(FIRST), FIRST);
      return { device, store };
    },
    (store) => store.commit(FILL),
  );
  assert.ok(before > 0 && after > 0);
});

test("setting a damaged store aside leaves it lost at every death, and never half there", async () => {
  let deaths = 0;
  for (let steps = 0; ; steps++) {
    assert.ok(steps < 1000, "the load ends");
    const { device, store } = await filled();
    const damaged = device.database(store);
    device.disk.deleteRow(damaged, "meta", "stamp:items");
    device.browser.killAfterSteps(steps);
    const died = await store.load().then(
      () => false,
      () => true,
    );
    if (!died) break;
    deaths++;
    device.restart();
    const after = await device.store(SMALL);
    assert.equal(await visible(after), "lost");
    assert.notEqual(device.database(after), damaged, "another generation is in force");
    const aside = await after.quarantined();
    assert.equal(aside.length, 1, "the damaged one is on the list once");
    assert.ok(device.disk.files.has(damaged), "and its database is kept");
  }
  assert.ok(deaths > 3);
});

test("making a damaged store again in one commit ends in the new store or in none", async () => {
  const outcomes = new Set<string>();
  for (let steps = 0; ; steps++) {
    assert.ok(steps < 1000, "the commit ends");
    const { device, store } = await filled();
    device.disk.deleteRow(device.database(store), "meta", "stamp:queue");
    device.browser.killAfterSteps(steps);
    const died = await store.commit({ state: state(1n, OTHER_STAMP) }).then(
      () => false,
      () => true,
    );
    if (!died) break;
    device.restart();
    const found = await (await device.store(SMALL)).load();
    if ("kind" in found) outcomes.add("lost");
    else {
      outcomes.add("made");
      assert.deepEqual(found.state.storeStamp, OTHER_STAMP);
      assert.equal(found.bindings.length, 0, "nothing from before");
    }
  }
  assert.deepEqual([...outcomes].sort(), ["lost", "made"]);
});

test("a death at any step of opening a store changes nothing of it", async () => {
  let deaths = 0;
  for (let steps = 0; ; steps++) {
    assert.ok(steps < 1000, "the open ends");
    const { device, store } = await filled();
    const before = await visible(store);
    device.restart();
    device.browser.killAfterSteps(steps);
    const opened = await device.open(SMALL);
    if (opened.kind === "opened") {
      device.browser.killAfterSteps(null);
      assert.ok(dataEqual(await visible(opened.store), before));
      break;
    }
    deaths++;
    device.restart();
    assert.ok(dataEqual(await visible(await device.store(SMALL)), before));
  }
  assert.ok(deaths > 3);
});

test("a death at any step of the very first open leaves a vault that opens", async () => {
  for (let steps = 0; ; steps++) {
    assert.ok(steps < 1000, "the open ends");
    const device = new Device();
    device.browser.killAfterSteps(steps);
    const opened = await device.open(SMALL);
    device.restart();
    const store = await device.store(SMALL);
    assert.equal(await visible(store), "lost");
    await store.commit(FILL);
    assert.deepEqual((await loaded(store)).state.storeStamp, STAMP);
    if (opened.kind === "opened") break;
  }
});

test("a long run of random deaths never shows a half-done or a forgotten commit", async () => {
  let random = 12345;
  const next = (below: number): number => {
    random = (Math.imul(random, 1103515245) + 12345) >>> 0;
    return (random >>> 8) % below;
  };
  const device = new Device();
  let store = await device.store(SMALL);
  await store.commit({ state: state(0n) });
  let acknowledged = 0n;
  let deaths = 0;
  for (let i = 1n; i <= 400n; i++) {
    device.browser.killAfterSteps(next(30));
    try {
      await store.commit({ state: state(i), putQueue: [queueItem(Number(i % 7n), Number(i))] });
      acknowledged = i;
    } catch {
      deaths++;
      device.restart();
      store = await device.store(SMALL);
      const { state: found, queue } = await loaded(store);
      assert.ok(
        found.counter === acknowledged || found.counter === i,
        "the counter is the one acknowledged last or the one that was under way",
      );
      const newest = queue.reduce((max, item) => Math.max(max, item.position), 0);
      assert.equal(BigInt(newest), found.counter, "the queue and the state are of one commit");
      acknowledged = found.counter;
    }
  }
  assert.ok(deaths > 50, `${deaths} deaths`);
});
