/** Restarts, kills and unloads at every point (M6, sections 1.1 and 5.3 of the plan). */
import assert from "node:assert/strict";
import { test } from "node:test";
import { SimulatedStoreCrash } from "@obsidockd/device-core/testing";
import type { DeviceStore } from "@obsidockd/protocol";
import {
  counting,
  failingAt,
  Oracle,
  type TestDevice,
  type TestDeviceOptions,
  World,
} from "#src/index.js";

/** One story with every kind of local change on B. A text stands for a file's content. */
async function story(
  world: World,
  a: TestDevice,
  b: TestDevice,
  oracle: Oracle,
  between: () => Promise<void>,
): Promise<void> {
  const step = async (act: () => void): Promise<void> => {
    act();
    await world.run(1_500);
    await between();
  };
  await step(() => oracle.save(a, "notes/new.md", "created on A"));
  await step(() => oracle.save(a, "notes/one.md", "one, edited on A"));
  await step(() => oracle.save(b, "notes/mine.md", "created on B"));
  await step(() => a.io.userRename("notes/new.md", "other/new.md"));
  await step(() => a.io.userRenameFolder("notes", "renamed"));
  await step(() => oracle.save(b, "renamed/one.md", "one, edited on B"));
  await step(() => oracle.delete(a, "other/new.md"));
  await step(() => oracle.save(a, "renamed/bin.dat", "\u0000not text?"));
}

async function quiet(world: World, devices: readonly TestDevice[]): Promise<void> {
  await world.run(400_000);
  const files = world.server.files();
  for (const device of devices) {
    assert.deepEqual(device.files(), files, `${device.name} holds the server's files`);
    assert.deepEqual(device.io.hiddenFiles(), [], `${device.name} left nothing hidden`);
  }
}

async function begin(options: TestDeviceOptions = {}) {
  const world = new World();
  const oracle = new Oracle();
  const a = world.device("A");
  const b = world.device("B", options);
  a.io.seed("notes/one.md", "one");
  a.io.seed("notes/two.md", "two");
  oracle.wrote("one");
  oracle.wrote("two");
  a.start();
  return { world, oracle, a, b };
}

const PROFILES: readonly TestDeviceOptions[] = [
  { assumptions: { renameRefusesExistingTarget: true } },
  { behaviour: { renameOntoExisting: "replaces" }, assumptions: { syncHashLimit: 0 } },
];

for (const [index, profile] of PROFILES.entries()) {
  test(`a restart before or after every effect loses nothing (profile ${index})`, async () => {
    const count = counting();
    const whole = await begin(profile);
    whole.b.start(count.machine);
    await story(whole.world, whole.a, whole.b, whole.oracle, async () => {});
    await quiet(whole.world, [whole.a, whole.b]);
    assert.deepEqual(whole.oracle.lost(whole.world.server), []);
    const effects = count.emitted.length;
    assert.ok(effects > 60, `the story has ${effects} effects`);
    const expected = Object.values(whole.world.server.files()).sort();

    for (let n = 1; n <= effects; n++) {
      for (const when of ["before", "after"] as const) {
        const { world, oracle, a, b } = await begin(profile);
        const failing = failingAt(n, when);
        b.start(failing.machine);
        await story(world, a, b, oracle, async () => {});
        await quiet(world, [a, b]);
        const label = `restart ${when} effect ${n}`;
        assert.deepEqual(oracle.lost(world.server), [], label);
        for (const text of expected) {
          assert.ok(Object.values(world.server.files()).includes(text), `${label}: ${text}`);
        }
        assert.deepEqual(b.stopped, [], label);
      }
    }
  });

  test(`a kill inside every local change loses nothing (profile ${index})`, async () => {
    for (const tear of [null, 0, 3]) {
      for (let point = 0; ; point++) {
        const { world, oracle, a, b } = await begin(profile);
        b.start();
        await world.run(2_000);
        let died = false;
        b.io.crashAt(point, tear);
        const revive = async (): Promise<void> => {
          if (!b.io.dead) return;
          died = true;
          b.kill();
          b.start();
          await world.run(40_000);
        };
        await story(world, a, b, oracle, revive);
        await revive();
        await quiet(world, [a, b]);
        assert.deepEqual(oracle.lost(world.server), [], `kill at point ${point}, tear ${tear}`);
        if (!died) break;
      }
    }
  });
}

