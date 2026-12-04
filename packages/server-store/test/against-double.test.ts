/** Random work on the store and on the core's own double, which must answer every read alike. */
import assert from "node:assert/strict";
import { after, test } from "node:test";
import {
  type CanonicalKey,
  type FileId,
  sha256ContentHash,
  toByteSize,
  toSafeCount,
  toSeq,
  toServerTimeMs,
} from "@obsidockd/protocol";
import type {
  CommitTransaction,
  DiskFinding,
  DiskFindingRecord,
  OpFactsQuery,
  RestoreJobId,
  Revision,
  UndoPointId,
} from "@obsidockd/server-core";
import { InMemoryServerStore } from "@obsidockd/server-core/testing";
import { deriveFindingId } from "#src/commit.js";
import { openOnDisk, type Subject, Workspace } from "./support/kit-subject.js";
import { SeededRandom } from "./support/random.js";
import {
  at,
  checkOf,
  DEVICE,
  EPOCH,
  type FileChange,
  headOf,
  holdOf,
  lineageOf,
  liveFiles,
  nextOperation,
  openVault,
  text,
  transactionFor,
  VAULT,
} from "./support/writer.js";

const SEEDS = Number(process.env.ITSYNCS_DOUBLE_SEEDS ?? 30);
const STEPS = 60;
const PATHS = ["a", "b", "topic", "topic/x", "topic/y", "notes/deep/z"].map(at);
const CONTENTS = ["", "one", "two", "three", "four"].map(text);
const HASHES = CONTENTS.map(sha256ContentHash);

const workspace = new Workspace();
after(() => workspace.end());

const conflicts = (a: string, b: string): boolean =>
  a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);

class Pair {
  real: Subject;
  double: InMemoryServerStore;
  readonly #random: SeededRandom;
  #points = 0;

  constructor(seed: number) {
    this.#random = new SeededRandom(seed);
    this.real = openOnDisk(workspace);
    this.double = new InMemoryServerStore({ meta: this.real.store.loadBoot().meta, nowMs: 0 });
    openVault(this.real.store);
    openVault(this.double);
  }

  /** Commits the same transaction to both. */
  commit(transaction: CommitTransaction): void {
    assert.deepEqual(
      this.real.store.commit(transaction),
      this.double.commit(transaction),
      "commit",
    );
  }

