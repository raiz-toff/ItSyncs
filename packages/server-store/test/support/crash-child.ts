/**
 * A server that works until it is killed. `node crash-child.js <directory> <seed> <points>` commits,
 * stores and applies at random and writes a line for each thing the store said is done. With
 * `points` of 0 or more it kills itself at that write or transaction, and else it waits to be killed.
 */
import { writeSync } from "node:fs";
import {
  type ContentHash,
  operationIdFromBytes,
  sha256,
  toByteSize,
  toChunkIndex,
} from "@obsidockd/protocol";
import { ScriptedPathPolicy } from "@obsidockd/protocol/testing";
import type { Revision } from "@obsidockd/server-core";
import { NodeStoreIo, type StoreIo } from "#src/storage.js";
import { SqliteServerStore } from "#src/store.js";
import { SeededRandom } from "./random.js";
import {
  at,
  DEVICE,
  EPOCH,
  type FileChange,
  headOf,
  liveFiles,
  openVault,
  putContent,
  text,
  transactionFor,
  VAULT,
} from "./writer.js";

const [directory, seedText, pointsText] = process.argv.slice(2) as [string, string, string];
const random = new SeededRandom(Number(seedText));
let pointsLeft = Number(pointsText);

/** The process ends inside the call, as a power cut to the process would end it. */
function point(): void {
  if (pointsLeft < 0) return;
  if (pointsLeft-- > 0) return;
  process.kill(process.pid, "SIGKILL");
  for (;;);
}

const say = (line: string): void => {
  writeSync(1, `${line}\n`);
};

/** A point before each call that changes the disk. */
function pointed(io: StoreIo): StoreIo {
  const before =
    <A extends unknown[], R>(call: (...args: A) => R) =>
    (...args: A): R => {
      point();
      return call(...args);
    };
  return {
    kind: (name) => io.kind(name),
    size: (name) => io.size(name),
    stamp: (name) => io.stamp(name),
    identity: (name) => io.identity(name),
    list: (name) => io.list(name),
    digest: (name) => io.digest(name),
    readRange: (name, offset, length) => io.readRange(name, offset, length),
    mkdir: before((name) => io.mkdir(name)),
    removeDirectory: before((name) => io.removeDirectory(name)),
    write: before((name, bytes) => io.write(name, bytes)),
    join: before((parts, to, bytes, after) => io.join(parts, to, bytes, after)),
    rename: before((from, to) => io.rename(from, to)),
    remove: before((name) => io.remove(name)),
    flushFile: before((name) => io.flushFile(name)),
    flushDirectory: before((name) => io.flushDirectory(name)),
    // The flushes asked for together: a point before each batch, and one after it, where every file
    // of the batch is flushed and none is recorded yet.
    flushFiles: async (names) => {
      point();
      await io.flushFiles?.(names);
      point();
    },
    renameOnly: before((from, to) => io.renameOnly?.(from, to)),
    flushNames: async (names) => {
      point();
      await io.flushNames?.(names);
      point();
    },
  };
}

const store = SqliteServerStore.open({
  directory,
  paths: new ScriptedPathPolicy(),
  io: pointed(new NodeStoreIo(directory)),
  diskSpace: () => ({ free: 2 ** 40, total: 2 ** 41 }),
  transactionPoint: point,
});
if (store.loadBoot().vaults.length === 0) openVault(store);
say("ready");

const FOLDERS = ["", "notes/", "notes/deep/", "topic/"];
const newPath = (): string => `${random.pick(FOLDERS)}${random.pick(["a", "b", "c", "d", "e"])}`;
const content = (): Uint8Array =>
  text(`${random.below(1_000_000)} `.repeat(1 + random.below(random.pick([2, 400, 20_000]))));

const conflicts = (one: string, other: string): boolean =>
  one === other || one.startsWith(`${other}/`) || other.startsWith(`${one}/`);

/** A create, an edit, a move, a delete, or a move of several files at once, some of them in a ring. */
function chooseChanges(): readonly FileChange[] {
  const live = liveFiles(store);
  const files = [...live.values()];
  const taken = (path: string, except: readonly Revision[]): boolean =>
    files.some((file) => !except.includes(file) && conflicts(file.path, path));
  const choice = random.below(10);
  if (files.length > 1 && choice === 0) {
    const ring = random.shuffled(files).slice(0, 2 + random.below(3));
    return ring.map((before, index) => ({
      before,
      to: (ring[(index + 1) % ring.length] as Revision).path,
      hash: before.contentHash,
      size: before.size,
    }));
  }
  const file = files.length > 0 ? random.pick(files) : null;
  if (file !== null && choice <= 2) {
    const path = newPath();
    if (path !== file.path && !taken(path, [file])) {
      return [{ before: file, to: at(path), hash: file.contentHash, size: file.size }];
    }
  }
  if (file !== null && choice === 3) {
    return [{ before: file, to: null, hash: file.contentHash, size: file.size }];
  }
  const bytes = content();
  const hash = putContent(store, bytes);
  say(`blob ${hash}`);
  if (file !== null && choice <= 6) {
    return [{ before: file, to: file.path, hash, size: bytes.length }];
  }
  const path = newPath();
  if (!taken(path, [])) return [{ before: null, to: at(path), hash, size: bytes.length }];
  return file === null ? [] : [{ before: file, to: file.path, hash, size: bytes.length }];
}

