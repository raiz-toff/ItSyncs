/**
 * A full device: the store over the fake IndexedDB, the vault, or both refuse a write at any point,
 * for minutes, and then have room again. Nothing is lost, nothing is half done, and nothing spins.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { FIRST_FULL_WAIT_MS, LAST_FULL_WAIT_MS } from "@obsidockd/plugin-host";
import { Oracle, type TestDevice, type TestDeviceOptions, World } from "#src/index.js";
import { IdbStorage, idleWith } from "./idb-storage.js";

const MINUTE = 60_000;
const ALL = Number.POSITIVE_INFINITY;

interface Scene {
  readonly world: World;
  readonly oracle: Oracle;
  readonly a: TestDevice;
  readonly b: TestDevice;
  readonly storage: IdbStorage;
  /** Every text a user wrote. A visible file that holds anything else is half done. */
  readonly texts: Set<string>;
  readonly save: (device: TestDevice, path: string, text: string) => void;
}

async function begin(options: TestDeviceOptions = {}): Promise<Scene> {
  const storage = new IdbStorage();
  const world = new World(idleWith([storage]));
  const oracle = new Oracle();
  const texts = new Set(["one", "two"]);
  const a = world.device("A");
  const b = world.device("B", { storage, ...options });
  a.io.seed("notes/one.md", "one");
  a.io.seed("notes/two.md", "two");
  oracle.wrote("one");
  oracle.wrote("two");
  a.start();
  const save = (device: TestDevice, path: string, text: string): void => {
    texts.add(text);
    oracle.save(device, path, text);
  };
  return { world, oracle, a, b, storage, texts, save };
}

/** Every kind of local change on B, and edits of B's user, who does not know the device is full. */
async function story({ world, oracle, a, save, b }: Scene): Promise<void> {
  const step = async (act: () => void): Promise<void> => {
    act();
    await world.run(1_500);
  };
  await step(() => save(a, "notes/new.md", "created on A"));
  await step(() => save(a, "notes/one.md", "one, edited on A and longer than it was"));
  await step(() => save(b, "notes/mine.md", "created on B"));
  await step(() => save(a, "notes/two.md", "2"));
  await step(() => a.io.userRename("notes/new.md", "other/new.md"));
  await step(() => a.io.userRenameFolder("notes", "renamed"));
  await step(() => save(b, "from-b.md", "created on B, second"));
  await step(() => save(b, "from-b.md", "edited on B, second"));
  await step(() => oracle.delete(a, "other/new.md"));
  await step(() => save(a, "renamed/one.md", "one, edited on A a second time, longer still"));
}

function wholeFilesOnly(scene: Scene, label: string): void {
  for (const [path, text] of Object.entries(scene.b.files())) {
    assert.ok(scene.texts.has(text), `${label}: ${path} is cut short: ${JSON.stringify(text)}`);
  }
}

/** The device says it is full, and no machine of it runs. */
function paused({ b }: Scene, label: string): void {
  assert.equal(b.host?.driver.running, false, `${label}: no machine runs`);
  assert.notEqual(b.host?.driver.diskFull ?? null, null, label);
  assert.deepEqual(b.full.at(-1), b.host?.driver.diskFull, label);
}

/** Everything went on by itself: nothing is lost, and nothing is left of the pause. */
async function over(scene: Scene, label: string): Promise<void> {
  const { world, oracle, a, b } = scene;
  await world.run(LAST_FULL_WAIT_MS + 10 * MINUTE);
  assert.equal(b.host?.driver.diskFull, null, `${label}: the pause is over`);
  assert.equal(b.full.at(-1) ?? null, null, label);
  assert.deepEqual(b.stopped, [], label);
  assert.equal(b.log.count("machine-restarting"), 0, `${label}: a full disk is no restart`);
  assert.deepEqual(oracle.lost(world.server), [], label);
  wholeFilesOnly(scene, label);
  const files = world.server.files();
  for (const text of Object.values(files)) {
    assert.ok(scene.texts.has(text), `${label}: the server has half a file: ${text}`);
  }
  for (const device of [a, b]) {
    assert.deepEqual(device.files(), files, `${label}: ${device.name} has the server's files`);
    assert.deepEqual(device.io.hiddenFiles(), [], `${label}: ${device.name} left nothing hidden`);
  }
}

const PROFILES: readonly TestDeviceOptions[] = [
  // Notes through process, every other change through createBinary.
  {},
  // Notes as binary files too, so each is moved aside.
  { assumptions: { syncHashLimit: 0 } },
  // A refused write leaves nothing.
  { behaviour: { fullLeaves: "nothing" }, assumptions: { syncHashLimit: 0 } },
  // Every file is placed by a rename.
  { assumptions: { syncHashLimit: 0, renameRefusesExistingTarget: true } },
];

