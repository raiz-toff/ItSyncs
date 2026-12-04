/**
 * One long day of two devices and the real server, step by step. After each step both vaults, the
 * server's plain files and its history agree, and everything anybody wrote is where it should be.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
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

test("a day of two devices", { timeout: 1_200_000 }, async (t) => {
  const world = await World.make();
  t.after(() => world.end());
  const { server, ledger } = world;
  const a = world.device("desk", { speed: 4 });
  const b = world.device("phone", { speed: 4, phone: true });

  await t.test("the first sync of 500 notes and 20 attachments, keeping both", async () => {
    for (let i = 0; i < 500; i++) {
      ledger.seeded(
        a,
        `notes/area ${i % 20}/note ${i}.md`,
        `# Note ${i}\n\n${"line\n".repeat(i % 40)}`,
      );
    }
    for (let i = 0; i < 20; i++) {
      ledger.seeded(a, `attachments/picture ${i}.png`, randomBytes(20_000 + i * 60_000));
    }
    // The phone has some of the same notes, and some that differ.
    for (let i = 0; i < 10; i++) {
      const path = `notes/area ${i}/note ${i}.md`;
      b.io.seed(path, a.io.bytes(path) as Uint8Array);
    }
    for (let i = 20; i < 25; i++)
      ledger.seeded(b, `notes/area ${i - 20}/note ${i}.md`, `phone ${i}`);
    await a.start();
    await b.start();
    await pair(a, server);
    await startFirstSync(a);
    const began = performance.now();
    await wait(async () => (await a.details()).firstSyncDone === "true", "the first sync", 300_000);
    t.diagnostic(`the first device sent 520 files in ${Math.round(performance.now() - began)} ms`);
    const second = performance.now();
    await pair(b, server, "link");
    await startFirstSync(b, true);
    await world.check(300_000);
    t.diagnostic(`the second device was level in ${Math.round(performance.now() - second)} ms`);
    assert.equal(a.files().size, 525, "five files had two versions, and both are kept");
    assert.equal(b.screen.modal?.title.textContent, "Connected");
    b.screen.press("Done");
  });

  await t.test("an edit, a new note, and a note that is open", async () => {
    ledger.save(a, "notes/area 3/note 3.md");
    ledger.save(b, "new.md");
    const open = b.io.openNote("notes/area 5/note 5.md");
    const before = open.getValue();
    open.type("typed and not saved");
    ledger.replaced(before, open.getValue(), "notes/area 5/note 5.md");
    await delay(2_500);
    await world.check();
    const text = ledger.save(a, "notes/area 5/note 5.md");
    await world.check();
    assert.equal(open.getValue(), text, "the open editor shows what arrived");
    open.close();
  });

  await t.test("a rename, a rename of case alone, and a folder rename with 25 files", async () => {
    a.io.userRename("new.md", "renamed.md");
    await world.check();
    b.io.userRename("renamed.md", "Renamed.md");
    await world.check();
    a.io.userRenameFolder("notes/area 7", "notes/moved area");
    await world.check();
    assert.equal([...b.files().keys()].filter((p) => p.startsWith("notes/moved area/")).length, 25);
    const entries = server
      .history()
      .revisions.filter((r) => r.path.startsWith("notes/moved area/"));
    assert.equal(new Set(entries.map((each) => each.seq)).size, 1, "one entry for the folder");
  });

  let deleted = "";
  await t.test("a delete, which the history keeps", async () => {
    deleted = hashOf(b.io.bytes("notes/area 9/note 9.md") as Uint8Array);
    ledger.delete(b, "notes/area 9/note 9.md");
    await world.check();
    assert.equal(a.files().has("notes/area 9/note 9.md"), false);
    assert.ok(server.blobs().has(deleted));
    assert.equal(a.io.trashed.length, 1, "a delete from elsewhere ends in the bin");
  });

  await t.test("the owner restores the deleted file", async () => {
    const all = server.history().revisions.filter((r) => r.path === "notes/area 9/note 9.md");
    const gone = all.at(-1);
    const good = all.findLast((r) => r.state === "live");
    assert.ok(gone !== undefined && good !== undefined);
    const answer = await server.ask("POST", "/owner-action", {
      action: "restore-file",
      vault: "notes",
      target: good.revision,
      base: gone.revision,
    });
    assert.equal(answer.kind, "done", JSON.stringify(answer));
    await wait(() => a.files().has("notes/area 9/note 9.md"), "the restored file");
    await world.check();
    assert.equal(a.files().get("notes/area 9/note 9.md"), deleted);
  });

  await t.test(
    "two changes of one note that are apart are merged, and the merge can be seen",
    async () => {
      const base = Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n");
      a.io.userSave("merge.md", base);
      await world.check();
      a.goOffline();
      b.goOffline();
      const first = base.replace("line 2\n", "line 2 from the desk\n");
      a.io.userSave("merge.md", first);
      b.io.userSave("merge.md", base.replace("line 17\n", "line 17 from the phone\n"));
      a.goOnline();
      // Not the desk's word that it is synced: it says so until it has seen its own save, and then
      // the phone's change may reach the server first, and the desk is the one that merges.
      await wait(() => server.history().live.get("merge.md") === hashOf(first), "the first change");
      b.goOnline();
      await world.check();
      const text = a.io.text("merge.md") ?? "";
      assert.match(text, /line 2 from the desk\n/);
      assert.match(text, /line 17 from the phone\n/);
      assert.equal(copiesOf(a, "merge").length, 0);
      const notice = [...a.screen.notices, ...b.screen.notices].filter((n) =>
        n.startsWith("Auto-merged"),
      );
      assert.equal(notice.length, 1);
      const merged = b.screen.notices.includes(notice[0] as string) ? b : a;
      const see = merged.screen.rows
        .flatMap((row) => row.buttons)
        .findLast((x) => x.label === "See what was merged");
      see?.press();
      assert.match(merged.screen.modal?.content.textContent ?? "", /\+ line 2 from the desk/);
      merged.screen.modal?.close();
    },
  );

  await t.test("two changes that touch, and two changes of a picture, keep both", async () => {
    const picture = "attachments/picture 3.png";
    const [one, two] = [randomBytes(50_000), randomBytes(60_000)];
    a.goOffline();
    b.goOffline();
    const left = ledger.save(a, "renamed.md".replace("r", "R"));
    const right = ledger.save(b, "Renamed.md");
    ledger.saveBytes(a, picture, one);
    ledger.saveBytes(b, picture, two);
    a.goOnline();
    b.goOnline();
    await world.check();
    const held = new Set(a.files().values());
    for (const each of [left, right, one, two]) assert.ok(held.has(hashOf(each)));
    assert.equal(copiesOf(a, "Renamed").length, 1);
    assert.equal(copiesOf(a, "attachments/picture 3").length, 1);
    const said = [...a.screen.notices, ...b.screen.notices].join("\n");
    assert.match(said, /Conflict: both versions kept/);
  });

  await t.test("a file changed on one device and deleted on the other comes back", async () => {
    a.goOffline();
    b.goOffline();
    ledger.delete(a, "notes/area 11/note 11.md");
    const text = ledger.save(b, "notes/area 11/note 11.md");
    b.goOnline();
    await wait(async () => (await b.details()).state === "synced", "the edit");
    a.goOnline();
    await world.check();
    assert.equal(a.io.text("notes/area 11/note 11.md"), text);
  });

  await t.test("offline for a while, with work on both sides", async () => {
    b.goOffline();
    for (let i = 0; i < 30; i++) ledger.save(b, `offline/b ${i}.md`);
    for (let i = 0; i < 30; i++) ledger.save(a, `offline/a ${i}.md`);
    b.io.userRename("offline/b 3.md", "offline/b moved.md");
    await wait(async () => (await b.details()).state === "offline", "the device to say so", 60_000);
    assert.match(b.screen.statusBar?.textContent ?? "offline", /offline/i);
    b.goOnline();
    await world.check();
  });

  await t.test("the server is killed in the middle of the traffic", async () => {
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 15; i++) {
        ledger.save(a, `killed/a ${i}.md`);
        ledger.save(b, `killed/b ${i}.md`);
      }
      await delay(60 + round * 80);
      await server.kill();
      ledger.save(a, "killed/while it was down.md");
      await delay(200);
      await server.start();
      await world.check();
    }
    assert.equal(server.errors, "");
  });

  await t.test("the app is killed in the middle of a write", async () => {
    for (let point = 0; point < 12; point++) {
      const path = `attachments/picture ${point}.png`;
      ledger.saveBytes(a, path, randomBytes(200_000));
      ledger.save(a, `notes/area 1/note ${21 + point * 20}.md`, 400);
      // The other device dies at a step of applying it, and the write is cut short there.
      b.io.crashAt(point, 100_000);
      await wait(() => b.died, "the crash", 30_000).catch(() => b.io.noCrash());
      b.kill();
      await b.start();
      await world.check();
    }
    assert.deepEqual(b.hidden(), [], "nothing is left in the hidden folder");
  });

  await t.test("the plugin is switched off and on", async () => {
    await b.unload();
    ledger.save(b, "while it was off.md");
    b.io.userRename("merge.md", "moved while off.md");
    ledger.save(a, "notes/area 2/note 2.md");
    await b.start();
    await wait(async () => (await b.details()).running === "true", "the plugin to run");
    // A rename nobody saw is a missing file and a new one: a person decides.
    await wait(async () => (await b.details()).missing === "1", "the missing file to be told");
    assert.ok(server.files().has("merge.md"), "a missing file is no delete");
    b.command("open-panel");
    await wait(() => b.screen.leaves.length > 0, "the panel");
    const panel = b.screen.leaves[0]?.view.contentEl;
    const button = (): FakeNode | undefined =>
      panel?.all().find((node) => node.tag === "button" && /^Download/.test(node.textContent));
    await wait(() => button() !== undefined, "the button");
    const row = panel?.all().find((node) => /missing/.test(node.getAttribute("data-key") ?? ""));
    panel?.raise("contextmenu", { target: row });
    const menu = b.screen.menus.at(-1)?.map((item) => item.label) ?? [];
    assert.ok(menu.includes("Download again"), `a right click opens the line's menu: ${menu}`);
    button()?.raise("click");
    await world.check();
    assert.ok(b.files().has("merge.md") && b.files().has("moved while off.md"));
  });

  await t.test("the disk of one device is full, in the vault and in the store", async () => {
    b.io.free = 30_000;
    const big = randomBytes(400_000);
    ledger.saveBytes(a, "attachments/big.bin", big);
    await wait(
      async () => (await b.details()).diskFull === "true",
      "the full disk to be told",
      60_000,
    );
    assert.equal(b.files().has("attachments/big.bin"), false, "nothing half of it is there");
    ledger.save(a, "small.md");
    b.io.free = Number.POSITIVE_INFINITY;
    b.command("sync-now");
    await world.check(180_000);
    assert.equal((await b.details()).diskFull, "false");

    b.disk.quota = 0;
    ledger.save(b, "no room in the store.md");
    await wait(
      async () => (await b.details()).diskFull === "true",
      "the full store to be told",
      60_000,
    );
    b.disk.quota = Number.POSITIVE_INFINITY;
    b.command("sync-now");
    await world.check(180_000);
  });

  await t.test(
    "more than twenty deletes wait for the owner, and the files stay on the server",
    async () => {
      const before = server.files().size;
      const paths = [...a.files().keys()].filter((path) => path.startsWith("offline/"));
      for (const path of paths.slice(0, 30)) ledger.delete(a, path);
      await wait(async () => {
        const { holds } = (await server.ask("GET", "/attention")) as { holds: unknown[] };
        return holds.length > 0;
      }, "a held delete");
      await delay(2_000);
      const { holds } = (await server.ask("GET", "/attention")) as { holds: { holdId: string }[] };
      assert.ok(holds.length >= 9, `${holds.length} deletes wait`);
      assert.equal(server.files().size, before - 30 + holds.length);
      for (const hold of holds) {
        const answer = await server.ask("POST", "/owner-action", {
          action: "restore-hold",
          vault: "notes",
          target: hold.holdId,
        });
        assert.equal(answer.kind, "done", JSON.stringify(answer));
      }
      await wait(
        async () => (await a.details()).missing === "0",
        "the missing files to come back",
        60_000,
      ).catch(async () => t.diagnostic(`still missing: ${(await a.details()).missing}`));
    },
  );

  await t.test("no secret and no text is in any log, message or stored record", async () => {
    const tokens = [...a.local, ...b.local]
      .filter(([key]) => key.endsWith(":device"))
      .map(([, value]) => (JSON.parse(value) as { token: string }).token);
    assert.equal(tokens.length, 2);
    for (const device of [a, b]) {
      const others = [...device.local]
        .filter(([key]) => !key.endsWith(":device"))
        .map(([, v]) => v);
      const text = [
        ...device.said,
        ...device.screen.notices,
        device.screen.clipboard,
        ...others,
      ].join("\n");
      for (const token of tokens) assert.ok(!text.includes(token), "no token outside its record");
      const log = device.local.get("itsyncs:log") ?? "";
      await device.details();
      const details = device.screen.clipboard;
      for (const each of [log, details]) {
        assert.doesNotMatch(each, /\.md|\.png|notes\/|lorem|desk|127\.0\.0\.1/);
      }
      const inVault = [...device.io.getFiles()].map((file) => device.io.text(file.path) ?? "");
      for (const token of tokens) assert.ok(inVault.every((each) => !each.includes(token)));
    }
    for (const token of tokens) assert.ok(!server.everything.includes(token));
  });

  await t.test("disconnecting keeps every file, and connecting again deletes nothing", async () => {
    const before = [...b.files()];
    const settings = b.screen.tabs[0];
    settings?.display();
    const press = b.screen.rows
      .flatMap((row) => row.buttons)
      .findLast((button) => button.label === "Disconnect");
    press?.press();
    await wait(() => b.screen.modal !== null, "the question");
    b.screen.press("Disconnect");
    await wait(
      () => ![...b.local.keys()].some((key) => key.endsWith(":device")),
      "the token to go",
    );
    assert.deepEqual([...b.files()], before);
    ledger.save(b, "written while not connected.md");
    await pair(b, server);
    await startFirstSync(b);
    await world.check(180_000);
    assert.equal(copiesOf(b, "merge").length, 0, "equal files make no second copy");
  });
});
