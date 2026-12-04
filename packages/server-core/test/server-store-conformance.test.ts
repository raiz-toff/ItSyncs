import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type ChunkIndex,
  type ContentHash,
  genesisCheck,
  type RevisionId,
  sha256ContentHash,
  toByteSize,
  toChunkIndex,
  toCounter,
  toSafeCount,
  toSeq,
  utf8Encode,
  type VaultId,
  type VaultPath,
} from "@obsidockd/protocol";
import {
  createHarness,
  FaultInjectingStorage,
  failedKitCases,
  type HarnessContext,
  type KitReport,
  type StorageIo,
} from "@obsidockd/protocol/testing";
import type {
  CommitTransaction,
  ContentRange,
  DiskFinding,
  DiskFindingRecord,
  JournalEntry,
  ManifestFacts,
  ManifestQuery,
  OpenUpload,
  OpFactsQuery,
  PageQuery,
  PendingPlainChange,
  PlainFileResult,
  PlainFileStep,
  PutChunk,
  RequestFactsQuery,
  Revision,
  ServerStore,
  StateAtQuery,
  StoreContent,
  UploadStatus,
} from "#src/ports/index.js";
import {
  type CommitResult,
  ContentNotHeldError,
  ContentVerificationError,
  FlushesHeldError,
  InMemoryServerStore,
  type InMemoryServerStoreOptions,
  runServerStoreConformance,
  type ServerStoreSubject,
  SimulatedServerCrash,
  type StepFinishPart,
} from "#src/testing/index.js";

interface DoubleSubject extends ServerStoreSubject {
  readonly double: InMemoryServerStore;
}

function subjectOver(
  double: InMemoryServerStore,
  overrides: Partial<ServerStoreSubject> = {},
): DoubleSubject {
  return {
    double,
    store: double,
    diskWrite: (vault, path, bytes) => double.userWrite(vault, path, bytes),
    diskRemove: (vault, path) => double.userRemove(vault, path),
    diskRead: (vault, path) => double.userRead(vault, path),
    compact: (vault) => double.compact(vault),
    crashInsideNextWrite: (writes) => double.crashInsideNextWrite(writes),
    startHeldCommit: (transaction) => {
      double.holdFlushes();
      const ticket = double.beginCommit(transaction);
      return {
        release: () => {
          double.releaseFlushes();
          return ticket.result();
        },
      };
    },
    landEditAfterCheck: (vault, path, bytes) => double.landEditAfterCheck(vault, path, bytes),
    landEditAfterAside: (vault, path, bytes) => double.landEditAfterAside(vault, path, bytes),
    displacedContents: (vault) => double.displacedContents(vault),
    findings: (vault) => double.findingRecords(vault),
    releaseContent: (vault, hash) => double.releaseContent(vault, hash),
    prunePositions: (vault, floor) => double.prunePositionsBelow(vault, floor),
    setRetentionFloor: (vault, floor) => double.setRetentionFloor(vault, floor),
    expireSnapshots: (vault, below) => double.expireSnapshotsBelow(vault, below),
    failNextStep: (vault, path) => double.failPlainFile("io", { vault, path }),
    replaceSecret: () => double.replaceSecret(),
    reachQuota: (vault) => double.setQuota(vault, 0),
    entries: (vault) => double.entryRecords(vault),
    restoreJobs: (vault) => double.restoreJobs(vault),
    ...overrides,
  };
}

const optionsFor = (context: HarnessContext): InMemoryServerStoreOptions => ({
  io: context.storageIo,
  instance: context.instance,
  recordFlush: context.recordFlush,
});

type Build = (options: InMemoryServerStoreOptions) => InMemoryServerStore;
type Wrap = (double: InMemoryServerStore) => DoubleSubject;

function run(
  wrap: Wrap = (double) => subjectOver(double),
  build: Build = (options) => new InMemoryServerStore(options),
): Promise<KitReport> {
  return runServerStoreConformance(
    createHarness<ServerStoreSubject>({
      make: (context) => wrap(build(optionsFor(context))),
      reopen: (subject) => wrap((subject as DoubleSubject).double.reopen()),
    }),
  );
}

test("InMemoryServerStore passes the kit", async () => {
  const report = await run();
  assert.equal(report.cases.length, 97);
  for (let rule = 1; rule <= 23; rule++) {
    assert.ok(
      report.cases.some((name) => name.startsWith(`rule ${rule}:`)),
      `rule ${rule} has a case`,
    );
  }
});

/** Passes every call on, so a fault overrides only what it breaks. */
class ForwardingStore implements ServerStore {
  readonly inner: InMemoryServerStore;
  constructor(inner: InMemoryServerStore) {
    this.inner = inner;
  }
  loadBoot() {
    return this.inner.loadBoot();
  }
  readRequestFacts(query: RequestFactsQuery) {
    return this.inner.readRequestFacts(query);
  }
  readOpFacts(query: OpFactsQuery) {
    return this.inner.readOpFacts(query);
  }
  readPage(query: PageQuery) {
    return this.inner.readPage(query);
  }
  readManifest(query: ManifestQuery): ManifestFacts {
    return this.inner.readManifest(query);
  }
  readStateAt(query: StateAtQuery) {
    return this.inner.readStateAt(query);
  }
  readDeviceStates(vault: VaultId) {
    return this.inner.readDeviceStates(vault);
  }
  storeContent(command: StoreContent): void {
    this.inner.storeContent(command);
  }
  commit(transaction: CommitTransaction): CommitResult {
    return this.inner.commit(transaction);
  }
  applyPlainFile(command: PlainFileStep) {
    return this.inner.applyPlainFile(command);
  }
  readPending(vault: VaultId) {
    return this.inner.readPending(vault);
  }
  scanDisk(vault: VaultId) {
    return this.inner.scanDisk(vault);
  }
  openUpload(command: OpenUpload): UploadStatus {
    return this.inner.openUpload(command);
  }
  putChunk(command: PutChunk) {
    return this.inner.putChunk(command);
  }
  readContent(query: ContentRange) {
    return this.inner.readContent(query);
  }
}

function blob(double: InMemoryServerStore, vault: VaultId, hash: ContentHash): Uint8Array {
  return double.readContent({
    vault,
    hash,
    offset: toByteSize(0),
    length: toByteSize(1 << 20),
  });
}

/** Rule 1: writes the entry and the rest of the transaction as two commits. */
class TornCommit extends ForwardingStore {
  armed = false;
  override commit(transaction: CommitTransaction): CommitResult {
    const { vault, expect, entry, revisions } = transaction;
    if (entry === undefined) return this.inner.commit(transaction);
    const first = this.inner.commit({ vault, expect, entry, revisions: revisions ?? [] });
    if (typeof first === "string") return first;
    if (this.armed) throw new SimulatedServerCrash();
    const { entry: _entry, revisions: _revisions, ...rest } = transaction;
    return this.inner.commit({ ...rest, expect: { head: expect.head, files: [] } });
  }
}

