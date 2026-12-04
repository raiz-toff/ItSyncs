/** A change from another device arrives while something else writes the same file (R1). */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Oracle, type TestDevice, type TestDeviceOptions, World } from "#src/index.js";

const NOTE = "notes/note.md";
const PICTURE = "pictures/p.png";

async function pair(path: string, content: string | Uint8Array, options: TestDeviceOptions = {}) {
  const world = new World();
  const a = world.device("A");
  const b = world.device("B", options);
  a.io.seed(path, content);
  a.start();
  b.start();
  await world.run(2_000);
  assert.notEqual(b.io.bytes(path), null);
  return { world, a, b };
}

/** Everything A and B hold, as the server holds it, and nothing half done. */
async function quiet(world: World, devices: readonly TestDevice[]): Promise<void> {
  await world.run(120_000);
  for (const device of devices) {
    assert.deepEqual(
      device.files(),
      world.server.files(),
      `${device.name} holds the server's files`,
    );
    assert.deepEqual(device.io.hiddenFiles(), [], `${device.name} left nothing hidden`);
    assert.deepEqual(device.stopped, []);
  }
}

test("typing in an open note survives a change from another device, whenever it falls", async () => {
  for (let at = 0; at <= 60; at += 2) {
    const { world, a, b } = await pair(NOTE, "base");
    const editor = b.io.openNote(NOTE);
    a.io.userSave(NOTE, "base, changed by A");
    await world.run(at);
    editor.type(" typed");
    await world.run(1);
    editor.type(" more");
    await quiet(world, [a, b]);
    const held = Object.values(world.server.files());
    assert.ok(
      held.some((text) => text.endsWith(" typed more")),
      `typing at ${at} ms is kept: ${JSON.stringify(world.server.files())}`,
    );
    assert.ok(
      held.some((text) => text.includes("changed by A")),
      `A's change is kept when B types at ${at} ms`,
    );
  }
});

test("typing right after any read of the note is never overwritten by the change", async () => {
  for (let nth = 1; nth <= 6; nth++) {
    const { world, a, b } = await pair(NOTE, "base");
    const editor = b.io.openNote(NOTE);
    let reads = 0;
    b.io.afterRead = (path) => {
      if (path === NOTE && ++reads === nth) editor.type(" typed");
    };
    a.io.userSave(NOTE, "base, changed by A");
    await quiet(world, [a, b]);
    if (reads < nth) continue;
    const held = Object.values(world.server.files());
    assert.ok(
      held.some((text) => text.endsWith(" typed")),
      `typing after read ${nth}: ${JSON.stringify(held)}`,
    );
  }
});

test("typing that never stops never lets a change through, and is never lost", async () => {
  const { world, a, b } = await pair(NOTE, "base");
  const editor = b.io.openNote(NOTE);
  a.io.userSave(NOTE, "base, changed by A");
  for (let i = 0; i < 200; i++) {
    editor.type("x");
    await world.run(100);
  }
  await quiet(world, [a, b]);
  const held = Object.values(world.server.files());
  assert.ok(held.some((text) => text.includes("x".repeat(200))));
  assert.ok(held.includes("base, changed by A"));
});

test("with Vault.process alone, typing in an open note would be lost: why the editor way exists", async () => {
  const { world, a, b } = await pair(NOTE, "base", {
    assumptions: { processIsSafeForOpenNote: true },
    behaviour: { processOnDirtyEditor: "typing-lost" },
  });
  const editor = b.io.openNote(NOTE);
  b.io.beforeCall = (call) => {
    if (call.op === "process") editor.type(" typed");
  };
  a.io.userSave(NOTE, "base, changed by A");
  await quiet(world, [a, b]);
  assert.ok(!Object.values(world.server.files()).some((text) => text.includes("typed")));
});

test("a note open in two panes or in reading view waits, and is changed once it is closed", async () => {
  for (const shape of ["two-panes", "reading"] as const) {
    const { world, a, b } = await pair(NOTE, "base");
    const editors = [b.io.openNote(NOTE)];
    if (shape === "two-panes") editors.push(b.io.openNote(NOTE));
    else (editors[0] as { mode: string }).mode = "reading";
    a.io.userSave(NOTE, "changed");
    await world.run(40_000);
    assert.equal(b.io.text(NOTE), "base", `${shape}: nothing is written`);
    for (const editor of editors) editor.close();
    await quiet(world, [a, b]);
    assert.equal(b.io.text(NOTE), "changed");
  }
});

test("a save between any two steps of a replace is never overwritten", async () => {
  const kinds: {
    name: string;
    path: string;
    base: string | Uint8Array;
    next: string | Uint8Array;
  }[] = [
    { name: "note", path: NOTE, base: "base", next: "changed by A" },
    {
      name: "binary",
      path: PICTURE,
      base: new Uint8Array([0xff, 1, 2]),
      next: new Uint8Array([0xff, 3, 4]),
    },
  ];
  for (const refuses of [true, false]) {
    let fell = 0;
    for (const how of ["user", "outside"] as const) {
      for (const kind of kinds) {
        for (let step = 0; step < 12; step++) {
          const { world, a, b } = await pair(kind.path, kind.base, {
            // Without the second hash, so the first check is seen to be enough for a save.
            assumptions: { renameRefusesExistingTarget: refuses, writersFollowRename: false },
            behaviour: { renameOntoExisting: refuses ? "refuses" : "replaces" },
          });
          const oracle = new Oracle();
          let calls = 0;
          let saved = false;
          b.io.beforeCall = () => {
            if (calls++ !== step || saved) return;
            saved = true;
            oracle.save(b, kind.path, "saved on B in between", how);
          };
          a.io.userSave(kind.path, kind.next);
          await quiet(world, [a, b]);
          const label = `${kind.name}, ${how}, step ${step}, refuses ${refuses}`;
          if (!saved) continue;
          fell++;
          assert.deepEqual(oracle.lost(world.server), [], label);
        }
      }
    }
    assert.ok(fell >= 12, `${fell} saves fell between two steps`);
  }
});

test("a program that keeps writing into a moved file does not lose what it wrote", async () => {
  const { world, a, b } = await pair(PICTURE, new Uint8Array([0xff, 1, 2]));
  const handle = b.io.outsideHandle(PICTURE);
  b.io.beforeCall = (call) => {
    // The new file is about to land: the moved one was already checked.
    if (call.op === "create") handle.append("late bytes");
  };
  a.io.userSave(PICTURE, new Uint8Array([0xff, 3, 4]));
  await quiet(world, [a, b]);
  assert.equal(b.notices.recoveredFiles.length, 1);
  const recovered = b.io.bytes(b.notices.recoveredFiles[0] as string) as Uint8Array;
  assert.ok(new TextDecoder().decode(recovered).endsWith("late bytes"));
  assert.deepEqual([...(b.io.bytes(PICTURE) as Uint8Array)], [0xff, 3, 4]);
});

test("slow reads do not open a window", async () => {
  const { world, a, b } = await pair(PICTURE, new Uint8Array([0xff, 1]), {
    behaviour: { readDelayMs: () => 50 },
  });
  const oracle = new Oracle();
  a.io.userSave(PICTURE, new Uint8Array([0xff, 2]));
  for (let i = 0; i < 30; i++) {
    await world.run(37);
    oracle.save(b, PICTURE, `save ${i}`);
  }
  await quiet(world, [a, b]);
  assert.deepEqual(oracle.lost(world.server), []);
});