/** How many refusals B ran into. */
const refusals = (b: TestDevice): number => b.log.count("disk-full");

for (const showsAt of ["request", "commit"] as const) {
  test(`the store is full at any of its writes, for minutes (the ${showsAt} says so)`, async () => {
    const refused = new Set<string>();
    let paths = 0;
    // Where the refusal shows changes little, so the second way takes every third write.
    for (let n = 1; ; n += showsAt === "request" ? 1 : 3) {
      const scene = await begin();
      const { world, b, storage } = scene;
      storage.disk.quotaShowsAt = showsAt;
      let writes = 0;
      let last = "";
      storage.beforeWrite = (kind) => {
        if (++writes !== n) return;
        last = kind;
        storage.fill();
      };
      b.start();
      await story(scene);
      const label = `write ${n}, ${last}`;
      if (writes < n) break;
      paths++;
      await world.run(5 * MINUTE);
      // A commit that only removes rows fits even now, so the refusal can come a little later.
      paused(scene, label);
      refused.add(last);
      wholeFilesOnly(scene, label);
      storage.beforeWrite = () => {};
      storage.empty();
      await over(scene, label);
    }
    assert.ok(paths > 15, `${paths} writes`);
    assert.deepEqual([...refused].sort(), ["commit", "open", "stage"]);
  });
}

for (const [index, profile] of PROFILES.entries()) {
  test(`the vault is full at any of its writes, for minutes (profile ${index})`, async () => {
    let points = 0;
    for (const left of [0, 3]) {
      for (let n = 1; ; n++) {
        const scene = await begin(profile);
        const { world, b } = scene;
        let writes = 0;
        b.io.beforeWrite = () => {
          if (++writes === n) b.io.free = left;
        };
        b.start();
        await story(scene);
        const label = `write ${n}, ${left} bytes left`;
        if (writes < n) break;
        await world.run(5 * MINUTE);
        wholeFilesOnly(scene, label);
        if (refusals(b) > 0) {
          points++;
          paused(scene, label);
          assert.deepEqual(b.host?.driver.diskFull?.sources, ["vault"], label);
        }
        b.io.beforeWrite = () => {};
        b.io.free = ALL;
        await over(scene, label);
      }
    }
    assert.ok(points > 10, `${points} points`);
  });

  test(`both are full at once, and have room again one after the other (profile ${index})`, async () => {
    let both = 0;
    for (let n = 2; n < 40; n += 3) {
      for (const first of ["store", "vault"] as const) {
        const scene = await begin(profile);
        const { world, b, storage } = scene;
        let writes = 0;
        const fill = (): void => {
          if (++writes !== n) return;
          storage.fill();
          b.io.free = 0;
        };
        storage.beforeWrite = fill;
        b.io.beforeWrite = fill;
        b.start();
        await story(scene);
        const label = `write ${n}, ${first} first`;
        if (writes < n) continue;
        await world.run(5 * MINUTE);
        paused(scene, label);
        const seen = new Set(b.full.flatMap((full) => full?.sources ?? []));
        if (first === "store") storage.empty();
        else b.io.free = ALL;
        await world.run(LAST_FULL_WAIT_MS + 5 * MINUTE);
        for (const source of b.full.flatMap((full) => full?.sources ?? [])) seen.add(source);
        if (seen.size === 2) both++;
        wholeFilesOnly(scene, label);
        storage.empty();
        b.io.free = ALL;
        await over(scene, label);
      }
    }
    assert.ok(both > 0, "both were refused in some run");
  });

  test(`the app is killed while the device is full (profile ${index})`, async () => {
    for (let n = 1; n < 60; n += 4) {
      const scene = await begin(profile);
      const { world, b, storage, save } = scene;
      let writes = 0;
      const fill = (): void => {
        if (++writes !== n) return;
        storage.fill();
        b.io.free = 2;
      };
      storage.beforeWrite = fill;
      b.io.beforeWrite = fill;
      b.start();
      await story(scene);
      const label = `write ${n}`;
      if (writes < n) continue;
      b.kill();
      save(b, "while-dead.md", "written while the app was closed");
      b.start();
      await world.run(20_000);
      paused(scene, label);
      wholeFilesOnly(scene, label);
      save(b, "while-full.md", "written while the device was full");
      await world.run(3 * MINUTE);
      paused(scene, label);
      b.kill();
      storage.empty();
      b.io.free = ALL;
      b.full.length = 0;
      b.start();
      await over(scene, label);
      assert.equal(world.server.files()["while-full.md"], "written while the device was full");
      assert.equal(world.server.files()["while-dead.md"], "written while the app was closed");
    }
  });

  test(`a disk that was full before a replace leaves the old file in its place (profile ${index})`, async () => {
    for (const left of [0, 4, 11]) {
      const scene = await begin(profile);
      const { world, a, b, save } = scene;
      const old = "the old text of the note";
      const next = "a new text of the note that is longer than the old one";
      save(a, "n.md", old);
      save(a, "stays.md", "moves with its folder");
      b.start();
      await world.run(5_000);
      b.io.free = left;
      save(a, "n.md", next);
      await world.run(10 * MINUTE);
      paused(scene, `${left} left`);
      assert.equal(b.io.text("n.md"), old, "the old file stands untouched");
      assert.deepEqual(b.io.hiddenFiles(), [], "nothing is hidden");
      assert.equal(b.host?.driver.diskFull?.neededBytes, next.length);
      b.io.free = ALL;
      await over(scene, `${left} left`);
      assert.equal(b.io.text("n.md"), next);
    }
  });

  test(`a disk with no room for a move leaves the files where they are (profile ${index})`, async () => {
    const scene = await begin(profile);
    const { world, a, b, save } = scene;
    save(a, "swap/x.md", "the content of x");
    save(a, "swap/y.md", "the content of y");
    b.start();
    await world.run(5_000);
    b.io.free = 5;
    // A swap, so one of the two waits in the hidden folder.
    a.io.userRename("swap/x.md", "swap/z.md");
    a.io.userRename("swap/y.md", "swap/x.md");
    a.io.userRename("swap/z.md", "swap/y.md");
    a.io.userRenameFolder("notes", "elsewhere");
    await world.run(10 * MINUTE);
    wholeFilesOnly(scene, "full");
    const held = Object.values(b.files());
    assert.ok(held.includes("the content of x") && held.includes("the content of y"));
    assert.ok(held.includes("one") && held.includes("two"));
    b.io.free = ALL;
    await over(scene, "full");
    assert.equal(b.io.text("swap/x.md"), "the content of y");
  });
}

