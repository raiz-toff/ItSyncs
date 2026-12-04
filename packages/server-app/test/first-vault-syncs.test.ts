/**
 * The owner's read of first syncs (specs/008-first-vault, sections 7 and 8), on a real server: a
 * device's first sync while it runs, when it goes quiet and after it ends, and the dry run of its
 * undo. Nothing here changes the vault.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { VaultId } from "@obsidockd/protocol";
import { FirstVaultView } from "#src/first-vault/admin-view.js";
import { FirstSyncs } from "#src/first-vault/first-syncs.js";
import { startAdmin } from "./support/admin.js";
import { editOperation, newOperationId, RawDevice } from "./support/raw-device.js";

const VAULT = "notes" as VaultId;
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

/** One offer of a first sync, as the plugin's engine makes it. */
async function offer(device: RawDevice, path: string, text: string) {
  const content = bytes(text);
  const hash = await device.upload(content);
  const answer = await device.ask("offer", "offer-result", {
    coldStartId: device.coldStart,
    offers: [
      {
        kind: "reconcile-offer",
        operationId: newOperationId(),
        envelope: null,
        path,
        content: { hash, size: content.length },
        fromQueuedOperation: false,
      },
    ],
  });
  const result = answer.results[0];
  assert.ok(result !== undefined);
  return result;
}

test("the owner sees a first sync while it runs, when it is quiet, and after it, and the undo's list", async (t) => {
  const app = await startAdmin(t);
  const journal = app.storage.admin?.journal;
  assert.ok(journal !== undefined);
  let later = 0;
  const syncs = new FirstSyncs(journal, { nowMs: () => Date.now() + later });

  // The first device: two notes.
  const aPaired = Date.now();
  const a = new RawDevice(app.url, await app.pair("notes"));
  await a.join();
  await a.create("a.md", "a\n");
  await a.create("b.md", "b\n");

  // Another device joins with three notes of its own, one of them at a path the server has.
  const cPaired = Date.now();
  const c = new RawDevice(app.url, await app.pair("notes"));
  const paired = [
    { device: a.paired.device, connectedAtMs: aPaired },
    { device: c.paired.device, connectedAtMs: cPaired },
  ];
  await c.begin();
  const manifest = await c.ask("manifest", "manifest-page", {
    coldStartId: c.coldStart,
    pageToken: null,
  });
  assert.equal(manifest.totalFiles, 2);
  c.cursor = manifest.snapshot;
  assert.equal((await offer(c, "c1.md", "c one\n")).outcome, "committed");
  const c2 = await offer(c, "c2.md", "c two\n");
  assert.equal(c2.outcome, "committed");
  assert.equal((await offer(c, "a.md", "not a\n")).outcome, "conflict-copy");
  assert.equal((await offer(c, "b.md", "b\n")).outcome, "already-present");

  const running = syncs.list(VAULT, paired);
  const mine = running.find((row) => row.device === c.paired.device);
  assert.ok(mine !== undefined);
  assert.equal(mine.state, "running");
  assert.equal(mine.added, 2, "two new notes; the equal one adds nothing");
  assert.equal(mine.copies, 1);
  assert.equal(mine.partial, false);
  const first = running.find((row) => row.device === a.paired.device);
  assert.equal(first?.state, "done");
  assert.equal(first?.added, 2);

  // Three minutes without a word: quiet, not failed.
  later = 3 * 60 * 1000;
  assert.equal(
    syncs.list(VAULT, paired).find((row) => row.device === c.paired.device)?.state,
    "quiet",
  );
  later = 0;

  // The device ends its first sync; the first device then edits one of its notes.
  await c.pull();
  const changed = bytes("c two, edited on A\n");
  const edited = await a.push([
    editOperation(String(c2.file), c2.revision as never, await a.upload(changed), changed.length),
  ]);
  assert.equal(edited.results[0]?.outcome, "committed");
  const done = syncs.list(VAULT, paired).find((row) => row.device === c.paired.device);
  assert.equal(done?.state, "done");

  // The undo's dry run: the device's own note and its copy would go; the edited note stays.
  const preview = await syncs.undoPreview(VAULT, c.paired.device, cPaired, null);
  assert.equal(preview.kind, "page");
  if (preview.kind !== "page") return;
  assert.equal(preview.next, null);
  assert.equal(preview.total, 5);
  assert.deepEqual(
    preview.remove
      .map((row) => [row.path.startsWith("a") ? "copy of a.md" : row.path, row.kind])
      .sort(),
    [
      ["c1.md", "note"],
      ["copy of a.md", "copy"],
    ],
  );
  assert.deepEqual(
    preview.keep.map((row) => [row.path, row.why]),
    [["c2.md", "changed-since"]],
  );
  // Nothing of the first device is in it.
  const firstDevice = await syncs.undoPreview(VAULT, a.paired.device, aPaired, null);
  assert.ok(firstDevice.kind === "page");
  assert.deepEqual(firstDevice.remove.map((row) => row.path).sort(), ["a.md", "b.md"]);
  assert.deepEqual(
    firstDevice.keep.map((row) => row.path),
    [],
  );
});

