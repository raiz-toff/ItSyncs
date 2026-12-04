/** What the vault showed reaches the core after the events that came meanwhile (rule K11). */
import assert from "node:assert/strict";
import { test } from "node:test";
import { seededRandom } from "@obsidockd/plugin-host/testing";
import { World } from "#src/index.js";

test("a listing waits for the events of what it already shows", async () => {
  const world = new World();
  const a = world.device("A");
  for (let i = 0; i < 5; i++) a.io.seed(`f/${i}.md`, `text ${i}`);
  a.start();
  await world.run(3_000);
  for (const [from, to] of [
    ["f", "g"],
    ["g", "h"],
    ["h", "i"],
  ] as const) {
    a.io.userRenameFolder(from, to);
  }
  await world.run(60_000);
  assert.equal(a.storeDisk.tables.missing.size, 0);
  assert.equal(Object.keys(world.server.files()).length, 5);
});

test("an event that needs a read of its own does not hold up the read that waits for it", async () => {
  const world = new World();
  const a = world.device("A", { behaviour: { readDelayMs: () => 30 } });
  const b = world.device("B", { behaviour: { readDelayMs: () => 30 } });
  for (let i = 0; i < 10; i++) a.io.seed(`f/${i}.md`, `text ${i}`);
  a.start();
  b.start();
  // Saves land all the time, while the core reads, lists and applies.
  for (let i = 0; i < 40; i++) {
    a.io.userSave(`f/${i % 12}.md`, `edit ${i}`);
    b.io.userSave(`g/${i % 5}.md`, `other ${i}`);
    await world.run(25);
  }
  await world.run(300_000);
  assert.deepEqual(a.files(), b.files());
  assert.deepEqual(a.files(), world.server.files());
  assert.equal(a.storeDisk.tables.missing.size + b.storeDisk.tables.missing.size, 0);
});

test("a plugin that is unloaded, or an app that is killed, while a read waits never hangs", async () => {
  for (let seed = 1; seed <= 60; seed++) {
    const random = seededRandom(seed);
    const world = new World();
    const a = world.device("A", { behaviour: { readDelayMs: () => random.next(40) } });
    for (let i = 0; i < 4; i++) a.io.seed(`f/${i}.md`, `text ${i}`);
    a.start();
    await world.run(random.next(200));
    a.io.userSave("f/1.md", `edit ${seed}`);
    a.io.userRenameFolder("f", "g");
    await world.run(random.next(60));
    if (random.next(2) === 0) {
      let ended = false;
      void a.unload().then(() => {
        ended = true;
      });
      a.io.userSave("late.md", "late");
      await world.run(5_000);
      assert.ok(ended, `seed ${seed}: the plugin ended`);
      assert.equal(a.timers, 0, `seed ${seed}: no timer is left`);
      assert.equal(a.lock.held, false);
    } else a.kill();
    if (a.io.dead) a.kill();
    a.start();
    await world.run(120_000);
    const held = Object.values(world.server.files());
    for (const text of Object.values(a.files())) assert.ok(held.includes(text), `seed ${seed}`);
    assert.equal(a.stopped.includes("restarting-too-often"), false);
  }
});

test("a machine that crashes while a read waits starts again and goes on", async () => {
  const world = new World();
  const a = world.device("A", {
    behaviour: { readDelayMs: () => 40 },
    wrapStore: (store) => {
      const commit = store.commit.bind(store);
      let left = world.devices[0]?.stopped === undefined ? 0 : commits++ < 2 ? 4 : 1e9;
      return Object.assign(store, {
        commit: (transaction: Parameters<typeof commit>[0]) => {
          if (--left === 0) throw new Error("the store failed");
          return commit(transaction);
        },
      });
    },
  });
  let commits = 0;
  for (let i = 0; i < 4; i++) a.io.seed(`f/${i}.md`, `text ${i}`);
  a.start();
  for (let i = 0; i < 10; i++) {
    a.io.userSave(`f/${i % 4}.md`, `edit ${i}`);
    await world.run(50);
  }
  await world.run(120_000);
  assert.deepEqual(a.files(), world.server.files());
});
