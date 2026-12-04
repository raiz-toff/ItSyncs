/** Events that are late, lost, doubled, reordered or shaped in another way (A3, A5, R2, R7). */
import assert from "node:assert/strict";
import { test } from "node:test";
import { type FakeVaultBehaviour, seededRandom } from "@obsidockd/plugin-host/testing";
import { Oracle, type TestDevice, type TestDeviceOptions, World } from "#src/index.js";

async function quiet(world: World, devices: readonly TestDevice[], label = ""): Promise<void> {
  await world.run(400_000);
  const files = world.server.files();
  for (const device of devices) {
    assert.deepEqual(device.files(), files, `${label} ${device.name} holds the server's files`);
    assert.deepEqual(device.io.hiddenFiles(), [], `${label} ${device.name} left nothing hidden`);
    assert.deepEqual(device.stopped, [], label);
  }
}

async function pair(files: Readonly<Record<string, string>>, options: TestDeviceOptions = {}) {
  const world = new World();
  const a = world.device("A", options);
  const b = world.device("B", options);
  for (const [path, text] of Object.entries(files)) a.io.seed(path, text);
  a.start();
  b.start();
  await world.run(3_000);
  assert.deepEqual(b.files(), files);
  return { world, a, b };
}

/** Distinct operations of a kind: a retry sends the same one again. */
const operations = (world: World, kind: string): number =>
  new Set(
    world.server.requests
      .filter((request) => request.kind === "push")
      .flatMap((request) => request.body.operations as { kind: string; operationId: string }[])
      .filter((operation) => operation.kind === kind)
      .map((operation) => operation.operationId),
  ).size;

test("an edit whose event is lost is found by the next start, and no file is lost", async () => {
  let lose = false;
  const { world, a, b } = await pair(
    { "one.md": "one" },
    { behaviour: { eventCopies: (_event, origin) => (lose && origin === "user" ? 0 : 1) } },
  );
  lose = true;
  a.io.userSave("one.md", "edited, event lost");
  a.io.userSave("new.md", "created, event lost");
  await world.run(60_000);
  assert.deepEqual(b.files(), { "one.md": "one" });
  lose = false;
  a.kill();
  a.start();
  await quiet(world, [a, b]);
  assert.deepEqual(b.files(), { "new.md": "created, event lost", "one.md": "edited, event lost" });
});

test("a lost delete event never deletes: the file becomes missing, and stays on the server", async () => {
  let lose = false;
  const { world, a, b } = await pair(
    { "one.md": "one", "two.md": "two" },
    { behaviour: { eventCopies: () => (lose ? 0 : 1) } },
  );
  lose = true;
  a.io.userDelete("one.md");
  lose = false;
  a.kill();
  a.start();
  await world.run(60_000);
  assert.deepEqual(world.server.files(), { "one.md": "one", "two.md": "two" });
  assert.deepEqual(b.files(), { "one.md": "one", "two.md": "two" });
  assert.equal(a.storeDisk.tables.missing.size, 1);
  assert.equal(operations(world, "delete"), 0);
});

test("a delete event for a file that left while the app was closed is not a delete", async () => {
  const { world, a, b } = await pair({ "one.md": "one" });
  a.kill();
  a.io.evict("one.md");
  a.start();
  await world.run(100);
  // X8-A: the platform reports, late, what happened while it did not run.
  a.io.reportDelete("one.md");
  await world.run(60_000);
  assert.equal(operations(world, "delete"), 0);
  assert.deepEqual(b.files(), { "one.md": "one" });
  assert.equal(a.log.count("delete-dropped"), 1);
});

test("where deletes cannot be trusted, a delete becomes a missing item", async () => {
  const { world, a, b } = await pair(
    { "one.md": "one" },
    { assumptions: { deletesAreUntrusted: true } },
  );
  a.io.userDelete("one.md");
  await world.run(60_000);
  assert.deepEqual(b.files(), { "one.md": "one" });
  assert.equal(operations(world, "delete"), 0);
  assert.equal(a.storeDisk.tables.missing.size, 1);
});

