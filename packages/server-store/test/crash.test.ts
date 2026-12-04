/** A server killed at random points, and what it finds when it starts again (rules 1, 2, 12, 15, 17). */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  type ContentHash,
  type OperationId,
  type Seq,
  sha256ContentHash,
  toByteSize,
  toSafeCount,
  toSeq,
} from "@obsidockd/protocol";
import type { SqliteServerStore } from "#src/store.js";
import { openOnDisk, Workspace } from "./support/kit-subject.js";
import { SeededRandom } from "./support/random.js";
import {
  DEVICE,
  EPOCH,
  headOf,
  holdOf,
  lineageOf,
  liveFiles,
  settle,
  VAULT,
} from "./support/writer.js";

/** Raise it for a longer run, such as `ITSYNCS_CRASHES=2000`. */
const CRASHES = Number(process.env.ITSYNCS_CRASHES ?? 200);
const SEED = Number(process.env.ITSYNCS_CRASH_SEED ?? 1);
/** A directory lives through this many crashes before a new one starts. */
const CRASHES_A_DIRECTORY = 20;
const MOST_POINTS = 260;

const CHILD = fileURLToPath(new URL("./support/crash-child.js", import.meta.url));
const workspace = new Workspace();
after(() => workspace.end());

/** What the killed server had said was done. */
interface Promised {
  readonly commits: Map<Seq, OperationId>;
  readonly applied: Set<string>;
  readonly blobs: Set<ContentHash>;
  readonly chunks: Map<ContentHash, { readonly size: number; readonly indexes: Set<number> }>;
}

function note(line: string, promised: Promised): void {
  const [kind, first, second, third] = line.split(" ") as [string, string, string, string];
  if (kind === "commit") promised.commits.set(toSeq(BigInt(first)), second as OperationId);
  if (kind === "applied") promised.applied.add(`${first} ${second} ${third}`);
  if (kind === "blob") promised.blobs.add(first as ContentHash);
  if (kind === "chunk") {
    const hash = first as ContentHash;
    const known = promised.chunks.get(hash) ?? { size: Number(third), indexes: new Set<number>() };
    known.indexes.add(Number(second));
    promised.chunks.set(hash, known);
  }
}

/** Runs a server until it is dead, and returns how it ended. */
async function runUntilKilled(
  directory: string,
  seed: number,
  random: SeededRandom,
  promised: Promised,
): Promise<void> {
  // Half are killed from outside at a random time. Half kill themselves at a random write.
  const outside = random.below(2) === 0;
  const points = outside ? -1 : random.below(MOST_POINTS);
  const child = spawn(process.execPath, [CHILD, directory, `${seed}`, `${points}`], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, NODE_NO_WARNINGS: "1" },
  });
  let buffered = "";
  let errors = "";
  let killAt: Promise<void> | null = null;
  child.stderr.on("data", (piece: Buffer) => {
    errors += piece.toString();
  });
  child.stdout.on("data", (piece: Buffer) => {
    buffered += piece.toString();
    const lines = buffered.split("\n");
    buffered = lines.pop() as string;
    for (const line of lines) note(line, promised);
    if (outside && killAt === null && lines.includes("ready")) {
      killAt = delay(random.below(120)).then(() => {
        child.kill("SIGKILL");
      });
    }
  });
  const [code] = await new Promise<[number | null]>((resolve) => {
    child.once("close", (exit) => resolve([exit]));
  });
  // A server that failed on its own, and was not killed, says why.
  assert.ok(errors === "" && code !== 0, `the server failed (${code}): ${errors}`);
}

function readWhole(store: SqliteServerStore, hash: ContentHash, size: number): Uint8Array {
  return store.readContent({
    vault: VAULT,
    hash,
    offset: toByteSize(0),
    length: toByteSize(size),
  });
}

/** Every record of every entry is there, and nothing of an entry that is not. */
function assertNoHalfCommit(store: SqliteServerStore, promised: Promised): void {
  const boot = store.loadBoot();
  const vault = boot.vaults.find((known) => known.vaultId === VAULT);
  if (vault === undefined) {
    assert.equal(promised.commits.size, 0, "a promised commit is gone with its vault");
    return;
  }
  const page = store.readPage({
    vault: VAULT,
    after: toSeq(0n),
    memberOffset: null,
    pageSize: toSafeCount(1_000_000),
  });
  assert.equal(vault.entryCount, page.entries.length, "the entry count");
  assert.equal(vault.nextSeq, vault.head + 1n, "the next sequence");
  assert.equal(page.entries.at(-1)?.seq ?? 0n, vault.head, "the head is the last entry");
  for (const [seq, operation] of promised.commits) {
    const entry = page.entries.find((known) => known.seq === seq);
    assert.equal(entry?.operationId, operation, `the promised commit at ${seq}`);
  }
  for (const [index, entry] of page.entries.entries()) {
    assert.equal(entry.seq, BigInt(index + 1), "no sequence is missing");
    assertWhole(store, entry.seq, entry.operationId, true, entry.revisions.length);
  }
  assertWhole(store, toSeq(vault.head + 1n), null, false, 0);
  const device = store.readDeviceStates(VAULT)[0];
  assert.equal(device?.device.lastCounter ?? 0n, vault.head, "the device moved with the journal");
}

