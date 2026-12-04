/** Contents a device sent inside a push, kept together: as durable as one by one, with fewer waits. */
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { type ContentHash, sha256ContentHash, toByteSize } from "@obsidockd/protocol";
import type { ContentBytes } from "@obsidockd/server-core";
import { ContentVerificationError } from "#src/errors.js";
import { NodeStoreIo } from "#src/storage.js";
import { openOnDisk, openSubject, Workspace } from "./support/kit-subject.js";
import { DEVICE, EPOCH, text, VAULT } from "./support/writer.js";

const workspace = new Workspace();
after(() => workspace.end());

const contentOf = (value: string): ContentBytes => {
  const bytes = text(value);
  return { hash: sha256ContentHash(bytes), size: toByteSize(bytes.length), bytes };
};
const FROM = { device: DEVICE, epoch: EPOCH };

/** The call the machine's first `store-content` of a push makes: this content, and those ahead. */
function first(contents: readonly ContentBytes[], from: typeof FROM | undefined = FROM) {
  const [head, ...ahead] = contents as [ContentBytes, ...ContentBytes[]];
  return {
    vault: VAULT,
    hash: head.hash,
    size: head.size,
    source: {
      kind: "bytes" as const,
      bytes: head.bytes,
      ...(from === undefined ? {} : { from }),
      ...(ahead.length === 0 ? {} : { ahead }),
    },
  };
}

/** Writes down every call that changes the disk, in order. */
class Recording extends NodeStoreIo {
  calls: string[] = [];
  override write(name: string, bytes: Uint8Array): void {
    this.calls.push("write");
    super.write(name, bytes);
  }
  override flushFile(name: string): void {
    this.calls.push("flushFile");
    super.flushFile(name);
  }
  override rename(from: string, to: string): void {
    this.calls.push("rename");
    super.rename(from, to);
  }
  override renameOnly(from: string, to: string): void {
    this.calls.push("renameOnly");
    super.renameOnly(from, to);
  }
  override async flushFiles(names: readonly string[]): Promise<void> {
    this.calls.push(`flushFiles ${names.length}`);
    await super.flushFiles(names);
  }
  override async flushNames(names: readonly string[]): Promise<void> {
    this.calls.push(`flushNames ${names.length}`);
    await super.flushNames(names);
  }
}

const finishedUploads = (store: ReturnType<typeof openOnDisk>["store"], hash: ContentHash) =>
  store.openUpload({
    vault: VAULT,
    device: DEVICE,
    epoch: EPOCH,
    hash,
    size: toByteSize(1),
    chunkSize: toByteSize(1),
  });

test("contents kept together are all held, each file flushed before any is recorded", async () => {
  const directory = workspace.directory();
  const io = new Recording(directory);
  const { store } = openSubject(workspace, directory, io);
  const contents = ["one", "two", "three", "two"].map(contentOf);
  io.calls = [];
  const kept = store.storeContent(first(contents));
  assert.ok(kept instanceof Promise, "the store answers when the flushes are done");
  // Nothing is held while the flushes are under way: no record names a file that is not flushed.
  for (const { hash } of contents) assert.equal(store.contentHeld(VAULT, hash), false);
  await kept;
  for (const { hash } of contents) assert.equal(store.contentHeld(VAULT, hash), true);
  // Three contents (one came twice): written, flushed together, renamed, their names flushed together.
  assert.deepEqual(io.calls, [
    "write",
    "write",
    "write",
    "flushFiles 3",
    "renameOnly",
    "renameOnly",
    "renameOnly",
    "flushNames 3",
  ]);
  assert.deepEqual(store.checkContent(VAULT), []);
  // Each is recorded as the device's finished upload, so it has the life of uploaded content.
  for (const { hash } of contents) assert.equal(finishedUploads(store, hash).state, "complete");

  // The machine's own effect for each content now finds it held, and writes nothing.
  io.calls = [];
  for (const content of contents) assert.equal(store.storeContent(first([content])), undefined);
  assert.deepEqual(io.calls, []);
  store.close();

  const again = openOnDisk(workspace, directory).store;
  for (const { hash, size, bytes } of contents) {
    const read = again.readContent({ vault: VAULT, hash, offset: toByteSize(0), length: size });
    assert.deepEqual([...read], [...bytes]);
  }
  again.close();
});

test("bytes that do not match their hash stop the call before anything is written", async () => {
  const directory = workspace.directory();
  const io = new Recording(directory);
  const { store } = openSubject(workspace, directory, io);
  const good = contentOf("good");
  const bad = { ...contentOf("bad"), bytes: text("other") };
  io.calls = [];
  await assert.rejects(
    async () => store.storeContent(first([good, bad])),
    ContentVerificationError,
  );
  assert.deepEqual(io.calls, []);
  assert.equal(store.contentHeld(VAULT, good.hash), false);
  store.close();
});

test("one content alone is kept as it always was, and recorded as the device's upload", () => {
  const directory = workspace.directory();
  const io = new Recording(directory);
  const { store } = openSubject(workspace, directory, io);
  const one = contentOf("alone");
  io.calls = [];
  assert.equal(store.storeContent(first([one])), undefined);
  assert.deepEqual(io.calls, ["write", "flushFile", "rename"]);
  assert.equal(store.contentHeld(VAULT, one.hash), true);
  assert.equal(finishedUploads(store, one.hash).state, "complete");
  store.close();
});

test("a failure of one flush leaves none of the contents recorded, and no temporary file", async () => {
  const directory = workspace.directory();
  const subject = openSubject(workspace, directory, new NodeStoreIo(directory));
  const { store } = subject;
  const contents = ["one", "two", "three"].map(contentOf);
  // The fifth change of the disk: after the three writes, the flush of the second file.
  subject.io.failWriteAfter(4, "EIO");
  await assert.rejects(async () => store.storeContent(first(contents)));
  for (const { hash } of contents) assert.equal(store.contentHeld(VAULT, hash), false);
  store.close();
  const again = openOnDisk(workspace, directory).store;
  for (const { hash } of contents) assert.equal(again.contentHeld(VAULT, hash), false);
  assert.deepEqual(again.checkContent(VAULT), []);
  // Kept again, they are held.
  await again.storeContent(first(contents));
  for (const { hash } of contents) assert.equal(again.contentHeld(VAULT, hash), true);
  again.close();
});
