/** The stand-in keeps the rules of IndexedDB that the store leans on. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { type IdbDatabase, openDatabase, result, runTransaction } from "#src/idb.js";
import { FakeBrowser, FakeDisk } from "./fake-indexeddb.js";
import { failureOf } from "./support.js";

async function open(browser: FakeBrowser, name = "db"): Promise<IdbDatabase> {
  const db = await openDatabase(browser, name, 1, async (made) => {
    made.createObjectStore("a", { keyPath: "key" });
    made.createObjectStore("b");
  });
  return db ?? assert.fail("did not open");
}

const read = (db: IdbDatabase): Promise<unknown> =>
  runTransaction(db, ["a"], "readonly", (tx) => result(tx.objectStore("a").getAll()));

test("an aborted transaction leaves nothing, in any table", async () => {
  const db = await open(new FakeBrowser(new FakeDisk()));
  await runTransaction(db, ["a"], "readwrite", async (tx) => {
    tx.objectStore("a").put({ key: "1", v: 1 });
  });
  await assert.rejects(
    runTransaction(db, ["a", "b"], "readwrite", async (tx) => {
      tx.objectStore("a").put({ key: "1", v: 2 });
      tx.objectStore("a").put({ key: "2" });
      await result(tx.objectStore("b").put("x", "k"));
      throw new RangeError("stop");
    }),
    RangeError,
  );
  assert.deepEqual(await read(db), [{ key: "1", v: 1 }]);
});

test("a transaction that waits for something else ends before its work is done", async () => {
  const db = await open(new FakeBrowser(new FakeDisk()));
  await assert.rejects(
    runTransaction(db, ["a"], "readwrite", async (tx) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      tx.objectStore("a").put({ key: "1" });
    }),
    /ended before its work/,
  );
});

test("writers of one table run one after another, and a reader waits for the writer before it", async () => {
  const db = await open(new FakeBrowser(new FakeDisk()));
  const add = (): Promise<void> =>
    runTransaction(db, ["b"], "readwrite", async (tx) => {
      const store = tx.objectStore("b");
      const before = (await result<number | undefined>(store.get("n"))) ?? 0;
      store.put(before + 1, "n");
    });
  await Promise.all([add(), add(), add()]);
  const reading = runTransaction(db, ["b"], "readonly", (tx) =>
    result(tx.objectStore("b").get("n")),
  );
  const late = add();
  assert.equal(await reading, 3);
  await late;
});

test("a connection that closes lets its transactions end and takes no new one", async () => {
  const db = await open(new FakeBrowser(new FakeDisk()));
  const write = runTransaction(db, ["a"], "readwrite", async (tx) => {
    tx.objectStore("a").put({ key: "1" });
  });
  db.close();
  await write;
  assert.equal(await failureOf(() => read(db)), "closed");
});

test("a stored value is a copy, in and out", async () => {
  const db = await open(new FakeBrowser(new FakeDisk()));
  const value = { key: "1", bytes: new Uint8Array([1]).buffer };
  await runTransaction(db, ["a"], "readwrite", async (tx) => {
    tx.objectStore("a").put(value);
    new Uint8Array(value.bytes).fill(9);
  });
  const rows = (await read(db)) as { bytes: ArrayBuffer }[];
  assert.deepEqual(new Uint8Array(rows[0]?.bytes as ArrayBuffer), new Uint8Array([1]));
});

test("keys sort as numbers, then text, then lists", async () => {
  const db = await open(new FakeBrowser(new FakeDisk()));
  const keys = await runTransaction(db, ["b"], "readwrite", async (tx) => {
    const store = tx.objectStore("b");
    for (const key of [["a", 10], "b", ["a", 2], ["a"], "a"] as never[]) store.put(1, key);
    return result(store.getAllKeys());
  });
  assert.deepEqual(keys, ["a", "b", ["a"], ["a", 2], ["a", 10]]);
});

test("a crash keeps strict commits, and loses others that no strict one followed", async () => {
  const disk = new FakeDisk();
  const browser = new FakeBrowser(disk);
  const db = await open(browser);
  await runTransaction(db, ["a"], "readwrite", async (tx) => {
    tx.objectStore("a").put({ key: "strict" });
  });
  await new Promise<void>((resolve) => {
    const tx = db.transaction(["a"], "readwrite", { durability: "relaxed" });
    tx.objectStore("a").put({ key: "relaxed" });
    tx.oncomplete = () => resolve();
  });
  assert.equal(((await read(db)) as unknown[]).length, 2);
  browser.kill();
  assert.deepEqual(await read(await open(new FakeBrowser(disk))), [{ key: "strict" }]);
});

test("opening a database without a version does not make one", async () => {
  const disk = new FakeDisk();
  assert.equal(await openDatabase(new FakeBrowser(disk), "none"), null);
  assert.equal(disk.files.size, 0);
});