test("a store that throws inside a commit restarts the machine, which goes on", async () => {
  const { world, oracle, a, b } = await begin({});
  b.start();
  await world.run(1_000);
  for (let writes = 0; writes < 2; writes++) {
    b.store.crashInsideNextWrite(writes);
    oracle.save(b, `notes/crash-${writes}.md`, `saved before crash ${writes}`);
    await world.run(400_000);
  }
  await quiet(world, [a, b]);
  assert.deepEqual(oracle.lost(world.server), []);
  assert.ok(b.log.count("machine-restarting") >= 2);
  assert.deepEqual(b.stopped, []);
});

test("a store that keeps failing stops the host with a reason, and the vault is untouched", async () => {
  const failing = (store: DeviceStore): DeviceStore => ({
    load: () => store.load(),
    commit: () => {
      throw new SimulatedStoreCrash();
    },
    stage: (hash, bytes) => store.stage(hash, bytes),
    readStaged: (hash, range) => store.readStaged(hash, range),
  });
  const world = new World();
  const b = world.device("B", { wrapStore: failing });
  b.io.seed("n.md", "mine");
  b.start();
  await world.run(60_000);
  assert.deepEqual(b.stopped, ["restarting-too-often"]);
  assert.equal(b.log.count("machine-started"), 4);
  assert.deepEqual(b.files(), { "n.md": "mine" });
  b.io.userSave("n.md", "edited");
  await world.run(60_000);
  assert.equal(b.log.count("machine-started"), 4);
});

test("an unload during a commit resolves once it landed, holds nothing, and a new load goes on", async () => {
  let release: (() => void) | null = null;
  let slow = false;
  let commits = 0;
  let overlapping = 0;
  const { world, oracle, a, b } = await begin({
    wrapStore: (store) => ({
      load: () => store.load(),
      commit: async (transaction) => {
        overlapping++;
        assert.equal(overlapping, 1, "one commit at a time");
        if (slow) {
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
        store.commit(transaction);
        commits++;
        overlapping--;
      },
      stage: (hash, bytes) => store.stage(hash, bytes),
      readStaged: (hash, range) => store.readStaged(hash, range),
    }),
  });
  b.start();
  await world.run(2_000);
  slow = true;
  oracle.save(b, "notes/late.md", "saved just before the unload");
  await world.run(1_000);
  assert.notEqual(release, null, "a commit is under way");
  const before = commits;
  let unloaded = false;
  const unload = b.unload().then(() => {
    unloaded = true;
  });
  await world.run(1_000);
  assert.equal(unloaded, false, "the commit is still under way");
  assert.equal(b.lock.held, true, "the lock is kept until nothing can write");
  assert.equal(b.timers, 0, "no timer survives the unload");
  const second = b.host;
  b.host = null;
  b.start();
  await world.run(100);
  assert.deepEqual(b.stopped, ["another-copy"], "a second copy does not run beside it");
  slow = false;
  (release as unknown as () => void)();
  await world.run(100);
  await unload;
  assert.ok(second !== null);
  assert.equal(commits, before + 1, "the commit landed and nothing followed it");
  assert.equal(b.lock.held, false);
  const sent = world.server.requests.length;
  await world.run(600_000);
  assert.equal(
    world.server.requests.length > sent,
    true,
    "the other device goes on without the unloaded one",
  );
  b.host = null;
  b.start();
  await quiet(world, [a, b]);
  assert.deepEqual(oracle.lost(world.server), []);
});

test("an unload between every pair of timers leaves no timer, socket or subscription", async () => {
  for (let ms = 0; ms < 60; ms += 3) {
    const { world, b } = await begin({});
    b.start();
    await world.run(ms);
    await b.unload();
    assert.equal(b.timers, 0, `after ${ms} ms`);
    assert.equal(b.lock.held, false);
    b.io.userSave("x.md", "x");
    await world.run(1_000);
    assert.equal(b.timers, 0);
  }
});