/** Rule 2: keeps stored content in memory. */
class VolatileContent extends ForwardingStore {
  readonly #memory = new Map<ContentHash, Uint8Array>();
  override storeContent(command: StoreContent): void {
    if (command.source.kind === "bytes") {
      this.#memory.set(command.hash, Uint8Array.from(command.source.bytes));
    } else {
      this.inner.storeContent(command);
    }
  }
  override commit(transaction: CommitTransaction): CommitResult {
    for (const [hash, bytes] of this.#memory) {
      this.inner.storeContent({
        vault: transaction.vault,
        hash,
        size: toByteSize(bytes.length),
        source: { kind: "bytes", bytes },
      });
    }
    return this.inner.commit(transaction);
  }
  override readContent(query: ContentRange) {
    const bytes = this.#memory.get(query.hash);
    if (bytes === undefined) return this.inner.readContent(query);
    return bytes.slice(query.offset, query.offset + query.length);
  }
}

/** Rule 2: stores bytes under whatever hash the caller names. */
class UnverifiedContent extends ForwardingStore {
  override storeContent(command: StoreContent): void {
    try {
      this.inner.storeContent(command);
    } catch (error) {
      if (!(error instanceof ContentVerificationError)) throw error;
    }
  }
}

/** Rule 4: passes counters through a double. */
class LosesPrecision extends ForwardingStore {
  override readRequestFacts(query: RequestFactsQuery) {
    const facts = this.inner.readRequestFacts(query);
    if (facts.device?.lastCounter == null) return facts;
    const rounded = BigInt(Number(facts.device.lastCounter));
    return { ...facts, device: { ...facts.device, lastCounter: toCounter(rounded) } };
  }
}

/** Rule 6: writes the new bytes in place, so a crash leaves part of them. */
class TornPlainWrite extends ForwardingStore {
  armed = false;
  override applyPlainFile(command: PlainFileStep) {
    if (this.armed && command.toPath !== null && command.contentHash !== null) {
      const bytes = blob(this.inner, command.vaultId, command.contentHash);
      this.inner.userWrite(command.vaultId, command.toPath, bytes.subarray(0, 3));
      throw new SimulatedServerCrash();
    }
    return this.inner.applyPlainFile(command);
  }
}

/** Rule 6: never flushes the plain tree's directory, so a rename can vanish in a crash. */
function withoutPlainDirectoryFlush(io: StorageIo): StorageIo {
  return {
    mkdir: (directory) => io.mkdir(directory),
    write: (path, bytes) => io.write(path, bytes),
    read: (path) => io.read(path),
    rename: (from, to) => io.rename(from, to),
    remove: (path) => io.remove(path),
    list: (directory) => io.list(directory),
    flushFile: (path) => io.flushFile(path),
    flushDirectory: (directory) => {
      if (!directory.includes("/plain/")) io.flushDirectory(directory);
    },
  };
}

/** Rule 7: overwrites whatever the disk holds. */
class OverwritesEdits extends InMemoryServerStore {
  protected override mayOverwrite(): boolean {
    return true;
  }
  protected override verifyDisplaced(): boolean {
    return true;
  }
}

/** Rule 8: writes the file again on a repeat. */
class RepeatRewrites extends ForwardingStore {
  readonly #seen = new Set<string>();
  override applyPlainFile(command: PlainFileStep) {
    const name = `${command.seq}/${command.fileId}/${command.ordinal}`;
    if (this.#seen.has(name) && command.toPath !== null && command.contentHash !== null) {
      const bytes = blob(this.inner, command.vaultId, command.contentHash);
      this.inner.userWrite(command.vaultId, command.toPath, bytes);
      return { kind: "applied" } as const;
    }
    this.#seen.add(name);
    return this.inner.applyPlainFile(command);
  }
}

/** Rule 9: compacts any entry that has a later one. */
class CompactsEverything extends InMemoryServerStore {
  protected override compactable(_entry: JournalEntry, later: readonly JournalEntry[]): boolean {
    return later.length > 0;
  }
}

/** Rule 9: lets a later entry for any file supersede an edit. */
class SupersedesAcrossFiles extends InMemoryServerStore {
  protected override compactable(
    entry: JournalEntry,
    later: readonly JournalEntry[],
    revision: (id: RevisionId) => Revision | undefined,
  ): boolean {
    const only = entry.revisions[0];
    if (entry.kind !== "edit" || entry.revisions.length !== 1 || only === undefined) return false;
    const edited = revision(only);
    if (edited === undefined || edited.changes.some((change) => change !== "content")) return false;
    return later.some((other) => other.revisions.length > 0);
  }
}

/** Rule 9: lets only a later live content change supersede an edit, never a move or a delete. */
class SupersedesOnlyByContent extends InMemoryServerStore {
  protected override compactable(
    entry: JournalEntry,
    later: readonly JournalEntry[],
    revision: (id: RevisionId) => Revision | undefined,
  ): boolean {
    if (!super.compactable(entry, later, revision)) return false;
    const file = revision(entry.revisions[0] as RevisionId)?.fileId;
    return later.some((other) =>
      other.revisions.some((id) => {
        const next = revision(id);
        return (
          next !== undefined &&
          next.fileId === file &&
          next.state === "live" &&
          next.changes.includes("content")
        );
      }),
    );
  }
}

/** Rule 10: lets one vault's content satisfy another vault's commit. */
class SharesContentAcrossVaults extends ForwardingStore {
  readonly #seen = new Map<ContentHash, Uint8Array>();
  override storeContent(command: StoreContent): void {
    if (command.source.kind === "bytes") this.#seen.set(command.hash, command.source.bytes);
    this.inner.storeContent(command);
  }
  override commit(transaction: CommitTransaction): CommitResult {
    for (const revision of transaction.revisions ?? []) {
      const bytes = this.#seen.get(revision.contentHash);
      if (bytes === undefined) continue;
      this.inner.storeContent({
        vault: transaction.vault,
        hash: revision.contentHash,
        size: toByteSize(bytes.length),
        source: { kind: "bytes", bytes },
      });
    }
    return this.inner.commit(transaction);
  }
}

/** Rule 11: moves the head even when the expectation failed. */
class WritesOnFailedExpect extends ForwardingStore {
  override commit(transaction: CommitTransaction): CommitResult {
    const result = this.inner.commit(transaction);
    if (result === "precondition-failed" && transaction.vaultUpdate !== undefined) {
      const head = this.inner.loadBoot().vaults.find((v) => v.vaultId === transaction.vault)?.head;
      this.inner.commit({
        vault: transaction.vault,
        expect: { head: head ?? toSeq(0n), files: [] },
        vaultUpdate: transaction.vaultUpdate,
      });
    }
    return result;
  }
}