/** Commits once. A flushed commit is said at once. A grouped one answers its line for after the flush. */
function commitOnce(durability: "flushed" | "grouped" = "flushed"): string | null {
  const changes = chooseChanges();
  if (changes.length === 0) return null;
  const id = sha256(text(`${seedText}-${headOf(store)}-${random.below(2 ** 30)}`)).slice(0, 16);
  const operationId = operationIdFromBytes(id);
  const transaction = transactionFor(store, changes, operationId);
  const result = store.commit(transaction, durability);
  if (typeof result !== "object") throw new Error(`refused: ${result}`);
  const line = `commit ${transaction.entry?.seq} ${operationId}`;
  if (durability === "flushed") say(line);
  return durability === "flushed" ? null : line;
}

/**
 * Several commits in a group, as a large push makes them: each is in force at once and none is
 * promised before the one flush. A change of the plain files in between flushes them first.
 */
function commitGroup(): void {
  const kept: string[] = [];
  const sayKept = (): void => {
    for (const line of kept.splice(0)) say(line);
  };
  for (let left = 2 + random.below(12); left > 0; left--) {
    const line = commitOnce("grouped");
    if (line !== null) kept.push(line);
    if (!store.unflushed) throw new Error("a grouped commit left nothing to flush");
    if (random.below(8) === 0) {
      applySome();
      if (store.unflushed) throw new Error("a plain file was written before the flush");
      sayKept();
    }
  }
  store.flush();
  if (store.unflushed) throw new Error("the flush left something to flush");
  sayKept();
}

function applySome(): void {
  for (const step of store.readPending(VAULT).slice(0, 1 + random.below(4))) {
    const result = store.applyPlainFile(step);
    if (result.kind === "failed") throw new Error(`${result.cause} at ${step.toPath}`);
    if (result.kind === "applied") say(`applied ${step.seq} ${step.ordinal} ${step.fileId}`);
  }
}

function uploadSome(): void {
  const bytes = text(`upload ${random.below(6)} `.repeat(40));
  const chunkSize = 64;
  const hash: ContentHash = `sha256:${Buffer.from(sha256(bytes)).toString("hex")}` as ContentHash;
  const key = { vault: VAULT, device: DEVICE, epoch: EPOCH, hash };
  const status = store.openUpload({
    ...key,
    size: toByteSize(bytes.length),
    chunkSize: toByteSize(chunkSize),
  });
  if (status.state === "complete") return;
  for (let index = 0; index * chunkSize < bytes.length; index++) {
    if (status.receivedChunks.some((received) => received === index)) continue;
    const chunk = bytes.subarray(index * chunkSize, (index + 1) * chunkSize);
    const chunkHash = `sha256:${Buffer.from(sha256(chunk)).toString("hex")}` as ContentHash;
    const put = store.putChunk({ ...key, index: toChunkIndex(index), chunkHash, bytes: chunk });
    if (!put.accepted) throw new Error("a good chunk was refused");
    say(put.state === "complete" ? `blob ${hash}` : `chunk ${hash} ${index} ${bytes.length}`);
    if (random.below(4) === 0) return;
  }
}

/** Contents a device sent inside a push: kept together, and promised once the call has returned. */
async function inlineSome(): Promise<void> {
  const contents = Array.from({ length: 2 + random.below(8) }, () => {
    const bytes = text(`inline ${random.below(40)} `.repeat(1 + random.below(30)));
    const hash: ContentHash = `sha256:${Buffer.from(sha256(bytes)).toString("hex")}` as ContentHash;
    return { hash, size: toByteSize(bytes.length), bytes };
  });
  const [head, ...ahead] = contents as [(typeof contents)[number], ...typeof contents];
  await store.storeContent({
    vault: VAULT,
    hash: head.hash,
    size: head.size,
    source: { kind: "bytes", bytes: head.bytes, from: { device: DEVICE, epoch: EPOCH }, ahead },
  });
  for (const { hash } of contents) say(`blob ${hash}`);
}

for (;;) {
  const choice = random.below(11);
  if (choice < 3) commitOnce();
  else if (choice < 5) commitGroup();
  else if (choice < 9) applySome();
  else if (choice < 10) uploadSome();
  else await inlineSome();
}
