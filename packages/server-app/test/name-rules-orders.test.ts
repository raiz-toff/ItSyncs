/**
 * Devices and the server are updated to the real path rules at different times (specs/004-path-rules,
 * rule 13). In every order no file is lost, deleted or there twice, for names whose key changed and
 * for two files that became one name. A device's own conversion is the one `plugin-store` makes: each
 * binding gets the key of the real rules, and nothing else changes.
 */
import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { InMemoryDeviceStore } from "@obsidockd/device-core/testing";
import type { Binding } from "@obsidockd/protocol";
import { pathKey } from "@obsidockd/sync-rules";
import type { ServerRules } from "#src/rules.js";
import { type Paired, type RunningApp, startApp, until } from "./support/app.js";
import { dataDirectory, openOn, plainFiles } from "./support/disk.js";
import { type DeviceHome, HeadlessDevice } from "./support/headless-device.js";
import { asJournal3, standInRules } from "./support/stand-in.js";

const HEART = "emoji/\u2764\ufe0f.md";
const CITY = "T\u00fcrk\u00e7e/\u0130stanbul.md";
const TRAVEL = "\u0928\u0947\u092a\u093e\u0932\u0940/\u092a\u0930\u094d\u200d\u092f\u091f\u0928.md";
const RENAMED = "STRASSE (same name 2).md";

/** What the vault holds at first: path to text. The two streets are one name under the real rules. */
const FIRST: Readonly<Record<string, string>> = {
  "Straße.md": "the street, written first\n",
  "STRASSE.md": "THE STREET, written second\n",
  [HEART]: "a heart\n",
  [CITY]: "a city\n",
  [TRAVEL]: "travel\n",
  "plain.md": "plain\n",
};

const settled = (one: HeadlessDevice): boolean => {
  const statuses = one.status.received().filter((record) => record.kind === "status");
  const last = statuses.at(-1);
  return one.queueLength() === 0 && last?.kind === "status" && last.state === "synced";
};

const filesOf = (device: HeadlessDevice): Record<string, string | null> =>
  Object.fromEntries([...device.paths()].sort().map((name) => [name, device.text(name)]));

const sorted = (files: Readonly<Record<string, string | null>>): Record<string, string | null> =>
  Object.fromEntries(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1)));

/** One device over its restarts and its update. */
class Person {
  readonly paired: Paired;
  /** Null: the rules of today, which are the server's own. */
  rules: ServerRules | null = standInRules();
  device: HeadlessDevice | null = null;
  #home: DeviceHome | undefined;

  constructor(paired: Paired) {
    this.paired = paired;
  }

  /** The app is opened against the server that runs now. */
  async open(app: RunningApp): Promise<HeadlessDevice> {
    const home = this.#home;
    const device = new HeadlessDevice(app.url, this.paired, {
      ...(this.rules === null ? {} : { rules: this.rules }),
      ...(home === undefined ? {} : { home }),
    });
    this.device = device;
    this.#home = device.home;
    device.start();
    await device.listen();
    return device;
  }

  close(): void {
    this.device?.end();
    this.device = null;
  }

  /** The plugin is updated while the app is closed: its stored keys are converted. */
  update(): void {
    assert.equal(this.device, null, "the app is closed");
    const home = this.#home;
    assert.ok(home !== undefined);
    const store = new InMemoryDeviceStore(home.disk);
    const snapshot = store.load();
    assert.ok(!("kind" in snapshot), "the device has a store");
    const converted = snapshot.bindings.map(
      (binding): Binding => ({
        ...binding,
        canonicalKey: pathKey(binding.path) as Binding["canonicalKey"],
        pending:
          binding.pending === null
            ? null
            : {
                ...binding.pending,
                canonicalKey: pathKey(binding.pending.path) as Binding["canonicalKey"],
              },
      }),
    );
    store.commit({ state: snapshot.state, putBindings: converted });
    this.rules = null;
  }
}

interface World {
  readonly directory: string;
  app: RunningApp;
  readonly a: Person;
  readonly b: Person;
}

/** An older server and two older devices that hold the same six files. */
async function olderWorld(t: TestContext): Promise<World> {
  const directory = dataDirectory();
  const old = standInRules();
  const app = await startApp(t, {
    storage: openOn(directory, { paths: old.paths }),
    rules: old,
  });
  const world: World = {
    directory,
    app,
    a: new Person(await app.pair()),
    b: new Person(await app.pair()),
  };
  t.after(() => {
    world.a.close();
    world.b.close();
  });
  const a = await world.a.open(app);
  await until(() => settled(a), "A has synced");
  for (const [name, text] of Object.entries(FIRST)) {
    a.save(name, text);
    await until(() => plainFiles(directory).get(name) === text, `the server holds ${name}`);
  }
  await world.b.open(app);
  await agreed(world, FIRST, "at first");
  return world;
}