test("echoes cause no operation, however late, doubled or early they come", async () => {
  const shapes: Partial<FakeVaultBehaviour>[] = [
    {},
    { eventDelayMs: () => null },
    { eventDelayMs: () => 700 },
    { eventCopies: () => 2 },
    { eventCopies: (_event, origin) => (origin === "host" ? 0 : 1) },
    { unchangedProcessRaises: true },
  ];
  for (const [index, behaviour] of shapes.entries()) {
    for (const refuses of [true, false]) {
      const { world, a, b } = await pair(
        { "one.md": "one", "bin.dat": "x", "three.md": "three" },
        { behaviour, assumptions: { renameRefusesExistingTarget: refuses } },
      );
      a.io.userSave("one.md", "one, edited");
      await world.run(3_000);
      a.io.userRename("three.md", "deep/three.md");
      await world.run(3_000);
      a.io.userDelete("bin.dat");
      await quiet(world, [a, b], `shape ${index}`);
      const label = `shape ${index}, refuses ${refuses}`;
      assert.equal(operations(world, "delete"), 1, label);
      // The first sync offers its files, so every create here would be an echo's.
      assert.equal(operations(world, "create"), 0, label);
      assert.equal(operations(world, "edit"), 1, label);
      assert.equal(operations(world, "move"), 1, label);
      assert.deepEqual([...b.storeDisk.tables.queue.keys()], [], `${label}: B queued nothing`);
      assert.equal(b.storeDisk.tables.missing.size, 0, label);
    }
  }
});

test("a folder rename is one move of the folder, whatever events report it", async () => {
  for (const folderRename of [
    "folder",
    "folder-then-files",
    "files-then-folder",
    "files",
  ] as const) {
    const { world, a, b } = await pair(
      { "f/1.md": "1", "f/2.md": "2", "f/sub/3.md": "3" },
      { behaviour: { folderRename } },
    );
    a.io.userRenameFolder("f", "g");
    await quiet(world, [a, b], folderRename);
    assert.deepEqual(b.files(), { "g/1.md": "1", "g/2.md": "2", "g/sub/3.md": "3" });
    assert.equal(operations(world, "folder-move"), folderRename === "files" ? 0 : 1, folderRename);
    assert.equal(operations(world, "move"), folderRename === "files" ? 3 : 0, folderRename);
    assert.equal(operations(world, "delete"), 0, folderRename);
  }
});

test("a deleted folder deletes each of its files once, whatever events report it", async () => {
  for (const folderDelete of [
    "folder",
    "files",
    "files-then-folder",
    "folder-then-files",
  ] as const) {
    const { world, a, b } = await pair(
      { "f/1.md": "1", "f/sub/2.md": "2", "keep.md": "keep" },
      { behaviour: { folderDelete } },
    );
    a.io.userDeleteFolder("f");
    await quiet(world, [a, b], folderDelete);
    assert.deepEqual(b.files(), { "keep.md": "keep" });
    assert.equal(operations(world, "delete"), 2, folderDelete);
  }
});

test("a file of a deleted folder that the user put back in the same moment is kept", async () => {
  const { world, a, b } = await pair({ "f/1.md": "1", "f/2.md": "2" });
  a.io.userDeleteFolder("f");
  a.io.userSave("f/1.md", "written again");
  await quiet(world, [a, b]);
  assert.deepEqual(b.files(), { "f/1.md": "written again" });
});

test("a storm of renames ends with every file where the user left it", async () => {
  const files: Record<string, string> = {};
  for (let i = 0; i < 40; i++) files[`f/${i}.md`] = `text ${i}`;
  for (const refuses of [true, false]) {
    const { world, a, b } = await pair(files, {
      assumptions: { renameRefusesExistingTarget: refuses },
    });
    const random = seededRandom(refuses ? 5 : 6);
    let folder = "f";
    for (let round = 0; round < 25; round++) {
      for (let i = 0; i < 6; i++) {
        const names = Object.keys(a.files()).filter((path) => path.startsWith(`${folder}/`));
        const from = names[random.next(names.length)] as string;
        a.io.userRename(from, `${folder}/${round}-${i}-${from.slice(from.lastIndexOf("/") + 1)}`);
      }
      if (round % 5 !== 0) continue;
      const name = `r${round}`;
      a.io.userRenameFolder(folder, name);
      folder = name;
      await world.run(2_000);
    }
    // A swap through a third name, in one task.
    const [x, y] = Object.keys(a.files()) as [string, string];
    a.io.userRename(x, "swap.md");
    a.io.userRename(y, x);
    a.io.userRename("swap.md", y);
    const expected = Object.values(a.files()).sort();
    const paths = Object.keys(a.files());
    await quiet(world, [a, b]);
    assert.deepEqual(Object.values(b.files()).sort(), expected);
    assert.deepEqual(Object.keys(b.files()), paths);
    assert.equal(operations(world, "delete"), 0);
  }
});

/**
 * The host hands over the second rename before a listing that already shows it (rule K11). So the core
 * records each rename as one move of the whole folder, the second behind the first, and no file becomes
 * missing or new.
 */