test("an open note that does not fit shows the old text again, and what is typed is kept", async () => {
  for (const leaves of ["what-fits", "nothing"] as const) {
    for (const when of ["copy", "save"] as const) {
      for (const typing of [false, true]) {
        const scene = await begin({ behaviour: { fullLeaves: leaves } });
        const { world, a, b, save, texts, oracle } = scene;
        save(a, "n.md", "old text");
        b.start();
        await world.run(5_000);
        const editor = b.io.openNote("n.md");
        b.io.beforeWrite = (path) => {
          if ((when === "copy") === path.startsWith(".sync-tmp/")) b.io.free = 0;
        };
        save(a, "n.md", "new text, longer");
        await world.run(2 * MINUTE);
        const label = `${leaves}, ${when}, typing ${typing}`;
        paused(scene, label);
        assert.equal(b.io.text("n.md"), "old text", label);
        assert.equal(editor.text, "old text", label);
        b.io.beforeWrite = () => {};
        if (typing) {
          editor.type(", typed");
          texts.add("old text, typed");
          oracle.wrote("old text, typed");
        }
        b.io.free = ALL;
        await world.run(1_000);
        b.host?.retryNow();
        await over(scene, label);
        if (!typing) assert.equal(editor.text, "new text, longer", label);
      }
    }
  }
});

test("a first sync onto a full device goes on where it was", async () => {
  const scene = await begin();
  const { world, a, b, storage, save } = scene;
  for (let i = 0; i < 20; i++) save(a, `many/${i}.md`, `file ${i} `.repeat(30));
  await world.run(20_000);
  // Room for a part of it.
  b.io.free = 1_500;
  b.start();
  await world.run(60 * MINUTE);
  paused(scene, "part");
  wholeFilesOnly(scene, "part");
  const part = Object.keys(b.files()).length;
  assert.ok(part > 2 && part < 22, `${part} files arrived`);
  storage.fill();
  b.io.free = ALL;
  await world.run(60 * MINUTE);
  paused(scene, "store");
  storage.empty();
  await over(scene, "room");
  assert.equal(Object.keys(b.files()).length, 22);
});