  #store(index: number): void {
    const bytes = CONTENTS[index] as Uint8Array;
    const hash = HASHES[index] as (typeof HASHES)[number];
    const size = toByteSize(bytes.length);
    const command = { vault: VAULT, hash, size, source: { kind: "bytes" as const, bytes } };
    this.real.store.storeContent(command);
    this.double.storeContent(command);
  }

  #commitFiles(): void {
    const random = this.#random;
    const live = liveFiles(this.real.store);
    const files = [...live.values()];
    const index = random.below(CONTENTS.length);
    const hash = HASHES[index] as (typeof HASHES)[number];
    const size = (CONTENTS[index] as Uint8Array).length;
    // One time in eight the content was never stored, and both must refuse.
    if (random.below(8) > 0) this.#store(index);
    const path = random.pick(PATHS);
    const changes: FileChange[] = [];
    const file = files.length > 0 ? random.pick(files) : null;
    const choice = random.below(6);
    if (file !== null && choice === 0) {
      changes.push({ before: file, to: null, hash: file.contentHash, size: file.size });
    } else if (file !== null && choice === 1) {
      changes.push({ before: file, to: file.path, hash, size });
    } else if (file !== null && choice === 2) {
      const free = !files.some((other) => other !== file && conflicts(other.path, path));
      if (free) changes.push({ before: file, to: path, hash: file.contentHash, size: file.size });
    } else if (files.length > 1 && choice === 3) {
      const [a, b] = random.shuffled(files) as [Revision, Revision];
      changes.push(
        { before: a, to: b.path, hash: a.contentHash, size: a.size },
        { before: b, to: a.path, hash: b.contentHash, size: b.size },
      );
    } else if (!files.some((other) => conflicts(other.path, path))) {
      changes.push({ before: null, to: path, hash, size });
    }
    if (changes.length === 0) return;
    const transaction = transactionFor(this.real.store, changes, nextOperation());
    const pins = random.below(6) === 0 ? [hash] : [];
    const wrong = random.below(12) === 0;
    const expect = wrong
      ? { ...transaction.expect, head: toSeq(transaction.expect.head + 1n) }
      : transaction.expect;
    this.commit({ ...transaction, expect, pins });
  }

  #apply(): void {
    const pending = this.real.store.readPending(VAULT);
    assert.deepEqual(pending, this.double.readPending(VAULT), "pending");
    for (const step of pending) {
      const result = this.real.store.applyPlainFile(step);
      const expected = this.double.applyPlainFile(step);
      assert.deepEqual(result, expected, `${step.action} ${step.fromPath} ${step.toPath}`);
    }
  }

  #userChange(): void {
    const random = this.#random;
    const path = random.pick(PATHS);
    const others = this.double.plainPaths(VAULT).filter((other) => other !== path);
    if (random.below(3) === 0) {
      this.real.diskRemove(VAULT, path);
      this.double.userRemove(VAULT, path);
    } else if (!others.some((other) => conflicts(other, path))) {
      const bytes = random.pick(CONTENTS);
      this.real.diskWrite(VAULT, path, bytes);
      this.double.userWrite(VAULT, path, bytes);
    }
  }

  #scan(): void {
    const found = this.real.store.scanDisk(VAULT);
    assert.deepEqual(found, this.double.scanDisk(VAULT), "findings");
    const records = found.flatMap((finding) => this.#recordOf(finding));
    const preserveDisk = found.flatMap((finding) =>
      "hash" in finding && this.#random.below(2) === 0
        ? [{ path: finding.path, hash: finding.hash }]
        : [],
    );
    const ended = this.real.store
      .findingRecords(VAULT)
      .filter(() => this.#random.below(4) === 0)
      .map((record) => ({ ...record, state: "resolved" as const }));
    this.commit({
      vault: VAULT,
      expect: { head: headOf(this.real.store), files: [] },
      findings: [...ended, ...records],
      preserveDisk,
    });
  }

  #recordOf(finding: DiskFinding): DiskFindingRecord[] {
    const hash = "hash" in finding ? finding.hash : null;
    if (hash !== null) {
      const index = HASHES.indexOf(hash);
      this.#store(index);
    }
    return [
      {
        findingId: deriveFindingId(VAULT, finding.path, finding.category, hash, 1),
        occurrence: toSafeCount(1),
        vaultId: VAULT,
        category: finding.category,
        path: finding.path,
        fileId: "file" in finding ? finding.file : null,
        contentHash: hash,
        baseRevision: null,
        unavailableReason: null,
        state: this.#random.pick(["held", "flagged"] as const),
        foundAt: toServerTimeMs(1),
      },
    ];
  }

  #undoPoint(): void {
    const seq = headOf(this.real.store);
    const position = { seq, check: checkOf(seq), epoch: EPOCH, tag: "" as never };
    this.commit({
      vault: VAULT,
      expect: { head: seq, files: [] },
      undoPoints: [
        {
          undoPointId: `undo-${this.#points}` as UndoPointId,
          vaultId: VAULT,
          position,
          restorePosition: position,
          restoreJobId: `job-${this.#points}` as RestoreJobId,
          createdAt: toServerTimeMs(1),
        },
      ],
      removeUndoPoints:
        this.#random.below(2) === 0 ? [`undo-${this.#points - 1}` as UndoPointId] : [],
      jobs: [
        {
          jobId: `job-${this.#points}` as RestoreJobId,
          kind: "restore",
          vaultId: VAULT,
          undoPointId: `undo-${this.#points}` as UndoPointId,
          nextFile: null,
          state: this.#random.pick(["running", "finished"] as const),
          listed: [],
        },
      ],
    });
    this.#points++;
  }

  #retain(): void {
    const { retention } = this.real.store;
    const head = headOf(this.real.store);
    const floor = toSeq(head - BigInt(this.#random.below(Number(head) + 1)));
    const choice = this.#random.below(4);
    if (choice === 0) assert.equal(retention.compact(VAULT), this.double.compact(VAULT), "compact");
    if (choice === 1 && floor >= this.real.store.retentionFloor(VAULT)) {
      retention.setFloor(VAULT, floor);
      this.double.setRetentionFloor(VAULT, floor);
    }
    if (choice === 2) {
      const hash = this.#random.pick(HASHES);
      const released = retention.releaseContent(VAULT, hash);
      assert.equal(released, this.double.releaseContent(VAULT, hash), "release");
    }
    if (choice === 3) {
      retention.prunePositionsBelow(VAULT, floor);
      this.double.prunePositionsBelow(VAULT, floor);
    }
  }

  #restart(): void {
    this.real = this.real.reopen();
    this.double = this.double.crash();
  }

  step(): void {
    const choice = this.#random.below(20);
    if (choice < 7) this.#commitFiles();
    else if (choice < 11) this.#apply();
    else if (choice < 14) this.#userChange();
    else if (choice < 16) this.#scan();
    else if (choice < 17) this.#undoPoint();
    else if (choice < 19) this.#retain();
    else this.#restart();
  }

  /** Every read, each asked of both. */
  compare(): void {
    const { real, double } = this;
    const { store } = real;
    const head = headOf(store);
    const seqs = Array.from({ length: Number(head) + 2 }, (_, index) => toSeq(BigInt(index)));
    assert.deepEqual(store.loadBoot(), double.loadBoot(), "boot");
    const request = {
      vault: VAULT,
      device: DEVICE,
      epochs: store.loadBoot().epochs.map((record) => record.epoch),
      lineages: seqs.map(lineageOf),
      positions: seqs,
      coldStartId: null,
    };
    assert.deepEqual(store.readRequestFacts(request), double.readRequestFacts(request), "request");
    assert.deepEqual(store.readDeviceStates(VAULT), double.readDeviceStates(VAULT), "devices");
    assert.deepEqual(store.restoreJobs(VAULT), double.restoreJobs(VAULT), "jobs");
    assert.deepEqual(store.findingRecords(VAULT), double.findingRecords(VAULT), "findings");
    const random = this.#random;
    const pageSize = toSafeCount(1 + random.below(4));
    const after = random.pick(seqs);
    for (const memberOffset of [null, toSafeCount(0), toSafeCount(1)]) {
      const page = { vault: VAULT, after, memberOffset, pageSize };
      assert.deepEqual(store.readPage(page), double.readPage(page), "page");
    }
    const snapshot = random.pick([null, ...seqs]);
    const manifest = { vault: VAULT, snapshot, pageToken: null, pageSize };
    const first = store.readManifest(manifest);
    assert.deepEqual(first, double.readManifest(manifest), "manifest");
    if (first.kind === "page" && first.nextPageToken !== null) {
      const next = { ...manifest, pageToken: first.nextPageToken };
      assert.deepEqual(store.readManifest(next), double.readManifest(next), "manifest page");
    }
    for (const position of seqs) {
      const state = { vault: VAULT, position, pageToken: null, pageSize };
      const page = store.readStateAt(state);
      assert.deepEqual(page, double.readStateAt(state), `state at ${position}`);
      const rest = { ...state, pageToken: page.nextPageToken };
      assert.deepEqual(store.readStateAt(rest), double.readStateAt(rest), "the next state page");
    }
    const files = [...liveFiles(store).values()];
    const facts: OpFactsQuery = {
      vault: VAULT,
      operationId: nextOperation(),
      file: files[0]?.fileId ?? null,
      revisions: files.map((revision) => revision.revisionId),
      paths: [random.pick(PATHS), at("topic")],
      canonicalKeys: [random.pick(PATHS) as unknown as CanonicalKey],
      hashes: HASHES,
      files: files.map((revision) => revision.fileId).reverse(),
      copiesOf: files[0]?.fileId ?? ("none" as FileId),
      copiesAt: "topic" as CanonicalKey,
      historyOf: {
        hash: random.pick(HASHES),
        canonicalKey: random.pick(PATHS) as unknown as CanonicalKey,
      },
      holdIds: seqs.map(holdOf),
      findingsAt: [random.pick(PATHS)],
      openFindings: random.below(2) === 0,
      plainAt: [random.pick(PATHS), random.pick(PATHS)],
      restoreJobs: true,
      operationRevisions: files.map((revision) => revision.operationId),
      positions: seqs,
    };
    assert.deepEqual(store.readOpFacts(facts), double.readOpFacts(facts), "facts");
    for (const path of PATHS) {
      assert.deepEqual(real.diskRead(VAULT, path), double.userRead(VAULT, path), `disk ${path}`);
    }
  }
}

test(`${SEEDS} random runs answer as the core's double does`, () => {
  for (let seed = 1; seed <= SEEDS; seed++) {
    const pair = new Pair(seed);
    for (let step = 0; step < STEPS; step++) {
      try {
        pair.step();
        pair.compare();
      } catch (error) {
        throw new Error(`seed ${seed}, step ${step}: ${(error as Error).message}`, {
          cause: error,
        });
      }
    }
    pair.real.store.close();
  }
});