test("a folder renamed twice before the core looks is one move for each rename, and ends at its last place", async () => {
  const { world, a, b } = await pair({ "f/1.md": "1", "f/2.md": "2" });
  a.io.userRenameFolder("f", "g");
  a.io.userRenameFolder("g", "h");
  await quiet(world, [a, b]);
  assert.deepEqual(b.files(), { "h/1.md": "1", "h/2.md": "2" });
  assert.equal(a.storeDisk.tables.missing.size, 0);
  const count = (kind: string): number => operations(world, kind);
  assert.deepEqual(["folder-move", "move", "create", "edit", "delete"].map(count), [2, 0, 0, 0, 0]);
});

test("random users, programs, kills and event faults: nothing is lost, no delete is invented", async () => {
  let settled = 0;
  for (let seed = 1; seed <= 60; seed++) {
    const random = seededRandom(seed);
    const world = new World();
    const oracle = new Oracle();
    let faults = true;
    let deleted = 0;
    const profile = (): TestDeviceOptions => {
      const refuses = random.next(2) === 0;
      return {
        assumptions: {
          renameRefusesExistingTarget: refuses,
          syncHashLimit: random.next(3) === 0 ? 0 : 5_000_000,
        },
        behaviour: {
          renameOntoExisting: refuses ? "refuses" : "replaces",
          folderRename: (["folder", "folder-then-files", "files-then-folder", "files"] as const)[
            random.next(4)
          ] as "folder",
          folderDelete: (["folder", "files", "files-then-folder"] as const)[
            random.next(3)
          ] as "folder",
          eventDelayMs: (_event, origin) =>
            !faults || origin === "user" ? 0 : random.next(4) === 0 ? null : random.next(400),
          eventCopies: (_event, origin) => {
            if (!faults) return 1;
            const draw = random.next(20);
            if (draw === 0) return 2;
            // Programs outside are the ones whose events go missing.
            return draw === 1 && origin !== "user" ? 0 : 1;
          },
          readDelayMs: () => (faults ? random.next(3) * 4 : 0),
        },
      };
    };
    const devices = [world.device("A", profile()), world.device("B", profile())];
    for (const device of devices) device.start();
    await world.run(2_000);
    world.server.fate = () => {
      if (!faults) return "answer";
      const draw = random.next(25);
      return draw === 0 ? "lose-request" : draw === 1 ? "lose-answer" : "answer";
    };
    const folders = ["x", "y", "z"];
    for (let step = 0; step < 40; step++) {
      const device = devices[random.next(2)] as TestDevice;
      if (device.io.dead) {
        device.kill();
        device.start();
      }
      const paths = Object.keys(device.files());
      const some = paths[random.next(Math.max(1, paths.length))];
      const fresh = `${folders[random.next(3)]}/n${step}${random.next(3) === 0 ? ".bin" : ".md"}`;
      switch (random.next(9)) {
        case 0:
        case 1:
          oracle.save(device, fresh, `${device.name} new ${step}`);
          break;
        case 2:
        case 3:
          if (some !== undefined) oracle.save(device, some, `${device.name} edit ${step}`);
          break;
        case 4:
          if (some !== undefined) {
            oracle.save(device, some, `${device.name} program ${step}`, "outside");
          }
          break;
        case 5:
          if (some !== undefined)
            device.io.userRename(some, `${folders[random.next(3)]}/m${step}.md`);
          break;
        case 6:
          if (some !== undefined && random.next(2) === 0) {
            oracle.delete(device, some);
            deleted++;
          }
          break;
        case 7: {
          const from = folders[random.next(3)] as string;
          if (paths.some((path) => path.startsWith(`${from}/`))) {
            device.io.userRenameFolder(from, `w${step}/${from}`);
          }
          break;
        }
        case 8:
          if (random.next(2) === 0)
            device.io.crashAt(random.next(6), random.next(2) === 0 ? 2 : null);
          else {
            device.kill();
            await world.run(random.next(500));
            device.start();
          }
          break;
      }
      await world.run(random.next(1_200));
    }
    faults = false;
    for (const device of devices) {
      device.io.noCrash();
      // A start finds what lost events hid, and refreshes a listing that lost events left stale.
      device.kill();
      device.start();
    }
    await world.run(1_500_000);
    const label = `seed ${seed}`;
    assert.deepEqual(oracle.lost(world.server), [], label);
    for (const device of devices) {
      assert.deepEqual(device.stopped, [], label);
      assert.deepEqual(device.io.hiddenFiles(), [], label);
      // A missing, blocked or held item is a difference the user is asked about.
      const { missing, blocked, held } = device.storeDisk.tables;
      if (missing.size + blocked.size + held.size > 0) continue;
      assert.deepEqual(device.files(), world.server.files(), label);
      settled++;
    }
    assert.ok(operations(world, "delete") <= deleted, label);
  }
  assert.ok(settled >= 40, `${settled} devices ended with the server's files`);
});