test("a day on a full device: few tries, few timers, no busy work, and the queue is sent after it", async () => {
  for (const freeSpace of [undefined, () => 10, () => null] as const) {
    const scene = await begin(freeSpace === undefined ? {} : { freeSpace });
    const { world, b, storage, save } = scene;
    b.start();
    await world.run(5_000);
    storage.fill();
    save(b, "n.md", "written on the full device");
    await world.run(5_000);
    paused(scene, "day");
    const opens = storage.opens;
    const { reads } = b.io;
    const calls = b.io.calls.length;
    for (let hour = 0; hour < 24; hour++) {
      save(b, "n.md", `written on the full device, hour ${hour}`);
      await world.run(60 * MINUTE);
      assert.ok(b.timers <= 3, `${b.timers} timers`);
    }
    const tries = storage.opens - opens;
    assert.ok(tries >= 24 && tries <= 60, `${tries} tries in a day`);
    assert.equal(b.io.calls.length, calls, "the vault was not written to");
    assert.ok(b.io.reads - reads <= tries * 10, `${b.io.reads - reads} reads`);
    assert.equal(b.log.count("disk-full-trying"), tries);
    assert.ok(b.log.count("input-dropped") <= tries, "no line for each dropped event");
    assert.deepEqual(b.stopped, []);
    storage.empty();
    await over(scene, "day");
    assert.equal(world.server.files()["n.md"], "written on the full device, hour 23");
  }
});

test("a download too large for the store is not asked for again while the browser says no", async () => {
  let free = 1_000;
  const scene = await begin({ freeSpace: () => free });
  const { world, a, b, storage, save } = scene;
  b.start();
  await world.run(5_000);
  storage.disk.quota = storage.disk.usage + 4_000;
  save(a, "large.md", "x".repeat(20_000));
  await world.run(5_000);
  paused(scene, "large");
  assert.equal(b.host?.driver.diskFull?.neededBytes, 20_000);
  const asked = (): number =>
    world.server.requests.filter((request) => request.kind === "download").length;
  const before = asked();
  await world.run(30 * MINUTE);
  assert.equal(asked(), before, "no try while the wait is below its longest");
  await world.run(120 * MINUTE);
  assert.ok(
    asked() - before <= 4,
    `${asked() - before} downloads: the guess is not trusted for ever`,
  );
  free = 200_000;
  storage.empty();
  await world.run(10 * MINUTE);
  assert.equal(b.io.text("large.md")?.length, 20_000, "seen within the look, not the wait");
  await over(scene, "large");
});

test("free space that the browser sees ends the wait early, and the user can end it at once", async () => {
  let free = 0;
  const scene = await begin({ freeSpace: () => free });
  const { world, b, storage, save } = scene;
  b.start();
  await world.run(5_000);
  storage.fill();
  save(b, "n.md", "first");
  await world.run(3 * MINUTE);
  paused(scene, "first");
  storage.empty();
  free = 50_000_000;
  await world.run(61_000);
  assert.equal(b.host?.driver.diskFull, null);
  storage.fill();
  save(b, "n.md", "second");
  await world.run(FIRST_FULL_WAIT_MS / 2);
  paused(scene, "second");
  assert.equal(b.host?.userChoice({ item: "all-held", choice: "keep" }), false);
  b.host?.retryNow();
  await world.run(1_000);
  paused(scene, "still full");
  storage.empty();
  b.host?.retryNow();
  await world.run(5_000);
  assert.equal(b.host?.driver.diskFull, null);
  assert.equal(world.server.files()["n.md"], "second");
  await over(scene, "second");
});

test("on a phone a hidden app holds no timer for it, and the return to the app tries", async () => {
  const scene = await begin({
    live: false,
    assumptions: { holdChangesInBackground: true },
    freeSpace: () => 500,
  });
  const { world, b, storage, save } = scene;
  b.start();
  await world.run(5_000);
  storage.fill();
  save(b, "n.md", "before");
  await world.run(5_000);
  paused(scene, "shown");
  b.host?.appState("background");
  const { opens } = storage;
  assert.equal(b.timers, 0, "no timer runs in the background");
  await world.run(600 * MINUTE);
  assert.equal(storage.opens, opens);
  storage.empty();
  b.host?.appState("returned-to-app");
  await world.run(5_000);
  assert.equal(b.host?.driver.diskFull, null, "the return tried");
  assert.equal(world.server.files()["n.md"], "before");
  b.host?.appState("background");
  b.host?.appState("returned-to-app");
  await over(scene, "phone");
});

test("an unload while full holds nothing, and a new load goes on", async () => {
  const scene = await begin({ live: false });
  const { world, b, storage, save } = scene;
  b.start();
  await world.run(5_000);
  storage.fill();
  save(b, "n.md", "kept");
  await world.run(5_000);
  paused(scene, "loaded");
  await b.unload();
  assert.equal(b.timers, 0);
  assert.equal(b.lock.held, false);
  assert.equal(b.full.at(-1), null);
  const { opens } = storage;
  await world.run(120 * MINUTE);
  assert.equal(storage.opens, opens);
  b.stopped.length = 0;
  storage.empty();
  b.start();
  await over(scene, "loaded again");
});
