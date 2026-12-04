/** One running copy per vault, and a copy that was replaced never writes again. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { BEAT_EVERY_MS, BEAT_STALE_MS } from "#src/control.js";
import { FILL, queueItem, state } from "./fixtures.js";
import { content, Device, failureOf, hashOf, loaded, OTHER_VAULT } from "./support.js";

const NO_LOCKS = { locks: null };
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

test("a second copy is refused while the first one runs, and opens after it closed or died", async () => {
  const first = new Device();
  const store = await first.store();
  await store.commit(FILL);
  const second = first.beside();
  assert.deepEqual(await second.open(), { kind: "in-use", retryAfterMs: null });
  assert.equal((await second.open({ vaultId: OTHER_VAULT })).kind, "opened", "another vault opens");
  await store.close();
  const next = await second.store();
  assert.equal((await loaded(next)).bindings.length, 3);
  second.browser.kill();
  assert.equal((await loaded(await first.beside().store())).bindings.length, 3);
});

test("the same holds inside one process", async () => {
  const device = new Device();
  const store = await device.store();
  assert.equal((await device.open()).kind, "in-use");
  await store.close();
  assert.equal((await device.open()).kind, "opened");
});

test("a refused copy leaves the running one alone", async () => {
  const first = new Device();
  const store = await first.store();
  await store.commit(FILL);
  await first.beside().open();
  await first.beside().open({}, NO_LOCKS);
  await store.commit({ putQueue: [queueItem(7)] });
  assert.equal((await loaded(store)).queue.length, 3);
});

test("a Web Lock costs no heartbeat", async () => {
  const device = new Device();
  const store = await device.store();
  assert.equal(store.info().lock, "web-lock");
  assert.equal(device.clock.timers, 0);
});

test("Web Locks that are refused fall back to the heartbeat", async () => {
  const refusing = { request: () => Promise.reject(new DOMException("no", "SecurityError")) };
  const throwing = {
    request: () => {
      throw new DOMException("no", "InvalidStateError");
    },
  };
  for (const locks of [refusing, throwing]) {
    const store = await new Device().store({}, { locks });
    assert.equal(store.info().lock, "heartbeat");
  }
});

test("without Web Locks the heartbeat refuses a second copy while the first one is alive", async () => {
  const first = new Device();
  const store = await first.store({}, NO_LOCKS);
  await store.commit(FILL);
  const second = first.beside();
  for (let i = 0; i < 20; i++) {
    assert.deepEqual(await second.open({}, NO_LOCKS), {
      kind: "in-use",
      retryAfterMs: BEAT_STALE_MS,
    });
    first.clock.advance(BEAT_EVERY_MS);
    await settle();
  }
  await store.close();
  assert.equal(first.clock.timers, 0, "the heartbeat ends with the store");
  assert.equal((await second.open({}, NO_LOCKS)).kind, "opened");
});

test("without Web Locks a dead copy is replaced once its heartbeat is old", async () => {
  const first = new Device();
  await (await first.store({}, NO_LOCKS)).commit(FILL);
  first.browser.kill();
  const second = first.beside();
  second.clock.ms += BEAT_STALE_MS - 1;
  assert.equal((await second.open({}, NO_LOCKS)).kind, "in-use");
  second.clock.ms += 1;
  assert.equal((await loaded(await second.store({}, NO_LOCKS))).bindings.length, 3);
});

test("a clock that was set back does not lock the vault for ever", async () => {
  const first = new Device();
  await first.store({}, NO_LOCKS);
  first.browser.kill();
  const second = first.beside();
  second.clock.ms -= 24 * 60 * 60 * 1000;
  assert.equal((await second.open({}, NO_LOCKS)).kind, "opened");
});

test("a copy that slept through its heartbeat and was replaced writes nothing any more", async () => {
  const first = new Device();
  const asleep = await first.store({}, NO_LOCKS);
  await asleep.commit(FILL);
  first.clock.ms += BEAT_STALE_MS;
  const second = first.beside();
  const store = await second.store({}, NO_LOCKS);
  await store.commit({ state: state(5n) });
  assert.equal(await failureOf(() => asleep.commit({ state: state(2n) })), "fenced");
  assert.equal(await failureOf(() => asleep.stage(hashOf(content(1)), content(1))), "fenced");
  assert.equal(await failureOf(() => asleep.load()), "fenced", "and it does not go on");
  await asleep.close();
  assert.equal((await loaded(store)).state.counter, 5n);
  await store.commit({ state: state(6n) });
  assert.equal(
    (await first.beside().open({}, NO_LOCKS)).kind,
    "in-use",
    "the lock is the second's",
  );
});

test("a replaced copy cannot set the store of the other aside", async () => {
  const first = new Device();
  const asleep = await first.store({}, NO_LOCKS);
  await asleep.commit(FILL);
  first.clock.ms += BEAT_STALE_MS;
  const store = await first.beside().store({}, NO_LOCKS);
  first.disk.deleteRow(first.database(store), "meta", "stamp:items");
  assert.equal(await failureOf(() => asleep.load()), "fenced");
  assert.deepEqual(await store.quarantined(), []);
});

test("the heartbeat itself notices that another copy took over", async () => {
  const first = new Device();
  const asleep = await first.store({}, NO_LOCKS);
  first.clock.ms += BEAT_STALE_MS;
  await first.beside().store({}, NO_LOCKS);
  first.clock.advance(1);
  await settle();
  assert.equal(await failureOf(() => asleep.load()), "fenced");
});
