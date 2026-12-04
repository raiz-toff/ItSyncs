/**
 * The kernel follows doubles that change their tables in place (T262): the device store, whose
 * tables are versioned maps, and the vault double, whose files are a counting map. Each way the kernel
 * reads only what changed must answer exactly as a full read does.
 *
 * - A device's bindings read with the memo through real in-place commits, lost stores, replaced
 *   tables and more changes than a map remembers equal a fresh read.
 * - The tables before a commit answer every keyed read as the tables did before it.
 * - The vault before an intent, known from the files the intent touched, answers as a full read of
 *   the vault before it: the same removed files in the same order, and the same changed files.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  cloneDeviceTables,
  InMemoryDeviceStore,
  VersionedMap,
} from "@obsidockd/device-core/testing";
import {
  type ContentHash,
  type DeviceTransaction,
  type FileId,
  sha256ContentHash,
  toCounter,
  utf8Encode,
  type VaultPath,
} from "@obsidockd/protocol";
import { CheckpointMemo, NO_MEMO } from "#src/memo.js";
import { SERVER_NODE } from "#src/network.js";
import { ScriptedRun, type ScriptedStep } from "#src/run.js";
import { tablesBefore } from "#src/store-view.js";
import { CountingMap, newDeviceDisk, newVaultDisk, readTrueDevice } from "#src/truth.js";
import { fullVaultBefore, recordedVaultBefore } from "#src/vault-view.js";

/** A fixed sequence of pseudo-random numbers, so the test is the same every run. */
function numbers(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
}

