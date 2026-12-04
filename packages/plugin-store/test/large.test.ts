/**
 * A store of 10,000 files. The times are of this test environment: Node, with the stand-in for
 * IndexedDB, in memory, on the computer that runs the tests. They are not a phone's, and they leave
 * out the disk. They are printed and never compared with a limit.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DecidedOffer, DeviceSyncState } from "@obsidockd/protocol";
import { binding, hash, path, queueItem, state } from "./fixtures.js";
import { content, Device, hashOf, loaded } from "./support.js";

const ROWS = 10_000;

/** The middle and the highest of `times` runs, in milliseconds. */
async function timed(times: number, run: (i: number) => Promise<unknown>): Promise<string> {
  const taken: number[] = [];
  for (let i = 0; i < times; i++) {
    const start = performance.now();
    await run(i);
    taken.push(performance.now() - start);
  }
  taken.sort((a, b) => a - b);
  const middle = taken[Math.floor(taken.length / 2)] as number;
  return `median ${middle.toFixed(1)} ms, highest ${(taken.at(-1) as number).toFixed(1)} ms (${times} runs)`;
}

test("10,000 files: everything comes back, and the times in this environment", async (t) => {
  const device = new Device();
  let store = await device.store();
  const bindings = Array.from({ length: ROWS }, (_, i) => binding(i));
  t.diagnostic("not a real phone: Node and an in-memory stand-in for IndexedDB");
  const first = await timed(1, () => store.commit({ state: state(1n), putBindings: bindings }));
  t.diagnostic(`first commit of ${ROWS} rows: ${first}`);
  t.diagnostic(
    `commit of one row and the state: ${await timed(50, (i) =>
      store.commit({ state: state(BigInt(i)), putBindings: [binding(i, BigInt(i))] }),
    )}`,
  );
  t.diagnostic(
    `commit of 200 rows: ${await timed(10, (i) =>
      store.commit({ putQueue: Array.from({ length: 200 }, (_, n) => queueItem(n + 200 * i)) }),
    )}`,
  );
  const large = content(8 * 1024 * 1024);
  t.diagnostic(`staging 8 MiB: ${await timed(3, () => store.stage(hashOf(large), large))}`);
  t.diagnostic(
    `open: ${await timed(10, async () => {
      device.restart();
      store = await device.store();
    })}`,
  );
  t.diagnostic(`load with every check: ${await timed(10, () => store.load())}`);

  const snapshot = await loaded(store);
  assert.equal(snapshot.bindings.length, ROWS);
  assert.equal(snapshot.queue.length, 2000);
  const byId = new Map(snapshot.bindings.map((item) => [item.fileId, item]));
  assert.deepEqual(byId.get(binding(9999).fileId), binding(9999));
  assert.deepEqual(byId.get(binding(7).fileId), binding(7, 7n));
  assert.equal(snapshot.queue[1999]?.position, 1999);

  // The sync state is one record of the port, so a reconcile rewrites all its offers each time.
  const decided: DecidedOffer[] = Array.from({ length: ROWS }, (_, i) => ({
    path: path(i),
    hash: hash(i),
    outcome: "already-present",
  }));
  const reconciling: DeviceSyncState = {
    ...state(1n),
    coldStart: {
      coldStartId: "AAAAAAAAAAAAAAAAAAAAAA" as never,
      beganUnder: null,
      lineage: null,
      snapshot: null,
      seen: null,
      manifestPage: null,
      decidedOffers: decided,
      frozenOffers: [],
    },
  };
  t.diagnostic(
    `commit of a sync state with ${ROWS} decided offers: ${await timed(10, () =>
      store.commit({ state: reconciling }),
    )}`,
  );
  assert.deepEqual((await loaded(store)).state, reconciling);
});

test("a damaged row among 10,000 is found", async () => {
  const device = new Device();
  const store = await device.store();
  const bindings = Array.from({ length: ROWS }, (_, i) => binding(i));
  await store.commit({ state: state(1n), putBindings: bindings });
  device.disk.deleteRow(device.database(store), "bindings", binding(6543).fileId);
  assert.ok("kind" in (await store.load()));
});
