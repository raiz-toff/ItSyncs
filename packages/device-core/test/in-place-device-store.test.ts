/**
 * The device store double writes its tables in place (T262): a commit costs what the transaction
 * names, not the size of the store. Every table is a `VersionedMap`, so a reader follows what changed
 * through its version, and a crash inside a commit still leaves the durable layer exactly as it was.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContentHash, DeviceStoreSnapshot, FileId, VaultPath } from "@obsidockd/protocol";
import { toCounter } from "@obsidockd/protocol";
import {
  cloneDeviceTables,
  type DeviceStoreDisk,
  emptyDeviceTables,
  FolderCountingMap,
  InMemoryDeviceStore,
  SimulatedStoreCrash,
  VersionedMap,
} from "#src/testing/index.js";

test("a versioned map numbers every change and names the keys changed since a version", () => {
  const map = new VersionedMap<string, number>([["a", 1]]);
  assert.equal(map.version, 0);
  assert.deepEqual([...map], [["a", 1]]);
  map.set("b", 2);
  map.set("a", 3);
  map.delete("none");
  assert.equal(map.version, 3);
  assert.deepEqual(map.changedSince(0), ["b", "a", "none"]);
  assert.deepEqual(map.changedSince(2), ["none"]);
  assert.deepEqual(map.changedSince(3), []);
  assert.equal(map.changedSince(4), null, "a version the map never had");
  assert.deepEqual(
    [...map],
    [
      ["a", 3],
      ["b", 2],
    ],
  );
  map.clear();
  assert.equal(map.version, 4);
  assert.equal(map.changedSince(3), null, "a clear forgets what came before it");
  map.set("c", 1);
  assert.deepEqual(map.changedSince(4), ["c"]);
  assert.ok(structuredClone(map) instanceof Map);
  assert.deepEqual([...structuredClone(map)], [["c", 1]]);
});

test("a versioned map forgets the oldest changes once too many were made, and says so", () => {
  const map = new VersionedMap<number, number>();
  for (let k = 0; k < 20_000; k += 1) map.set(k % 7, k);
  assert.equal(map.version, 20_000);
  assert.equal(map.changedSince(0), null);
  const recent = map.changedSince(19_990);
  assert.deepEqual(
    recent,
    Array.from({ length: 10 }, (_, i) => (19_990 + i) % 7),
  );
});

const HASH = `sha256:${"a".repeat(64)}` as ContentHash;

function state(): DeviceStoreSnapshot["state"] {
  return {
    storeStamp: new Uint8Array(16).fill(1),
    epoch: null,
    lineage: null,
    counter: toCounter(0n),
    cursor: null,
    seen: null,
    outstanding: null,
    lastPull: null,
    firstPullPending: false,
    coldStart: null,
  };
}

function binding(file: string, path: string) {
  return {
    fileId: file as FileId,
    path: path as VaultPath,
    canonicalKey: path,
    base: null,
    baseHash: HASH,
    heldContentSeq: 0n,
    lastAck: null,
    appliedSeq: 0n,
    needsCurrent: false,
    pending: null,
  } as never;
}

test("a commit changes the intact store's tables in place and counts itself", () => {
  const disk: DeviceStoreDisk = { tables: emptyDeviceTables() };
  const store = new InMemoryDeviceStore(disk);
  store.commit({ state: state(), putBindings: [binding("F1", "a.md")] });
  const tables = disk.tables;
  assert.equal(disk.commits, 1);
  const version = (tables.bindings as VersionedMap<FileId, unknown>).version;
  store.commit({ putBindings: [binding("F2", "b.md")], removeBindings: ["F1" as FileId] });
  assert.equal(disk.tables, tables, "the same tables, changed in place");
  assert.equal(disk.commits, 2);
  assert.deepEqual((tables.bindings as VersionedMap<FileId, unknown>).changedSince(version), [
    "F1",
    "F2",
  ]);
  assert.deepEqual([...tables.bindings.keys()], ["F2"]);
});

test("a crash at any write inside a commit leaves the durable tables exactly as they were", () => {
  for (let writes = 0; writes < 8; writes += 1) {
    const disk: DeviceStoreDisk = { tables: emptyDeviceTables() };
    const store = new InMemoryDeviceStore(disk);
    store.commit({ state: state(), putBindings: [binding("F1", "a.md"), binding("F2", "b.md")] });
    const before = cloneDeviceTables(disk.tables);
    const version = (disk.tables.bindings as VersionedMap<FileId, unknown>).version;
    store.crashInsideNextWrite(writes);
    assert.throws(
      () =>
        store.commit({
          state: { ...state(), counter: toCounter(5n) },
          putBindings: [binding("F3", "c.md")],
          removeBindings: ["F1" as FileId],
          putHeld: [{ path: "h.md" as VaultPath, contentHash: HASH, fileId: null } as never],
        }),
      SimulatedStoreCrash,
    );
    if (writes < 7) {
      assert.deepEqual(disk.tables, before, `a crash after ${writes} writes`);
      assert.equal(disk.commits, 1);
      assert.equal((disk.tables.bindings as VersionedMap<FileId, unknown>).version, version);
    } else {
      // The last write comes after the transaction became durable.
      assert.equal(disk.commits, 2);
      assert.deepEqual([...disk.tables.bindings.keys()], ["F2", "F3"]);
      assert.equal(disk.tables.state?.counter, 5n);
    }
  }
});

test("a commit naming one key twice changes nothing, wherever the key is", () => {
  const disk: DeviceStoreDisk = { tables: emptyDeviceTables() };
  const store = new InMemoryDeviceStore(disk);
  store.commit({ state: state(), putBindings: [binding("F1", "a.md")] });
  const before = cloneDeviceTables(disk.tables);
  assert.throws(
    () =>
      store.commit({
        putBindings: [binding("F2", "b.md")],
        putQueue: [{ operationId: "q1" } as never],
        removeQueue: ["q1" as never],
      }),
    RangeError,
  );
  assert.deepEqual(disk.tables, before);
  assert.equal(disk.commits, 1);
});

test("a copy of the tables holds the same rows in the same order and shares nothing", () => {
  const disk: DeviceStoreDisk = { tables: emptyDeviceTables() };
  const store = new InMemoryDeviceStore(disk);
  store.stage(HASH, Uint8Array.of(1, 2, 3));
  store.commit({
    state: state(),
    putBindings: [binding("F2", "b.md"), binding("F1", "a.md")],
  });
  const copy = cloneDeviceTables(disk.tables);
  const rows = (tables: typeof copy) =>
    Object.fromEntries(
      Object.entries(tables).map(([name, table]) => [
        name,
        table instanceof Map ? [...table.entries()] : table,
      ]),
    );
  assert.deepEqual(rows(copy), rows(structuredClone(disk.tables)));
  assert.deepEqual([...copy.bindings.keys()], ["F2", "F1"]);
  assert.ok(copy.bindings instanceof VersionedMap);
  assert.notEqual(copy.staged.get(HASH), disk.tables.staged.get(HASH));
  store.commit({ removeBindings: ["F1" as FileId] });
  assert.equal(copy.bindings.size, 2);
});

test("a folder-counting map knows whether a folder holds anything, as a scan of its paths does", () => {
  let state = 11;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
  const paths = ["a", "a/b", "a/b/c.md", "a/bc.md", "ab/c.md", "a//d.md", "x/y/z.md", "/root.md"];
  const folders = ["a", "a/b", "a/", "ab", "x", "x/y", "", "b", "a/b/c.md"];
  const map = new FolderCountingMap<string, number>();
  for (let step = 0; step < 3_000; step += 1) {
    const roll = next() % 10;
    const path = paths[next() % paths.length] as string;
    if (roll < 5) map.set(path, step);
    else if (roll < 9) map.delete(path);
    else if (next() % 10 === 0) map.clear();
    for (const folder of folders) {
      const scanned = [...map.keys()].some((key) => key.startsWith(`${folder}/`));
      assert.equal(map.hasBelow(folder), scanned, `${folder} after step ${step}`);
    }
  }
});
