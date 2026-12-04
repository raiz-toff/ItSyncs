/**
 * A device's files and bindings read with the checkpoint memo are read again only where they
 * changed (T262). After every kind of change, in place or by replacing the table, the rows equal a
 * fresh read without the memo, in the same order.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { FileId, VaultPath } from "@obsidockd/protocol";
import { utf8Encode } from "@obsidockd/protocol";
import { CheckpointMemo, NO_MEMO } from "#src/memo.js";
import {
  CountingMap,
  newDeviceDisk,
  newVaultDisk,
  noteReplacedTable,
  readTrueDevice,
} from "#src/truth.js";

/** A fixed sequence of pseudo-random numbers, so the test is the same every run. */
function numbers(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
}

function binding(file: string, path: string, hold: boolean) {
  return {
    fileId: file as FileId,
    path: path as VaultPath,
    canonicalKey: path,
    base: { revision: `r-${file}-${path}`, epoch: "e" },
    baseHash: `sha256:${file}${path}`,
    heldContentSeq: hold ? 5n : 0n,
    lastAck: null,
    appliedSeq: 5n,
    needsCurrent: false,
    pending: null,
  };
}

test("a vault double's files are a map that counts every change", () => {
  const files = new CountingMap<string, number>();
  files.set("a", 1);
  files.set("b", 2);
  files.delete("a");
  files.delete("none");
  files.clear();
  assert.equal(files.changes, 5);
  assert.equal(newVaultDisk().files instanceof CountingMap, true);
});

test("files and bindings read with the memo equal a fresh read after every change", () => {
  const next = numbers(262);
  const memo = new CheckpointMemo();
  const store = newDeviceDisk();
  const vault = newVaultDisk();
  const pathOf = (n: number) => `notes/${n % 37}.md` as VaultPath;
  for (let step = 0; step < 1_500; step += 1) {
    const roll = next() % 10;
    const n = next();
    if (roll < 3) {
      vault.files.set(pathOf(n), {
        bytes: utf8Encode(`content ${n % 5}`),
        modifiedMs: step,
      } as never);
    } else if (roll === 3) {
      vault.files.delete(pathOf(n));
    } else if (roll === 4) {
      // A rename moves the same stored file to another path.
      const from = pathOf(n);
      const stored = vault.files.get(from);
      if (stored !== undefined) {
        vault.files.delete(from);
        vault.files.set(pathOf(n + 1), stored);
      }
    } else if (roll === 5 && next() % 20 === 0) {
      vault.files.clear();
    } else if (roll < 8) {
      // A store commit replaces the bindings table with a changed copy.
      const bindings = new Map(store.tables.bindings);
      const file = `F${n % 23}` as FileId;
      if (n % 4 === 0) bindings.delete(file);
      else bindings.set(file, binding(file, pathOf(n), n % 3 === 0) as never);
      store.tables = { ...store.tables, bindings };
    } else if (roll === 8 && next() % 25 === 0) {
      // A lost logical store empties the bindings in place.
      store.tables.bindings.clear();
    } else if (roll === 8) {
      // A store commit that leaves the bindings as they were, in a new table.
      store.tables = { ...store.tables, bindings: new Map(store.tables.bindings) };
    } else {
      // Many changes at once, as a reconcile or a seed makes.
      const bindings = new Map(store.tables.bindings);
      for (let k = 0; k < 30; k += 1) {
        const file = `F${(n + k) % 41}` as FileId;
        bindings.set(file, binding(file, pathOf(n + k), k % 2 === 0) as never);
        vault.files.set(pathOf(n + k), {
          bytes: utf8Encode(`bulk ${k}`),
          modifiedMs: step,
        } as never);
      }
      store.tables = { ...store.tables, bindings };
    }
    const remembered = readTrueDevice("A", store, vault, [], memo);
    const fresh = readTrueDevice("A", store, vault, [], NO_MEMO);
    assert.deepEqual(remembered.files, fresh.files, `files after step ${step}`);
    assert.deepEqual(remembered.bindings, fresh.bindings, `bindings after step ${step}`);
  }
});

test("a vault that did not change gives the same rows, and a changed one new rows", () => {
  const memo = new CheckpointMemo();
  const store = newDeviceDisk();
  const vault = newVaultDisk();
  vault.files.set("a.md" as VaultPath, { bytes: utf8Encode("a") } as never);
  const first = readTrueDevice("A", store, vault, [], memo).files;
  assert.equal(readTrueDevice("A", store, vault, [], memo).files, first);
  vault.files.set("a.md" as VaultPath, { bytes: utf8Encode("a2") } as never);
  const second = readTrueDevice("A", store, vault, [], memo).files;
  assert.notEqual(second, first);
  assert.deepEqual(second, readTrueDevice("A", store, vault, [], NO_MEMO).files);
});

test("bindings read through noted commits equal a fresh read, also after a lost store or an unnoted commit", () => {
  const next = numbers(149);
  const memo = new CheckpointMemo();
  const store = newDeviceDisk();
  const vault = newVaultDisk();
  for (let step = 0; step < 2_000; step += 1) {
    const before = store.tables.bindings;
    const roll = next() % 12;
    const n = next();
    const puts = Array.from({ length: (n % 3) + 1 }, (_, k) => `F${(n + k) % 29}` as FileId);
    const removes = roll % 2 === 0 ? [`F${n % 31}` as FileId] : [];
    let after: Map<FileId, unknown>;
    if (roll === 0) {
      // A lost store starts again from nothing and puts only these rows.
      after = new Map();
    } else {
      after = new Map(before);
      for (const file of removes) after.delete(file);
    }
    for (const file of puts) {
      after.set(file, binding(file, `p/${n % 7}.md`, n % 2 === 0) as never);
    }
    store.tables = { ...store.tables, bindings: after as typeof before };
    // A commit is noted with the keys its transaction names, as the kernel notes it; some are not.
    if (roll !== 2) noteReplacedTable(before, after, [...puts, ...removes]);
    if (roll === 3 && next() % 10 === 0) store.tables.bindings.clear();
    if (next() % 3 === 0) continue;
    const remembered = readTrueDevice("A", store, vault, [], memo);
    const fresh = readTrueDevice("A", store, vault, [], NO_MEMO);
    assert.deepEqual(remembered.bindings, fresh.bindings, `bindings after step ${step}`);
  }
});
