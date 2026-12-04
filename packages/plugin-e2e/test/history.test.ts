/**
 * The history of the note one looks at, inside Obsidian, with the real server: the versions, one
 * version's text, a comparison with the note now, and putting an old version back as this device's
 * own edit. Nothing is removed from the history, and a note with an unsent change is not put back.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Device, type FakeNode, pair, startFirstSync, World, wait } from "#src/index.js";

function ownButtons(device: Device, label: string): FakeNode[] {
  return (device.screen.modal?.content.all() ?? []).filter(
    (node) => node.tag === "button" && node.textContent.startsWith(label),
  );
}

async function openHistory(device: Device, path: string): Promise<void> {
  device.screen.activePath = path;
  device.command("open-history");
  await wait(() => device.screen.modal?.title.textContent === path, "the history");
}

test("the history of a note, and an old version put back", { timeout: 600_000 }, async (t) => {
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
  const first = ledger.save(a, "diary.md");
  await world.check();
  ledger.save(b, "diary.md");
  await world.check();
  const third = ledger.save(a, "diary.md");
  await world.check();

  await t.test("the versions, newest first, and one version's text", async () => {
    await openHistory(b, "diary.md");
    const text = b.screen.modal?.content.textContent ?? "";
    assert.match(text, /Current/);
    assert.equal(ownButtons(b, "Restore").length, 2, "each earlier version can be put back");
    const views = ownButtons(b, "View");
    assert.equal(views.length, 3);
    views[2]?.raise("click");
    await wait(() => /^"diary\.md", /.test(b.screen.modal?.title.textContent ?? ""), "the text");
    assert.match(b.screen.modal?.content.textContent ?? "", new RegExp(first.trim()));
    b.screen.modal?.close();
  });

  await t.test("a comparison with the note now", async () => {
    await openHistory(b, "diary.md");
    ownButtons(b, "Compare with current").at(-1)?.raise("click");
    await wait(() => /now and/.test(b.screen.modal?.title.textContent ?? ""), "the comparison");
    const text = b.screen.modal?.content.textContent ?? "";
    assert.match(text, new RegExp(`\\+ ${first.trim()}`));
    assert.match(text, new RegExp(`− ${third.trim()}`));
    b.screen.modal?.close();
  });

  await t.test("an old version put back is a new version everywhere", async () => {
    const before = server.history().revisions.filter((r) => r.path === "diary.md").length;
    await openHistory(b, "diary.md");
    ownButtons(b, "Restore").at(-1)?.raise("click");
    await wait(
      () => /^Restore "diary\.md"/.test(b.screen.modal?.title.textContent ?? ""),
      "the question",
    );
    assert.match(b.screen.describe(), /Nothing is removed from the history/);
    b.screen.press("Restore this version");
    await wait(
      () => b.screen.notices.some((n) => /again\. It is sent as a new version/.test(n)),
      "the note",
    );
    ledger.replaced(third, first, "diary.md");
    await wait(() => a.io.text("diary.md") === first, "the old text on the other device");
    await world.check();
    const after = server.history().revisions.filter((r) => r.path === "diary.md").length;
    assert.equal(after, before + 1, "one more version, none removed");
  });

  await t.test("offline, the history says where it is, and nothing is put back", async () => {
    b.goOffline();
    const unsent = ledger.save(b, "diary.md");
    await wait(async () => (await b.details()).waiting !== "0", "the change to wait");
    b.screen.activePath = "diary.md";
    b.command("open-history");
    await wait(() => b.screen.notices.some((n) => /can't be reached/.test(n)), "the word");
    b.goOnline();
    await world.check();
    assert.equal(a.io.text("diary.md"), unsent, "the change was not overwritten");
  });

  await t.test("a note that was never synced, and no note at all, say so", async () => {
    b.screen.activePath = null;
    b.command("open-history");
    await wait(
      () => b.screen.notices.some((n) => /Open a note first/.test(n)),
      `the word: ${b.screen.notices.slice(-3).join(" | ")}`,
      5_000,
    );
    b.screen.activePath = "never synced.md";
    b.command("open-history");
    await wait(
      () => b.screen.notices.some((n) => /not synced yet/.test(n)),
      "the word",
      5_000,
    ).catch((e) => {
      throw new Error(`${e} ${b.screen.notices.slice(-3).join(" | ")}`);
    });
  });
});
