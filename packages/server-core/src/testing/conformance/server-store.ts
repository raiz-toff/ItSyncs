import {
  type AuthTag,
  type CanonicalKey,
  type ContentHash,
  coldStartIdFromBytes,
  type EpochId,
  epochIdFromBytes,
  type FileId,
  fileIdFromBytes,
  genesisCheck,
  type HistoryCheck,
  historyCheckFromBytes,
  holdIdFromBytes,
  type JournalPosition,
  lineageIdFromBytes,
  type MaybePromise,
  operationIdFromBytes,
  type RevisionId,
  revisionIdFromBytes,
  type Seq,
  sha256,
  sha256ContentHash,
  toByteSize,
  toChunkIndex,
  toCounter,
  toSafeCount,
  toSeq,
  toServerTimeMs,
  utf8Encode,
  type VaultId,
  type VaultPath,
} from "@obsidockd/protocol";
import {
  assertDurableConnections,
  type ConformanceHarness,
  dataEqual,
  type KitReport,
  runKit,
  throwsOrRejects,
} from "@obsidockd/protocol/testing";
import type {
  ColdStartRecord,
  CommitReceipt,
  CommitTransaction,
  DeleteHold,
  DeviceRecord,
  DiskFindingRecord,
  EpochRecord,
  File,
  FindingId,
  JournalEntry,
  LineageRecord,
  OpFacts,
  OpFactsQuery,
  PendingPlainChange,
  PlainFileResult,
  RequestFactsQuery,
  RestoreJobId,
  Revision,
  ServerMeta,
  ServerStore,
  UndoPointId,
  VaultRestoreJob,
} from "../../ports/index.js";

type CommitResult = CommitReceipt | "precondition-failed" | "content-gone";

/** What the kit needs beyond the port. Each hook acts on the implementation's real storage. */
export interface ServerStoreSubject {
  readonly store: ServerStore;
  /** Changes the plain file tree as a user or another program would. */
  diskWrite(vault: VaultId, path: VaultPath, bytes: Uint8Array): MaybePromise<void>;
  diskRemove(vault: VaultId, path: VaultPath): MaybePromise<void>;
  diskRead(vault: VaultId, path: VaultPath): MaybePromise<Uint8Array | null>;
  /** Runs compaction and returns how many entries it removed. */
  compact(vault: VaultId): MaybePromise<number>;
  /**
   * The next durable call crashes after this many internal writes. It throws or rejects, and the kit
   * then calls `crashAndReopen`. With more writes than the call needs, it completes.
   */
  crashInsideNextWrite(writes: number): MaybePromise<void>;
  /** Starts a commit whose flush is held back until `release`, which returns its result. */
  startHeldCommit(
    transaction: CommitTransaction,
  ): MaybePromise<{ release(): MaybePromise<CommitResult> }>;
  /** The next step at this path has this edit land after its check and before its first rename. */
  landEditAfterCheck(vault: VaultId, path: VaultPath, bytes: Uint8Array): MaybePromise<void>;
  /** The next step at this path has this edit land after it moved the old file aside. */
  landEditAfterAside(vault: VaultId, path: VaultPath, bytes: Uint8Array): MaybePromise<void>;
  /** The bytes steps have moved aside, outside the vault tree, and not yet released. */
  displacedContents(vault: VaultId): MaybePromise<readonly Uint8Array[]>;
  findings(vault: VaultId): MaybePromise<readonly DiskFindingRecord[]>;
  /** Asks retention to remove this content now. Returns false when a rule protects it. */
  releaseContent(vault: VaultId, hash: ContentHash): MaybePromise<boolean>;
  /** Drops position records below the floor, as retention does. */
  prunePositions(vault: VaultId, floor: Seq): MaybePromise<void>;
  /** Retention's floor moves here, so revisions below it lose the protection of history. */
  setRetentionFloor(vault: VaultId, floor: Seq): MaybePromise<void>;
  /** Manifest snapshots below this position can no longer be served. */
  expireSnapshots(vault: VaultId, below: Seq): MaybePromise<void>;
  /** The next step at this path fails with an I/O error and changes nothing. */
  failNextStep(vault: VaultId, path: VaultPath): MaybePromise<void>;
  /** The server's secret is lost and replaced. Returns the new secret's generation. */
  replaceSecret(): MaybePromise<number>;
  /** From now on the vault has reached its quota. */
  reachQuota(vault: VaultId): MaybePromise<void>;
  /** Every journal entry the vault keeps, as stored and by sequence: no port read returns one so. */
  entries(vault: VaultId): MaybePromise<readonly JournalEntry[]>;
  /** Every restore or undo job recorded for the vault, which no port read returns. */
  restoreJobs(vault: VaultId): MaybePromise<readonly VaultRestoreJob[]>;
}

const VAULT: VaultId = "vault-one";
const OTHER_VAULT: VaultId = "vault-two";
const DEVICE = "device-one";
const EPOCH: EpochId = epochIdFromBytes(new Uint8Array(16).fill(7));
const OTHER_EPOCH: EpochId = epochIdFromBytes(new Uint8Array(16).fill(8));
/** Above 2^53, so a store that keeps numbers as doubles loses the low bits. */
const BIG = 9007199254740993n;

const text = (value: string): Uint8Array => utf8Encode(value);
const path = (value: string): VaultPath => value as VaultPath;
const hashOf = sha256ContentHash;
const PAGE_ALL = toSafeCount(1000);

/** Sixteen bytes that differ for every value of `counter`. */
function idBytes(tag: number, counter: number): Uint8Array {
  const bytes = new Uint8Array(16).fill(tag);
  for (let i = 0, rest = counter; i < 6; i++, rest = Math.floor(rest / 256)) bytes[i] = rest % 256;
  return bytes;
}

function checkFor(seq: Seq): HistoryCheck {
  return historyCheckFromBytes(sha256(utf8Encode(`check-${seq}`)));
}

interface BookFile {
  readonly fileId: FileId;
  readonly path: VaultPath;
  readonly revisionId: RevisionId;
  readonly hash: ContentHash;
  readonly size: number;
  readonly ordinal: number;
  readonly state: "live" | "deleted";
  readonly contentRevision: RevisionId;
  readonly pathRevision: RevisionId;
}

interface BuiltRevision {
  readonly revision: Revision;
  readonly after: BookFile;
  readonly record: File;
}

/** A transaction, the content it needs, and what the book learns once it commits. */
interface Draft {
  readonly transaction: CommitTransaction;
  readonly contents: readonly Uint8Array[];
  readonly learn: () => void;
}

interface MemberMove {
  readonly file: FileId;
  readonly toPath: VaultPath;
}

/** Writes well-formed journal transactions, so each case states only what it is about. */
class Book {
  readonly vault: VaultId;
  readonly files = new Map<FileId, BookFile>();
  head: Seq;
  #entries = 0;
  #ids = 0;

  constructor(vault: VaultId = VAULT, head: Seq = toSeq(0n)) {
    this.vault = vault;
    this.head = head;
  }

  file(id: FileId): BookFile {
    const file = this.files.get(id);
    if (file === undefined) throw new RangeError("the book does not know this file");
    return file;
  }

  /** The transaction that creates the vault at the book's starting position. */
  opening(): CommitTransaction {
    const check = checkFor(this.head);
    return {
      vault: this.vault,
      expect: { head: toSeq(0n), files: [] },
      vaultUpdate: {
        nextSeq: toSeq(this.head + 1n),
        head: this.head,
        headCheck: check,
        entryCount: toSafeCount(0),
      },
      position: { vaultId: this.vault, seq: this.head, check },
    };
  }

  #nextId(tag: number): Uint8Array {
    this.#ids++;
    return idBytes(tag, this.#ids + (this.vault === VAULT ? 0 : 100000));
  }

  #revision(
    seq: Seq,
    before: BookFile | null,
    fileId: FileId,
    at: VaultPath,
    hash: ContentHash,
    size: number,
    state: "live" | "deleted",
    changes: Revision["changes"],
  ): BuiltRevision {
    const revisionId = revisionIdFromBytes(this.#nextId(2));
    const ordinal = (before?.ordinal ?? 0) + 1;
    const contentRevision = changes.includes("content")
      ? revisionId
      : (before?.contentRevision ?? revisionId);
    const pathRevision = changes.includes("path")
      ? revisionId
      : (before?.pathRevision ?? revisionId);
    const revision: Revision = {
      revisionId,
      fileId,
      parents: before === null ? [] : [before.revisionId],
      contentHash: hash,
      size: toByteSize(size),
      path: at,
      canonicalKey: at as unknown as CanonicalKey,
      state,
      changes,
      origin: "device",
      operationId: operationIdFromBytes(this.#nextId(3)),
      seq,
      fileOrdinal: toSafeCount(ordinal),
      role: "current",
      envelope: null,
    };
    const after: BookFile = {
      fileId,
      path: at,
      revisionId,
      hash,
      size,
      ordinal,
      state,
      contentRevision,
      pathRevision,
    };
    const record: File = {
      fileId,
      vaultId: this.vault,
      path: at,
      canonicalKey: at as unknown as CanonicalKey,
      state,
      latestRevision: revisionId,
      latestContentRevision: contentRevision,
      latestPathRevision: pathRevision,
      conflictCopyOf: null,
      lastAppliedRevision: null,
    };
    return { revision, after, record };
  }

  #change(
    seq: Seq,
    fileId: FileId,
    ordinal: number,
    action: PendingPlainChange["action"],
    fromPath: VaultPath | null,
    toPath: VaultPath | null,
    contentHash: ContentHash | null,
  ): PendingPlainChange {
    return {
      vaultId: this.vault,
      seq,
      fileId,
      ordinal: toSafeCount(ordinal),
      action,
      fromPath,
      toPath,
      contentHash,
      state: "pending",
      preservedDiskHashes: [],
    };
  }

  #draft(
    seq: Seq,
    kind: NonNullable<CommitTransaction["entry"]>["kind"],
    steps: readonly {
      readonly before: BookFile | null;
      readonly built: BuiltRevision;
      readonly change: PendingPlainChange;
    }[],
    contents: readonly Uint8Array[],
    extra: Partial<CommitTransaction> = {},
  ): Draft {
    const operationId = operationIdFromBytes(this.#nextId(4));
    const check = checkFor(seq);
    const entries = this.#entries + 1;
    const members =
      kind === "folder-move"
        ? steps.map(({ before, built }) => ({
            fileId: built.after.fileId,
            revisionId: built.after.revisionId,
            fromPath: before?.path ?? built.after.path,
            toPath: built.after.path,
          }))
        : [];
    return {
      contents,
      transaction: {
        vault: this.vault,
        expect: {
          head: this.head,
          files: steps.map(({ before, built }) => ({
            file: built.after.fileId,
            latestRevision: before?.revisionId ?? "absent",
          })),
        },
        vaultUpdate: {
          nextSeq: toSeq(seq + 1n),
          head: seq,
          headCheck: check,
          entryCount: toSafeCount(entries),
        },
        entry: {
          vaultId: this.vault,
          seq,
          kind,
          fileId: null,
          revisions: steps.map(({ built }) => built.after.revisionId),
          members,
          operationId,
          autoMerged: false,
          holdId: null,
          device: null,
          envelope: null,
        },
        revisions: steps.map(({ built }) => built.revision),
        files: steps.map(({ built }) => built.record),
        position: { vaultId: this.vault, seq, check },
        operation: {
          vaultId: this.vault,
          operationId,
          kind: "edit",
          target: null,
          base: null,
          contentHash: null,
          outcome: "committed",
          result: {},
          decidedAtHead: seq,
        },
        pendingPlain: steps.map(({ change }) => change),
        ...extra,
      },
      learn: () => {
        this.head = seq;
        this.#entries = entries;
        for (const { built } of steps) this.files.set(built.after.fileId, built.after);
      },
    };
  }

  create(at: VaultPath, bytes: Uint8Array): Draft & { readonly fileId: FileId } {
    const seq = toSeq(this.head + 1n);
    const fileId = fileIdFromBytes(this.#nextId(1));
    const hash = hashOf(bytes);
    const built = this.#revision(seq, null, fileId, at, hash, bytes.length, "live", [
      "content",
      "path",
    ]);
    const change = this.#change(seq, fileId, 0, "write", null, at, hash);
    const step = { before: null, built, change };
    return { ...this.#draft(seq, "create", [step], [bytes]), fileId };
  }

  edit(fileId: FileId, bytes: Uint8Array, extra: Partial<CommitTransaction> = {}): Draft {
    const seq = toSeq(this.head + 1n);
    const before = this.file(fileId);
    const hash = hashOf(bytes);
    const built = this.#revision(seq, before, fileId, before.path, hash, bytes.length, "live", [
      "content",
    ]);
    const change = this.#change(seq, fileId, 0, "write", null, before.path, hash);
    return this.#draft(seq, "edit", [{ before, built, change }], [bytes], extra);
  }

  move(fileId: FileId, toPath: VaultPath): Draft {
    return this.#moves("move", [{ file: fileId, toPath }]);
  }

  folderMove(members: readonly MemberMove[]): Draft {
    return this.#moves("folder-move", members);
  }

  #moves(kind: "move" | "folder-move", members: readonly MemberMove[]): Draft {
    const seq = toSeq(this.head + 1n);
    const steps = members.map((member, ordinal) => {
      const before = this.file(member.file);
      const built = this.#revision(
        seq,
        before,
        member.file,
        member.toPath,
        before.hash,
        before.size,
        "live",
        ["path"],
      );
      const change = this.#change(
        seq,
        member.file,
        ordinal,
        "move",
        before.path,
        member.toPath,
        before.hash,
      );
      return { before, built, change };
    });
    return this.#draft(seq, kind, steps, []);
  }

  remove(fileId: FileId): Draft {
    const seq = toSeq(this.head + 1n);
    const before = this.file(fileId);
    const built = this.#revision(
      seq,
      before,
      fileId,
      before.path,
      before.hash,
      before.size,
      "deleted",
      ["content"],
    );
    const change = this.#change(seq, fileId, 0, "remove", before.path, null, null);
    return this.#draft(seq, "delete", [{ before, built, change }], []);
  }
}

