/**
 * The server store double's table indexes answer exactly as the scans they replace (T262): the
 * same rows in the same order, over random tables, and again after a table is edited in place by
 * hand to a different size.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { File, PendingPlainChange } from "#src/ports/index.js";
import {
  blobNameFor,
  byApplyOrder,
  liveCopies,
  liveFilesAt,
  liveFilesWithKey,
  pendingChangesOf,
  plainChangesAt,
  plainChangesOf,
} from "#src/testing/table-indexes.js";

function numbers(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
}

const textOrder = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const PATHS = ["a", "a/b", "a/b/c.md", "a/bc.md", "a/b.md", "ab", "ab/c.md", "x/y/z.md", "x", ""];

function isAncestor(ancestor: string, descendant: string): boolean {
  return descendant.startsWith(`${ancestor}/`);
}
function conflict(a: string, b: string): boolean {
  return a === b || isAncestor(a, b) || isAncestor(b, a);
}

function randomFiles(next: () => number, count: number): Map<string, File> {
  const files = new Map<string, File>();
  for (let n = 0; n < count; n += 1) {
    const vaultId = next() % 4 === 0 ? "v2" : "v1";
    const fileId = `F${next() % 500}`;
    const path = PATHS[next() % PATHS.length] as string;
    const copy = next() % 5 === 0;
    files.set(`${vaultId}\u0000${fileId}`, {
      vaultId,
      fileId,
      path,
      canonicalKey: path.toLowerCase().slice(0, 3),
      state: next() % 4 === 0 ? "deleted" : "live",
      conflictCopyOf: copy ? { fileId: `F${next() % 50}`, canonicalKey: PATHS[next() % 4] } : null,
    } as never);
  }
  return files;
}

test("live files at keys and paths, copies and files at a key equal a scan of every file", () => {
  const next = numbers(59);
  for (let round = 0; round < 200; round += 1) {
    const files = randomFiles(next, next() % 60);
    for (let query = 0; query < 10; query += 1) {
      const vault = next() % 3 === 0 ? "v2" : "v1";
      const keys = PATHS.filter(() => next() % 6 === 0).map((p) => p.slice(0, 3));
      const paths = PATHS.filter(() => next() % 5 === 0);
      const scanned = [...files.values()]
        .filter(
          (f) =>
            f.vaultId === vault &&
            f.state === "live" &&
            (keys.includes(f.canonicalKey) || paths.some((p) => conflict(p, f.path))),
        )
        .sort((a, b) => textOrder(a.fileId, b.fileId));
      assert.deepEqual(liveFilesAt(files, vault, keys, paths), scanned);
      const of = next() % 2 === 0 ? `F${next() % 50}` : undefined;
      const at = next() % 2 === 0 ? PATHS[next() % 4] : undefined;
      if (of !== undefined || at !== undefined) {
        const copies = [...files.values()]
          .filter((f) => {
            const made = f.conflictCopyOf;
            return (
              f.vaultId === vault &&
              f.state === "live" &&
              made !== null &&
              (made.fileId === of || made.canonicalKey === at)
            );
          })
          .sort((a, b) => textOrder(a.fileId, b.fileId));
        assert.deepEqual(liveCopies(files, vault, of, at), copies);
      }
      const key = (PATHS[next() % PATHS.length] as string).slice(0, 3);
      assert.deepEqual(
        new Set(liveFilesWithKey(files, vault, key)),
        new Set(
          [...files.values()].filter(
            (f) => f.vaultId === vault && f.state === "live" && f.canonicalKey === key,
          ),
        ),
      );
    }
    // A table edited in place by hand to another size is indexed again.
    files.set("v1\u0000Fnew", {
      vaultId: "v1",
      fileId: "Fnew",
      path: "a/b/new.md",
      canonicalKey: "new",
      state: "live",
      conflictCopyOf: null,
    } as never);
    assert.ok(liveFilesAt(files, "v1", [], ["a"]).some((f) => f.fileId === "Fnew"));
  }
});

test("plain-file changes by vault, still pending, and at paths equal a scan and sort", () => {
  const next = numbers(14);
  for (let round = 0; round < 200; round += 1) {
    const table = new Map<string, PendingPlainChange>();
    const count = next() % 50;
    for (let n = 0; n < count; n += 1) {
      const change = {
        vaultId: next() % 4 === 0 ? "v2" : "v1",
        seq: BigInt(next() % 20),
        fileId: `F${next() % 9}`,
        ordinal: next() % 3,
        action: "write",
        fromPath: next() % 3 === 0 ? null : (PATHS[next() % PATHS.length] as string),
        toPath: next() % 4 === 0 ? null : (PATHS[next() % PATHS.length] as string),
        contentHash: null,
        state: next() % 3 === 0 ? "pending" : "applied",
        preservedDiskHashes: [],
      } as never as PendingPlainChange;
      table.set(
        `${change.vaultId}\u0000${change.seq}\u0000${change.fileId}\u0000${change.ordinal}`,
        change,
      );
    }
    for (const vault of ["v1", "v2", "v3"]) {
      const all = [...table.values()].filter((c) => c.vaultId === vault).sort(byApplyOrder);
      assert.deepEqual(plainChangesOf(table, vault), all);
      assert.deepEqual(
        pendingChangesOf(table, vault),
        all.filter((c) => c.state === "pending"),
      );
      const at = PATHS.filter(() => next() % 4 === 0);
      assert.deepEqual(
        plainChangesAt(table, vault, at),
        all.filter((c) => at.some((p) => p === c.fromPath || p === c.toPath)),
      );
    }
  }
});

test("the name a hash's bytes are held under is the first a scan of the blob table finds", () => {
  const next = numbers(3);
  for (let round = 0; round < 300; round += 1) {
    const blobs = new Map<string, Uint8Array>();
    const count = next() % 30;
    for (let n = 0; n < count; n += 1) {
      const parts = Array.from({ length: (next() % 3) + 1 }, () => `h${next() % 6}`);
      blobs.set(parts.join("\u0000"), new Uint8Array(0));
    }
    for (const hash of ["h0", "h1", "h2", "h3", "h4", "h5", "h9", "h1\u0000h2", ""]) {
      const scanned = [...blobs.keys()].find((name) => name.endsWith(`\u0000${hash}`));
      assert.equal(blobNameFor(blobs, hash), scanned, `hash ${JSON.stringify(hash)}`);
    }
  }
});