test("a first sync long ago is not shown, and the undo list pages through the vault", async (t) => {
  const app = await startAdmin(t);
  const journal = app.storage.admin?.journal;
  assert.ok(journal !== undefined);
  const a = new RawDevice(app.url, await app.pair("notes"));
  await a.join();
  for (let i = 0; i < 5; i++) await a.create(`n${i}.md`, `${i}\n`);
  const eightDaysLater = new FirstSyncs(journal, { nowMs: () => Date.now() + 8 * 86_400_000 });
  assert.deepEqual(
    eightDaysLater.list(VAULT, [{ device: a.paired.device, connectedAtMs: Date.now() }]),
    [],
  );
  const syncs = new FirstSyncs(journal);
  const seen: string[] = [];
  let after: string | null = null;
  let pages = 0;
  do {
    const page = await syncs.undoPreview(VAULT, a.paired.device, null, after, 2);
    assert.ok(page.kind === "page");
    seen.push(...page.remove.map((row) => row.path));
    after = page.next;
    pages++;
  } while (after !== null);
  assert.equal(pages, 3);
  assert.deepEqual(seen.sort(), ["n0.md", "n1.md", "n2.md", "n3.md", "n4.md"]);
});

test("the admin page's reads: the cards with names, and the list page by page", async (t) => {
  const app = await startAdmin(t);
  const journal = app.storage.admin?.journal;
  const records = app.storage.admin?.records;
  assert.ok(journal !== undefined && records !== undefined);
  const view = new FirstVaultView({
    journal,
    tokens: app.storage.tokens,
    names: () => records.deviceNames(),
  });
  const a = new RawDevice(app.url, await app.pair("notes"));
  await a.join();
  await a.create("x.md", "x\n");
  const cards = view.firstSyncs() as { firstSyncs: Record<string, unknown>[] };
  assert.equal(cards.firstSyncs.length, 1);
  assert.deepEqual(
    {
      device: cards.firstSyncs[0]?.device,
      vault: cards.firstSyncs[0]?.vault,
      state: cards.firstSyncs[0]?.state,
      added: cards.firstSyncs[0]?.added,
      name: cards.firstSyncs[0]?.name,
      canUndo: cards.firstSyncs[0]?.canUndo,
    },
    {
      device: a.paired.device,
      vault: "notes",
      state: "done",
      added: 1,
      name: "test device",
      canUndo: false,
    },
  );
  const list = (await view.firstSyncList(new Map([["device", a.paired.device]]))) as Record<
    string,
    unknown
  >;
  assert.deepEqual(list.remove, [{ path: "x.md", kind: "note" }]);
  assert.equal(list.next, null);
  await assert.rejects(view.firstSyncList(new Map()), { name: "BadQuery" });
  await assert.rejects(view.firstSyncList(new Map([["device", "nobody"]])), { name: "BadQuery" });
  await assert.rejects(
    view.firstSyncList(
      new Map([
        ["device", a.paired.device],
        ["after", "x"],
      ]),
    ),
    { name: "BadQuery" },
  );
});