function findingRecord(
  overrides: Partial<DiskFindingRecord> &
    Pick<DiskFindingRecord, "category" | "path" | "state" | "contentHash">,
): DiskFindingRecord {
  const id = `${overrides.path}/${overrides.category}/${overrides.contentHash ?? "none"}`;
  return {
    findingId: id as FindingId,
    occurrence: toSafeCount(1),
    vaultId: VAULT,
    fileId: null,
    baseRevision: null,
    unavailableReason: null,
    foundAt: toServerTimeMs(1),
    ...overrides,
  };
}

function deviceRecord(lastCounter: bigint, cursor: Seq | null): DeviceRecord {
  return {
    deviceId: DEVICE,
    vaultId: VAULT,
    currentLineage: null,
    lastCounter: toCounter(lastCounter),
    lastRequestDigest: new Uint8Array(32).fill(3),
    lastDeclaredCursor: cursor,
    reconcileOpen: false,
    cursorAdvancedAt: null,
    lastAckAt: null,
    report: null,
    lastContactAt: null,
    lastRejection: null,
    flags: [],
  };
}

function epochRecord(epoch: EpochId, status: EpochRecord["status"]): EpochRecord {
  return { epoch, status, origin: "issued", cause: "first-start", createdAt: toServerTimeMs(1) };
}

const LINEAGE_RECORD: LineageRecord = {
  lineage: lineageIdFromBytes(idBytes(6, 1)),
  deviceId: DEVICE,
  epoch: EPOCH,
  status: "current",
};

const COLD_START_RECORD: ColdStartRecord = {
  deviceId: DEVICE,
  coldStartId: coldStartIdFromBytes(idBytes(5, 1)),
  lineage: LINEAGE_RECORD.lineage,
  epoch: EPOCH,
};

function holdRecord(fileId: FileId, base: RevisionId, counter: number): DeleteHold {
  return {
    holdId: holdIdFromBytes(idBytes(10, counter)),
    vaultId: VAULT,
    fileId,
    base,
    operationId: operationIdFromBytes(idBytes(11, counter)),
    deviceId: DEVICE,
    state: "pending",
  };
}

function factsQuery(overrides: Partial<RequestFactsQuery> = {}): RequestFactsQuery {
  return {
    vault: VAULT,
    device: DEVICE,
    epochs: [],
    lineages: [],
    positions: [],
    coldStartId: null,
    ...overrides,
  };
}