/** The server and both devices hold exactly these files with these texts, and nothing waits. */
async function agreed(
  world: World,
  expected: Readonly<Record<string, string>>,
  when: string,
): Promise<void> {
  const want = sorted(expected);
  const same = (found: Record<string, string | null>): boolean =>
    JSON.stringify(found) === JSON.stringify(want);
  const devices = [world.a.device, world.b.device].filter((one) => one !== null);
  try {
    await until(
      () =>
        same(sorted(Object.fromEntries(plainFiles(world.directory)))) &&
        devices.every((device) => settled(device) && same(filesOf(device))),
      `everybody agrees ${when}`,
    );
  } catch (cause) {
    assert.deepEqual(
      sorted(Object.fromEntries(plainFiles(world.directory))),
      want,
      `server ${when}`,
    );
    for (const device of devices) assert.deepEqual(filesOf(device), want, `a device ${when}`);
    throw cause;
  }
  for (const device of devices) {
    assert.deepEqual(device.refused, [], `nothing was refused ${when}`);
    assert.equal(device.failure, null);
  }
  assert.equal(world.app.crashes.count, 0);
}

/** The server is stopped, updated and started again. The devices' apps are closed meanwhile. */
async function updateServer(t: TestContext, world: World): Promise<void> {
  world.a.close();
  world.b.close();
  await world.app.stop();
  asJournal3(world.directory);
  world.app = await startApp(t, { storage: openOn(world.directory) });
}

const withRename = (files: Readonly<Record<string, string>>): Record<string, string> => {
  const { "STRASSE.md": street, ...rest } = files;
  return { ...rest, [RENAMED]: street as string };
};

test("the server is updated first, then the devices: every file stays, once, and the second street is renamed", async (t) => {
  const world = await olderWorld(t);
  await updateServer(t, world);

  // Older devices meet the updated server.
  let a = await world.a.open(world.app);
  let b = await world.b.open(world.app);
  let now = withRename(FIRST);
  await agreed(world, now, "with older devices on the updated server");
  a.save("Straße.md", "the street, edited by A\n");
  a.save(HEART, "a heart, edited by A\n");
  b.save(RENAMED, "THE STREET, edited by B\n");
  now = {
    ...now,
    "Straße.md": "the street, edited by A\n",
    [HEART]: "a heart, edited by A\n",
    [RENAMED]: "THE STREET, edited by B\n",
  };
  await agreed(world, now, "after edits by older devices");

  // One device is updated, the other is not yet.
  world.a.close();
  world.a.update();
  a = await world.a.open(world.app);
  a.save(CITY, "a city, edited by the updated A\n");
  b.save(TRAVEL, "travel, edited by the older B\n");
  now = {
    ...now,
    [CITY]: "a city, edited by the updated A\n",
    [TRAVEL]: "travel, edited by the older B\n",
  };
  await agreed(world, now, "with one device updated");

  // Both are updated.
  world.b.close();
  world.b.update();
  b = await world.b.open(world.app);
  b.save("Straße.md", "the street, edited by the updated B\n");
  a.save("new/Maße.md", "made after every update\n");
  now = {
    ...now,
    "Straße.md": "the street, edited by the updated B\n",
    "new/Maße.md": "made after every update\n",
  };
  await agreed(world, now, "with everything updated");
  const alerts = world.app.storage.overview?.alerts(100) ?? [];
  assert.deepEqual(
    alerts.map(({ alert }) => (alert as { kind: string }).kind),
    ["same-name-renamed"],
  );
});

test("the devices are updated first, then the server: every file stays, once, and the second street is renamed", async (t) => {
  const world = await olderWorld(t);

  // One updated device and one older device on the older server. Both streets are still two files.
  world.a.close();
  world.a.update();
  let a = await world.a.open(world.app);
  const b = world.b.device as HeadlessDevice;
  let now: Record<string, string> = { ...FIRST };
  await agreed(world, now, "with one updated device on the older server");
  a.save("Straße.md", "the street, edited by the updated A\n");
  a.save("STRASSE.md", "THE STREET, edited by the updated A\n");
  a.save(HEART, "a heart, edited by the updated A\n");
  b.save(CITY, "a city, edited by the older B\n");
  now = {
    ...now,
    "Straße.md": "the street, edited by the updated A\n",
    "STRASSE.md": "THE STREET, edited by the updated A\n",
    [HEART]: "a heart, edited by the updated A\n",
    [CITY]: "a city, edited by the older B\n",
  };
  await agreed(world, now, "after edits, each in its own file");

  // Both devices are updated, the server is still the older one.
  world.b.close();
  world.b.update();
  const updatedB = await world.b.open(world.app);
  updatedB.save("STRASSE.md", "THE STREET, edited by the updated B\n");
  updatedB.save(TRAVEL, "travel, edited by the updated B\n");
  now = {
    ...now,
    "STRASSE.md": "THE STREET, edited by the updated B\n",
    [TRAVEL]: "travel, edited by the updated B\n",
  };
  await agreed(world, now, "with both devices updated on the older server");

  // Then the server. The second street gets its new name on every device.
  await updateServer(t, world);
  a = await world.a.open(world.app);
  const lastB = await world.b.open(world.app);
  now = withRename(now);
  await agreed(world, now, "after the server's update");
  a.save(RENAMED, "THE STREET, edited after everything\n");
  lastB.save("Straße.md", "the street, edited after everything\n");
  now = {
    ...now,
    [RENAMED]: "THE STREET, edited after everything\n",
    "Straße.md": "the street, edited after everything\n",
  };
  await agreed(world, now, "with everything updated");
});
