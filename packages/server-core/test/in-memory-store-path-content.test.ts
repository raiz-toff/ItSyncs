/**
 * The in-memory store double, `store-content` from a plain path (seeds 832 and 898 at full length,
 * 2026-11-23): two disk-watcher changes at one path in a row, and the user writes the path again
 * before the first change's `store-content` runs. The first change was reported with the bytes read
 * then, so the store stores those bytes, verified against their hash, instead of throwing. Bytes the
 * path never held under that hash are still refused.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type ByteSize,
  sha256ContentHash,
  utf8Encode,
  type VaultId,
  type VaultPath,
} from "@obsidockd/protocol";
import { ContentVerificationError, type InMemoryServerStore } from "#src/testing/index.js";
import { Harness } from "./support/harness.js";

const VAULT = "vault-1" as VaultId;
const PATH = "inbox.md" as VaultPath;

function storeFrom(store: InMemoryServerStore, bytes: Uint8Array): void {
  store.storeContent({
    vault: VAULT,
    hash: sha256ContentHash(bytes),
    size: bytes.length as ByteSize,
    source: { kind: "disk", path: PATH },
  });
}

test("store-content keeps the bytes a disk change was reported with, though the path changed since", () => {
  const store = new Harness().store;
  const first = utf8Encode("first write");
  store.userWrite(VAULT, PATH, first);
  store.userWrite(VAULT, PATH, utf8Encode("second write"));
  storeFrom(store, first);
  assert.ok(store.contentHeld(VAULT, sha256ContentHash(first)));
});

test("store-content of the bytes now at the path is unchanged", () => {
  const store = new Harness().store;
  const now = utf8Encode("now");
  store.userWrite(VAULT, PATH, now);
  storeFrom(store, now);
  assert.ok(store.contentHeld(VAULT, sha256ContentHash(now)));
});

test("still refused: bytes the path never held", () => {
  const store = new Harness().store;
  store.userWrite(VAULT, PATH, utf8Encode("on disk"));
  assert.throws(() => storeFrom(store, utf8Encode("never written")), ContentVerificationError);
});
