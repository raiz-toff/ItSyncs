/**
 * Files with two versions, in one place, with the real server: the list, the two side by side, and
 * the choices. Keep both changes nothing; keeping one version is offered only while the server has
 * exactly both, and the version given up stays in the server's history.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type Device,
  type FakeNode,
  hashOf,
  pair,
  startFirstSync,
  World,
  wait,
} from "#src/index.js";

const copiesOf = (device: Device, stem: string): string[] =>
  [...device.files().keys()].filter((path) => path.startsWith(`${stem} (conflict`));

/** The buttons our own view drew in the open dialog, by the start of their words. */
function ownButton(device: Device, label: string): FakeNode | undefined {
  return device.screen.modal?.content
    .all()
    .find((node) => node.tag === "button" && node.textContent.startsWith(label));
}

/** Two devices change one line at the same time. Answers the device that made the second copy. */
async function conflict(
  world: World,
  a: Device,
  b: Device,
  path: string,
): Promise<{ maker: Device; mine: string; other: string }> {
  const { ledger } = world;
  ledger.save(a, path);
  await world.check();
  a.goOffline();
  b.goOffline();
  const fromA = ledger.save(a, path);
  const fromB = ledger.save(b, path);
  a.goOnline();
  await wait(async () => (await a.details()).waiting === "0", "the first change");
  b.goOnline();
  await world.check();
  const stem = path.replace(/\.md$/, "");
  assert.equal(copiesOf(a, stem).length, 1, "a second copy");
  return { maker: b, mine: fromB, other: fromA };
}

async function openConflict(device: Device, path: string): Promise<void> {
  device.command("show-conflicts");
  await wait(() => device.screen.modal?.title.textContent === "Conflicts", "the list");
  await wait(() => ownButton(device, "Compare") !== undefined, "the files in the list");
  assert.match(
    device.screen.modal?.content.textContent ?? "",
    new RegExp(path.replace(".", "\\.")),
  );
  const row = device.screen.modal?.content
    .all()
    .find((node) => node.tag === "button" && node.textContent === `Compare ${path}`);
  assert.ok(row !== undefined, "a Compare button for the file");
  row.raise("click");
  await wait(
    () => /Conflict in/.test(device.screen.modal?.title.textContent ?? ""),
    "the two side by side",
  );
}

test("files with two versions: one list, compare, and a choice only when it is safe", {
  timeout: 900_000,
}, async (t) => {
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

  await t.test("the list shows the file, and Keep both changes nothing", async () => {
    const { maker } = await conflict(world, a, b, "plan.md");
    await openConflict(maker, "plan.md");
    const text = maker.screen.modal?.content.textContent ?? "";
    assert.match(text, /This device/);
    assert.match(text, /Server/);
    assert.equal(
      ownButton(maker, "Keep this device's version")?.getAttribute("aria-disabled"),
      null,
    );
    const before = [...maker.files()];
    ownButton(maker, "Keep both")?.raise("click");
    await world.check();
    assert.deepEqual([...maker.files()], before);
    // The other device lists the same second copy, as another device's.
    await openConflict(a, "plan.md");
    assert.match(a.screen.modal?.content.textContent ?? "", /Conflict copy/);
    a.screen.modal?.close();
  });

  await t.test(
    "keeping this device's version puts it into the file; the other stays in the history",
    async () => {
      const { maker, mine, other } = await conflict(world, a, b, "keep.md");
      const copy = copiesOf(maker, "keep")[0] as string;
      await openConflict(maker, "keep.md");
      ownButton(maker, "Keep this device's version")?.raise("click");
      await wait(
        () => maker.screen.modal?.title.textContent === 'Keep this device\'s version of "keep.md"?',
        "the question",
      );
      assert.match(maker.screen.describe(), /history/);
      maker.screen.press("Delete the conflict copy");
      await wait(
        () =>
          maker.screen.notices.some((n) =>
            /has the version you chose|nothing was done|Not possible/.test(n),
          ),
        "the choice to be carried out",
      );
      assert.ok(
        maker.screen.notices.some((n) => /has the version you chose/.test(n)),
        maker.screen.notices.join(" | "),
      );
      ledger.replaced(other, mine, "keep.md");
      await wait(() => !a.files().has(copy) && !b.files().has(copy), "the copy to go everywhere");
      await world.check();
      assert.equal(maker.io.text("keep.md"), mine);
      assert.equal(a.io.text("keep.md"), mine);
      assert.equal(a.files().has(copy), false, "the second copy is gone everywhere");
      assert.ok(server.blobs().has(hashOf(other)), "the version given up is in the history");
      assert.ok(maker.screen.notices.some((n) => /has the version you chose/.test(n)));
    },
  );

  await t.test("keeping the server's version deletes the second copy alone", async () => {
    const { maker, mine, other } = await conflict(world, a, b, "server.md");
    await openConflict(maker, "server.md");
    ownButton(maker, "Keep the server's version")?.raise("click");
    await wait(
      () => maker.screen.modal?.title.textContent === 'Keep the server\'s version of "server.md"?',
      "the question",
    );
    maker.screen.press("Delete the conflict copy");
    await wait(
      () =>
        maker.screen.notices.some((n) =>
          /has the version you chose|nothing was done|Not possible/.test(n),
        ),
      "the choice to be carried out",
    );
    assert.ok(
      maker.screen.notices.some((n) => /has the version you chose/.test(n)),
      maker.screen.notices.join(" | "),
    );
    ledger.replaced(mine, other, "server.md");
    await wait(
      () => copiesOf(a, "server").length + copiesOf(b, "server").length === 0,
      "the copy to go",
    );
    await world.check();
    assert.equal(maker.io.text("server.md"), other);
    assert.deepEqual(copiesOf(a, "server"), []);
    assert.ok(server.blobs().has(hashOf(mine)));
  });

  await t.test("offline, no version is given up", async () => {
    const { maker } = await conflict(world, a, b, "safe.md");
    const copy = copiesOf(maker, "safe")[0] as string;
    maker.goOffline();
    await openConflict(maker, "safe.md");
    assert.match(maker.screen.modal?.content.textContent ?? "", /could not be asked/);
    assert.equal(
      ownButton(maker, "Keep this device's version")?.getAttribute("aria-disabled"),
      "true",
    );
    ownButton(maker, "Keep the server's version")?.raise("click");
    assert.match(maker.screen.modal?.title.textContent ?? "", /Conflict in/, "nothing was asked");
    maker.screen.modal?.close();
    maker.goOnline();
    await world.check();
    assert.ok(maker.files().has(copy), "nothing was deleted");
  });
});