/** Rules 1 to 23 of table-h-interfaces section 7, and the reads the machines rely on. */
export function runServerStoreConformance(
  harness: ConformanceHarness<ServerStoreSubject>,
): Promise<KitReport> {
  const { assert } = harness;

  const committed = async (store: ServerStore, draft: Draft): Promise<void> => {
    for (const bytes of draft.contents) {
      await store.storeContent({
        vault: draft.transaction.vault,
        hash: hashOf(bytes),
        size: toByteSize(bytes.length),
        source: { kind: "bytes", bytes },
      });
    }
    const result = await store.commit(draft.transaction);
    assert.ok(typeof result === "object", `the commit went through, got ${String(result)}`);
    draft.learn();
  };

  const stored = async (store: ServerStore, bytes: Uint8Array): Promise<void> => {
    await store.storeContent({
      vault: VAULT,
      hash: hashOf(bytes),
      size: toByteSize(bytes.length),
      source: { kind: "bytes", bytes },
    });
  };

  /** Commits records that change no file, at the book's head. */
  const recorded = async (
    subject: ServerStoreSubject,
    book: Book,
    records: Partial<CommitTransaction>,
  ): Promise<void> => {
    const result = await subject.store.commit({
      vault: book.vault,
      expect: { head: book.head, files: [] },
      ...records,
    });
    assert.ok(typeof result === "object", "the records committed");
  };

  const opFacts = (store: ServerStore, query: Partial<OpFactsQuery> = {}): Promise<OpFacts> =>
    Promise.resolve(
      store.readOpFacts({
        vault: VAULT,
        operationId: operationIdFromBytes(new Uint8Array(16)),
        file: null,
        revisions: [],
        paths: [],
        canonicalKeys: [],
        hashes: [],
        ...query,
      }),
    );

  const vaultClosed = async (
    subject: ServerStoreSubject,
    vault: VaultId = VAULT,
  ): Promise<boolean> =>
    (await subject.store.readRequestFacts(factsQuery({ vault }))).plainFilesPending;

  const opened = async (subject: ServerStoreSubject, book: Book = new Book()): Promise<Book> => {
    const result = await subject.store.commit(book.opening());
    assert.ok(typeof result === "object", "the vault opened");
    return book;
  };

  /** A subject whose vault holds one file, applied to the plain tree. */
  const withFile = async (
    at: VaultPath = path("notes/a.md"),
    bytes: Uint8Array = text("first"),
  ): Promise<{ subject: ServerStoreSubject; book: Book; file: FileId }> => {
    const subject = await harness.make();
    const book = await opened(subject);
    const draft = book.create(at, bytes);
    await committed(subject.store, draft);
    await applyAll(subject);
    return { subject, book, file: draft.fileId };
  };

  /** Applies each pending step once, in order, and returns the results. */
  const applyAll = async (
    subject: ServerStoreSubject,
    vault: VaultId = VAULT,
  ): Promise<readonly PlainFileResult[]> => {
    const results: PlainFileResult[] = [];
    for (const step of await subject.store.readPending(vault)) {
      results.push(await subject.store.applyPlainFile(step));
    }
    return results;
  };

  /** Applies until nothing is pending, crashing nowhere. */
  const settle = async (subject: ServerStoreSubject): Promise<void> => {
    for (let round = 0; round < 32; round++) {
      if ((await subject.store.readPending(VAULT)).length === 0) return;
      await applyAll(subject);
    }
    assert.fail("pending steps never finished");
  };

  /** One pending step of the vault, the only one the case expects. */
  const onlyPending = async (subject: ServerStoreSubject): Promise<PendingPlainChange> => {
    const pending = await subject.store.readPending(VAULT);
    assert.equal(pending.length, 1, "one step is pending");
    return pending[0] as PendingPlainChange;
  };

  /**
   * The file at notes/a.md is gone and flagged missing, and one commit with no entry adds the change
   * that puts its newest content back, at the vault's head and the file's next ordinal
   * (data-model 2.14). The store is then reopened, with the step still to apply.
   */
  const putBackCommitted = async (
    subject: ServerStoreSubject,
    book: Book,
    file: FileId,
    [bytes]: readonly [Uint8Array],
  ): Promise<{ subject: ServerStoreSubject; finding: DiskFindingRecord }> => {
    const at = path("notes/a.md");
    const finding = findingRecord({
      category: "missing",
      path: at,
      state: "flagged",
      contentHash: null,
      fileId: file,
    });
    await recorded(subject, book, { findings: [finding] });
    const known = book.files.get(file) as BookFile;
    const change: PendingPlainChange = {
      vaultId: VAULT,
      seq: book.head,
      fileId: file,
      ordinal: toSafeCount(1),
      action: "write",
      fromPath: null,
      toPath: at,
      contentHash: hashOf(bytes),
      state: "pending",
      preservedDiskHashes: [],
    };
    const result = await subject.store.commit({
      vault: VAULT,
      expect: { head: book.head, files: [{ file, latestRevision: known.revisionId }] },
      pendingPlain: [change],
    });
    assert.ok(typeof result === "object", "the change committed with no entry");
    const reopened = await harness.crashAndReopen(subject);
    assert.deepEqual(await reopened.store.readPending(VAULT), [change], "the step waits");
    return { subject: reopened, finding };
  };

  /** Everything a transaction can change, in a form two states can be compared by. */
  const journalView = async (subject: ServerStoreSubject, book: Book): Promise<unknown> => {
    const { store } = subject;
    const page = await store.readPage({
      vault: book.vault,
      after: toSeq(0n),
      memberOffset: null,
      pageSize: PAGE_ALL,
    });
    const facts = await store.readOpFacts({
      vault: book.vault,
      operationId: operationIdFromBytes(new Uint8Array(16)),
      file: null,
      revisions: [],
      paths: [...book.files.values()].map((file) => file.path),
      canonicalKeys: [],
      hashes: [],
    });
    const boot = await store.loadBoot();
    return {
      head: page.head,
      entries: page.entries.map((entry) => entry.seq),
      live: facts.liveFiles.map((file) => [file.fileId, file.latestRevision]),
      vault: boot.vaults.find((vault) => vault.vaultId === book.vault) ?? null,
      pending: await store.readPending(book.vault),
    };
  };

  const pageSeqs = async (store: ServerStore, vault: VaultId = VAULT): Promise<readonly Seq[]> => {
    const page = await store.readPage({
      vault,
      after: toSeq(0n),
      memberOffset: null,
      pageSize: PAGE_ALL,
    });
    return page.entries.map((entry) => entry.seq);
  };

  const positionHeld = async (store: ServerStore, seq: Seq): Promise<boolean> => {
    const facts = await store.readRequestFacts({
      vault: VAULT,
      device: DEVICE,
      epochs: [],
      lineages: [],
      positions: [seq],
      coldStartId: null,
    });
    return facts.positionRecords.some((record) => record.seq === seq);
  };

  const fileRecord = async (store: ServerStore, file: FileId): Promise<File | null> => {
    const facts = await store.readOpFacts({
      vault: VAULT,
      operationId: operationIdFromBytes(new Uint8Array(16)),
      file,
      revisions: [],
      paths: [],
      canonicalKeys: [],
      hashes: [],
    });
    return facts.file;
  };

  const readWhole = (store: ServerStore, vault: VaultId, bytes: Uint8Array) =>
    store.readContent({
      vault,
      hash: hashOf(bytes),
      offset: toByteSize(0),
      length: toByteSize(bytes.length),
    });

  /**
   * Runs a fixture through every crash point of the calls `act` makes. `check` sees each recovered
   * subject, and `act` then runs to its end on that subject.
   */
  const everyCrashPoint = async <Fixture>(
    build: () => Promise<{ subject: ServerStoreSubject; fixture: Fixture }>,
    act: (subject: ServerStoreSubject, fixture: Fixture) => Promise<void>,
    check: (subject: ServerStoreSubject, fixture: Fixture) => Promise<void>,
  ): Promise<void> => {
    let crashes = 0;
    for (let writes = 0; writes < 400; writes++) {
      const { subject, fixture } = await build();
      await subject.crashInsideNextWrite(writes);
      const crashed = await throwsOrRejects(() => act(subject, fixture));
      if (!crashed) {
        assert.ok(crashes > 0, "the call crashed at least once");
        return;
      }
      crashes++;
      const reopened = await harness.crashAndReopen(subject);
      await check(reopened, fixture);
    }
    assert.fail("the call never ran to its end");
  };

  /** A group move runs to its end through crashes, and leaves `expected` on the plain tree. */
  const groupMoveCase = async (
    start: readonly (readonly [string, string])[],
    moves: readonly (readonly [string, string])[],
  ): Promise<void> => {
    const build = async () => {
      const subject = await harness.make();
      const book = await opened(subject);
      const ids = new Map<string, FileId>();
      for (const [at, content] of start) {
        const draft = book.create(path(at), text(content));
        await committed(subject.store, draft);
        ids.set(at, draft.fileId);
      }
      await settle(subject);
      const members = moves.map(([from, to]) => ({
        file: ids.get(from) as FileId,
        toPath: path(to),
      }));
      await committed(subject.store, book.folderMove(members));
      return { subject, fixture: null };
    };
    const contentOf = new Map(start);
    const expected = moves.map(([from, to]) => [to, contentOf.get(from) as string] as const);
    const moved = new Set(moves.map(([from]) => from));
    const untouched = start.filter(([at]) => !moved.has(at));
    const verify = async (subject: ServerStoreSubject): Promise<void> => {
      for (const [at, content] of [...expected, ...untouched]) {
        assert.deepEqual(await subject.diskRead(VAULT, path(at)), text(content), `${at} content`);
      }
      const targets = new Set(moves.map(([, to]) => to));
      for (const [from] of moves) {
        if (targets.has(from)) continue;
        assert.equal(await subject.diskRead(VAULT, path(from)), null, `${from} was vacated`);
      }
    };
    await everyCrashPoint(
      build,
      async (subject) => {
        await settle(subject);
      },
      async (subject) => {
        await settle(subject);
        await verify(subject);
      },
    );
    const { subject } = await build();
    await settle(subject);
    await verify(subject);
  };

  return runKit(harness, "ServerStore", {
    "a fresh store records the epoch its meta names, as current and issued (FR-116)": async () => {
      const subject = await harness.make();
      const boot = await subject.store.loadBoot();
      const current = boot.epochs.filter((record) => record.status === "current");
      assert.equal(current.length, 1, "exactly one current epoch record");
      assert.equal(current[0]?.epoch, boot.meta.currentEpoch, "the record names the meta's epoch");
      assert.equal(current[0]?.origin, "issued", "the server issued it");
    },
    "rule 1: a commit lands whole": async () => {
      const subject = await harness.make();
      const book = await opened(subject);
      const draft = book.create(path("a.md"), text("one"));
      await committed(subject.store, draft);
      const { entry, operation } = draft.transaction;
      assert.deepEqual(await pageSeqs(subject.store), [entry?.seq], "the entry");
      const facts = await subject.store.readOpFacts({
        vault: VAULT,
        operationId: operation?.operationId as never,
        file: draft.fileId,
        revisions: [book.file(draft.fileId).revisionId],
        paths: [path("a.md")],
        canonicalKeys: [],
        hashes: [hashOf(text("one"))],
      });
      assert.equal(facts.file?.fileId, draft.fileId, "the file");
      assert.equal(facts.revisions.length, 1, "the revision");
      assert.equal(facts.operation?.operationId, operation?.operationId, "the operation record");
      assert.equal(facts.head, entry?.seq, "the head");
      assert.equal(await positionHeld(subject.store, entry?.seq as Seq), true, "the position");
      assert.equal((await subject.store.readPending(VAULT)).length, 1, "the pending change");
    },
    "rule 1: a crash inside a commit leaves all of it or none of it": async () => {
      const reference = await withFile();
      const none = await journalView(reference.subject, reference.book);
      await committed(reference.subject.store, reference.book.edit(reference.file, text("second")));
      const all = await journalView(reference.subject, reference.book);
      const build = async () => {
        const { subject, book, file } = await withFile();
        return { subject, fixture: { book, file } };
      };
      await everyCrashPoint(
        build,
        async (subject, { book, file }) => {
          await committed(subject.store, book.edit(file, text("second")));
        },
        async (subject, { book }) => {
          const found = await journalView(subject, book);
          assert.ok(dataEqual(found, none) || dataEqual(found, all), "a partial transaction");
        },
      );
    },
    "rule 1: a commit resolves only after it is flushed": async () => {
      const { subject, book, file } = await withFile();
      const before = await journalView(subject, book);
      await subject.store.storeContent({
        vault: VAULT,
        hash: hashOf(text("held")),
        size: toByteSize(4),
        source: { kind: "bytes", bytes: text("held") },
      });
      await subject.startHeldCommit(book.edit(file, text("held")).transaction);
      const reopened = await harness.crashAndReopen(subject);
      assert.deepEqual(await journalView(reopened, book), before, "an unflushed commit is lost");

      const flushed = await withFile();
      const log = harness.flushLog().length;
      const draft = flushed.book.edit(flushed.file, text("flushed"));
      await committed(flushed.subject.store, draft);
      if ((await harness.durabilityReport()).engine === "storage-io") {
        assert.ok(harness.flushLog().length > log, "the commit recorded a flush");
      }
    },
    "rule 2: stored content survives a crash": async () => {
      const subject = await harness.make();
      const bytes = text("content");
      await subject.store.storeContent({
        vault: VAULT,
        hash: hashOf(bytes),
        size: toByteSize(bytes.length),
        source: { kind: "bytes", bytes },
      });
      const reopened = await harness.crashAndReopen(subject);
      assert.deepEqual(await readWhole(reopened.store, VAULT, bytes), bytes, "the bytes returned");
    },
    "rule 2: content that does not match its hash is refused": async () => {
      const subject = await harness.make();
      const bytes = text("real");
      const wrong = hashOf(text("claimed"));
      const refused = await throwsOrRejects(() =>
        subject.store.storeContent({
          vault: VAULT,
          hash: wrong,
          size: toByteSize(bytes.length),
          source: { kind: "bytes", bytes },
        }),
      );
      assert.ok(refused, "mismatched bytes are refused");
      const unreadable = await throwsOrRejects(() =>
        subject.store.readContent({
          vault: VAULT,
          hash: wrong,
          offset: toByteSize(0),
          length: toByteSize(1),
        }),
      );
      assert.ok(unreadable, "nothing was retained");
    },
    "rule 2: content from a disk path is verified against the hash": async () => {
      const subject = await harness.make();
      const found = text("on disk");
      await subject.diskWrite(VAULT, path("found.md"), found);
      const refused = await throwsOrRejects(() =>
        subject.store.storeContent({
          vault: VAULT,
          hash: hashOf(text("something else")),
          size: toByteSize(found.length),
          source: { kind: "disk", path: path("found.md") },
        }),
      );
      assert.ok(refused, "a changed file is refused");
      await subject.store.storeContent({
        vault: VAULT,
        hash: hashOf(found),
        size: toByteSize(found.length),
        source: { kind: "disk", path: path("found.md") },
      });
      assert.deepEqual(await readWhole(subject.store, VAULT, found), found, "the found bytes");
    },
    "rule 3: an entry is invisible until it is flushed": async () => {
      const { subject, book, file } = await withFile();
      const before = await pageSeqs(subject.store);
      const draft = book.edit(file, text("held"));
      await subject.store.storeContent({
        vault: VAULT,
        hash: hashOf(text("held")),
        size: toByteSize(4),
        source: { kind: "bytes", bytes: text("held") },
      });
      const held = await subject.startHeldCommit(draft.transaction);
      assert.deepEqual(await pageSeqs(subject.store), before, "no pull sees the held entry");
      const result = await held.release();
      assert.ok(typeof result === "object", "the commit finished");
      assert.deepEqual(
        await pageSeqs(subject.store),
        [...before, draft.transaction.entry?.seq],
        "the flushed entry is visible",
      );
    },
    "rule 3: pages return entries in sequence order": async () => {
      const { subject, book, file } = await withFile();
      for (const value of ["b", "c", "d", "e"]) {
        await committed(subject.store, book.edit(file, text(value)));
      }
      const seen: Seq[] = [];
      let after = toSeq(0n);
      for (let round = 0; round < 16; round++) {
        const page = await subject.store.readPage({
          vault: VAULT,
          after,
          memberOffset: null,
          pageSize: toSafeCount(2),
        });
        seen.push(...page.entries.map((entry) => entry.seq));
        if (!page.more) break;
        after = page.end.seq;
      }
      const sorted = [...seen].sort((a, b) => (a < b ? -1 : 1));
      assert.deepEqual(seen, sorted, "ascending order");
      assert.equal(seen.length, 5, "every entry");
    },
    "rule 4: Seq and Counter round-trip above 2^53": async () => {
      const subject = await harness.make();
      const book = await opened(subject, new Book(VAULT, toSeq(BIG)));
      const draft = book.create(path("big.md"), text("big"));
      await committed(subject.store, draft);
      const seq = draft.transaction.entry?.seq as Seq;
      assert.equal(seq, toSeq(BIG + 1n), "the fixture is above 2^53");
      const device = deviceRecord(BIG + 2n, seq);
      const stored = await subject.store.commit({
        vault: VAULT,
        expect: { head: seq, files: [] },
        device,
      });
      assert.ok(typeof stored === "object", "the device was recorded");
      const reopened = await harness.crashAndReopen(subject);
      const boot = await reopened.store.loadBoot();
      const vault = boot.vaults.find((item) => item.vaultId === VAULT);
      assert.equal(vault?.head, seq, "the head");
      assert.equal(vault?.nextSeq, toSeq(BIG + 2n), "the next sequence");
      const facts = await reopened.store.readRequestFacts({
        vault: VAULT,
        device: DEVICE,
        epochs: [],
        lineages: [],
        positions: [seq],
        coldStartId: null,
      });
      assert.equal(facts.device?.lastCounter, toCounter(BIG + 2n), "the counter");
      assert.equal(facts.device?.lastDeclaredCursor, seq, "the cursor");
      assert.equal(facts.positionRecords[0]?.seq, seq, "the position");
      assert.deepEqual(await pageSeqs(reopened.store), [seq], "the page");
    },
    "rule 5: a position record survives compaction of its entry": async () => {
      const { subject, book, file } = await withFile();
      const first = book.edit(file, text("two"));
      await committed(subject.store, first);
      await committed(subject.store, book.edit(file, text("three")));
      const seq = first.transaction.entry?.seq as Seq;
      assert.ok((await subject.compact(VAULT)) > 0, "compaction removed an entry");
      assert.ok(!(await pageSeqs(subject.store)).includes(seq), "the entry is gone");
      assert.equal(await positionHeld(subject.store, seq), true, "its position record stays");
      const reopened = await harness.crashAndReopen(subject);
      assert.equal(await positionHeld(reopened.store, seq), true, "and survives a crash");
    },
    "rule 6: an applied step is flushed": async () => {
      const { subject, book, file } = await withFile();
      await committed(subject.store, book.edit(file, text("second")));
      const log = harness.flushLog().length;
      assert.deepEqual(await applyAll(subject), [{ kind: "applied" }], "the step applied");
      if ((await harness.durabilityReport()).engine === "storage-io") {
        const kinds = harness
          .flushLog()
          .slice(log)
          .map((flush) => flush.kind);
        assert.ok(kinds.includes("file"), "the new file was flushed");
        assert.ok(kinds.includes("directory"), "its directory was flushed");
      }
      const reopened = await harness.crashAndReopen(subject);
      assert.deepEqual(
        await reopened.diskRead(VAULT, path("notes/a.md")),
        text("second"),
        "the new bytes survive a crash",
      );
      assert.equal((await reopened.store.readPending(VAULT)).length, 0, "nothing is pending");
    },
    "rule 6: a crash inside a step leaves the old bytes or the new bytes": async () => {
      const build = async () => {
        const { subject, book, file } = await withFile();
        await committed(subject.store, book.edit(file, text("second version")));
        return { subject, fixture: null };
      };
      await everyCrashPoint(
        build,
        async (subject) => {
          await applyAll(subject);
        },
        async (subject) => {
          const found = await subject.diskRead(VAULT, path("notes/a.md"));
          assert.ok(
            found !== null &&
              (dataEqual(found, text("first")) || dataEqual(found, text("second version"))),
            "the path holds exactly one whole version",
          );
          await settle(subject);
          assert.deepEqual(
            await subject.diskRead(VAULT, path("notes/a.md")),
            text("second version"),
            "the step finishes after the crash",
          );
        },
      );
    },
    "rule 7: a file changed on disk is left untouched": async () => {
      const { subject, book, file } = await withFile();
      await committed(subject.store, book.edit(file, text("second")));
      await subject.diskWrite(VAULT, path("notes/a.md"), text("user edit"));
      assert.deepEqual(
        await applyAll(subject),
        [{ kind: "failed", cause: "disk-changed" }],
        "the step reports the change",
      );
      assert.deepEqual(
        await subject.diskRead(VAULT, path("notes/a.md")),
        text("user edit"),
        "the edit is untouched",
      );
      assert.equal((await subject.store.readPending(VAULT)).length, 1, "the step stays pending");
    },
    "rule 7: a remove leaves a file changed on disk": async () => {
      const { subject, book, file } = await withFile();
      await committed(subject.store, book.remove(file));
      await subject.diskWrite(VAULT, path("notes/a.md"), text("user edit"));
      assert.deepEqual(
        await applyAll(subject),
        [{ kind: "failed", cause: "disk-changed" }],
        "the step reports the change",
      );
      assert.deepEqual(
        await subject.diskRead(VAULT, path("notes/a.md")),
        text("user edit"),
        "the edit is untouched",
      );
    },
    "rule 7: a preserved hash allows the overwrite": async () => {
      const { subject, book, file } = await withFile();
      const edit = text("user edit");
      await subject.diskWrite(VAULT, path("notes/a.md"), edit);
      await committed(subject.store, book.edit(file, text("second")));
      await subject.store.storeContent({
        vault: VAULT,
        hash: hashOf(edit),
        size: toByteSize(edit.length),
        source: { kind: "bytes", bytes: edit },
      });
      const preserved = await subject.store.commit({
        vault: VAULT,
        expect: { head: book.head, files: [] },
        preserveDisk: [{ path: path("notes/a.md"), hash: hashOf(edit) }],
      });
      assert.ok(typeof preserved === "object", "the preserve committed");
      assert.deepEqual(
        (await onlyPending(subject)).preservedDiskHashes,
        [hashOf(edit)],
        "the hash is on the unapplied change",
      );
      assert.deepEqual(await applyAll(subject), [{ kind: "applied" }], "the step applied");
      assert.deepEqual(
        await subject.diskRead(VAULT, path("notes/a.md")),
        text("second"),
        "the preserved content was replaced",
      );
    },
    "rule 7: a hash preserved in the commit that adds the change counts": async () => {
      const { subject, book, file } = await withFile();
      const edit = text("user edit");
      await subject.diskWrite(VAULT, path("notes/a.md"), edit);
      await subject.store.storeContent({
        vault: VAULT,
        hash: hashOf(edit),
        size: toByteSize(edit.length),
        source: { kind: "bytes", bytes: edit },
      });
      await committed(
        subject.store,
        book.edit(file, text("second"), {
          preserveDisk: [{ path: path("notes/a.md"), hash: hashOf(edit) }],
        }),
      );
      assert.deepEqual(await applyAll(subject), [{ kind: "applied" }], "the step applied");
    },
    "rule 7: a step cannot widen its own preserved hashes": async () => {
      const { subject, book, file } = await withFile();
      await committed(subject.store, book.edit(file, text("second")));
      const edit = text("user edit");
      await subject.diskWrite(VAULT, path("notes/a.md"), edit);
      const step = await onlyPending(subject);
      const forged = { ...step, preservedDiskHashes: [hashOf(edit)] };
      assert.deepEqual(
        await subject.store.applyPlainFile(forged),
        { kind: "failed", cause: "disk-changed" },
        "only the durable record counts",
      );
      assert.deepEqual(
        await subject.diskRead(VAULT, path("notes/a.md")),
        edit,
        "the edit is untouched",
      );
    },
    "rule 7: an absent file with no open missing finding is not written": async () => {
      const { subject, book, file } = await withFile();
      await committed(subject.store, book.edit(file, text("second")));
      await subject.diskRemove(VAULT, path("notes/a.md"));
      assert.deepEqual(
        await applyAll(subject),
        [{ kind: "failed", cause: "disk-changed" }],
        "the disk check decides this file first",
      );
      assert.equal(await subject.diskRead(VAULT, path("notes/a.md")), null, "nothing was written");
    },
    "rule 7: an absent file with an open missing finding is written": async () => {
      const { subject, book, file } = await withFile();
      await subject.diskRemove(VAULT, path("notes/a.md"));
      const recorded = await subject.store.commit({
        vault: VAULT,
        expect: { head: book.head, files: [] },
        findings: [
          findingRecord({
            category: "missing",
            path: path("notes/a.md"),
            state: "flagged",
            contentHash: null,
            fileId: file,
          }),
        ],
      });
      assert.ok(typeof recorded === "object", "the finding was recorded");
      await committed(subject.store, book.edit(file, text("second")));
      assert.deepEqual(await applyAll(subject), [{ kind: "applied" }], "the step applied");
      assert.deepEqual(
        await subject.diskRead(VAULT, path("notes/a.md")),
        text("second"),
        "the file was written (FR-141)",
      );
    },
    "rule 7: a change with no entry puts a missing file back at its own revision": async () => {
      const { subject, book, file } = await withFile();
      await committed(subject.store, book.edit(file, text("second")));
      await settle(subject);
      const applied = (await fileRecord(subject.store, file))?.lastAppliedRevision;
      await subject.diskRemove(VAULT, path("notes/a.md"));
      const { subject: crashed } = await putBackCommitted(subject, book, file, [text("second")]);
      const before = await journalView(crashed, book);
      assert.deepEqual(await applyAll(crashed), [{ kind: "applied" }], "the step applied");
      assert.deepEqual(
        await crashed.diskRead(VAULT, path("notes/a.md")),
        text("second"),
        "the file is back",
      );
      assert.deepEqual(
        (await crashed.findings(VAULT)).map((finding) => finding.state),
        ["resolved"],
        "the finding ended with the step",
      );
      const after = await fileRecord(crashed.store, file);
      assert.equal(after?.lastAppliedRevision, applied, "the same revision");
      assert.deepEqual(
        await journalView(crashed, book),
        { ...(before as object), pending: [] },
        "the journal is as it was",
      );
      assert.deepEqual(await crashed.store.scanDisk(VAULT), [], "the disk matches the journal");
    },
    "rule 7: such a change leaves a file that stands at the path by then": async () => {
      const { subject, book, file } = await withFile();
      await subject.diskRemove(VAULT, path("notes/a.md"));
      const { subject: crashed } = await putBackCommitted(subject, book, file, [text("first")]);
      const other = text("somebody else's");
      await crashed.diskWrite(VAULT, path("notes/a.md"), other);
      assert.deepEqual(
        await applyAll(crashed),
        [{ kind: "failed", cause: "disk-changed" }],
        "the step does not replace it",
      );
      assert.deepEqual(await crashed.diskRead(VAULT, path("notes/a.md")), other, "it is untouched");
      assert.deepEqual(
        (await crashed.findings(VAULT)).map((finding) => finding.state),
        ["flagged"],
        "the finding stays open",
      );
    },
    "rule 7: a change whose missing finding has ended puts nothing back": async () => {
      const { subject, book, file } = await withFile();
      await subject.diskRemove(VAULT, path("notes/a.md"));
      const { subject: crashed, finding } = await putBackCommitted(subject, book, file, [
        text("first"),
      ]);
      await recorded(crashed, book, { findings: [{ ...finding, state: "resolved" }] });
      assert.deepEqual(
        await applyAll(crashed),
        [{ kind: "failed", cause: "disk-changed" }],
        "only an open missing finding lets the step write (FR-141)",
      );
      assert.equal(await crashed.diskRead(VAULT, path("notes/a.md")), null, "nothing was written");
    },
    "rule 7: an open held finding keeps the file unless its hash is preserved": async () => {
      const { subject, book, file } = await withFile();
      const held = text("held edit");
      await subject.store.storeContent({
        vault: VAULT,
        hash: hashOf(held),
        size: toByteSize(held.length),
        source: { kind: "bytes", bytes: held },
      });
      const recorded = await subject.store.commit({
        vault: VAULT,
        expect: { head: book.head, files: [] },
        findings: [
          findingRecord({
            category: "genuine-edit",
            path: path("notes/a.md"),
            state: "held",
            contentHash: hashOf(held),
            fileId: file,
          }),
        ],
      });
      assert.ok(typeof recorded === "object", "the finding was recorded");
      await committed(subject.store, book.edit(file, text("second")));
      assert.deepEqual(
        await applyAll(subject),
        [{ kind: "failed", cause: "disk-changed" }],
        "a held finding stops the overwrite",
      );
      assert.deepEqual(
        await subject.diskRead(VAULT, path("notes/a.md")),
        text("first"),
        "the file is unchanged",
      );
    },
    "rule 7: removing an absent file ends its open missing finding": async () => {
      const { subject, book, file } = await withFile();
      await subject.diskRemove(VAULT, path("notes/a.md"));
      await subject.store.commit({
        vault: VAULT,
        expect: { head: book.head, files: [] },
        findings: [
          findingRecord({
            category: "missing",
            path: path("notes/a.md"),
            state: "flagged",
            contentHash: null,
            fileId: file,
          }),
        ],
      });
      await committed(subject.store, book.remove(file));
      assert.deepEqual(await applyAll(subject), [{ kind: "applied" }], "the step applied");
      assert.equal((await subject.findings(VAULT))[0]?.state, "resolved", "the finding ended");
    },
    "rule 7: a missing finding ends while a held finding at the path stays": async () => {
      const { subject, book, file } = await withFile();
      const held = text("held edit");
      await subject.store.storeContent({
        vault: VAULT,
        hash: hashOf(held),
        size: toByteSize(held.length),
        source: { kind: "bytes", bytes: held },
      });
      await subject.diskRemove(VAULT, path("notes/a.md"));
      await subject.store.commit({
        vault: VAULT,
        expect: { head: book.head, files: [] },
        findings: [
          findingRecord({
            category: "genuine-edit",
            path: path("notes/a.md"),
            state: "held",
            contentHash: hashOf(held),
            fileId: file,
          }),
          findingRecord({
            category: "missing",
            path: path("notes/a.md"),
            state: "flagged",
            contentHash: null,
            fileId: file,
          }),
        ],
      });
      await committed(subject.store, book.edit(file, text("second")));
      assert.deepEqual(await applyAll(subject), [{ kind: "applied" }], "the step applied");
      const states = new Map(
        (await subject.findings(VAULT)).map((finding) => [finding.category, finding.state]),
      );
      assert.equal(states.get("missing"), "resolved", "the missing finding ended");
      assert.equal(states.get("genuine-edit"), "held", "the held finding stays");
      assert.deepEqual(
        await readWhole(subject.store, VAULT, held),
        held,
        "its content is readable",
      );
    },
    "rule 8: applying the same change twice has the effect of once": async () => {
      const { subject, book, file } = await withFile();
      await committed(subject.store, book.edit(file, text("second")));
      const step = await onlyPending(subject);
      assert.deepEqual(await subject.store.applyPlainFile(step), { kind: "applied" }, "first");
      await subject.diskWrite(VAULT, path("notes/a.md"), text("later user edit"));
      assert.deepEqual(await subject.store.applyPlainFile(step), { kind: "applied" }, "second");
      assert.deepEqual(
        await subject.diskRead(VAULT, path("notes/a.md")),
        text("later user edit"),
        "the repeat did not write again",
      );
    },
    "rule 8: a step whose end state is already on disk finishes": async () => {
      const { subject, book, file } = await withFile();
      await committed(subject.store, book.edit(file, text("second")));
      await subject.diskWrite(VAULT, path("notes/a.md"), text("second"));
      assert.deepEqual(await applyAll(subject), [{ kind: "applied" }], "the step finished");
      assert.equal((await subject.store.readPending(VAULT)).length, 0, "nothing is pending");
    },
    "rule 9: compaction removes only superseded content-only edits": async () => {
      const { subject, book, file } = await withFile();
      const first = book.edit(file, text("two"));
      await committed(subject.store, first);
      const superseding = book.edit(file, text("three"));
      await committed(subject.store, superseding);
      const moved = book.move(file, path("notes/moved.md"));
      await committed(subject.store, moved);
      const last = book.edit(file, text("four"));
      await committed(subject.store, last);
      const other = book.create(path("notes/other.md"), text("other"));
      await committed(subject.store, other);
      const otherEdit = book.edit(other.fileId, text("other two"));
      await committed(subject.store, otherEdit);
      const gone = book.remove(other.fileId);
      await committed(subject.store, gone);
      const before = await pageSeqs(subject.store);
      await subject.compact(VAULT);
      const after = await pageSeqs(subject.store);
      const seqOf = (draft: Draft): Seq => draft.transaction.entry?.seq as Seq;
      // A later entry of any kind for the same file supersedes the edit (FR-012).
      for (const [label, draft] of [
        ["an edit superseded by an edit", first],
        ["an edit superseded by a move", superseding],
        ["an edit superseded by a delete", otherEdit],
      ] as const) {
        assert.ok(!after.includes(seqOf(draft)), `${label} is removed`);
      }
      for (const [label, draft] of [
        ["the create", other],
        ["the move", moved],
        ["the delete", gone],
        ["the newest edit, which only another file's entries follow", last],
      ] as const) {
        assert.ok(after.includes(seqOf(draft)), `${label} stays`);
      }
      assert.ok(after.includes(before[0] as Seq), "the first create stays");
    },
    "rule 10: another vault's content never satisfies an operation": async () => {
      const subject = await harness.make();
      await opened(subject);
      const other = await opened(subject, new Book(OTHER_VAULT));
      const bytes = text("shared");
      await subject.store.storeContent({
        vault: VAULT,
        hash: hashOf(bytes),
        size: toByteSize(bytes.length),
        source: { kind: "bytes", bytes },
      });
      const draft = other.create(path("a.md"), bytes);
      assert.equal(
        await subject.store.commit(draft.transaction),
        "content-gone",
        "the other vault does not hold it",
      );
      const facts = await subject.store.readOpFacts({
        vault: OTHER_VAULT,
        operationId: operationIdFromBytes(new Uint8Array(16)),
        file: null,
        revisions: [],
        paths: [],
        canonicalKeys: [],
        hashes: [hashOf(bytes)],
      });
      assert.deepEqual(facts.heldHashes, [], "the hash is not reported as held there");
      assert.ok(
        await throwsOrRejects(() => readWhole(subject.store, OTHER_VAULT, bytes)),
        "the content cannot be read there",
      );
      const upload = await subject.store.openUpload({
        vault: OTHER_VAULT,
        device: DEVICE,
        epoch: EPOCH,
        hash: hashOf(bytes),
        size: toByteSize(bytes.length),
        chunkSize: toByteSize(4),
      });
      assert.equal(upload.state, "open", "the upload cannot be skipped");
    },
    "rule 11: a commit with a failed expect changes nothing": async () => {
      const { subject, book, file } = await withFile();
      const before = await journalView(subject, book);
      const wrongHead = book.edit(file, text("two")).transaction;
      assert.equal(
        await subject.store.commit({
          ...wrongHead,
          expect: { ...wrongHead.expect, head: toSeq(book.head + 7n) },
        }),
        "precondition-failed",
        "a stale head",
      );
      const wrongFile = book.edit(file, text("two")).transaction;
      assert.equal(
        await subject.store.commit({
          ...wrongFile,
          expect: {
            head: book.head,
            files: [{ file, latestRevision: revisionIdFromBytes(new Uint8Array(16).fill(250)) }],
          },
        }),
        "precondition-failed",
        "a stale revision",
      );
      const wrongAbsent = book.edit(file, text("two")).transaction;
      assert.equal(
        await subject.store.commit({
          ...wrongAbsent,
          expect: { head: book.head, files: [{ file, latestRevision: "absent" }] },
        }),
        "precondition-failed",
        "a file that exists where none was expected",
      );
      assert.deepEqual(await journalView(subject, book), before, "nothing changed");
      const reopened = await harness.crashAndReopen(subject);
      assert.deepEqual(await journalView(reopened, book), before, "nothing changed durably");
    },
    "rule 12: a received chunk survives a crash": async () => {
      const subject = await harness.make();
      const bytes = text("abcdefgh");
      const upload = {
        vault: VAULT,
        device: DEVICE,
        epoch: EPOCH,
        hash: hashOf(bytes),
        size: toByteSize(bytes.length),
        chunkSize: toByteSize(4),
      };
      await subject.store.openUpload(upload);
      const chunk = bytes.subarray(0, 4);
      const put = await subject.store.putChunk({
        vault: VAULT,
        device: DEVICE,
        epoch: EPOCH,
        hash: upload.hash,
        index: toChunkIndex(0),
        chunkHash: hashOf(chunk),
        bytes: chunk,
      });
      assert.equal(put.accepted, true, "the chunk verified");
      assert.deepEqual(put.receivedChunks, [0], "the chunk is received");
      const reopened = await harness.crashAndReopen(subject);
      const status = await reopened.store.openUpload(upload);
      assert.deepEqual(status.receivedChunks, [0], "the chunk is still received after a crash");
    },
    "rule 12: a crash inside putChunk never reports a chunk it lost": async () => {
      const bytes = text("abcdefgh");
      const upload = {
        vault: VAULT,
        device: DEVICE,
        epoch: EPOCH,
        hash: hashOf(bytes),
        size: toByteSize(bytes.length),
        chunkSize: toByteSize(4),
      };
      const chunk = bytes.subarray(0, 4);
      await everyCrashPoint(
        async () => {
          const subject = await harness.make();
          await subject.store.openUpload(upload);
          return { subject, fixture: null };
        },
        async (subject) => {
          await subject.store.putChunk({
            vault: VAULT,
            device: DEVICE,
            epoch: EPOCH,
            hash: upload.hash,
            index: toChunkIndex(0),
            chunkHash: hashOf(chunk),
            bytes: chunk,
          });
        },
        async (subject) => {
          const status = await subject.store.openUpload(upload);
          assert.ok(status.receivedChunks.length <= 1, "at most the one chunk");
          const rest = bytes.subarray(4);
          await subject.store.putChunk({
            vault: VAULT,
            device: DEVICE,
            epoch: EPOCH,
            hash: upload.hash,
            index: toChunkIndex(0),
            chunkHash: hashOf(chunk),
            bytes: chunk,
          });
          const done = await subject.store.putChunk({
            vault: VAULT,
            device: DEVICE,
            epoch: EPOCH,
            hash: upload.hash,
            index: toChunkIndex(1),
            chunkHash: hashOf(rest),
            bytes: rest,
          });
          assert.equal(done.state, "complete", "the upload can finish after the crash");
          assert.deepEqual(await readWhole(subject.store, VAULT, bytes), bytes, "the content");
        },
      );
    },
    "rule 12: a chunk that fails its hash is not received": async () => {
      const subject = await harness.make();
      const bytes = text("abcdefgh");
      await subject.store.openUpload({
        vault: VAULT,
        device: DEVICE,
        epoch: EPOCH,
        hash: hashOf(bytes),
        size: toByteSize(bytes.length),
        chunkSize: toByteSize(4),
      });
      const put = await subject.store.putChunk({
        vault: VAULT,
        device: DEVICE,
        epoch: EPOCH,
        hash: hashOf(bytes),
        index: toChunkIndex(0),
        chunkHash: hashOf(text("wxyz")),
        bytes: bytes.subarray(0, 4),
      });
      assert.equal(put.accepted, false, "the chunk is refused");
      assert.deepEqual(put.receivedChunks, [], "and not counted");
    },
    "rule 12: an upload is complete only with verified and flushed content": async () => {
      const subject = await harness.make();
      const bytes = text("abcdefgh");
      const upload = {
        vault: VAULT,
        device: DEVICE,
        epoch: EPOCH,
        hash: hashOf(bytes),
        size: toByteSize(bytes.length),
        chunkSize: toByteSize(4),
      };
      await subject.store.openUpload(upload);
      let last = null;
      for (const index of [0, 1]) {
        const chunk = bytes.subarray(index * 4, index * 4 + 4);
        last = await subject.store.putChunk({
          vault: VAULT,
          device: DEVICE,
          epoch: EPOCH,
          hash: upload.hash,
          index: toChunkIndex(index),
          chunkHash: hashOf(chunk),
          bytes: chunk,
        });
      }
      assert.equal(last?.state, "complete", "every chunk arrived");
      const reopened = await harness.crashAndReopen(subject);
      assert.deepEqual(await readWhole(reopened.store, VAULT, bytes), bytes, "the content is held");

      const liar = await harness.make();
      const claimed = hashOf(text("not these bytes"));
      await liar.store.openUpload({ ...upload, hash: claimed });
      let outcome = null;
      for (const index of [0, 1]) {
        const chunk = bytes.subarray(index * 4, index * 4 + 4);
        outcome = await liar.store.putChunk({
          vault: VAULT,
          device: DEVICE,
          epoch: EPOCH,
          hash: claimed,
          index: toChunkIndex(index),
          chunkHash: hashOf(chunk),
          bytes: chunk,
        });
      }
      assert.equal(outcome?.state, "assembled-hash-mismatch", "the assembled hash is checked");
      assert.ok(
        await throwsOrRejects(() =>
          liar.store.readContent({
            vault: VAULT,
            hash: claimed,
            offset: toByteSize(0),
            length: toByteSize(1),
          }),
        ),
        "mismatched content is not held",
      );
    },
    "rule 13: a commit naming content the vault lost returns content-gone": async () => {
      const { subject, book, file } = await withFile();
      const before = await journalView(subject, book);
      const draft = book.edit(file, text("never stored"));
      assert.equal(await subject.store.commit(draft.transaction), "content-gone", "the result");
      assert.deepEqual(await journalView(subject, book), before, "nothing changed");
    },
    "rule 13: a pin, finding or preserve naming lost content commits nothing": async () => {
      const { subject, book } = await withFile();
      const before = await journalView(subject, book);
      const lost = hashOf(text("never stored"));
      const expect = { head: book.head, files: [] };
      for (const [label, transaction] of [
        ["a pin", { vault: VAULT, expect, pins: [lost] }],
        [
          "a preserve",
          { vault: VAULT, expect, preserveDisk: [{ path: path("notes/a.md"), hash: lost }] },
        ],
        [
          "a held finding",
          {
            vault: VAULT,
            expect,
            findings: [
              findingRecord({
                category: "new-file",
                path: path("new.md"),
                state: "held",
                contentHash: lost,
              }),
            ],
          },
        ],
      ] as const) {
        assert.equal(await subject.store.commit(transactionOf(transaction)), "content-gone", label);
      }
      assert.deepEqual(await journalView(subject, book), before, "nothing changed");
      assert.deepEqual(await subject.findings(VAULT), [], "no finding was recorded");
    },
    "rule 13: a finding marked unavailable names no content, so it commits when the content is lost":
      async () => {
        const { subject, book } = await withFile();
        const lost = hashOf(text("never stored"));
        const record = findingRecord({
          category: "genuine-edit",
          path: path("notes/a.md"),
          state: "held",
          contentHash: lost,
          unavailableReason: "content-unavailable",
        });
        const expect = { head: book.head, files: [] };
        const result = await subject.store.commit({ vault: VAULT, expect, findings: [record] });
        assert.notEqual(result, "content-gone", "the reason is recorded");
        assert.deepEqual(
          (await subject.findings(VAULT)).map((finding) => finding.unavailableReason),
          ["content-unavailable"],
          "the record keeps its reason",
        );
      },
    "rule 13: committed content is protected from retention": async () => {
      const { subject } = await withFile();
      assert.equal(
        await subject.releaseContent(VAULT, hashOf(text("first"))),
        false,
        "a current revision's content stays",
      );
      const reopened = await harness.crashAndReopen(subject);
      assert.deepEqual(
        await readWhole(reopened.store, VAULT, text("first")),
        text("first"),
        "the content is still readable",
      );
    },
    "rule 13: a pin protects its content": async () => {
      const subject = await harness.make();
      const book = await opened(subject);
      const pinned = text("pinned");
      const loose = text("loose");
      for (const bytes of [pinned, loose]) {
        await subject.store.storeContent({
          vault: VAULT,
          hash: hashOf(bytes),
          size: toByteSize(bytes.length),
          source: { kind: "bytes", bytes },
        });
      }
      const result = await subject.store.commit({
        vault: VAULT,
        expect: { head: book.head, files: [] },
        pins: [hashOf(pinned)],
      });
      assert.ok(typeof result === "object", "the pin committed");
      assert.equal(await subject.releaseContent(VAULT, hashOf(pinned)), false, "pinned stays");
      assert.equal(await subject.releaseContent(VAULT, hashOf(loose)), true, "the rest may go");
    },
    "rule 14: every manifest page describes the same snapshot": async () => {
      const subject = await harness.make();
      const book = await opened(subject);
      const ids: FileId[] = [];
      for (const name of ["a", "b", "c", "d", "e"]) {
        const draft = book.create(path(`${name}.md`), text(name));
        await committed(subject.store, draft);
        ids.push(draft.fileId);
      }
      const expected = new Map(
        ids.map((id) => [id, [book.file(id).revisionId, book.file(id).path]] as const),
      );
      const first = await subject.store.readManifest({
        vault: VAULT,
        snapshot: null,
        pageToken: null,
        pageSize: toSafeCount(2),
      });
      if (first.kind !== "page") return assert.fail("the first page was served");
      assert.equal(first.totalFiles, 5, "the total");
      const snapshot = first.snapshot.seq;
      const seen = [...first.files];
      let token = first.nextPageToken;

      await committed(subject.store, book.edit(ids[0] as FileId, text("changed")));
      await committed(subject.store, book.remove(ids[1] as FileId));
      await committed(subject.store, book.create(path("z.md"), text("new")));

      while (token !== null) {
        const page = await subject.store.readManifest({
          vault: VAULT,
          snapshot,
          pageToken: token,
          pageSize: toSafeCount(2),
        });
        if (page.kind !== "page") return assert.fail("the snapshot stays available");
        assert.equal(page.snapshot.seq, snapshot, "the page names the same snapshot");
        assert.equal(page.totalFiles, 5, "the total does not move");
        seen.push(...page.files);
        token = page.nextPageToken;
      }
      assert.equal(seen.length, 5, "each file appears once");
      for (const file of seen) {
        assert.deepEqual(
          [file.revision, file.path],
          expected.get(file.file),
          "the file as of the snapshot",
        );
      }
    },
    "rule 14: a snapshot that cannot be served is reported": async () => {
      const subject = await harness.make();
      const book = await opened(subject);
      for (const name of ["a", "b", "c"]) {
        await committed(subject.store, book.create(path(`${name}.md`), text(name)));
      }
      const first = await subject.store.readManifest({
        vault: VAULT,
        snapshot: null,
        pageToken: null,
        pageSize: toSafeCount(1),
      });
      if (first.kind !== "page") return assert.fail("the first page was served");
      await committed(subject.store, book.create(path("d.md"), text("d")));
      await subject.expireSnapshots(VAULT, book.head);
      const next = await subject.store.readManifest({
        vault: VAULT,
        snapshot: first.snapshot.seq,
        pageToken: first.nextPageToken,
        pageSize: toSafeCount(1),
      });
      assert.equal(next.kind, "snapshot-expired", "the device restarts the reconcile");
    },
    "rule 15: a swap ends with each file at its target": async () => {
      await groupMoveCase(
        [
          ["a.md", "content of a"],
          ["b.md", "content of b"],
        ],
        [
          ["a.md", "b.md"],
          ["b.md", "a.md"],
        ],
      );
    },
    "rule 15: a chain ends with each file at its target": async () => {
      await groupMoveCase(
        [
          ["a.md", "content of a"],
          ["b.md", "content of b"],
          ["c.md", "content of c"],
        ],
        [
          ["a.md", "b.md"],
          ["b.md", "c.md"],
          ["c.md", "d.md"],
        ],
      );
    },
    "rule 15: a source that is an ancestor of its target ends right": async () => {
      await groupMoveCase([["topic", "file becomes folder"]], [["topic", "topic/note.md"]]);
    },
    "rule 15: a source that is a descendant of its target ends right": async () => {
      await groupMoveCase([["topic/note.md", "folder becomes file"]], [["topic/note.md", "topic"]]);
    },
    "rule 15: a source that is an ancestor of another member's target ends right": async () => {
      await groupMoveCase(
        [
          ["x", "content of x"],
          ["y.md", "content of y"],
        ],
        [
          ["y.md", "x/y.md"],
          ["x", "z.md"],
        ],
      );
    },
    "rule 16: a step waits for an earlier change touching its path": async () => {
      const { subject, book, file } = await withFile();
      await committed(subject.store, book.edit(file, text("second")));
      await committed(subject.store, book.edit(file, text("third")));
      const pending = await subject.store.readPending(VAULT);
      assert.equal(pending.length, 2, "two steps are pending");
      const [first, second] = pending as readonly [PendingPlainChange, PendingPlainChange];
      assert.deepEqual(
        await subject.store.applyPlainFile(second),
        { kind: "waiting" },
        "the later step waits",
      );
      assert.deepEqual(
        await subject.diskRead(VAULT, path("notes/a.md")),
        text("first"),
        "a waiting step changes nothing",
      );
      assert.deepEqual(await subject.store.applyPlainFile(first), { kind: "applied" }, "first");
      assert.deepEqual(await subject.store.applyPlainFile(second), { kind: "applied" }, "second");
      assert.deepEqual(
        await subject.diskRead(VAULT, path("notes/a.md")),
        text("third"),
        "the newest content ends on disk",
      );
    },
    "rule 16: a step waits for an earlier change to an ancestor path": async () => {
      const subject = await harness.make();
      const book = await opened(subject);
      const parent = book.create(path("topic"), text("a file"));
      await committed(subject.store, parent);
      await settle(subject);
      await committed(subject.store, book.remove(parent.fileId));
      await committed(subject.store, book.create(path("topic/note.md"), text("a note")));
      const pending = await subject.store.readPending(VAULT);
      assert.deepEqual(
        await subject.store.applyPlainFile(pending[1] as PendingPlainChange),
        { kind: "waiting" },
        "the file below the path waits for the remove",
      );
      await settle(subject);
      assert.deepEqual(
        await subject.diskRead(VAULT, path("topic/note.md")),
        text("a note"),
        "both steps finish in order",
      );
    },
    "rule 17: a resolved commit survives a crash": async () => {
      await assertDurableConnections(harness);
      const { subject, book, file } = await withFile();
      for (const value of ["b", "c", "d"]) {
        await committed(subject.store, book.edit(file, text(value)));
      }
      const before = await journalView(subject, book);
      const reopened = await harness.crashAndReopen(subject);
      assert.deepEqual(await journalView(reopened, book), before, "every transaction returned");
    },
    "rule 17: an unresolved commit is all of it or none of it": async () => {
      const { subject, book, file } = await withFile();
      const none = await journalView(subject, book);
      const draft = book.edit(file, text("held back"));
      await subject.store.storeContent({
        vault: VAULT,
        hash: hashOf(text("held back")),
        size: toByteSize(9),
        source: { kind: "bytes", bytes: text("held back") },
      });
      await subject.startHeldCommit(draft.transaction);
      const reopened = await harness.crashAndReopen(subject);
      const found = await journalView(reopened, book);
      assert.deepEqual(found, none, "a commit that never resolved is not half there");
    },
    "rule 18: readStateAt returns the files live at a position": async () => {
      const subject = await harness.make();
      const book = await opened(subject);
      const ids: FileId[] = [];
      for (const name of ["a", "b", "c", "d"]) {
        const draft = book.create(path(`${name}.md`), text(name));
        await committed(subject.store, draft);
        ids.push(draft.fileId);
      }
      const position = book.head;
      const expected = ids.map((id) => book.file(id).revisionId).sort();
      await committed(subject.store, book.edit(ids[0] as FileId, text("later")));
      await committed(subject.store, book.remove(ids[1] as FileId));
      await committed(subject.store, book.create(path("e.md"), text("e")));
      const seen: RevisionId[] = [];
      let pageToken: string | null = null;
      for (let round = 0; round < 16; round++) {
        const page: Awaited<ReturnType<ServerStore["readStateAt"]>> =
          await subject.store.readStateAt({
            vault: VAULT,
            position,
            pageToken,
            pageSize: toSafeCount(3),
          });
        seen.push(...page.files.map(({ revision }) => revision.revisionId));
        pageToken = page.nextPageToken;
        if (pageToken === null) break;
      }
      assert.deepEqual([...seen].sort(), expected, "exactly the files live at that position");
    },
    "rule 18: an undo point keeps its position record until it is deleted": async () => {
      const { subject, book, file } = await withFile();
      const position = book.head;
      await committed(subject.store, book.edit(file, text("second")));
      const undoPointId = "undo-point-one" as UndoPointId;
      const added = await subject.store.commit({
        vault: VAULT,
        expect: { head: book.head, files: [] },
        undoPoints: [
          {
            undoPointId,
            vaultId: VAULT,
            position: positionOf(position),
            restorePosition: positionOf(position),
            restoreJobId: "restore-job-one" as RestoreJobId,
            createdAt: toServerTimeMs(1),
          },
        ],
      });
      assert.ok(typeof added === "object", "the undo point committed");
      await subject.prunePositions(VAULT, book.head);
      assert.equal(await positionHeld(subject.store, position), true, "the record is kept");
      const removed = await subject.store.commit({
        vault: VAULT,
        expect: { head: book.head, files: [] },
        removeUndoPoints: [undoPointId],
      });
      assert.ok(typeof removed === "object", "the undo point was deleted");
      await subject.prunePositions(VAULT, book.head);
      assert.equal(await positionHeld(subject.store, position), false, "the record may now go");
    },
    "rule 19: applying sets the last applied revision and ends a missing finding": async () => {
      const { subject, book, file } = await withFile();
      await subject.diskRemove(VAULT, path("notes/a.md"));
      await subject.store.commit({
        vault: VAULT,
        expect: { head: book.head, files: [] },
        findings: [
          findingRecord({
            category: "missing",
            path: path("notes/a.md"),
            state: "flagged",
            contentHash: null,
            fileId: file,
          }),
        ],
      });
      const draft = book.edit(file, text("second"));
      await committed(subject.store, draft);
      assert.deepEqual(await applyAll(subject), [{ kind: "applied" }], "the step applied");
      assert.equal(
        (await fileRecord(subject.store, file))?.lastAppliedRevision,
        book.file(file).revisionId,
        "the last applied revision",
      );
      const findings = await subject.findings(VAULT);
      assert.equal(findings.length, 1, "one finding");
      assert.equal(findings[0]?.state, "resolved", "the missing finding ended");
    },
    "rule 19: a crash leaves the state, revision and finding changed together": async () => {
      const build = async () => {
        const { subject, book, file } = await withFile();
        await subject.diskRemove(VAULT, path("notes/a.md"));
        await subject.store.commit({
          vault: VAULT,
          expect: { head: book.head, files: [] },
          findings: [
            findingRecord({
              category: "missing",
              path: path("notes/a.md"),
              state: "flagged",
              contentHash: null,
              fileId: file,
            }),
          ],
        });
        const before = book.file(file).revisionId;
        await committed(subject.store, book.edit(file, text("second")));
        return { subject, fixture: { book, file, before } };
      };
      await everyCrashPoint(
        build,
        async (subject) => {
          await applyAll(subject);
        },
        async (subject, { book, file, before }) => {
          const pending = (await subject.store.readPending(VAULT)).length === 1;
          const record = await fileRecord(subject.store, file);
          const findings = await subject.findings(VAULT);
          const open = findings.some((finding) => finding.state === "flagged");
          assert.equal(
            record?.lastAppliedRevision,
            pending ? before : book.file(file).revisionId,
            "the last applied revision moves with the state",
          );
          assert.equal(open, pending, "the missing finding ends with the state");
        },
      );
    },
    "rule 20: each difference is reported once under one category": async () => {
      const subject = await harness.make();
      const book = await opened(subject);
      const names = ["edited", "emptied", "gone", "old", "same"];
      const ids = new Map<string, FileId>();
      for (const name of names) {
        const draft = book.create(path(`${name}.md`), text(`${name} v1`));
        await committed(subject.store, draft);
        ids.set(name, draft.fileId);
      }
      await committed(subject.store, book.edit(ids.get("old") as FileId, text("old v2")));
      await settle(subject);
      assert.deepEqual(await subject.store.scanDisk(VAULT), [], "no difference yet");

      await subject.diskWrite(VAULT, path("edited.md"), text("a user edit"));
      await subject.diskWrite(VAULT, path("emptied.md"), new Uint8Array(0));
      await subject.diskRemove(VAULT, path("gone.md"));
      await subject.diskWrite(VAULT, path("old.md"), text("old v1"));
      await subject.diskWrite(VAULT, path("brand-new.md"), text("new"));

      const findings = await subject.store.scanDisk(VAULT);
      const categories = new Map(findings.map((finding) => [finding.path, finding.category]));
      assert.equal(findings.length, 5, "one report for each difference");
      assert.equal(categories.size, 5, "no path is reported twice");
      assert.equal(categories.get(path("edited.md")), "genuine-edit", "an edit");
      assert.equal(categories.get(path("emptied.md")), "emptied", "an emptied file");
      assert.equal(categories.get(path("gone.md")), "missing", "a missing file");
      assert.equal(categories.get(path("old.md")), "restored-old-copy", "an old copy");
      assert.equal(categories.get(path("brand-new.md")), "new-file", "a new file");

      // Content a file held at a path before it was deleted or moved from it is an old copy there.
      const left = await harness.make();
      const history = await opened(left);
      const gone = history.create(path("gone.md"), text("gone v1"));
      await committed(left.store, gone);
      const moved = history.create(path("moved.md"), text("moved v1"));
      await committed(left.store, moved);
      await committed(left.store, history.remove(gone.fileId));
      await committed(left.store, history.move(moved.fileId, path("elsewhere.md")));
      await settle(left);
      assert.deepEqual(await left.store.scanDisk(VAULT), [], "no difference yet");
      await left.diskWrite(VAULT, path("gone.md"), text("gone v1"));
      await left.diskWrite(VAULT, path("moved.md"), text("moved v1"));
      // Never held at that path, and content no revision has: both are new files.
      await left.diskWrite(VAULT, path("other.md"), text("gone v1"));
      await left.diskWrite(VAULT, path("new.md"), text("new"));
      const again = (await left.store.scanDisk(VAULT)).map((finding) => [
        finding.path,
        finding.category,
        "file" in finding ? finding.file : null,
      ]);
      assert.deepEqual(
        again,
        [
          [path("gone.md"), "restored-old-copy", gone.fileId],
          [path("moved.md"), "restored-old-copy", moved.fileId],
          [path("new.md"), "new-file", null],
          [path("other.md"), "new-file", null],
        ],
        "old copies and new files",
      );
    },
    "rule 20: a finding equal to an open record is not recorded again": async () => {
      const { subject, book } = await withFile();
      const edit = text("edit");
      await subject.store.storeContent({
        vault: VAULT,
        hash: hashOf(edit),
        size: toByteSize(edit.length),
        source: { kind: "bytes", bytes: edit },
      });
      const record = findingRecord({
        category: "genuine-edit",
        path: path("notes/a.md"),
        state: "held",
        contentHash: hashOf(edit),
      });
      const expect = { head: book.head, files: [] };
      await subject.store.commit({ vault: VAULT, expect, findings: [record] });
      const reopened = await harness.crashAndReopen(subject);
      await reopened.store.commit({
        vault: VAULT,
        expect,
        findings: [{ ...record, findingId: "another-id" as FindingId }],
      });
      assert.equal((await reopened.findings(VAULT)).length, 1, "one open record");
    },
    "rule 20: a difference returning after its record ended takes the next occurrence":
      async () => {
        const { subject, book } = await withFile();
        await subject.diskRemove(VAULT, path("notes/a.md"));
        const record = findingRecord({
          category: "missing",
          path: path("notes/a.md"),
          state: "flagged",
          contentHash: null,
        });
        const expect = { head: book.head, files: [] };
        await subject.store.commit({ vault: VAULT, expect, findings: [record] });
        await subject.store.commit({
          vault: VAULT,
          expect,
          findings: [{ ...record, state: "resolved" }],
        });
        await subject.store.commit({
          vault: VAULT,
          expect,
          findings: [{ ...record, findingId: "the-next-id" as FindingId }],
        });
        const records = await subject.findings(VAULT);
        assert.equal(records.length, 2, "the ended record is kept and a new one exists");
        assert.deepEqual(
          records.map((item) => item.occurrence).sort(),
          [1, 2],
          "the new record takes the next occurrence",
        );
        assert.equal(
          records.find((item) => item.occurrence === 2)?.state,
          "flagged",
          "the new record is open",
        );
      },
    "rule 21: an open finding's content stays readable and protected": async () => {
      const { subject, book } = await withFile();
      const edit = text("edit kept for the owner");
      await subject.diskWrite(VAULT, path("notes/a.md"), edit);
      await subject.store.storeContent({
        vault: VAULT,
        hash: hashOf(edit),
        size: toByteSize(edit.length),
        source: { kind: "disk", path: path("notes/a.md") },
      });
      const record = findingRecord({
        category: "genuine-edit",
        path: path("notes/a.md"),
        state: "held",
        contentHash: hashOf(edit),
      });
      const expect = { head: book.head, files: [] };
      await subject.store.commit({ vault: VAULT, expect, findings: [record] });
      assert.equal(await subject.releaseContent(VAULT, hashOf(edit)), false, "held is protected");
      const reopened = await harness.crashAndReopen(subject);
      assert.deepEqual(await readWhole(reopened.store, VAULT, edit), edit, "still readable");
      await reopened.store.commit({
        vault: VAULT,
        expect,
        findings: [{ ...record, state: "flagged" }],
      });
      assert.equal(await reopened.releaseContent(VAULT, hashOf(edit)), false, "flagged too");
      await reopened.store.commit({
        vault: VAULT,
        expect,
        findings: [{ ...record, state: "resolved" }],
      });
      assert.equal(await reopened.releaseContent(VAULT, hashOf(edit)), true, "an ended record");
    },
    "rule 22: displaced bytes stay recoverable across a crash at every point": async () => {
      const preserved = text("preserved user edit");
      const build = async () => {
        const { subject, book, file } = await withFile();
        await subject.diskWrite(VAULT, path("notes/a.md"), preserved);
        await subject.store.storeContent({
          vault: VAULT,
          hash: hashOf(preserved),
          size: toByteSize(preserved.length),
          source: { kind: "bytes", bytes: preserved },
        });
        await committed(
          subject.store,
          book.edit(file, text("second"), {
            preserveDisk: [{ path: path("notes/a.md"), hash: hashOf(preserved) }],
          }),
        );
        return { subject, fixture: null };
      };
      await everyCrashPoint(
        build,
        async (subject) => {
          await applyAll(subject);
        },
        async (subject) => {
          const atPath = await subject.diskRead(VAULT, path("notes/a.md"));
          const aside = await subject.displacedContents(VAULT);
          const retained = await readWhole(subject.store, VAULT, preserved);
          assert.ok(
            (atPath !== null && dataEqual(atPath, preserved)) ||
              aside.some((bytes) => dataEqual(bytes, preserved)) ||
              dataEqual(retained, preserved),
            "the displaced bytes can still be read",
          );
          assert.ok(
            atPath !== null && (dataEqual(atPath, preserved) || dataEqual(atPath, text("second"))),
            "the path holds a whole version",
          );
          await settle(subject);
          assert.deepEqual(
            await subject.diskRead(VAULT, path("notes/a.md")),
            text("second"),
            "the step finishes",
          );
        },
      );
    },
    "rule 22: an edit landing between the check and the rename survives": async () => {
      const { subject, book, file } = await withFile();
      await committed(subject.store, book.edit(file, text("second")));
      const edit = text("edit that landed late");
      await subject.landEditAfterCheck(VAULT, path("notes/a.md"), edit);
      assert.deepEqual(
        await applyAll(subject),
        [{ kind: "failed", cause: "disk-changed" }],
        "the step notices the edit",
      );
      assert.deepEqual(
        await subject.diskRead(VAULT, path("notes/a.md")),
        edit,
        "the edit is at the path",
      );
      assert.equal((await subject.store.readPending(VAULT)).length, 1, "the step stays pending");
      const reopened = await harness.crashAndReopen(subject);
      assert.deepEqual(
        await reopened.diskRead(VAULT, path("notes/a.md")),
        edit,
        "the edit survives a crash",
      );
      const findings = await reopened.store.scanDisk(VAULT);
      assert.deepEqual(
        findings.map((finding) => [finding.path, finding.category]),
        [[path("notes/a.md"), "genuine-edit"]],
        "the edit is kept as a disk finding",
      );
    },
    "rule 22: an edit landing after the old file moved aside survives": async () => {
      const { subject, book, file } = await withFile();
      await committed(subject.store, book.edit(file, text("second")));
      const edit = text("edit that landed last");
      await subject.landEditAfterAside(VAULT, path("notes/a.md"), edit);
      assert.deepEqual(
        await applyAll(subject),
        [{ kind: "failed", cause: "disk-changed" }],
        "the step notices the edit",
      );
      assert.deepEqual(
        await subject.diskRead(VAULT, path("notes/a.md")),
        edit,
        "the rename did not replace the edit",
      );
      assert.equal((await subject.store.readPending(VAULT)).length, 1, "the step stays pending");
      const reopened = await harness.crashAndReopen(subject);
      assert.deepEqual(
        await reopened.diskRead(VAULT, path("notes/a.md")),
        edit,
        "the edit survives a crash",
      );
    },
    "rule 1: a commit keeps the device of its entry": async () => {
      const subject = await harness.make();
      const book = await opened(subject);
      const kept: JournalEntry[] = [];
      for (const device of [DEVICE, null, "device-two"]) {
        const draft = book.create(path(`${device ?? "server"}.md`), text(`by ${device}`));
        const entry: JournalEntry = { ...(draft.transaction.entry as JournalEntry), device };
        await committed(subject.store, { ...draft, transaction: { ...draft.transaction, entry } });
        kept.push(entry);
      }
      // As a server of an earlier version committed it: with no such field at all.
      const old = book.create(path("old.md"), text("old"));
      const { device: _absent, ...before } = old.transaction.entry as JournalEntry;
      const entry = before as JournalEntry;
      await committed(subject.store, { ...old, transaction: { ...old.transaction, entry } });
      kept.push({ ...entry, device: null });
      const reopened = await harness.crashAndReopen(subject);
      assert.deepEqual(await reopened.entries(VAULT), kept, "each entry whole, after a crash");
    },
    "rule 1: a page serves no device of its entries": async () => {
      const subject = await harness.make();
      const book = await opened(subject);
      const draft = book.create(path("a.md"), text("made"));
      const entry = { ...(draft.transaction.entry as JournalEntry), device: DEVICE };
      await committed(subject.store, { ...draft, transaction: { ...draft.transaction, entry } });
      const page = await subject.store.readPage({
        vault: VAULT,
        after: toSeq(0n),
        memberOffset: null,
        pageSize: PAGE_ALL,
      });
      assert.deepEqual(
        page.entries.map((served) => Object.hasOwn(served, "device")),
        [false],
        "the device stays in the journal",
      );
    },
    "rule 1: a commit's receipt names the new head": async () => {
      const subject = await harness.make();
      const book = await opened(subject);
      const draft = book.create(path("a.md"), text("one"));
      await stored(subject.store, text("one"));
      const seq = draft.transaction.entry?.seq as Seq;
      assert.deepEqual(
        await subject.store.commit(draft.transaction),
        { head: seq, headCheck: checkFor(seq) },
        "the receipt",
      );
    },
    "rule 1: a commit keeps the server's meta record": async () => {
      const subject = await harness.make();
      const book = await opened(subject);
      const meta: ServerMeta = {
        currentEpoch: EPOCH,
        secretGeneration: toSafeCount(3),
        secretReplaced: true,
        syncHold: {
          reason: "restore-suspected",
          startedAt: toServerTimeMs(5),
          evidenceEpochs: [EPOCH],
        },
        evidenceAcceptPending: true,
        devicesSuspendedSince: EPOCH,
      };
      await recorded(subject, book, { meta });
      const reopened = await harness.crashAndReopen(subject);
      assert.deepEqual((await reopened.store.loadBoot()).meta, meta, "read at boot");
      const facts = await reopened.store.readRequestFacts(factsQuery());
      assert.deepEqual(facts.meta, meta, "read with a request");
    },
    "rule 1: a commit keeps epoch records": async () => {
      const subject = await harness.make();
      const book = await opened(subject);
      const records = [epochRecord(EPOCH, "current"), epochRecord(OTHER_EPOCH, "earlier")];
      await recorded(subject, book, { epochs: records });
      const reopened = await harness.crashAndReopen(subject);
      const { epochs } = await reopened.store.loadBoot();
      for (const record of records) {
        assert.deepEqual(
          epochs.find((item) => item.epoch === record.epoch),
          record,
          `the ${record.status} epoch`,
        );
      }
    },
    "rule 1: a commit keeps lineage records": async () => {
      const subject = await harness.make();
      const book = await opened(subject);
      await recorded(subject, book, { lineages: [LINEAGE_RECORD] });
      const reopened = await harness.crashAndReopen(subject);
      const facts = await reopened.store.readRequestFacts(
        factsQuery({ lineages: [LINEAGE_RECORD.lineage] }),
      );
      assert.deepEqual(facts.lineageRecords, [LINEAGE_RECORD], "the lineage survives a crash");
    },
    "rule 1: a commit keeps a cold-start record": async () => {
      const subject = await harness.make();
      const book = await opened(subject);
      await recorded(subject, book, { coldStart: COLD_START_RECORD });
      const reopened = await harness.crashAndReopen(subject);
      const facts = await reopened.store.readRequestFacts(
        factsQuery({ coldStartId: COLD_START_RECORD.coldStartId }),
      );
      assert.deepEqual(facts.coldStart, COLD_START_RECORD, "the record survives a crash");
    },
    "rule 1: a commit keeps delete holds": async () => {
      const { subject, book, file } = await withFile();
      const hold = holdRecord(file, book.file(file).revisionId, 1);
      await recorded(subject, book, { holds: [hold] });
      const reopened = await harness.crashAndReopen(subject);
      const facts = await opFacts(reopened.store, { operationId: hold.operationId });
      assert.deepEqual(facts.holds, [hold], "the hold survives a crash");
    },
    "rule 1: a commit keeps restore jobs": async () => {
      const subject = await harness.make();
      const book = await opened(subject);
      const job: VaultRestoreJob = {
        jobId: "restore-job-one" as RestoreJobId,
        kind: "restore",
        vaultId: VAULT,
        undoPointId: "undo-point-one" as UndoPointId,
        nextFile: "next-file",
        state: "running",
        listed: [{ fileId: fileIdFromBytes(idBytes(9, 1)), reason: "content-not-held" }],
      };
      await recorded(subject, book, { jobs: [job] });
      const reopened = await harness.crashAndReopen(subject);
      assert.deepEqual(await reopened.restoreJobs(VAULT), [job], "the job survives a crash");
    },
    "facts: readRequestFacts returns the epoch records a request names": async () => {
      const subject = await harness.make();
      const book = await opened(subject);
      const named = epochRecord(EPOCH, "current");
      await recorded(subject, book, { epochs: [named, epochRecord(OTHER_EPOCH, "earlier")] });
      const unknown = epochIdFromBytes(new Uint8Array(16).fill(9));
      const facts = await subject.store.readRequestFacts(factsQuery({ epochs: [EPOCH, unknown] }));
      assert.deepEqual(facts.epochRecords, [named], "only the named epoch that exists");
    },
    "facts: readRequestFacts returns the lineage records a request names": async () => {
      const subject = await harness.make();
      const book = await opened(subject);
      const other: LineageRecord = {
        ...LINEAGE_RECORD,
        lineage: lineageIdFromBytes(idBytes(6, 2)),
        status: "superseded",
      };
      await recorded(subject, book, { lineages: [LINEAGE_RECORD, other] });
      const facts = await subject.store.readRequestFacts(
        factsQuery({ lineages: [other.lineage, lineageIdFromBytes(idBytes(6, 3))] }),
      );
      assert.deepEqual(facts.lineageRecords, [other], "only the named lineage that exists");
    },
    "facts: readRequestFacts returns the cold-start record a request names": async () => {
      const subject = await harness.make();
      const book = await opened(subject);
      await recorded(subject, book, { coldStart: COLD_START_RECORD });
      const { coldStartId } = COLD_START_RECORD;
      const named = await subject.store.readRequestFacts(factsQuery({ coldStartId }));
      assert.deepEqual(named.coldStart, COLD_START_RECORD, "the named record");
      const none = await subject.store.readRequestFacts(factsQuery());
      assert.equal(none.coldStart, null, "a request that names none");
      const another = await subject.store.readRequestFacts(
        factsQuery({ device: "device-two", coldStartId }),
      );
      assert.equal(another.coldStart, null, "the record belongs to one device");
    },
    "facts: readOpFacts returns the holds of the operation and of the file": async () => {
      const { subject, book, file } = await withFile();
      const elsewhere = book.create(path("notes/b.md"), text("other"));
      await committed(subject.store, elsewhere);
      const base = book.file(file).revisionId;
      const hold = holdRecord(file, base, 1);
      const unrelated = holdRecord(elsewhere.fileId, book.file(elsewhere.fileId).revisionId, 2);
      await recorded(subject, book, { holds: [hold, unrelated] });
      const byOperation = await opFacts(subject.store, { operationId: hold.operationId });
      assert.deepEqual(byOperation.holds, [hold], "found by its operation");
      const byFile = await opFacts(subject.store, { file });
      assert.deepEqual(byFile.holds, [hold], "found by its file");
    },
    "facts: readOpFacts returns the live files a path or key reaches": async () => {
      const subject = await harness.make();
      const book = await opened(subject);
      const nested = book.create(path("topic/note.md"), text("nested"));
      await committed(subject.store, nested);
      const plain = book.create(path("plain.md"), text("plain"));
      await committed(subject.store, plain);
      const gone = book.create(path("gone.md"), text("gone"));
      await committed(subject.store, gone);
      await committed(subject.store, book.remove(gone.fileId));
      const other = await opened(subject, new Book(OTHER_VAULT));
      await committed(subject.store, other.create(path("plain.md"), text("other vault")));

      const liveAt = async (query: Partial<OpFactsQuery>): Promise<readonly FileId[]> =>
        (await opFacts(subject.store, query)).liveFiles.map((file) => file.fileId);
      const nestedOnly = [nested.fileId];
      assert.deepEqual(await liveAt({ paths: [path("topic/note.md")] }), nestedOnly, "the path");
      assert.deepEqual(await liveAt({ paths: [path("topic")] }), nestedOnly, "an ancestor path");
      assert.deepEqual(
        await liveAt({ paths: [path("topic/note.md/deeper")] }),
        nestedOnly,
        "a descendant path",
      );
      assert.deepEqual(
        await liveAt({ canonicalKeys: ["plain.md" as CanonicalKey] }),
        [plain.fileId],
        "the canonical key",
      );
      assert.deepEqual(
        await liveAt({ paths: [path("gone.md")] }),
        [],
        "a deleted file is not live",
      );
      assert.deepEqual(await liveAt({ paths: [path("missing.md")] }), [], "an empty path");
    },
    "facts: readOpFacts returns the live conflict copies of the file a query names": async () => {
      const subject = await harness.make();
      const book = await opened(subject);
      const original = book.create(path("notes/a.md"), text("original"));
      await committed(subject.store, original);
      const copyOf = { fileId: original.fileId, canonicalKey: "notes/a.md" as CanonicalKey };
      const asCopy = (draft: ReturnType<Book["create"]>): typeof draft => ({
        ...draft,
        transaction: {
          ...draft.transaction,
          files: (draft.transaction.files ?? []).map((file) => ({
            ...file,
            conflictCopyOf: copyOf,
          })),
        },
      });
      const live = asCopy(book.create(path("notes/a-1.md"), text("copy one")));
      await committed(subject.store, live);
      const gone = asCopy(book.create(path("notes/a-2.md"), text("copy two")));
      await committed(subject.store, gone);
      await committed(subject.store, book.remove(gone.fileId));
      const unrelated = book.create(path("notes/b.md"), text("unrelated"));
      await committed(subject.store, unrelated);

      const copies = await opFacts(subject.store, { copiesOf: original.fileId });
      assert.deepEqual(
        (copies.copies ?? []).map((file) => [file.fileId, file.conflictCopyOf]),
        [[live.fileId, copyOf]],
        "only the live copy",
      );
      const none = await opFacts(subject.store, { file: original.fileId });
      assert.deepEqual(none.copies ?? [], [], "a query that names no copiesOf");
    },
    "facts: readOpFacts returns the live conflict copies made from a canonical key": async () => {
      const subject = await harness.make();
      const book = await opened(subject);
      const blocker = book.create(path("topic/x.md"), text("blocker"));
      await committed(subject.store, blocker);
      const asCopy = (
        draft: ReturnType<Book["create"]>,
        canonicalKey: string,
      ): ReturnType<Book["create"]> => ({
        ...draft,
        transaction: {
          ...draft.transaction,
          files: (draft.transaction.files ?? []).map((file) => ({
            ...file,
            conflictCopyOf: { fileId: blocker.fileId, canonicalKey: canonicalKey as CanonicalKey },
          })),
        },
      });
      const atTopic = asCopy(book.create(path("topic-1"), text("copy")), "topic");
      await committed(subject.store, atTopic);
      const elsewhere = asCopy(book.create(path("topic/x-1.md"), text("other")), "topic/x.md");
      await committed(subject.store, elsewhere);
      const found = await opFacts(subject.store, { copiesAt: "topic" as CanonicalKey });
      assert.deepEqual(
        (found.copies ?? []).map((file) => file.fileId),
        [atTopic.fileId],
        "only the copy made from that key, whichever file it names",
      );
    },
    "facts: readOpFacts returns the retained revisions holding a hash at a key (Table K)":
      async () => {
        const subject = await harness.make();
        const book = await opened(subject);
        const made = book.create(path("notes/a.md"), text("one"));
        await committed(subject.store, made);
        const first = book.file(made.fileId).revisionId;
        await committed(subject.store, book.edit(made.fileId, text("two")));
        const second = book.file(made.fileId).revisionId;
        await committed(subject.store, book.edit(made.fileId, text("three")));
        const moved = book.create(path("old.md"), text("two"));
        await committed(subject.store, moved);
        const movedFirst = book.file(moved.fileId).revisionId;
        await committed(subject.store, book.move(moved.fileId, path("notes/b.md")));
        const gone = book.create(path("gone.md"), text("gone"));
        await committed(subject.store, gone);
        const goneFirst = book.file(gone.fileId).revisionId;
        await committed(subject.store, book.remove(gone.fileId));

        const history = async (at: string, bytes: string): Promise<readonly RevisionId[]> =>
          (
            await opFacts(subject.store, {
              historyOf: { hash: hashOf(text(bytes)), canonicalKey: at as CanonicalKey },
            })
          ).history?.map((revision) => revision.revisionId) ?? [];
        assert.deepEqual(await history("notes/a.md", "two"), [second], "a revision at the key");
        assert.deepEqual(await history("notes/a.md", "one"), [first], "the first revision");
        assert.deepEqual(
          await history("notes/b.md", "two"),
          [movedFirst, book.file(moved.fileId).revisionId],
          "a revision of the file live at the key recorded elsewhere, then its move to the key",
        );
        assert.ok(
          (await history("gone.md", "gone")).includes(goneFirst),
          "a deleted file's revision once recorded at the key",
        );
        assert.deepEqual(await history("notes/a.md", "absent"), [], "no revision holds it");
        assert.deepEqual((await opFacts(subject.store)).history ?? [], [], "not asked");

        await subject.setRetentionFloor(VAULT, book.head);
        assert.deepEqual(
          await history("notes/a.md", "two"),
          [],
          "a revision retention no longer keeps counts as removed",
        );
      },
    "facts: readOpFacts returns the vault, the queried files and each held hash's size":
      async () => {
        const { subject, book, file } = await withFile();
        const second = book.create(path("notes/c.md"), text("sized"));
        await committed(subject.store, second);
        const absent = `sha256:${"00".repeat(32)}` as ContentHash;
        const facts = await opFacts(subject.store, {
          files: [second.fileId, file],
          hashes: [hashOf(text("sized")), absent],
        });
        assert.equal(facts.vault?.head, book.head, "the vault record");
        assert.deepEqual(
          facts.files.map((known) => known.fileId),
          [second.fileId, file],
          "the queried files, in order",
        );
        assert.deepEqual(
          facts.heldSizes,
          [{ hash: hashOf(text("sized")), size: 5 }],
          "the size of each held hash",
        );
      },
    "facts: readOpFacts returns the holds a query names by ID, whatever their state": async () => {
      const { subject, book, file } = await withFile();
      const base = book.file(file).revisionId;
      const named = { ...holdRecord(file, base, 3), state: "restored" as const };
      const other = holdRecord(file, base, 4);
      await recorded(subject, book, { holds: [named, other] });
      const facts = await opFacts(subject.store, { holdIds: [named.holdId] });
      assert.deepEqual(facts.holds, [named], "only the named hold");
    },
    "facts: readOpFacts returns finding records by path, by ID and while open": async () => {
      const subject = await harness.make();
      const book = await opened(subject);
      const held = text("held");
      await subject.store.storeContent({
        vault: VAULT,
        hash: hashOf(held),
        size: toByteSize(held.length),
        source: { kind: "bytes", bytes: held },
      });
      const open = findingRecord({
        category: "genuine-edit",
        path: path("notes/open.md"),
        state: "held",
        contentHash: hashOf(held),
      });
      const ended = findingRecord({
        category: "missing",
        path: path("notes/ended.md"),
        state: "resolved",
        contentHash: null,
      });
      await subject.store.commit({
        vault: VAULT,
        expect: { head: book.head, files: [] },
        findings: [open, ended],
      });
      const ids = async (query: Partial<OpFactsQuery>) =>
        ((await opFacts(subject.store, query)).findings ?? []).map((r) => r.findingId);
      assert.deepEqual(await ids({}), [], "a query that asks for none");
      assert.deepEqual(await ids({ openFindings: true }), [open.findingId], "the open record");
      assert.deepEqual(
        await ids({ findingsAt: [path("notes/ended.md")] }),
        [ended.findingId],
        "an ended record at a path",
      );
      assert.deepEqual(
        await ids({ findingIds: [ended.findingId], openFindings: true }),
        [open.findingId, ended.findingId].sort(),
        "by ID, each once",
      );
    },
    "facts: readOpFacts returns the plain-file changes at a path, applied or not": async () => {
      const { subject, book, file } = await withFile();
      await committed(subject.store, book.edit(file, text("second")));
      const changes = (await opFacts(subject.store, { plainAt: [path("notes/a.md")] }))
        .plainChanges;
      assert.equal(changes?.length, 2, "the create's and the edit's change");
      assert.ok(
        changes?.every((change) => change.toPath === path("notes/a.md")),
        "each touches the path",
      );
      const none = await opFacts(subject.store, { plainAt: [path("notes/other.md")] });
      assert.deepEqual(none.plainChanges ?? [], [], "another path has none");
    },
    "facts: readOpFacts reports the vault's quota": async () => {
      const subject = await harness.make();
      await opened(subject);
      await opened(subject, new Book(OTHER_VAULT));
      assert.equal((await opFacts(subject.store)).quotaReached, false, "room remains");
      await subject.reachQuota(VAULT);
      assert.equal((await opFacts(subject.store)).quotaReached, true, "the quota is reached");
      assert.equal(
        (await opFacts(subject.store, { vault: OTHER_VAULT })).quotaReached,
        false,
        "another vault has its own quota",
      );
    },
    "facts: loadBoot reports a replaced secret": async () => {
      const subject = await harness.make();
      await opened(subject);
      assert.equal((await subject.store.loadBoot()).secretStatus, "current", "before");
      const generation = await subject.replaceSecret();
      assert.equal((await subject.store.loadBoot()).secretStatus, "replaced", "after");
      const reopened = await harness.crashAndReopen(subject);
      const boot = await reopened.store.loadBoot();
      assert.equal(boot.secretStatus, "replaced", "a crash does not hide the replacement");
      const head = boot.vaults.find((vault) => vault.vaultId === VAULT)?.head ?? toSeq(0n);
      await reopened.store.commit({
        vault: VAULT,
        expect: { head, files: [] },
        meta: { ...boot.meta, secretGeneration: toSafeCount(generation), secretReplaced: true },
      });
      assert.equal((await reopened.store.loadBoot()).secretStatus, "current", "once recorded");
    },
    "facts: readDeviceStates lists every device of the vault": async () => {
      const { subject, book } = await withFile();
      const device = deviceRecord(1n, book.head);
      const silent: DeviceRecord = { ...deviceRecord(2n, null), deviceId: "device-two" };
      await recorded(subject, book, { device });
      await recorded(subject, book, { device: silent });
      const other = await opened(subject, new Book(OTHER_VAULT));
      await subject.store.commit({
        vault: OTHER_VAULT,
        expect: { head: other.head, files: [] },
        device: { ...deviceRecord(3n, null), deviceId: "device-three", vaultId: OTHER_VAULT },
      });
      const states = await subject.store.readDeviceStates(VAULT);
      const lagOf = new Map(states.map((state) => [state.device.deviceId, state.entriesBehind]));
      assert.equal(states.length, 2, "only this vault's devices");
      assert.equal(lagOf.get(DEVICE), 0, "a device at the head has no lag");
      assert.equal(lagOf.get("device-two"), null, "no cursor means no lag to report");
    },
    "facts: readDeviceStates counts entries, not sequences": async () => {
      const { subject, book, file } = await withFile();
      await recorded(subject, book, { device: deviceRecord(1n, book.head) });
      for (const value of ["two", "three", "four"]) {
        await committed(subject.store, book.edit(file, text(value)));
      }
      assert.ok((await subject.compact(VAULT)) > 0, "compaction left a gap in the sequences");
      const left = (await pageSeqs(subject.store)).length - 1;
      const [state] = await subject.store.readDeviceStates(VAULT);
      assert.equal(state?.entriesBehind, left, "the entries the device has not seen");
    },
    "rule 2: readContent returns exactly the requested range": async () => {
      const subject = await harness.make();
      const bytes = text("abcdefgh");
      await stored(subject.store, bytes);
      const reopened = await harness.crashAndReopen(subject);
      for (const [offset, length] of [
        [0, 3],
        [2, 3],
        [7, 1],
        [3, 0],
      ] as const) {
        assert.deepEqual(
          await reopened.store.readContent({
            vault: VAULT,
            hash: hashOf(bytes),
            offset: toByteSize(offset),
            length: toByteSize(length),
          }),
          bytes.slice(offset, offset + length),
          `offset ${offset}, length ${length}`,
        );
      }
    },
    "rule 3: a folder move split across pages continues at its next member": async () => {
      const subject = await harness.make();
      const book = await opened(subject);
      const ids: FileId[] = [];
      for (const name of ["a", "b", "c"]) {
        const draft = book.create(path(`${name}.md`), text(name));
        await committed(subject.store, draft);
        ids.push(draft.fileId);
      }
      const after = book.head;
      await committed(
        subject.store,
        book.folderMove(ids.map((file, at) => ({ file, toPath: path(`moved/${at}.md`) }))),
      );
      const first = await subject.store.readPage({
        vault: VAULT,
        after,
        memberOffset: null,
        pageSize: toSafeCount(2),
      });
      assert.equal(first.more, true, "more of the entry remains");
      assert.equal(first.continuation?.seq, book.head, "the page names the split entry");
      const pages = [first];
      let continuation = first.continuation;
      for (let round = 0; continuation !== null && round < 8; round++) {
        const page = await subject.store.readPage({
          vault: VAULT,
          after: continuation.seq,
          memberOffset: continuation.memberOffset,
          pageSize: toSafeCount(2),
        });
        pages.push(page);
        continuation = page.continuation;
      }
      assert.equal(continuation, null, "nothing is left to continue");
      assert.equal(pages.at(-1)?.more, false, "the entry is finished");
      assert.deepEqual(
        pages.flatMap((page) => page.entries.flatMap((entry) => entry.members.map((m) => m.file))),
        ids,
        "each member once, in order",
      );
    },
    "rule 3: remainingBeforePage counts the entries still to read": async () => {
      const { subject, book, file } = await withFile();
      for (const value of ["b", "c", "d", "e"]) {
        await committed(subject.store, book.edit(file, text(value)));
      }
      await subject.compact(VAULT);
      const seqs = await pageSeqs(subject.store);
      let after = toSeq(0n);
      for (let index = 0; index < seqs.length; index++) {
        const page = await subject.store.readPage({
          vault: VAULT,
          after,
          memberOffset: null,
          pageSize: toSafeCount(1),
        });
        assert.equal(page.remainingBeforePage, seqs.length - index, `before page ${index}`);
        after = page.end.seq;
      }
    },
    "rule 14: a new vault at head 0 serves the genesis position": async () => {
      const subject = await harness.make();
      const genesis = { vaultId: VAULT, seq: toSeq(0n), check: genesisCheck(VAULT) };
      const empty = { snapshot: genesis, totalFiles: 0, files: [], nextPageToken: null };
      const first = await subject.store.readManifest({
        vault: VAULT,
        snapshot: null,
        pageToken: null,
        pageSize: null,
      });
      assert.deepEqual(first, { kind: "page", ...empty }, "a vault nothing has been written to");
      const noted = await subject.store.commit({
        vault: VAULT,
        expect: { head: toSeq(0n), files: [] },
        device: deviceRecord(1n, null),
      });
      assert.ok(typeof noted === "object", "a device was recorded");
      const named = await subject.store.readManifest({
        vault: VAULT,
        snapshot: genesis.seq,
        pageToken: null,
        pageSize: null,
      });
      assert.deepEqual(named, { kind: "page", ...empty }, "the position the device was given");
      const facts = await subject.store.readRequestFacts(factsQuery({ positions: [genesis.seq] }));
      assert.deepEqual(facts.positionRecords, [genesis], "a cursor at genesis is on record");
    },
    "FR-135: a change left unfinished at startup keeps the vault closed": async () => {
      const { subject, book, file } = await withFile();
      await opened(subject, new Book(OTHER_VAULT));
      await committed(subject.store, book.edit(file, text("second")));
      const reopened = await harness.crashAndReopen(subject);
      assert.equal(await vaultClosed(reopened), true, "before the step has run");
      assert.equal(await vaultClosed(reopened, OTHER_VAULT), false, "other vaults keep serving");
      await reopened.failNextStep(VAULT, path("notes/a.md"));
      assert.deepEqual(
        await applyAll(reopened),
        [{ kind: "failed", cause: "io" }],
        "the step fails at startup",
      );
      assert.equal(await vaultClosed(reopened), true, "the failed step keeps the vault closed");
      const again = await harness.crashAndReopen(reopened);
      assert.equal(await vaultClosed(again), true, "and so does another restart");
      assert.deepEqual(await applyAll(again), [{ kind: "applied" }], "a retry applies the step");
      assert.equal(await vaultClosed(again), false, "the closure ends when the step applies");
    },
    "FR-135: a step that found its file changed on disk does not keep the vault closed":
      async () => {
        const { subject, book, file } = await withFile();
        await committed(subject.store, book.edit(file, text("second")));
        const reopened = await harness.crashAndReopen(subject);
        await reopened.diskWrite(VAULT, path("notes/a.md"), text("user edit"));
        assert.deepEqual(
          await applyAll(reopened),
          [{ kind: "failed", cause: "disk-changed" }],
          "the step reports the change",
        );
        assert.equal(await vaultClosed(reopened), false, "the disk check decides that file");
        const again = await harness.crashAndReopen(reopened);
        assert.equal(await vaultClosed(again), false, "the result outlives a crash");
        await again.failNextStep(VAULT, path("notes/a.md"));
        await applyAll(again);
        assert.equal(await vaultClosed(again), true, "a later I/O failure replaces the result");
        await again.diskWrite(VAULT, path("notes/a.md"), text("first"));
        assert.deepEqual(await applyAll(again), [{ kind: "applied" }], "the disk was put right");
        assert.equal(await vaultClosed(again), false, "the closure ends when the step applies");
      },
    "FR-135: a step waiting behind a disk-changed step does not keep the vault closed":
      async () => {
        const { subject, book, file } = await withFile();
        const other = book.create(path("notes/b.md"), text("other"));
        await committed(subject.store, other);
        await settle(subject);
        await committed(subject.store, book.edit(file, text("second")));
        await committed(subject.store, book.edit(file, text("third")));
        await committed(subject.store, book.edit(other.fileId, text("other two")));
        const reopened = await harness.crashAndReopen(subject);
        await reopened.diskWrite(VAULT, path("notes/a.md"), text("user edit"));
        const [changed, waiting, unrelated] = (await reopened.store.readPending(
          VAULT,
        )) as readonly PendingPlainChange[];
        assert.deepEqual(
          await reopened.store.applyPlainFile(changed as PendingPlainChange),
          { kind: "failed", cause: "disk-changed" },
          "the first step reports the change",
        );
        assert.deepEqual(
          await reopened.store.applyPlainFile(waiting as PendingPlainChange),
          { kind: "waiting" },
          "the second waits behind it",
        );
        assert.equal(await vaultClosed(reopened), true, "another file's step is still unfinished");
        assert.deepEqual(
          await reopened.store.applyPlainFile(unrelated as PendingPlainChange),
          { kind: "applied" },
          "the other file's step applies",
        );
        assert.equal(await vaultClosed(reopened), false, "only the disk check's file remains");
      },
    "FR-027: a failure while running does not close the vault": async () => {
      const { subject, book, file } = await withFile();
      await committed(subject.store, book.edit(file, text("second")));
      assert.equal(await vaultClosed(subject), false, "a change committed while running");
      await subject.failNextStep(VAULT, path("notes/a.md"));
      assert.deepEqual(
        await applyAll(subject),
        [{ kind: "failed", cause: "io" }],
        "the step fails while running",
      );
      assert.equal(await vaultClosed(subject), false, "the failure withholds nothing");
      const reopened = await harness.crashAndReopen(subject);
      assert.equal(await vaultClosed(reopened), true, "the next start finds it unfinished");
      assert.deepEqual(await applyAll(reopened), [{ kind: "applied" }], "a retry applies the step");
      assert.equal(await vaultClosed(reopened), false, "the closure ends when the step applies");
    },
    "rule 23: a revision with no journal entry naming it is refused": async () => {
      const { subject, book, file } = await withFile();
      const before = await journalView(subject, book);
      const draft = book.edit(file, text("second"));
      await stored(subject.store, text("second"));
      const { entry, ...withoutEntry } = draft.transaction;
      const revision = draft.transaction.revisions?.[0]?.revisionId as RevisionId;
      const refusedWhole = await throwsOrRejects(() => subject.store.commit(withoutEntry));
      assert.ok(refusedWhole, "a revision with no entry is refused");
      assert.deepEqual(await journalView(subject, book), before, "nothing was committed");
      const unnamed = {
        ...draft.transaction,
        entry: { ...(entry as JournalEntry), revisions: [] },
      };
      const refusedUnnamed = await throwsOrRejects(() => subject.store.commit(unnamed));
      assert.ok(refusedUnnamed, "a revision its entry does not name is refused");
      const reopened = await harness.crashAndReopen(subject);
      assert.deepEqual(await journalView(reopened, book), before, "nothing was committed durably");
      const facts = await opFacts(reopened.store, { revisions: [revision] });
      assert.deepEqual(facts.revisions, [], "the revision does not exist");
      await committed(reopened.store, draft);
      assert.equal(
        (await pageSeqs(reopened.store)).length,
        2,
        "the whole transaction still commits",
      );
    },
    "the store shares no memory with its caller": async () => {
      const subject = await harness.make();
      const bytes = text("original");
      await subject.store.storeContent({
        vault: VAULT,
        hash: hashOf(bytes),
        size: toByteSize(bytes.length),
        source: { kind: "bytes", bytes },
      });
      const expected = Uint8Array.from(bytes);
      bytes.fill(0);
      const read = await readWhole(subject.store, VAULT, expected);
      assert.deepEqual(read, expected, "changing the input does not change the stored bytes");
      read.fill(0);
      assert.deepEqual(
        await readWhole(subject.store, VAULT, expected),
        expected,
        "nor does changing the output",
      );
    },
  });
}

const transactionOf = (transaction: unknown): CommitTransaction => transaction as CommitTransaction;

function positionOf(seq: Seq): JournalPosition {
  return { seq, check: checkFor(seq), epoch: EPOCH, tag: "" as AuthTag };
}
