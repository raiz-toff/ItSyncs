/**
 * This device, with the real server: its name, the largest file a phone takes, and the copy of a file
 * the server deleted while its folder was skipped, which is kept and sent only when the person says so.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { type Device, pair, startFirstSync, World, wait } from "#src/index.js";

function settings(device: Device): void {
  device.screen.tabs[0]?.display();
}

test("this device: its name, its size limit, and a kept copy", { timeout: 900_000 }, async (t) => {
  const world = await World.make();
  t.after(() => world.end());
  const { server, ledger } = world;
  const a = world.device("desk", { speed: 4 });
  const b = world.device("phone", { speed: 4, phone: true });
  for (const device of [a, b]) {
    await device.start();
    await pair(device, server);
    await startFirstSync(device);
  }
  await world.check();

  await t.test("the device is renamed, here and on the server", async () => {
    settings(b);
    b.screen.pressInRow("This device", "Rename");
    await wait(() => b.screen.modal?.title.textContent === "Rename this device", "the dialog");
    b.screen.type("Name of this device", "   ");
    b.screen.press("Rename");
    await wait(() => b.screen.describe().includes("Type a name."), "the problem");
    b.screen.type("Name of this device", "Kitchen phone");
    b.screen.press("Rename");
    await wait(
      () => b.screen.notices.includes('This device is now called "Kitchen phone".'),
      "done",
    );
    settings(b);
    assert.match(b.screen.row("This device").description, /^Kitchen phone/);
    const record = [...b.local].find(([key]) => key.endsWith(":device"))?.[1] ?? "";
    assert.equal((JSON.parse(record) as { deviceName: string }).deviceName, "Kitchen phone");
  });

  await t.test(
    "a phone takes files up to the size chosen, and never more than it can read",
    async () => {
      settings(b);
      b.screen.pressInRow("Largest file on this device", "Change");
      await wait(
        () => b.screen.modal?.title.textContent === "Largest file on this device",
        "choices",
      );
      assert.equal(b.screen.button("52 MB").off, true, "the limit now, the largest a phone reads");
      assert.throws(() => b.screen.button("No limit"), "a phone has no choice above it");
      b.screen.press("5 MB");
      await wait(
        () => b.screen.notices.some((n) => /larger than 5 MB are not downloaded/.test(n)),
        "done",
      );
      await wait(async () => (await b.details()).running === "true", "sync to run again");
      b.skipped.push("big");
      ledger.saveBytes(a, "big/video.bin", randomBytes(6 * 1024 * 1024));
      ledger.save(a, "big/small.md");
      await world.check(180_000);
      assert.equal(b.files().has("big/video.bin"), false, "too large for this phone");
      assert.ok(b.files().has("big/small.md"));
      assert.equal((await b.details()).notHere, "1");
      settings(b);
      assert.match(b.screen.row("Largest file on this device").description, /5 MB/);

      // A larger limit: the file comes when it changes on the server.
      b.screen.pressInRow("Largest file on this device", "Change");
      await wait(
        () => b.screen.modal?.title.textContent === "Largest file on this device",
        "choices",
      );
      assert.match(b.screen.describe(), /the next time it changes on the server/);
      b.screen.press("52 MB");
      await wait(async () => (await b.details()).running === "true", "sync to run again");
      ledger.saveBytes(a, "big/video.bin", randomBytes(6 * 1024 * 1024 + 1));
      b.skipped.splice(b.skipped.indexOf("big"), 1);
      await world.check(180_000);
      assert.ok(b.files().has("big/video.bin"));
    },
  );

  await t.test(
    "a copy the server deleted while its folder was skipped is kept, and sent on request",
    async () => {
      ledger.save(a, "note to keep.md");
      await world.check();
      settings(b);
      b.screen.pressInRow("Skipped folders", "Add folder");
      await wait(() => b.screen.suggests.length > 0, "the list");
      b.screen.suggests.at(-1)?.choose("kept");
      assert.equal((await b.details()).skipped, "1");
      b.skipped.push("kept");
      await world.check();
      // Another device moves the note into the skipped folder: it leaves the synced set here, and stays.
      a.io.userRename("note to keep.md", "kept/note.md");
      await wait(() => b.files().has("kept/note.md"), "the note to move here too");
      await world.check();
      // Then the server deletes it. This device's copy stays (FR-045).
      ledger.delete(a, "kept/note.md");
      await world.check();
      assert.ok(b.files().has("kept/note.md"), "the copy stays here");
      settings(b);
      b.screen.pressInRow("kept", "Undo");
      await wait(() => b.screen.notices.some((n) => /Kept here, not sent/.test(n)), "the notice");
      assert.equal(server.files().has("kept/note.md"), false, "nothing was sent by itself");
      const send = b.screen.rows
        .flatMap((row) => row.buttons)
        .findLast((x) => x.label === "Send to the server");
      assert.ok(send !== undefined, "the notice has Send to the server");
      send.press();
      b.skipped.splice(b.skipped.indexOf("kept"), 1);
      await wait(() => a.files().has("kept/note.md"), "the copy on the other device");
      await world.check();
    },
  );
});
