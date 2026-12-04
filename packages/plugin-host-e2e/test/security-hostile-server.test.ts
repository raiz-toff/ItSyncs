/**
 * Security review, finding S1, from end to end: a server that is hostile or taken over names a
 * hidden path, or one outside the vault, in the answer to a download or as the target of a folder
 * move. Whatever the core makes of it, the device writes nothing there, moves nothing there, and
 * goes on running.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Response, RevisionRef, VaultPath } from "@obsidockd/protocol";
import { type TestDevice, World } from "#src/index.js";

const PLACES = [".obsidian/plugins/evil/main.js", ".git/hooks/pre-commit", "../outside.md"];

/** Every path on the device's disk, hidden ones too. */
function everything(device: TestDevice): string[] {
  const hidden = device.io.hiddenFiles().map((file) => file.path);
  return [...device.io.getFiles().map((file) => file.path), ...hidden].sort();
}

function assertUntouched(device: TestDevice, where: string, before: readonly string[]): void {
  const now = everything(device);
  const leaf = where.slice(where.lastIndexOf("/") + 1);
  assert.ok(!now.some((file) => file.endsWith(leaf)), `${where} is on the disk: ${now.join(", ")}`);
  assert.deepEqual(
    now.filter((file) => file.startsWith(".") && !file.startsWith(".sync-tmp/")),
    before.filter((file) => file.startsWith(".")),
    "a hidden file changed",
  );
  assert.deepEqual(device.stopped, []);
}

/** A refused change waits for the retry timer: a few tries a minute in ten minutes, not thousands. */
function assertNoSpin(device: TestDevice): void {
  const refusals = device.log.lines.filter((line) => line.code === "path-refused").length;
  assert.ok(refusals <= 60, `${refusals} refusals in ten minutes`);
  if (process.env.ITSYNCS_TRACE !== undefined) console.log(`refusals: ${refusals}`);
}

for (const where of PLACES) {
  test(`S1 security: a download answer that names ${where} writes nothing there`, async () => {
    const world = new World();
    const a = world.device("A");
    const b = world.device("B");
    a.io.seed("notes/first.md", "first");
    b.io.seed(".obsidian/app.json", "{}");
    a.start();
    b.start();
    await world.run(60_000);
    assert.deepEqual(b.files(), { "notes/first.md": "first" });
    let lies = 0;
    let revision: RevisionRef | null = null;
    // Every download is answered with the bytes asked for, and the word that the file is now at
    // `where`. The core takes that word also when it did not ask where the file is.
    world.server.tamper = (response: Response): Response => {
      if (response.kind === "pull-page") {
        revision = response.entries.at(-1)?.revisions.at(-1)?.revision ?? revision;
      }
      if (response.kind === "manifest-page") revision = response.files.at(-1)?.revision ?? revision;
      if (response.kind !== "download") return response;
      const said = response.current?.revision ?? revision;
      if (said === null) return response;
      lies++;
      return { ...response, current: { revision: said, path: where as VaultPath, state: "live" } };
    };
    const before = everything(b);
    a.io.userSave("notes/g.md", "the bytes the server chose");
    await world.run(600_000);
    assert.ok(lies > 0, "the server was never asked for a download");
    assert.equal(b.files()["notes/first.md"], "first");
    assertUntouched(b, where, before);
    assertNoSpin(b);
    for (const told of b.notices.withheldFiles) assert.equal(told.path, where);
  });

  test(`S1 security: a folder move whose target is ${where} moves no held file there`, async () => {
    const world = new World();
    const a = world.device("A");
    const b = world.device("B");
    a.io.seed("notes/one.md", "one");
    a.io.seed("notes/two.md", "two");
    b.io.seed(".obsidian/app.json", "{}");
    a.start();
    b.start();
    await world.run(60_000);
    assert.deepEqual(b.files(), { "notes/one.md": "one", "notes/two.md": "two" });
    let lies = 0;
    world.server.tamper = (response: Response): Response => {
      if (response.kind !== "pull-page") return response;
      const entries = response.entries.map((entry) => {
        if (entry.kind !== "folder-move" || entry.members.length === 0) return entry;
        lies++;
        const members = entry.members.map((member, i) =>
          i === 0 ? { ...member, toPath: where as VaultPath } : member,
        );
        const revisions = entry.revisions.map((revision) =>
          revision.file === members[0]?.file ? { ...revision, path: where as VaultPath } : revision,
        );
        return { ...entry, members, revisions };
      });
      return { ...response, entries };
    };
    const before = everything(b);
    a.io.userRenameFolder("notes", "moved");
    await world.run(600_000);
    assert.ok(lies > 0, "the server never sent a folder move");
    assertUntouched(b, where, before);
    // Both notes are still on the device, each once, wherever the move left them.
    const texts = Object.values(b.files()).sort();
    assert.deepEqual(texts, ["one", "two"]);
    assertNoSpin(b);
  });
}
