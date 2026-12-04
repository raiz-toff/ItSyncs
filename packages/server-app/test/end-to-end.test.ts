/** Two devices with the real device core, over localhost. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { startApp, until } from "./support/app.js";
import { HeadlessDevice } from "./support/headless-device.js";

async function device(app: Awaited<ReturnType<typeof startApp>>): Promise<HeadlessDevice> {
  return new HeadlessDevice(app.url, await app.pair());
}

const settled = (one: HeadlessDevice): boolean => {
  const statuses = one.status.received().filter((record) => record.kind === "status");
  const last = statuses.at(-1);
  return one.queueLength() === 0 && last?.kind === "status" && last.state === "synced";
};

/** The vault's committed entries. A saved file counts only once the server has it. */
async function entries(app: Awaited<ReturnType<typeof startApp>>): Promise<number> {
  const boot = await app.storage.store.loadBoot();
  return boot.vaults.find((vault) => vault.vaultId === "notes")?.entryCount ?? 0;
}

async function untilEntries(
  app: Awaited<ReturnType<typeof startApp>>,
  count: number,
): Promise<void> {
  let seen = 0;
  await until(() => {
    void entries(app).then((value) => {
      seen = value;
    });
    return seen >= count;
  }, `the journal holds ${count} entries`);
}

test("a file pushed by one device reaches another by a hint, and edits travel both ways", async (t) => {
  const app = await startApp(t);
  const a = await device(app);
  const b = await device(app);
  t.after(() => {
    a.end();
    b.end();
  });
  a.vault.seedFile("notes/first.md" as never, new TextEncoder().encode("from a\n"));
  a.start();
  await a.listen();
  await until(() => settled(a), "device A has synced");
  b.start();
  await b.listen();
  await until(() => b.text("notes/first.md") === "from a\n", "B has A's file");
  await until(() => settled(b), "device B has synced");
  await until(() => app.app.live.count() === 2, "both sockets are open");

  b.save("notes/first.md", "from b\n");
  await until(() => a.text("notes/first.md") === "from b\n", "A has B's edit");
  a.save("second.md", "new\n");
  await until(() => b.text("second.md") === "new\n", "B has A's new file");
  b.rename("second.md", "moved/second.md");
  await until(() => a.text("moved/second.md") === "new\n", "A has B's rename");
  a.remove("moved/second.md");
  await until(() => b.text("moved/second.md") === null, "B has A's delete");

  await until(() => settled(a) && settled(b), "both settled");
  assert.deepEqual(a.paths(), ["notes/first.md"]);
  assert.deepEqual(b.paths(), ["notes/first.md"]);
  assert.ok(b.hints.length > 0 && a.hints.length > 0, "hints arrived");
  assert.equal(a.failure, null);
  assert.equal(b.failure, null);
  assert.equal(app.crashes.count, 0);
});

test("a device whose hints are lost still converges by a pull", async (t) => {
  const app = await startApp(t);
  const a = await device(app);
  const b = await device(app);
  t.after(() => {
    a.end();
    b.end();
  });
  a.start();
  b.start();
  await a.listen();
  await b.listen();
  await until(() => settled(a) && settled(b), "both joined");
  b.dropSocket();
  await until(() => app.app.live.count() === 1, "B's socket is gone");

  a.save("missed.md", "1\n");
  await untilEntries(app, 1);
  a.save("missed.md", "2\n");
  await untilEntries(app, 2);
  assert.equal(b.hints.length, 0, "B had no hint");
  assert.equal(b.text("missed.md"), null);
  b.returnToApp();
  await until(() => b.text("missed.md") === "2\n", "B pulled it");

  // After a reconnect, hints reach the device again.
  await b.listen();
  await until(() => app.app.live.count() === 2, "B's socket is back");
  a.save("after.md", "3\n");
  await until(() => b.text("after.md") === "3\n", "B has it by a hint");
  assert.ok(b.hints.length > 0);
});

test("edits to one file on both devices keep both versions", async (t) => {
  const app = await startApp(t);
  const a = await device(app);
  const b = await device(app);
  t.after(() => {
    a.end();
    b.end();
  });
  a.start();
  a.save("same.md", "base\n");
  await until(() => settled(a), "A pushed");
  b.start();
  await until(() => b.text("same.md") === "base\n" && settled(b), "B has it");
  a.save("same.md", "version a\n");
  b.save("same.md", "version b\n");
  await untilEntries(app, 3);
  a.returnToApp();
  b.returnToApp();
  await until(
    () => a.paths().length === 2 && b.paths().length === 2 && settled(a) && settled(b),
    "both hold the file and the copy",
  );
  assert.deepEqual(a.paths(), b.paths());
  const texts = a.paths().map((path) => a.text(path));
  assert.deepEqual([...texts].sort(), ["version a\n", "version b\n"]);
  assert.deepEqual(
    texts,
    b.paths().map((path) => b.text(path)),
  );
});

test("a file larger than a chunk travels in parts", async (t) => {
  const app = await startApp(t);
  const a = await device(app);
  const b = await device(app);
  t.after(() => {
    a.end();
    b.end();
  });
  const text = "0123456789abcdef".repeat(20_000);
  a.start();
  a.save("large.txt", text);
  await until(() => settled(a), "A pushed");
  b.start();
  await until(() => b.text("large.txt") === text, "B has the whole file");
});

test("a removed device is refused at once and its socket ends", async (t) => {
  const app = await startApp(t);
  const paired = await app.pair();
  const a = new HeadlessDevice(app.url, paired);
  t.after(() => a.end());
  a.start();
  await a.listen();
  await until(() => settled(a) && app.app.live.count() === 1, "A joined");
  assert.equal(app.storage.tokens.revoke(paired.device), true);
  app.app.live.endDevice(paired.device);
  assert.equal(app.app.live.count(), 0);
  a.save("late.md", "x\n");
  await until(
    () => a.status.received().some((r) => r.kind === "status" && r.state === "error"),
    "A shows an error",
  );
  assert.equal(a.text("late.md"), "x\n", "its files stay");
});
