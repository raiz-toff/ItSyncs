/**
 * A folder skipped on this device, and a file in it that is deleted elsewhere (FR-045): the copy here
 * stays where it stands, nothing is sent for it, and when the folder syncs again the copy is kept and
 * the user is told once.
 *
 * Today the device machine does this only for a copy the user changed. For an untouched copy of a
 * file that was synced before its folder was skipped, the pulled delete becomes a `remove` intent
 * (rule 6a in `onLocal` of device-core's pull/apply-entry.ts, which does not ask whether the rules
 * exclude the binding's path), and the host, which carries intents out as they come, puts the file in
 * the bin. Those three cases are written down here as they must be, and wait for the machine.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { VaultPath } from "@obsidockd/protocol";
import { type TestDevice, World } from "#src/index.js";

const FILE = "archive/old.md";
function skip(device: TestDevice, folders: readonly string[]): void {
  device.capabilities.setRules({ excludedFolders: folders as VaultPath[] });
  device.host?.selectiveSyncChanged();
}

function keptCopies(device: TestDevice): number {
  return device.status.received().filter((r) => r.kind === "notify" && r.code === "kept-copy")
    .length;
}

async function synced(): Promise<{ world: World; a: TestDevice; b: TestDevice }> {
  const world = new World();
  const a = world.device("A");
  const b = world.device("B");
  a.io.seed(FILE, "old");
  a.io.seed("notes/n.md", "note");
  a.start();
  b.start();
  await world.run(5_000);
  assert.deepEqual(b.files(), { [FILE]: "old", "notes/n.md": "note" });
  return { world, a, b };
}

/** What every case ends with: the copy is here, in no bin, and the server has no such file. */
function kept(world: World, a: TestDevice, b: TestDevice, what: string): void {
  assert.equal(a.files()[FILE], "old", `${what}: the copy stays where it stands`);
  assert.deepEqual(a.io.trashed, [], `${what}: nothing went to the bin`);
  assert.deepEqual(world.server.files(), { "notes/n.md": "note" }, `${what}: the server`);
  assert.deepEqual(b.files(), { "notes/n.md": "note" }, `${what}: the other device`);
}

test("a file deleted elsewhere while its folder is skipped here keeps its copy", async () => {
  const { world, a, b } = await synced();
  skip(a, ["archive"]);
  await world.run(5_000);
  b.io.userDelete(FILE);
  await world.run(60_000);
  kept(world, a, b, "skipped");

  // The app is closed and opened: the copy is still nobody's delete and nobody's new file.
  a.kill();
  a.start();
  await world.run(60_000);
  kept(world, a, b, "after a start");

  // The folder syncs again: the copy is kept, not sent as a new file, and the user is told once.
  skip(a, []);
  await world.run(120_000);
  kept(world, a, b, "synced again");
  assert.equal(keptCopies(a), 1, "the user is told once of the copy that was kept");
  a.kill();
  a.start();
  await world.run(120_000);
  kept(world, a, b, "synced again, after a start");
  assert.equal(keptCopies(a), 1, "and not again after a start");

  // An edit of the copy is the user's word: it is sent as a new file.
  a.io.userSave(FILE, "old, and wanted");
  await world.run(60_000);
  assert.equal(world.server.files()[FILE], "old, and wanted");
  assert.equal(b.files()[FILE], "old, and wanted");
});

test("the folder is skipped while the app does not run, and the delete comes then", async () => {
  const { world, a, b } = await synced();
  a.kill();
  a.capabilities.setRules({ excludedFolders: ["archive" as VaultPath] });
  b.io.userDelete(FILE);
  await world.run(30_000);
  a.start();
  await world.run(60_000);
  kept(world, a, b, "skipped while closed");
  skip(a, []);
  await world.run(120_000);
  kept(world, a, b, "synced again");
  assert.equal(keptCopies(a), 1);
});

test("the delete is on the server before the folder is skipped, and is pulled after", async () => {
  const { world, a, b } = await synced();
  a.kill();
  b.io.userDelete(FILE);
  await world.run(30_000);
  a.capabilities.setRules({ excludedFolders: ["archive" as VaultPath] });
  a.start();
  await world.run(60_000);
  kept(world, a, b, "pulled after the skip");
});

test("a copy the user changed in the skipped folder is kept, and sent when the folder syncs", async () => {
  const { world, a, b } = await synced();
  skip(a, ["archive"]);
  await world.run(5_000);
  a.io.userSave(FILE, "mine now");
  b.io.userDelete(FILE);
  await world.run(60_000);
  assert.equal(a.files()[FILE], "mine now");
  assert.deepEqual(a.io.trashed, []);
  assert.deepEqual(world.server.files(), { "notes/n.md": "note" });
  skip(a, []);
  await world.run(120_000);
  assert.equal(a.files()[FILE], "mine now", "what the user saved is never removed");
  assert.equal(world.server.files()[FILE], "mine now", "and is sent as the user's own file");
});
