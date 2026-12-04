/** Commits made in a group: in force at once, flushed once for all of them, and never half. */
import assert from "node:assert/strict";
import { statSync } from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { toSafeCount, toSeq } from "@obsidockd/protocol";
import { JournalDatabase } from "#src/database.js";
import type { SqliteServerStore } from "#src/store.js";
import { openOnDisk, Workspace } from "./support/kit-subject.js";
import {
  at,
  headOf,
  liveFiles,
  nextOperation,
  putContent,
  settle,
  text,
  transactionFor,
  VAULT,
} from "./support/writer.js";

const workspace = new Workspace();
after(() => workspace.end());

const logOf = (directory: string): string => path.join(directory, "db", "obsidockd.sqlite-wal");
const logSize = (directory: string): number => statSync(logOf(directory)).size;

function commitNew(store: SqliteServerStore, name: string, durability: "flushed" | "grouped") {
  const bytes = text(`the text of ${name}`);
  const hash = putContent(store, bytes);
  const change = { before: null, to: at(name), hash, size: bytes.length };
  const transaction = transactionFor(store, [change], nextOperation());
  const result = store.commit(transaction, durability);
  assert.equal(typeof result, "object", `the commit of ${name}`);
  return transaction;
}

const full = { journalMode: "wal", synchronous: "full" };

test("grouped commits are in force at once and one flush covers them all", () => {
  const { store, directory } = openOnDisk(workspace);
  assert.equal(store.unflushed, false);
  // Nothing waits: a flush writes nothing.
  const before = logSize(directory);
  store.flush();
  assert.equal(logSize(directory), before, "a flush with nothing to flush writes nothing");

  for (let index = 0; index < 20; index++) {
    commitNew(store, `note-${index}.md`, "grouped");
    assert.equal(store.unflushed, true);
    // Each is read back at once, by the connection that reads, as a flushed commit is.
    assert.equal(headOf(store), BigInt(index + 1));
    assert.equal(liveFiles(store).size, index + 1);
    // Between two grouped commits the connection is as strict as ever.
    for (const settings of store.connectionSettings()) assert.deepEqual(settings, full);
  }
  const written = logSize(directory);
  store.flush();
  assert.equal(store.unflushed, false);
  assert.ok(logSize(directory) > written, "the flush is a commit of its own, written to the log");
  for (const settings of store.connectionSettings()) assert.deepEqual(settings, full);
  // It left the record it touched as it was.
  assert.equal(store.loadBoot().meta.syncHold, null);

  // A flushed commit after a group behaves as it always did.
  commitNew(store, "after.md", "flushed");
  assert.equal(store.unflushed, false);
  assert.equal(headOf(store), 21n);
  store.close();

  const again = openOnDisk(workspace, directory).store;
  assert.equal(headOf(again), 21n);
  assert.equal(liveFiles(again).size, 21);
  again.close();
});

test("a plain file is written only after the flush of its change's commit", () => {
  const { store } = openOnDisk(workspace);
  commitNew(store, "a.md", "grouped");
  commitNew(store, "b.md", "grouped");
  assert.equal(store.unflushed, true);
  const [first] = store.readPending(VAULT);
  assert.ok(first !== undefined);
  const result = store.applyPlainFile(first);
  assert.equal(result.kind, "applied");
  assert.equal(store.unflushed, false, "the store flushed before it wrote the plain file");
  settle(store);
  assert.deepEqual(store.scanDisk(VAULT), []);
  store.close();
});

test("a refused grouped commit commits nothing and leaves the connection strict", () => {
  const { store } = openOnDisk(workspace);
  const transaction = commitNew(store, "a.md", "grouped");
  // The same transaction again expects the head it has moved.
  assert.equal(store.commit(transaction, "grouped"), "precondition-failed");
  for (const settings of store.connectionSettings()) assert.deepEqual(settings, full);
  assert.equal(headOf(store), 1n);
  store.flush();
  store.close();
});

test("a store closed with grouped commits unflushed keeps them", () => {
  const { store, directory } = openOnDisk(workspace);
  for (let index = 0; index < 5; index++) commitNew(store, `n${index}.md`, "grouped");
  assert.equal(store.unflushed, true);
  store.close();
  const again = openOnDisk(workspace, directory).store;
  assert.equal(headOf(again), 5n);
  const page = again.readPage({
    vault: VAULT,
    after: toSeq(0n),
    memberOffset: null,
    pageSize: toSafeCount(100),
  });
  assert.equal(page.entries.length, 5);
  again.close();
});

test("the database itself: a grouped transaction that throws commits nothing", () => {
  const { store, directory } = openOnDisk(workspace);
  store.close();
  const database = JournalDatabase.open(path.join(directory, "db", "obsidockd.sqlite"), () => {});
  assert.throws(() =>
    database.transaction((write) => {
      write.run("UPDATE server_meta SET record = 'broken' WHERE id = 1");
      throw new Error("no");
    }, "grouped"),
  );
  assert.equal(database.unflushed, false);
  assert.deepEqual(database.settings()[0], full);
  assert.notEqual(database.read.get("SELECT record FROM server_meta")?.record, "broken");
  database.close();
});
