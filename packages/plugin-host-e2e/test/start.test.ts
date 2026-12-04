/** The start: many files, the hash cache, and files the device cannot read (A4, A7). */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  fileIdFromBytes,
  sha256ContentHash,
  utf8Encode,
  type VaultPath,
} from "@obsidockd/protocol";
import { type TestDevice, type TestDeviceOptions, World } from "#src/index.js";

const FILES = 10_000;

/**
 * A device whose store already binds `files` files that stand in its vault, as after a first sync.
 * The server knows one of them. It has nothing to say about the others, and no scan asks it.
 */
async function bigVault(
  files: number,
  options: TestDeviceOptions = {},
): Promise<{ world: World; a: TestDevice }> {
  const world = new World();
  const a = world.device("A", options);
  a.io.seed("first.md", "first");
  a.start();
  await world.run(3_000);
  await a.unload();
  const bindings = a.storeDisk.tables.bindings;
  const [first] = [...bindings.values()];
  assert.ok(first !== undefined);
  for (let i = 1; i < files; i++) {
    const id = new Uint8Array(16);
    id[0] = 0xb1;
    id[1] = i >> 8;
    id[2] = i & 0xff;
    const fileId = fileIdFromBytes(id);
    const path = `folder ${i % 200}/note ${i}.md` as VaultPath;
    const text = `# Note ${i}\n`;
    bindings.set(fileId, {
      ...first,
      fileId,
      path,
      canonicalKey: path.toLowerCase() as never,
      baseHash: sha256ContentHash(utf8Encode(text)),
    });
    a.io.seed(path, text);
  }
  a.io = a.io.reopen();
  // Long enough after the writes for a modification time to be trusted.
  await world.run(60_000);
  return { world, a };
}

/** Answers how many reads the start took. */
async function startAgain(
  world: World,
  a: TestDevice,
  ends: string | null = "synced",
): Promise<number> {
  a.io = a.io.reopen();
  const status = a.status.received().length;
  a.start();
  await world.run(60_000);
  const states = a.status
    .received()
    .slice(status)
    .flatMap((record) => (record.kind === "status" ? [record.state] : []));
  if (ends !== null) assert.equal(states.at(-1), ends);
  return a.io.reads;
}

test("a start over 10,000 files reads each once, and the next start reads none", async () => {
  const { world, a } = await bigVault(FILES);
  assert.ok((await startAgain(world, a)) >= FILES - 1);
  assert.equal(a.storeDisk.tables.missing.size, 0);
  assert.equal(a.storeDisk.tables.queue.size, 0);
  await a.unload();

  assert.equal(await startAgain(world, a), 0, "every hash came from memory");
  assert.equal(a.storeDisk.tables.missing.size, 0);
  await a.unload();

  a.io.evict("folder 8/note 8.md");
  await startAgain(world, a, "error");
  assert.deepEqual(
    [...a.storeDisk.tables.missing.values()].map((item) => item.path),
    ["folder 8/note 8.md"],
  );
  await a.unload();

  // Changed while the app was closed, at the same length, so only the time tells.
  const edited = `# Note X${String.fromCharCode(10)}`;
  a.io.outsideWrite("folder 7/note 7.md", edited);
  await startAgain(world, a, null);
  const sent = JSON.stringify(world.server.requests.map((request) => request.body));
  assert.ok(sent.includes(sha256ContentHash(utf8Encode(edited))), "the edit was found");
  assert.ok(!sent.includes('"kind":"delete"'));
});

test("without the cache every start reads every file", async () => {
  const { world, a } = await bigVault(500, { assumptions: { useHashCacheAtStart: false } });
  assert.ok((await startAgain(world, a)) >= 499);
  await a.unload();
  assert.ok((await startAgain(world, a)) >= 499);
});

test("a remembered hash is not used after an event, nor for a file written just before it", async () => {
  const world = new World();
  const a = world.device("A");
  a.io.seed("n.md", "aaaa");
  a.start();
  await world.run(60_000);
  // The scan of a first sync hashed it long after it was written, or not at all.
  a.kill();
  a.start();
  await world.run(60_000);
  assert.equal(a.io.reads > 0 || a.hashes.length > 0, true);
  a.kill();
  // A second write within the tick of the first: the same size and, on a coarse disk, the same time.
  const [entry] = a.hashes;
  a.io.userSave("n.md", "bbbb");
  await world.run(60_000);
  if (entry !== undefined) {
    a.hashes = [{ ...entry, mtime: 0 }];
  }
  a.start();
  await world.run(60_000);
  assert.deepEqual(world.server.files(), { "n.md": "bbbb" });
});

test("a file over the limit stays untouched, is never missing, and the user is told", async () => {
  const world = new World();
  const a = world.device("A");
  const b = world.device("B", { assumptions: { fileLimit: 10 } });
  b.io.seed("big.md", "longer than ten bytes");
  a.io.seed("ok.md", "small");
  a.start();
  b.start();
  await world.run(60_000);
  assert.deepEqual(world.server.files(), { "ok.md": "small" });
  assert.deepEqual(b.notices.withheldFiles, [{ path: "big.md", reason: "too-large" }]);

  // A synced file that grows past the limit on this device.
  b.io.userSave("ok.md", "now it is far too long");
  await world.run(400_000);
  assert.deepEqual(world.server.files(), { "ok.md": "small" });
  b.kill();
  b.start();
  await world.run(400_000);
  assert.equal(b.storeDisk.tables.missing.size, 0, "a file that is there is never missing");
  assert.deepEqual(b.files(), {
    "big.md": "longer than ten bytes",
    "ok.md": "now it is far too long",
  });
  // A change from the other device must not overwrite what this one holds.
  a.io.userSave("ok.md", "A's edit");
  await world.run(400_000);
  assert.equal(b.io.text("ok.md"), "now it is far too long");
  assert.deepEqual(b.stopped, []);
  // It shrinks again: the device goes on.
  b.io.userSave("ok.md", "B small");
  await world.run(400_000);
  const held = Object.values(world.server.files());
  assert.ok(held.includes("B small"));
  assert.ok(held.includes("A's edit"));
});

test("a file that cannot be read is never taken for absent, and syncs once it can be", async () => {
  const world = new World();
  const a = world.device("A");
  const b = world.device("B");
  a.io.seed("n.md", "one");
  a.start();
  b.start();
  await world.run(60_000);
  b.kill();
  b.io.unreadable.add("n.md");
  b.start();
  await world.run(400_000);
  assert.equal(b.storeDisk.tables.missing.size, 0);
  assert.deepEqual(b.notices.withheldFiles, [{ path: "n.md", reason: "unreadable" }]);
  a.io.userSave("n.md", "two");
  await world.run(400_000);
  assert.equal(b.io.text("n.md"), "one");
  assert.deepEqual(b.stopped, []);
  b.io.unreadable.clear();
  await world.run(400_000);
  assert.deepEqual(b.files(), { "n.md": "two" });
  assert.deepEqual(world.server.files(), { "n.md": "two" });
});
