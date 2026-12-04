/**
 * Two changes of one note that are apart, made while both devices were offline: whichever change
 * reaches the server first, the other device merges, both lines are everywhere, and the merge can
 * be seen where it was made. `ITSYNCS_MERGES=50` runs it that often.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Device, hashOf, pair, startFirstSync, World, wait } from "#src/index.js";

const ROUNDS = Number(process.env.ITSYNCS_MERGES ?? 2);

const copiesOf = (device: Device, stem: string): string[] =>
  [...device.files().keys()].filter((path) => path.startsWith(`${stem}-`));

const merges = (device: Device): number =>
  device.screen.notices.filter((notice) => notice.startsWith("Auto-merged")).length;

test(`two changes that are apart are merged, in either order, ${ROUNDS} times`, {
  timeout: 1_200_000,
}, async (t) => {
  const world = await World.make();
  t.after(() => world.end());
  const { server } = world;
  const desk = world.device("desk", { speed: 4 });
  const phone = world.device("phone", { speed: 4, phone: true });
  for (const device of [desk, phone]) {
    await device.start();
    await pair(device, server);
    await startFirstSync(device);
  }
  await world.check();
  for (let round = 0; round < ROUNDS; round++) {
    // The device whose change reaches the server first takes turns.
    const [first, second] = round % 2 === 0 ? [desk, phone] : [phone, desk];
    const about = `round ${round}, the ${first.name} first`;
    const path = `merge ${round}.md`;
    const base = Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n");
    desk.io.userSave(path, base);
    await world.check();
    const before = [merges(first), merges(second)];
    desk.goOffline();
    phone.goOffline();
    const texts = new Map([
      [desk, base.replace("line 2\n", "line 2 from the desk\n")],
      [phone, base.replace("line 17\n", "line 17 from the phone\n")],
    ]);
    for (const [device, text] of texts) device.io.userSave(path, text);
    first.goOnline();
    // The server has the first change. What the device says is no proof: it says "synced" until it
    // has seen its own save.
    await wait(
      () => server.history().live.get(path) === hashOf(texts.get(first) as string),
      `the first change (${about})`,
    );
    second.goOnline();
    await world.check();
    for (const device of [desk, phone]) {
      const text = device.io.text(path) ?? "";
      assert.match(text, /line 2 from the desk\n/, about);
      assert.match(text, /line 17 from the phone\n/, about);
      assert.equal(copiesOf(device, `merge ${round}`).length, 0, about);
    }
    // The device that came second merged, and only it says so.
    assert.deepEqual(
      [merges(first), merges(second)],
      [before[0], (before[1] as number) + 1],
      about,
    );
    const see = second.screen.rows
      .flatMap((row) => row.buttons)
      .findLast((button) => button.label === "See what was merged");
    see?.press();
    const shown = second.screen.modal?.content.textContent ?? "";
    // What the server had and this device had not: the line of the device that came first.
    assert.match(
      shown,
      first === desk ? /\+ line 2 from the desk/ : /\+ line 17 from the phone/,
      about,
    );
    second.screen.modal?.close();
  }
});