function state(stamp = 1) {
  return {
    storeStamp: new Uint8Array(16).fill(stamp),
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

function binding(file: string, path: string, hold: boolean) {
  return {
    fileId: file as FileId,
    path: path as VaultPath,
    canonicalKey: path,
    base: null,
    baseHash: `sha256:${file}${path}` as ContentHash,
    heldContentSeq: hold ? 5n : 0n,
    lastAck: null,
    appliedSeq: 5n,
    needsCurrent: false,
    pending: null,
  } as never;
}

test("bindings the store changes in place, read with the memo, equal a fresh read after every commit", () => {
  const next = numbers(59);
  const memo = new CheckpointMemo();
  const disk = newDeviceDisk();
  const vault = newVaultDisk();
  let store = new InMemoryDeviceStore(disk);
  store.commit({ state: state() });
  let saved = cloneDeviceTables(disk.tables);
  for (let step = 0; step < 2_500; step += 1) {
    const roll = next() % 40;
    const n = next();
    if (roll === 0) {
      // A lost logical store, then the store made anew by a commit carrying the state.
      store.loseLogicalStore("bindings");
      store = store.crash();
      store.commit({ state: state(), putBindings: [binding(`F${n % 11}`, "x.md", true)] });
    } else if (roll === 1) {
      // A backup put back: the tables are replaced by a copy.
      disk.tables = cloneDeviceTables(saved);
      store = store.crash();
    } else if (roll === 2) {
      saved = cloneDeviceTables(disk.tables);
    } else if (roll === 3) {
      // More changes between two reads than the table remembers.
      const puts = Array.from({ length: 300 }, (_, k) =>
        binding(`B${k}`, `b/${k}.md`, k % 2 === 0),
      );
      for (let round = 0; round < 30; round += 1) store.commit({ putBindings: puts });
    } else if (roll === 4) {
      // A commit that fails its check changes nothing.
      const file = `F${n % 23}` as FileId;
      assert.throws(() =>
        store.commit({ putBindings: [binding(file, "y.md", false)], removeBindings: [file] }),
      );
    } else {
      const tx: { putBindings: never[]; removeBindings: FileId[] } = {
        putBindings: [],
        removeBindings: [],
      };
      const count = (n % 3) + 1;
      const used = new Set<string>();
      for (let k = 0; k < count; k += 1) {
        const file = `F${(n + k * 7) % 23}`;
        if (used.has(file)) continue;
        used.add(file);
        if ((n + k) % 4 === 0) tx.removeBindings.push(file as FileId);
        else tx.putBindings.push(binding(file, `p/${(n + k) % 13}.md`, (n + k) % 3 === 0));
      }
      store.commit(tx);
    }
    if (next() % 3 === 0) continue;
    const remembered = readTrueDevice("A", disk, vault, [], memo);
    const fresh = readTrueDevice("A", disk, vault, [], NO_MEMO);
    assert.deepEqual(remembered.bindings, fresh.bindings, `bindings after step ${step}`);
  }
});

test("the vault's files, changed in place, read with the memo equal a fresh read", () => {
  const next = numbers(2);
  const memo = new CheckpointMemo();
  const disk = newDeviceDisk();
  const vault = newVaultDisk();
  const pathOf = (n: number) => `notes/${n % 41}.md` as VaultPath;
  for (let step = 0; step < 2_000; step += 1) {
    const roll = next() % 20;
    const n = next();
    if (roll === 0 && next() % 10 === 0) vault.files.clear();
    else if (roll < 3) vault.files.delete(pathOf(n));
    else if (roll === 3) {
      for (let k = 0; k < 9_000; k += 1) {
        vault.files.set(pathOf(n + k), { bytes: utf8Encode(`bulk ${k % 3}`) } as never);
      }
    } else {
      vault.files.set(pathOf(n), { bytes: utf8Encode(`content ${n % 7}`) } as never);
    }
    const remembered = readTrueDevice("A", disk, vault, [], memo);
    const fresh = readTrueDevice("A", disk, vault, [], NO_MEMO);
    assert.deepEqual(remembered.files, fresh.files, `files after step ${step}`);
  }
});

test("the tables before a commit answer every keyed read as the tables did before it", () => {
  const next = numbers(7);
  const disk = newDeviceDisk();
  const store = new InMemoryDeviceStore(disk);
  store.commit({ state: state() });
  const files = Array.from({ length: 12 }, (_, k) => `F${k}` as FileId);
  for (let step = 0; step < 400; step += 1) {
    const n = next();
    const tx: DeviceTransaction = {
      ...(n % 5 === 0 ? { state: { ...state(), counter: toCounter(BigInt(step)) } } : {}),
      putBindings: files
        .filter((_, k) => (n >> k) % 3 === 0)
        .map((file) => binding(file, `p/${step}.md`, false)),
      removeBindings: files.filter((_, k) => (n >> k) % 3 === 1),
      putQueue: [{ operationId: `q${n % 5}`, position: step } as never],
      removeQueue: n % 2 === 0 ? [`q${(n + 1) % 5}` as never] : [],
    };
    const copy = cloneDeviceTables(disk.tables);
    const before = tablesBefore(disk.tables, tx);
    store.commit(tx);
    assert.deepEqual(before.state, copy.state);
    for (const file of [...files, "none" as FileId]) {
      assert.deepEqual(before.bindings.get(file), copy.bindings.get(file), `binding ${file}`);
      assert.equal(before.bindings.has(file), copy.bindings.has(file));
    }
    for (let q = 0; q < 6; q += 1) {
      const id = `q${q}` as never;
      assert.deepEqual(before.queue.get(id), copy.queue.get(id));
      assert.equal(before.queue.has(id), copy.queue.has(id));
    }
    assert.equal(before.bindings.size, copy.bindings.size);
    assert.equal(before.queue.size, copy.queue.size);
    assert.throws(() => [...before.bindings], /keyed reads only/);
  }
});

test("the vault before an intent, from the files it touched, answers as a full read", () => {
  const next = numbers(130);
  const files = new CountingMap<VaultPath, { readonly bytes: Uint8Array }>();
  const hashOf = (bytes: Uint8Array) => sha256ContentHash(bytes);
  const pathOf = (n: number) => `v/${n % 17}.md` as VaultPath;
  let compared = 0;
  for (let step = 0; step < 1_500; step += 1) {
    const full = fullVaultBefore(files, hashOf);
    const changes = next() % 5;
    const change = () => {
      for (let k = 0; k < changes; k += 1) {
        const n = next();
        const roll = n % 6;
        if (roll === 0) files.delete(pathOf(n >> 3));
        else if (roll === 1) {
          // A move: the same stored file at another path.
          const stored = files.get(pathOf(n >> 3));
          if (stored !== undefined) {
            files.delete(pathOf(n >> 3));
            files.set(pathOf(n >> 7), stored);
          }
        } else if (roll === 2) {
          // Bytes put back as they were, in a new copy.
          const stored = files.get(pathOf(n >> 3));
          if (stored !== undefined) files.set(pathOf(n >> 3), { bytes: stored.bytes.slice() });
        } else if (roll === 3 && next() % 40 === 0) files.clear();
        else files.set(pathOf(n >> 3), { bytes: utf8Encode(`c${(n >> 9) % 4}`) });
      }
      if (next() % 9 === 0) throw new Error("the intent failed partway");
    };
    let recorded: ReturnType<typeof recordedVaultBefore> | null = null;
    try {
      files.record(change, (touched) => {
        recorded = recordedVaultBefore(files, touched, hashOf);
      });
    } catch {
      // A failed intent is logged as far as it went.
    }
    assert.ok(recorded !== null);
    const partial = recorded as ReturnType<typeof recordedVaultBefore>;
    assert.deepEqual([...partial.removed()], [...full.removed()], `removed after step ${step}`);
    const written = (before: typeof full) =>
      [...before.candidates()]
        .filter(([path, file]) => before.get(path) !== hashOf(file.bytes))
        .map(([path]) => path);
    assert.deepEqual(written(partial), written(full), `written after step ${step}`);
    for (let n = 0; n < 17; n += 1) {
      assert.equal(partial.has(pathOf(n)), full.has(pathOf(n)));
      assert.equal(partial.get(pathOf(n)), full.get(pathOf(n)));
    }
    compared += 1;
  }
  assert.equal(compared, 1_500);
  assert.ok(files instanceof VersionedMap);
});

/**
 * A partial store loss (`lose-device-store-part`) puts a copy of the device's tables back and loses
 * one logical store; the device then commits again into a store made anew. Every checkpoint of a run
 * with the memo must find what a run reading everything afresh finds.
 */
function partialLossRun(checkpointMemo: boolean, lost: "queue" | "bindings" | "items") {
  const run = new ScriptedRun({ checkpointMemo, twin: false });
  const save = (device: "A" | "B", path: string, text: string): ScriptedStep => ({
    kind: "save",
    device,
    path: path as VaultPath,
    content: utf8Encode(text),
    derived: "none",
  });
  run.apply({ kind: "settle" });
  for (let index = 0; index < 4; index += 1)
    run.apply(save("A", `kept/${index}.md`, `kept ${index}`));
  run.apply({ kind: "settle" });
  run.apply({ kind: "crash", node: SERVER_NODE });
  run.apply(save("A", "kept/1.md", "edited while the server is down"));
  run.apply(save("A", "fresh/a.md", "made while the server is down"));
  run.apply({ kind: "settle" });
  run.apply({ kind: "lose-device-store-part", device: "A", store: lost });
  run.apply({ kind: "restart", node: SERVER_NODE });
  run.apply({ kind: "restart", node: "A" });
  run.apply({ kind: "settle" });
  for (let index = 0; index < 3; index += 1) {
    run.apply(save("A", `after/${index}.md`, `after ${index}`));
    run.apply(save("B", `kept/${index}.md`, `from B ${index}`));
  }
  run.apply({ kind: "settle" });
  return { result: run.finish(), run };
}

test("a partial store loss and the commits after it are read alike with and without the memo", () => {
  for (const lost of ["queue", "bindings", "items"] as const) {
    const remembered = partialLossRun(true, lost);
    const fresh = partialLossRun(false, lost);
    assert.deepEqual(remembered.result.violations, fresh.result.violations, `lost ${lost}`);
    assert.equal(remembered.result.finalStateDigest, fresh.result.finalStateDigest, `lost ${lost}`);
    assert.equal(remembered.result.traceDigest, fresh.result.traceDigest, `lost ${lost}`);
    assert.equal(remembered.result.steps, fresh.result.steps, `lost ${lost}`);
    assert.deepEqual(remembered.run.ledger.log, fresh.run.ledger.log, `lost ${lost}`);
    // The memo's rows after the run equal a fresh read of the same disk.
    assert.deepEqual(remembered.run.truth(), fresh.run.truth(), `lost ${lost}`);
    assert.equal(remembered.run.ledger.log.storesDestroyed.length, 1);
  }
});

test("tables put back from a copy are read in full, even once their own count passes the old one", () => {
  const memo = new CheckpointMemo();
  const disk = newDeviceDisk();
  const vault = newVaultDisk();
  const files = Array.from({ length: 11 }, (_, k) => `F${k}`);
  let store = new InMemoryDeviceStore(disk);
  store.commit({ state: state(), putBindings: files.map((f) => binding(f, `${f}.md`, false)) });
  const saved = cloneDeviceTables(disk.tables);
  for (const f of files) store.commit({ putBindings: [binding(f, `${f}.md`, true)] });
  readTrueDevice("A", disk, vault, [], memo);
  // A backup put back, as `restore-device-store` and a partial loss do: the same keys, older rows.
  // Then more commits than the tables held before, each naming one key only.
  disk.tables = cloneDeviceTables(saved);
  store = store.crash();
  for (let k = 0; k < 30; k += 1)
    store.commit({ putBindings: [binding("F0", `moved/${k}.md`, false)] });
  assert.deepEqual(
    readTrueDevice("A", disk, vault, [], memo).bindings,
    readTrueDevice("A", disk, vault, [], NO_MEMO).bindings,
  );
});