/** Rule 12: reports a chunk as received while it is only in memory. */
class VolatileChunks extends ForwardingStore {
  readonly #received = new Set<ChunkIndex>();
  override putChunk(command: PutChunk) {
    this.#received.add(command.index);
    return {
      accepted: true,
      state: "open" as const,
      receivedChunks: [...this.#received],
    };
  }
  override openUpload(command: OpenUpload): UploadStatus {
    const status = this.inner.openUpload(command);
    return { ...status, receivedChunks: [...this.#received] };
  }
}

/** Rule 13: never asks whether the content is held. */
class IgnoresLostContent extends InMemoryServerStore {
  protected override contentDurablyHeld(): boolean {
    return true;
  }
}

/** Rule 14: serves every page from the current head instead of the snapshot. */
class ManifestFollowsHead extends ForwardingStore {
  override readManifest(query: ManifestQuery): ManifestFacts {
    const whole = this.inner.readManifest({
      vault: query.vault,
      snapshot: null,
      pageToken: null,
      pageSize: toSafeCount(1000),
    });
    if (whole.kind !== "page") return whole;
    const offset = query.pageToken === null ? 0 : query.pageToken.length;
    const size = query.pageSize ?? 1000;
    const end = offset + size;
    return {
      ...whole,
      files: whole.files.slice(offset, end),
      nextPageToken: end < whole.files.length ? "x".repeat(end) : null,
    };
  }
}

/** Rule 15: moves each file straight to its target with no temporary name. */
class NaiveMoves extends ForwardingStore {
  override applyPlainFile(command: PlainFileStep) {
    if (command.action === "move" && command.fromPath !== null && command.toPath !== null) {
      const bytes = this.inner.userRead(command.vaultId, command.fromPath);
      if (bytes !== null) {
        this.inner.userWrite(command.vaultId, command.toPath, bytes);
        this.inner.userRemove(command.vaultId, command.fromPath);
      }
    }
    return this.inner.applyPlainFile(command);
  }
}

/** Rule 16: applies a step while an earlier one is unapplied. */
class IgnoresOrder extends InMemoryServerStore {
  protected override waitsForEarlierChanges(): boolean {
    return false;
  }
}

/** Rule 18: reads the state at the head whatever position was asked for. */
class StateAtFollowsHead extends ForwardingStore {
  override readStateAt(query: StateAtQuery) {
    const head = this.inner.loadBoot().vaults.find((v) => v.vaultId === query.vault)?.head;
    return this.inner.readStateAt({ ...query, position: head ?? query.position });
  }
}

/** Rule 19: marks the change applied, then updates the file, then the finding, in three flushes. */
class SplitsTheFinish extends InMemoryServerStore {
  protected override finishStep(change: PendingPlainChange): void {
    for (const part of ["state", "last-applied", "missing-finding"] as StepFinishPart[]) {
      this.recordStepParts(change, [part]);
    }
  }
}

/** Rule 20: reports each finding twice. */
class ReportsTwice extends ForwardingStore {
  override scanDisk(vault: VaultId): readonly DiskFinding[] {
    const findings = this.inner.scanDisk(vault);
    return [...findings, ...findings];
  }
}

/** Rule 20: records a finding again while an equal record is open. */
class RecordsDuplicates extends InMemoryServerStore {
  protected override sameOpenFinding(): boolean {
    return false;
  }
}

/** Rule 21: lets retention take content an open finding needs. */
class ReleasesFindingContent extends InMemoryServerStore {
  protected override isProtected(vault: VaultId, hash: ContentHash): boolean {
    const open = this.findingRecords(vault).some(
      (finding: DiskFindingRecord) => finding.contentHash === hash,
    );
    return !open && super.isProtected(vault, hash);
  }
}

/** Rule 22: assumes the bytes it moved are the bytes it checked. */
class TrustsDisplacedBytes extends InMemoryServerStore {
  protected override verifyDisplaced(): boolean {
    return true;
  }
}

/** Rule 22: never puts back or keeps the bytes a crash left outside the vault tree. */
class AbandonsDisplacedBytes extends InMemoryServerStore {
  protected override recoversInterruptedSteps(): boolean {
    return false;
  }
}

/** Rule 22: renames over a file that appeared after the old one moved aside. */
class RenamesOverNewFile extends InMemoryServerStore {
  protected override installReplacesOccupant(): boolean {
    return true;
  }
}

/** Rule 23: accepts a revision that no journal entry names. */
class AcceptsRevisionsWithoutEntry extends InMemoryServerStore {
  protected override requiresJournalEntry(): boolean {
    return false;
  }
}

const wrapped =
  (make: (double: InMemoryServerStore) => ServerStore): Wrap =>
  (double) =>
    subjectOver(double, { store: make(double) });

const FAULTS: readonly {
  readonly rule: number;
  readonly name: string;
  readonly report: () => Promise<KitReport>;
  readonly caughtBy: string;
}[] = [
  {
    rule: 1,
    name: "writes a transaction in two steps",
    report: () =>
      run((double) => {
        const store = new TornCommit(double);
        return subjectOver(double, {
          store,
          crashInsideNextWrite: (writes) => {
            store.armed = writes === 0;
          },
        });
      }),
    caughtBy: "rule 1: a crash inside a commit leaves all of it or none of it",
  },
  {
    rule: 2,
    name: "keeps stored content in memory",
    report: () => run(wrapped((double) => new VolatileContent(double))),
    caughtBy: "rule 2: stored content survives a crash",
  },
  {
    rule: 2,
    name: "does not verify content against its hash",
    report: () => run(wrapped((double) => new UnverifiedContent(double))),
    caughtBy: "rule 2: content that does not match its hash is refused",
  },
  {
    rule: 3,
    name: "exposes a commit before its flush",
    report: () =>
      run((double) =>
        subjectOver(double, {
          startHeldCommit: (transaction) => {
            const result = double.commit(transaction);
            return { release: () => result };
          },
        }),
      ),
    caughtBy: "rule 3: an entry is invisible until it is flushed",
  },
  {
    rule: 4,
    name: "keeps counters as doubles",
    report: () => run(wrapped((double) => new LosesPrecision(double))),
    caughtBy: "rule 4: Seq and Counter round-trip above 2^53",
  },
  {
    rule: 5,
    name: "drops the position record of a compacted entry",
    report: () =>
      run((double) =>
        subjectOver(double, {
          compact: (vault) => {
            const removed = double.compact(vault);
            const head = double.loadBoot().vaults.find((v) => v.vaultId === vault)?.head;
            double.prunePositionsBelow(vault, head ?? toSeq(0n));
            return removed;
          },
        }),
      ),
    caughtBy: "rule 5: a position record survives compaction of its entry",
  },
  {
    rule: 6,
    name: "writes a plain file in place",
    report: () =>
      run((double) => {
        const store = new TornPlainWrite(double);
        return subjectOver(double, {
          store,
          crashInsideNextWrite: (writes) => {
            store.armed = writes === 0;
          },
        });
      }),
    caughtBy: "rule 6: a crash inside a step leaves the old bytes or the new bytes",
  },
  {
    rule: 6,
    name: "reports a step applied before its directory is flushed",
    report: () =>
      run(undefined, (options) => {
        const { io } = options;
        if (io === undefined) throw new Error("the harness passes its storage");
        return new InMemoryServerStore({ ...options, io: withoutPlainDirectoryFlush(io) });
      }),
    caughtBy: "rule 6: an applied step is flushed",
  },
  {
    rule: 7,
    name: "overwrites a file changed on disk",
    report: () => run(undefined, (options) => new OverwritesEdits(options)),
    caughtBy: "rule 7: a file changed on disk is left untouched",
  },
  {
    rule: 8,
    name: "writes the file again on a repeat",
    report: () => run(wrapped((double) => new RepeatRewrites(double))),
    caughtBy: "rule 8: applying the same change twice has the effect of once",
  },
  {
    rule: 9,
    name: "compacts entries FR-012 protects",
    report: () => run(undefined, (options) => new CompactsEverything(options)),
    caughtBy: "rule 9: compaction removes only superseded content-only edits",
  },
  {
    rule: 9,
    name: "lets another file's entry supersede an edit",
    report: () => run(undefined, (options) => new SupersedesAcrossFiles(options)),
    caughtBy: "rule 9: compaction removes only superseded content-only edits",
  },
  {
    rule: 9,
    name: "keeps an edit that a later move or delete of its file supersedes",
    report: () => run(undefined, (options) => new SupersedesOnlyByContent(options)),
    caughtBy: "rule 9: compaction removes only superseded content-only edits",
  },
  {
    rule: 10,
    name: "shares content between vaults",
    report: () => run(wrapped((double) => new SharesContentAcrossVaults(double))),
    caughtBy: "rule 10: another vault's content never satisfies an operation",
  },
  {
    rule: 11,
    name: "writes although the expectation failed",
    report: () => run(wrapped((double) => new WritesOnFailedExpect(double))),
    caughtBy: "rule 11: a commit with a failed expect changes nothing",
  },
  {
    rule: 12,
    name: "reports chunks it holds only in memory",
    report: () => run(wrapped((double) => new VolatileChunks(double))),
    caughtBy: "rule 12: a received chunk survives a crash",
  },
  {
    rule: 13,
    name: "commits content it does not hold",
    report: () => run(undefined, (options) => new IgnoresLostContent(options)),
    caughtBy: "rule 13: a commit naming content the vault lost returns content-gone",
  },
  {
    rule: 14,
    name: "serves manifest pages from the moving head",
    report: () => run(wrapped((double) => new ManifestFollowsHead(double))),
    caughtBy: "rule 14: every manifest page describes the same snapshot",
  },
  {
    rule: 15,
    name: "moves group members with no temporary name",
    report: () => run(wrapped((double) => new NaiveMoves(double))),
    caughtBy: "rule 15: a swap ends with each file at its target",
  },
  {
    rule: 16,
    name: "applies a step ahead of an earlier one",
    report: () => run(undefined, (options) => new IgnoresOrder(options)),
    caughtBy: "rule 16: a step waits for an earlier change touching its path",
  },
  {
    rule: 17,
    name: "acknowledges commits it never made durable",
    report: () =>
      runServerStoreConformance(
        createHarness<ServerStoreSubject>({
          make: () => subjectOver(new InMemoryServerStore()),
          reopen: () => subjectOver(new InMemoryServerStore()),
        }),
      ),
    caughtBy: "rule 17: a resolved commit survives a crash",
  },
  {
    rule: 18,
    name: "reads the head instead of the position",
    report: () => run(wrapped((double) => new StateAtFollowsHead(double))),
    caughtBy: "rule 18: readStateAt returns the files live at a position",
  },
  {
    rule: 19,
    name: "finishes a step in three separate writes",
    report: () => run(undefined, (options) => new SplitsTheFinish(options)),
    caughtBy: "rule 19: a crash leaves the state, revision and finding changed together",
  },
  {
    rule: 20,
    name: "reports a difference twice",
    report: () => run(wrapped((double) => new ReportsTwice(double))),
    caughtBy: "rule 20: each difference is reported once under one category",
  },
  {
    rule: 20,
    name: "records a finding equal to an open record",
    report: () => run(undefined, (options) => new RecordsDuplicates(options)),
    caughtBy: "rule 20: a finding equal to an open record is not recorded again",
  },
  {
    rule: 21,
    name: "releases the content of an open finding",
    report: () => run(undefined, (options) => new ReleasesFindingContent(options)),
    caughtBy: "rule 21: an open finding's content stays readable and protected",
  },
  {
    rule: 22,
    name: "does not check the bytes it moved aside",
    report: () => run(undefined, (options) => new TrustsDisplacedBytes(options)),
    caughtBy: "rule 22: an edit landing between the check and the rename survives",
  },
  {
    rule: 22,
    name: "abandons displaced bytes after a crash",
    report: () => run(undefined, (options) => new AbandonsDisplacedBytes(options)),
    caughtBy: "rule 22: displaced bytes stay recoverable across a crash at every point",
  },
  {
    rule: 22,
    name: "renames over an edit that landed after the move aside",
    report: () => run(undefined, (options) => new RenamesOverNewFile(options)),
    caughtBy: "rule 22: an edit landing after the old file moved aside survives",
  },
  {
    rule: 23,
    name: "accepts a revision with no journal entry",
    report: () => run(undefined, (options) => new AcceptsRevisionsWithoutEntry(options)),
    caughtBy: "rule 23: a revision with no journal entry naming it is refused",
  },
];

for (const fault of FAULTS) {
  test(`rule ${fault.rule}: the kit catches a store that ${fault.name}`, async () => {
    const failed = await failedKitCases(fault.report);
    assert.ok(failed.includes(fault.caughtBy), `failed cases: ${failed.join("; ")}`);
  });
}

test("every rule from 1 to 23 has a faulty store", () => {
  const covered = new Set(FAULTS.map((fault) => fault.rule));
  for (let rule = 1; rule <= 23; rule++) assert.ok(covered.has(rule), `rule ${rule}`);
});

type MutantClass = new (options: InMemoryServerStoreOptions) => InMemoryServerStore;

/** A store that silently drops one field of every transaction it commits. */
const droppingField = (field: keyof CommitTransaction): MutantClass =>
  class extends InMemoryServerStore {
    override beginCommit(transaction: CommitTransaction) {
      const { [field]: _dropped, ...rest } = transaction;
      return super.beginCommit(rest as CommitTransaction);
    }
  };

const stepName = (step: PlainFileStep): string => `${step.seq}/${step.fileId}/${step.ordinal}`;

/** Keeps the vault closed while any pending step's last result matches. */
const closingOn = (matches: (result: PlainFileResult) => boolean): MutantClass =>
  class extends InMemoryServerStore {
    readonly #last = new Map<string, PlainFileResult>();
    override applyPlainFile(step: PlainFileStep): PlainFileResult {
      const result = super.applyPlainFile(step);
      this.#last.set(stepName(step), result);
      return result;
    }
    override readRequestFacts(query: RequestFactsQuery) {
      const facts = super.readRequestFacts(query);
      const closes = this.readPending(query.vault).some((step) => {
        const last = this.#last.get(stepName(step));
        return last !== undefined && matches(last);
      });
      return { ...facts, plainFilesPending: facts.plainFilesPending || closes };
    }
  };

/** Each store breaks one read or one write the numbered faults above do not reach. */
const MUTANTS: readonly {
  readonly name: string;
  readonly store: MutantClass;
  readonly caughtBy: string;
}[] = [
  {
    name: "drops the meta record of a commit",
    store: droppingField("meta"),
    caughtBy: "rule 1: a commit keeps the server's meta record",
  },
  {
    name: "drops the epoch records of a commit",
    store: droppingField("epochs"),
    caughtBy: "rule 1: a commit keeps epoch records",
  },
  {
    name: "drops the lineage records of a commit",
    store: droppingField("lineages"),
    caughtBy: "rule 1: a commit keeps lineage records",
  },
  {
    name: "drops the cold-start record of a commit",
    store: droppingField("coldStart"),
    caughtBy: "rule 1: a commit keeps a cold-start record",
  },
  {
    name: "drops the delete holds of a commit",
    store: droppingField("holds"),
    caughtBy: "rule 1: a commit keeps delete holds",
  },
  {
    name: "drops the restore jobs of a commit",
    store: droppingField("jobs"),
    caughtBy: "rule 1: a commit keeps restore jobs",
  },
  {
    name: "refuses to write where the journal's file has gone",
    store: class extends InMemoryServerStore {
      override applyPlainFile(step: PlainFileStep): PlainFileResult {
        const gone = step.toPath !== null && this.userRead(step.vaultId, step.toPath) === null;
        const entry = this.entryRecords(step.vaultId).find((made) => made.seq === step.seq);
        const own = entry !== undefined && step.ordinal === 0;
        return gone && !own
          ? { kind: "failed", cause: "disk-changed" }
          : super.applyPlainFile(step);
      }
    },
    caughtBy: "rule 7: a change with no entry puts a missing file back at its own revision",
  },
  {
    name: "drops the device of an entry",
    store: class extends InMemoryServerStore {
      override beginCommit(transaction: CommitTransaction) {
        const { entry } = transaction;
        return super.beginCommit(
          entry === undefined ? transaction : { ...transaction, entry: { ...entry, device: null } },
        );
      }
    },
    caughtBy: "rule 1: a commit keeps the device of its entry",
  },
  {
    name: "serves the device of an entry in a page",
    store: class extends InMemoryServerStore {
      override readPage(query: PageQuery) {
        const page = super.readPage(query);
        return { ...page, entries: page.entries.map((entry) => ({ ...entry, device: "d" })) };
      }
    },
    caughtBy: "rule 1: a page serves no device of its entries",
  },
  {
    name: "names the old head in a commit's receipt",
    store: class extends InMemoryServerStore {
      override commit(transaction: CommitTransaction): CommitResult {
        const result = super.commit(transaction);
        return typeof result === "string" ? result : { ...result, head: toSeq(0n) };
      }
    },
    caughtBy: "rule 1: a commit's receipt names the new head",
  },
  {
    name: "drops epoch records from the request facts",
    store: class extends InMemoryServerStore {
      override readRequestFacts(query: RequestFactsQuery) {
        return { ...super.readRequestFacts(query), epochRecords: [] };
      }
    },
    caughtBy: "facts: readRequestFacts returns the epoch records a request names",
  },
  {
    name: "drops lineage records from the request facts",
    store: class extends InMemoryServerStore {
      override readRequestFacts(query: RequestFactsQuery) {
        return { ...super.readRequestFacts(query), lineageRecords: [] };
      }
    },
    caughtBy: "facts: readRequestFacts returns the lineage records a request names",
  },
  {
    name: "drops the cold-start record from the request facts",
    store: class extends InMemoryServerStore {
      override readRequestFacts(query: RequestFactsQuery) {
        return { ...super.readRequestFacts(query), coldStart: null };
      }
    },
    caughtBy: "facts: readRequestFacts returns the cold-start record a request names",
  },
  {
    name: "never reports unfinished plain files",
    store: class extends InMemoryServerStore {
      override readRequestFacts(query: RequestFactsQuery) {
        return { ...super.readRequestFacts(query), plainFilesPending: false };
      }
    },
    caughtBy: "FR-135: a change left unfinished at startup keeps the vault closed",
  },
  {
    name: "always reports unfinished plain files",
    store: class extends InMemoryServerStore {
      override readRequestFacts(query: RequestFactsQuery) {
        return { ...super.readRequestFacts(query), plainFilesPending: true };
      }
    },
    caughtBy: "FR-027: a failure while running does not close the vault",
  },
  {
    name: "closes the vault for a failure while running",
    store: closingOn((result) => result.kind === "failed" && result.cause === "io"),
    caughtBy: "FR-027: a failure while running does not close the vault",
  },
  {
    name: "closes the vault for a file changed on disk",
    store: closingOn((result) => result.kind === "failed" && result.cause === "disk-changed"),
    caughtBy: "FR-135: a step that found its file changed on disk does not keep the vault closed",
  },
  {
    name: "closes the vault for a step waiting behind a changed file",
    store: closingOn((result) => result.kind === "waiting"),
    caughtBy: "FR-135: a step waiting behind a disk-changed step does not keep the vault closed",
  },
  {
    name: "drops holds from the operation facts",
    store: class extends InMemoryServerStore {
      override readOpFacts(query: OpFactsQuery) {
        return { ...super.readOpFacts(query), holds: [] };
      }
    },
    caughtBy: "facts: readOpFacts returns the holds of the operation and of the file",
  },
  {
    name: "drops live files from the operation facts",
    store: class extends InMemoryServerStore {
      override readOpFacts(query: OpFactsQuery) {
        return { ...super.readOpFacts(query), liveFiles: [] };
      }
    },
    caughtBy: "facts: readOpFacts returns the live files a path or key reaches",
  },
  {
    name: "never reports a reached quota",
    store: class extends InMemoryServerStore {
      override readOpFacts(query: OpFactsQuery) {
        return { ...super.readOpFacts(query), quotaReached: false };
      }
    },
    caughtBy: "facts: readOpFacts reports the vault's quota",
  },
  {
    name: "drops the continuation of a split folder move",
    store: class extends InMemoryServerStore {
      override readPage(query: PageQuery) {
        return { ...super.readPage(query), continuation: null };
      }
    },
    caughtBy: "rule 3: a folder move split across pages continues at its next member",
  },
  {
    name: "reports no entries remaining before a page",
    store: class extends InMemoryServerStore {
      override readPage(query: PageQuery) {
        return { ...super.readPage(query), remainingBeforePage: toSafeCount(0) };
      }
    },
    caughtBy: "rule 3: remainingBeforePage counts the entries still to read",
  },
  {
    name: "ignores the offset of a content read",
    store: class extends InMemoryServerStore {
      override readContent(query: ContentRange) {
        return super.readContent({ ...query, offset: toByteSize(0) });
      }
    },
    caughtBy: "rule 2: readContent returns exactly the requested range",
  },
  {
    name: "never reports a replaced secret",
    store: class extends InMemoryServerStore {
      override loadBoot() {
        return { ...super.loadBoot(), secretStatus: "current" as const };
      }
    },
    caughtBy: "facts: loadBoot reports a replaced secret",
  },
  {
    name: "starts with no record of its first epoch (review P7-M1)",
    store: class extends InMemoryServerStore {
      override loadBoot() {
        const boot = super.loadBoot();
        return { ...boot, epochs: boot.epochs.length === 1 ? [] : boot.epochs };
      }
    },
    caughtBy: "a fresh store records the epoch its meta names, as current and issued (FR-116)",
  },
  {
    name: "lists no devices",
    store: class extends InMemoryServerStore {
      override readDeviceStates() {
        return [];
      }
    },
    caughtBy: "facts: readDeviceStates lists every device of the vault",
  },
  {
    name: "computes device lag by subtracting sequences",
    store: class extends InMemoryServerStore {
      override readDeviceStates(vault: VaultId) {
        const head = this.loadBoot().vaults.find((v) => v.vaultId === vault)?.head ?? 0n;
        return super.readDeviceStates(vault).map((state) => {
          const cursor = state.device.lastDeclaredCursor;
          const lag = cursor === null ? null : toSafeCount(Number(head - cursor));
          return { ...state, entriesBehind: lag };
        });
      }
    },
    caughtBy: "facts: readDeviceStates counts entries, not sequences",
  },
  {
    name: "answers snapshot-expired on a new vault",
    store: class extends InMemoryServerStore {
      override readManifest(query: ManifestQuery): ManifestFacts {
        const facts = super.readManifest(query);
        return facts.kind === "page" && facts.snapshot.seq === 0n
          ? { kind: "snapshot-expired" }
          : facts;
      }
    },
    caughtBy: "rule 14: a new vault at head 0 serves the genesis position",
  },
];

for (const mutant of MUTANTS) {
  test(`the kit catches a store that ${mutant.name}`, async () => {
    const failed = await failedKitCases(() =>
      run(undefined, (options) => new mutant.store(options)),
    );
    assert.ok(failed.includes(mutant.caughtBy), `failed cases: ${failed.join("; ")}`);
  });
}

// The double's own controls.

const VAULT: VaultId = "vault";
const PATH = "note.md" as VaultPath;
const bytesOf = (text: string): Uint8Array => utf8Encode(text);
const sameContent = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((byte, index) => byte === b[index]);

function storeBytes(store: InMemoryServerStore, bytes: Uint8Array, vault: VaultId = VAULT): void {
  store.storeContent({
    vault,
    hash: sha256ContentHash(bytes),
    size: toByteSize(bytes.length),
    source: { kind: "bytes", bytes },
  });
}

/** A minimal one-file transaction at the given sequence. */
function fileCommit(
  seq: bigint,
  content: Uint8Array,
  previous: Revision | null,
): CommitTransaction {
  const contentHash = sha256ContentHash(content);
  const revisionId = `revision-${seq}` as Revision["revisionId"];
  const fileId = "file-one" as Revision["fileId"];
  const position = toSeq(seq);
  return {
    vault: VAULT,
    expect: {
      head: toSeq(seq - 1n),
      files: [{ file: fileId, latestRevision: previous?.revisionId ?? "absent" }],
    },
    vaultUpdate: {
      nextSeq: toSeq(seq + 1n),
      head: position,
      headCheck: "check" as never,
      entryCount: toSafeCount(1),
    },
    entry: {
      vaultId: VAULT,
      seq: position,
      kind: previous === null ? "create" : "edit",
      fileId: null,
      revisions: [revisionId],
      members: [],
      operationId: `operation-${seq}` as never,
      autoMerged: false,
      holdId: null,
      device: null,
      envelope: null,
    },
    revisions: [
      {
        revisionId,
        fileId,
        parents: previous === null ? [] : [previous.revisionId],
        contentHash,
        size: toByteSize(content.length),
        path: PATH,
        canonicalKey: PATH as never,
        state: "live",
        changes: ["content"],
        origin: "device",
        operationId: `operation-${seq}` as never,
        seq: position,
        fileOrdinal: toSafeCount(previous === null ? 1 : previous.fileOrdinal + 1),
        role: "current",
        envelope: null,
      },
    ],
    files: [
      {
        fileId,
        vaultId: VAULT,
        path: PATH,
        canonicalKey: PATH as never,
        state: "live",
        latestRevision: revisionId,
        latestContentRevision: revisionId,
        latestPathRevision: revisionId,
        conflictCopyOf: null,
        lastAppliedRevision: null,
      },
    ],
    position: { vaultId: VAULT, seq: position, check: "check" as never },
    pendingPlain: [
      {
        vaultId: VAULT,
        seq: position,
        fileId,
        ordinal: toSafeCount(0),
        action: "write",
        fromPath: null,
        toPath: PATH,
        contentHash,
        state: "pending",
        preservedDiskHashes: [],
      },
    ],
  };
}

function committedStore(): { store: InMemoryServerStore; revision: Revision } {
  const store = new InMemoryServerStore();
  const content = bytesOf("first");
  storeBytes(store, content);
  const transaction = fileCommit(1n, content, null);
  assert.equal(typeof store.commit(transaction), "object");
  return { store, revision: transaction.revisions?.[0] as Revision };
}

test("a held flush keeps a commit out of every read until it is released", () => {
  const { store, revision } = committedStore();
  const content = bytesOf("second");
  storeBytes(store, content);
  store.holdFlushes();
  const ticket = store.beginCommit(fileCommit(2n, content, revision));
  assert.equal(ticket.flushed, false);
  assert.throws(() => ticket.result(), /held/);
  const page = () =>
    store.readPage({ vault: VAULT, after: toSeq(0n), memberOffset: null, pageSize: null });
  assert.equal(page().entries.length, 1);
  assert.equal(store.heldFlushes(), 1);
  store.releaseFlushes();
  assert.equal(page().entries.length, 2);
  assert.equal(typeof ticket.result(), "object");
});

test("a call that must flush refuses to run while flushes are held", () => {
  const { store } = committedStore();
  store.holdFlushes();
  assert.throws(() => store.commit(fileCommit(2n, bytesOf("x"), null)), FlushesHeldError);
  assert.throws(() => storeBytes(store, bytesOf("x")), FlushesHeldError);
});

test("a crash loses a held commit and marks its result lost", () => {
  const { store, revision } = committedStore();
  const content = bytesOf("second");
  storeBytes(store, content);
  store.holdFlushes();
  const ticket = store.beginCommit(fileCommit(2n, content, revision));
  const reopened = store.crash();
  assert.equal(ticket.lost, true);
  assert.equal(reopened.loadBoot().vaults[0]?.head, toSeq(1n));
});

test("a crashed instance cannot be used again", () => {
  const { store } = committedStore();
  store.crash();
  assert.throws(() => store.loadBoot(), /crash/);
});

test("the scripted precondition failure fires once and changes nothing", () => {
  const { store, revision } = committedStore();
  const content = bytesOf("second");
  storeBytes(store, content);
  store.failNextCommitPrecondition();
  const transaction = fileCommit(2n, content, revision);
  assert.equal(store.commit(transaction), "precondition-failed");
  assert.equal(store.loadBoot().vaults[0]?.head, toSeq(1n));
  assert.equal(typeof store.commit(transaction), "object");
});

test("the mutation counters stay still across a rejected commit", () => {
  const { store, revision } = committedStore();
  const before = store.mutationCounters();
  assert.equal(store.commit(fileCommit(5n, bytesOf("late"), revision)), "precondition-failed");
  assert.deepEqual(store.mutationCounters(), before);
  const content = bytesOf("second");
  storeBytes(store, content);
  store.commit(fileCommit(2n, content, revision));
  const after = store.mutationCounters();
  assert.equal(after.journal, before.journal + 1);
  assert.equal(after.revisions, before.revisions + 1);
});

test("the mutation counters see a nonce and a cursor change on a device", () => {
  const { store } = committedStore();
  const device = {
    deviceId: "device",
    vaultId: VAULT,
    currentLineage: null,
    lastCounter: null,
    lastRequestDigest: null,
    lastDeclaredCursor: null,
    reconcileOpen: false,
    cursorAdvancedAt: null,
    lastAckAt: null,
    report: null,
    lastContactAt: null,
    lastRejection: null,
    flags: [],
  };
  const expect = { head: toSeq(1n), files: [] };
  store.commit({ vault: VAULT, expect, device });
  const before = store.mutationCounters();
  store.commit({ vault: VAULT, expect, device: { ...device, lastContactAt: 5 as never } });
  assert.deepEqual(store.mutationCounters(), before, "contact time is not a nonce or a cursor");
  store.commit({ vault: VAULT, expect, device: { ...device, lastCounter: toCounter(3n) } });
  assert.equal(store.mutationCounters().nonces, before.nonces + 1);
  store.commit({
    vault: VAULT,
    expect,
    device: { ...device, lastCounter: toCounter(3n), lastDeclaredCursor: toSeq(1n) },
  });
  assert.equal(store.mutationCounters().cursors, before.cursors + 1);
});

test("a scripted plain-file failure names its cause and leaves the step pending", () => {
  const { store } = committedStore();
  store.failPlainFile("io", { path: PATH });
  const [step] = store.readPending(VAULT);
  assert.deepEqual(store.applyPlainFile(step as PlainFileStep), { kind: "failed", cause: "io" });
  assert.equal(store.userRead(VAULT, PATH), null);
  store.failPlainFile("disk-changed");
  assert.deepEqual(store.applyPlainFile(step as PlainFileStep), {
    kind: "failed",
    cause: "disk-changed",
  });
  assert.deepEqual(store.applyPlainFile(step as PlainFileStep), { kind: "applied" });
  assert.deepEqual(store.userRead(VAULT, PATH), bytesOf("first"));
});

test("a step blocked by a disk change does not keep the vault closed", () => {
  const { store: running, revision } = committedStore();
  const [first] = running.readPending(VAULT);
  running.applyPlainFile(first as PlainFileStep);
  const content = bytesOf("second");
  storeBytes(running, content);
  running.commit(fileCommit(2n, content, revision));
  const store = running.crash();
  const facts = () =>
    store.readRequestFacts({
      vault: VAULT,
      device: "device",
      epochs: [],
      lineages: [],
      positions: [],
      coldStartId: null,
    }).plainFilesPending;
  assert.equal(facts(), true, "a change left unfinished at startup keeps the vault closed");
  store.userWrite(VAULT, PATH, bytesOf("user edit"));
  const [step] = store.readPending(VAULT);
  assert.deepEqual(store.applyPlainFile(step as PlainFileStep), {
    kind: "failed",
    cause: "disk-changed",
  });
  assert.equal(facts(), false, "the disk check decides that file (FR-135)");

  store.failPlainFile("io");
  store.applyPlainFile(step as PlainFileStep);
  assert.equal(facts(), true, "an I/O failure on that step keeps the vault closed again");
});

test("a change that fails while running does not close the vault (FR-027)", () => {
  const { store } = committedStore();
  const facts = () =>
    store.readRequestFacts({
      vault: VAULT,
      device: "device",
      epochs: [],
      lineages: [],
      positions: [],
      coldStartId: null,
    }).plainFilesPending;
  assert.equal(facts(), false, "committed while running");
  const [step] = store.readPending(VAULT);
  store.failPlainFile("io");
  store.applyPlainFile(step as PlainFileStep);
  assert.equal(facts(), false, "the failure withholds nothing");
});

test("a step unfinished at startup closes the vault until a retry applies it", () => {
  const { store: running } = committedStore();
  const store = running.crash();
  const facts = () =>
    store.readRequestFacts({
      vault: VAULT,
      device: "device",
      epochs: [],
      lineages: [],
      positions: [],
      coldStartId: null,
    }).plainFilesPending;
  assert.equal(facts(), true, "the change was pending when the store opened");
  const [step] = store.readPending(VAULT);
  store.failPlainFile("io");
  store.applyPlainFile(step as PlainFileStep);
  assert.equal(facts(), true, "a failed startup step keeps the vault closed");
  assert.deepEqual(store.applyPlainFile(step as PlainFileStep), { kind: "applied" });
  assert.equal(facts(), false, "the step that applied ended the closure");
});

test("a revision committed without an entry that names it is refused", () => {
  const { store, revision } = committedStore();
  const content = bytesOf("second");
  storeBytes(store, content);
  const { entry: _entry, ...withoutEntry } = fileCommit(2n, content, revision);
  assert.throws(() => store.commit(withoutEntry), /journal entry/);
  assert.equal(store.loadBoot().vaults[0]?.head, toSeq(1n), "nothing was written");
});

test("a new vault serves the genesis position, and an opened one its own record", () => {
  const store = new InMemoryServerStore();
  const query = { vault: VAULT, snapshot: null, pageToken: null, pageSize: null };
  const fresh = store.readManifest(query);
  assert.equal(fresh.kind === "page" ? fresh.snapshot.check : null, genesisCheck(VAULT));
  const { store: moved } = committedStore();
  assert.equal(moved.readManifest({ ...query, snapshot: toSeq(0n) }).kind, "snapshot-expired");
});

test("bytes a crash left aside are kept as a finding when their path has been taken", () => {
  const edit = bytesOf("edit that landed late");
  const later = bytesOf("a second edit, while the server was down");
  let kept = 0;
  for (let writes = 0; writes < 40; writes++) {
    const storage = new FaultInjectingStorage();
    const store = new InMemoryServerStore({ io: storage });
    const first = bytesOf("first");
    storeBytes(store, first);
    const created = fileCommit(1n, first, null);
    store.commit(created);
    store.applyPlainFile(store.readPending(VAULT)[0] as PlainFileStep);
    const content = bytesOf("second");
    storeBytes(store, content);
    store.commit(fileCommit(2n, content, created.revisions?.[0] as Revision));
    store.landEditAfterCheck(VAULT, PATH, edit);
    store.crashInsideNextWrite(writes);
    try {
      store.applyPlainFile(store.readPending(VAULT)[0] as PlainFileStep);
      break;
    } catch (error) {
      assert.ok(error instanceof SimulatedServerCrash, `${error}`);
    }
    storage.crash();
    const aside = store.displacedContents(VAULT).some((bytes) => sameContent(bytes, edit));
    // While both names still reach one file, a save in place replaces the edit under both names.
    if (!aside || store.userRead(VAULT, PATH) !== null) continue;
    store.userWrite(VAULT, PATH, later);
    const reopened = store.reopen();
    kept++;
    assert.deepEqual(reopened.userRead(VAULT, PATH), later, "the newer edit stays at the path");
    assert.deepEqual(reopened.displacedContents(VAULT), [], "nothing is left aside");
    const hash = sha256ContentHash(edit);
    assert.deepEqual(
      reopened.readContent({
        vault: VAULT,
        hash,
        offset: toByteSize(0),
        length: toByteSize(edit.length),
      }),
      edit,
      "the displaced bytes are retained",
    );
    const findings = reopened.findingRecords(VAULT);
    assert.deepEqual(
      findings.map((finding) => [finding.category, finding.state, finding.contentHash]),
      [["genuine-edit", "held", hash]],
      "and recorded for the owner",
    );
    assert.equal(reopened.releaseContent(VAULT, hash), false, "and protected");
  }
  assert.ok(kept > 0, "a crash landed while the edit was aside");
});

test("a step the store never committed fails without touching the disk", () => {
  const { store } = committedStore();
  const [step] = store.readPending(VAULT);
  const unknown = { ...(step as PlainFileStep), ordinal: toSafeCount(9) };
  assert.deepEqual(store.applyPlainFile(unknown), { kind: "failed", cause: "io" });
});

test("scanDisk returns a scripted finding of every category", () => {
  const store = new InMemoryServerStore();
  const hash = sha256ContentHash(bytesOf("x"));
  const file = "file-one" as Revision["fileId"];
  const matches = "revision-one" as Revision["revisionId"];
  const at = (name: string) => name as VaultPath;
  const scripted: DiskFinding[] = [
    { category: "genuine-edit", path: at("a"), file, hash, size: 1 },
    { category: "new-file", path: at("b"), hash, size: 1 },
    { category: "restored-old-copy", path: at("c"), file, hash, matches },
    { category: "emptied", path: at("d"), file },
    { category: "missing", path: at("e"), file },
    { category: "unreadable", path: at("f"), file: null },
    { category: "symlink", path: at("g") },
    { category: "canonical-collision", path: at("h"), otherPath: at("i") },
  ];
  store.scriptFindings(VAULT, scripted);
  assert.deepEqual(store.scanDisk(VAULT), scripted);
  assert.deepEqual(store.crash().scanDisk(VAULT), scripted, "the disk outlives a crash");
});

test("a scripted finding replaces what the plain tree would report at that path", () => {
  const { store } = committedStore();
  const [step] = store.readPending(VAULT);
  store.applyPlainFile(step as PlainFileStep);
  store.userWrite(VAULT, PATH, bytesOf("edited"));
  store.scriptFindings(VAULT, [{ category: "unreadable", path: PATH, file: null }]);
  assert.deepEqual(
    store.scanDisk(VAULT).map((finding) => finding.category),
    ["unreadable"],
  );
});

test("the quota is reached once the vault's content fills it", () => {
  const store = new InMemoryServerStore();
  const content = bytesOf("12345");
  assert.equal(store.quotaReached(VAULT), false);
  store.setQuota(VAULT, 5);
  assert.equal(store.quotaReached(VAULT), false);
  storeBytes(store, content);
  assert.equal(store.quotaReached(VAULT), true);
  const facts = store.readOpFacts({
    vault: VAULT,
    operationId: "op" as never,
    file: null,
    revisions: [],
    paths: [],
    canonicalKeys: [],
    hashes: [],
  });
  assert.equal(facts.quotaReached, true);
  assert.equal(store.quotaReached("other-vault"), false);
  store.setQuota(VAULT, null);
  assert.equal(store.quotaReached(VAULT), false);
});

test("an upload session expires 7 days after its last chunk", () => {
  const store = new InMemoryServerStore();
  const content = bytesOf("abcdef");
  const open = {
    vault: VAULT,
    device: "device",
    epoch: "epoch" as never,
    hash: sha256ContentHash(content),
    size: toByteSize(content.length),
    chunkSize: toByteSize(3),
  };
  assert.equal(store.openUpload(open).state, "open");
  store.setNow(7 * 24 * 60 * 60 * 1000 + 1);
  const chunk = content.subarray(0, 3);
  const put = {
    vault: VAULT,
    device: "device",
    epoch: "epoch" as never,
    hash: open.hash,
    index: toChunkIndex(0),
    chunkHash: sha256ContentHash(chunk),
    bytes: chunk,
  };
  assert.equal(store.putChunk(put).state, "expired");
  assert.equal(store.openUpload(open).state, "expired");
  assert.equal(store.openUpload(open).state, "open", "a new session starts afterwards");
});

test("an upload session belongs to one device and one epoch", () => {
  const store = new InMemoryServerStore();
  const content = bytesOf("abc");
  store.openUpload({
    vault: VAULT,
    device: "device",
    epoch: "epoch" as never,
    hash: sha256ContentHash(content),
    size: toByteSize(content.length),
    chunkSize: toByteSize(3),
  });
  const put = {
    vault: VAULT,
    device: "another-device",
    epoch: "epoch" as never,
    hash: sha256ContentHash(content),
    index: toChunkIndex(0),
    chunkHash: sha256ContentHash(content),
    bytes: content,
  };
  assert.equal(store.putChunk(put).accepted, false);
  assert.equal(
    store.putChunk({ ...put, device: "device", epoch: "other" as never }).accepted,
    false,
  );
  assert.equal(store.putChunk({ ...put, device: "device" }).state, "complete");
});

test("reading content the vault does not hold throws", () => {
  const store = new InMemoryServerStore();
  assert.throws(
    () =>
      store.readContent({
        vault: VAULT,
        hash: sha256ContentHash(bytesOf("x")),
        offset: toByteSize(0),
        length: toByteSize(1),
      }),
    ContentNotHeldError,
  );
});

test("a committed entry or revision cannot be written twice", () => {
  const { store, revision } = committedStore();
  const content = bytesOf("second");
  storeBytes(store, content);
  const again = fileCommit(2n, content, revision);
  const reused = {
    ...again,
    revisions: [{ ...(again.revisions?.[0] as Revision), revisionId: revision.revisionId }],
  };
  assert.throws(() => store.commit(reused), /revision identifier/);
  assert.equal(store.loadBoot().vaults[0]?.head, toSeq(1n), "nothing was written");
});

test("a commit cannot rewind the last applied revision", () => {
  const { store, revision } = committedStore();
  const [step] = store.readPending(VAULT);
  store.applyPlainFile(step as PlainFileStep);
  const content = bytesOf("second");
  storeBytes(store, content);
  store.commit(fileCommit(2n, content, revision));
  const facts = store.readOpFacts({
    vault: VAULT,
    operationId: "op" as never,
    file: revision.fileId,
    revisions: [],
    paths: [],
    canonicalKeys: [],
    hashes: [],
  });
  assert.equal(facts.file?.lastAppliedRevision, revision.revisionId);
});