function assertWhole(
  store: SqliteServerStore,
  seq: Seq,
  operationId: OperationId | null,
  there: boolean,
  revisions: number,
): void {
  const facts = store.readRequestFacts({
    vault: VAULT,
    device: DEVICE,
    epochs: [],
    lineages: [lineageOf(seq)],
    positions: [seq],
    coldStartId: null,
  });
  assert.equal(facts.lineageRecords.length === 1, there, `the lineage of ${seq}`);
  assert.equal(facts.positionRecords.length === 1, there, `the position of ${seq}`);
  const op = store.readOpFacts({
    vault: VAULT,
    operationId: operationId ?? ("none" as OperationId),
    file: null,
    revisions: [],
    paths: [],
    canonicalKeys: [],
    hashes: [],
    holdIds: [holdOf(seq)],
    ...(operationId === null ? {} : { operationRevisions: [operationId] }),
  });
  assert.equal(op.holds.length === 1, there, `the hold of ${seq}`);
  if (operationId === null) return;
  assert.equal(op.operation?.operationId, operationId, `the operation of ${seq}`);
  assert.equal(op.operationRevisions?.length, revisions, `the revisions of ${seq}`);
  for (const revision of op.operationRevisions ?? []) {
    assert.ok(store.contentHeld(VAULT, revision.contentHash), `the content of ${seq}`);
  }
}

function assertPromisedContent(store: SqliteServerStore, promised: Promised): void {
  for (const hash of promised.blobs) assert.ok(store.contentHeld(VAULT, hash), `${hash} is held`);
  for (const [hash, { size, indexes }] of promised.chunks) {
    const status = store.openUpload({
      vault: VAULT,
      device: DEVICE,
      epoch: EPOCH,
      hash,
      size: toByteSize(size),
      chunkSize: toByteSize(64),
    });
    if (status.state === "complete") continue;
    for (const index of indexes) {
      assert.ok(
        status.receivedChunks.some((received) => received === index),
        `chunk ${index} of ${hash} is received`,
      );
    }
  }
}

function filesBelow(directory: string, inside = ""): string[] {
  return readdirSync(path.join(directory, inside), { withFileTypes: true }).flatMap((entry) => {
    const name = inside === "" ? entry.name : `${inside}/${entry.name}`;
    return entry.isDirectory() ? filesBelow(directory, name) : [name];
  });
}

/** The plain tree holds exactly the live files, and nothing is left of the steps that made it. */
function assertTreeAgrees(store: SqliteServerStore, directory: string, promised: Promised): void {
  const pending = store.readPending(VAULT).map((c) => `${c.seq} ${c.ordinal} ${c.fileId}`);
  for (const step of pending) assert.ok(!promised.applied.has(step), `${step} stays applied`);
  settle(store);
  const live = liveFiles(store);
  const root = path.join(directory, "vaults", VAULT);
  const found = headOf(store) === 0n ? [] : filesBelow(path.join(directory, "vaults"), VAULT);
  const expected = [...live.keys()].map((name) => `${VAULT}/${name}`).sort();
  assert.deepEqual([...found].sort(), expected, `the files below ${root}`);
  for (const revision of live.values()) {
    const bytes = readWhole(store, revision.contentHash, revision.size);
    assert.equal(sha256ContentHash(bytes), revision.contentHash, "the blob's bytes");
  }
  assert.deepEqual(store.scanDisk(VAULT), [], "the disk check finds no difference");
  assert.deepEqual(filesBelow(path.join(directory, "vaults")).sort(), expected, "nothing is left");
  assert.deepEqual(
    filesBelow(path.join(directory, "blobs")).filter((name) => name.startsWith(".tmp/")),
    [],
    "no temporary blob is left",
  );
  assert.deepEqual(store.checkContent(VAULT), [], "every blob holds its bytes");
}

test(`a server killed ${CRASHES} times leaves no half commit and loses nothing it promised`, async () => {
  const random = new SeededRandom(SEED);
  let directory = "";
  let promised: Promised | null = null;
  let commits = 0;
  let applied = 0;
  for (let crash = 0; crash < CRASHES; crash++) {
    if (promised === null || crash % CRASHES_A_DIRECTORY === 0) {
      directory = workspace.directory();
      promised = {
        commits: new Map(),
        applied: new Set(),
        blobs: new Set(),
        chunks: new Map(),
      };
    }
    const before = promised.commits.size;
    const appliedBefore = promised.applied.size;
    const seed = SEED * 100_000 + crash;
    await runUntilKilled(directory, seed, random, promised);
    commits += promised.commits.size - before;
    applied += promised.applied.size - appliedBefore;
    try {
      const { store } = openOnDisk(workspace, directory);
      assertNoHalfCommit(store, promised);
      assertPromisedContent(store, promised);
      // Sometimes the next server starts over unfinished steps of the one before.
      if (random.below(3) > 0) assertTreeAgrees(store, directory, promised);
      store.close();
    } catch (error) {
      throw new Error(`after crash ${crash} of seed ${SEED}: ${(error as Error).message}`, {
        cause: error,
      });
    }
  }
  assert.ok(commits > CRASHES, `${commits} commits were promised`);
  assert.ok(applied > CRASHES / 2, `${applied} steps were promised`);
  console.log(`# ${CRASHES} crashes, ${commits} promised commits, ${applied} promised steps`);
});
