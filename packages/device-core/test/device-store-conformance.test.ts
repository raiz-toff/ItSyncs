import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  ByteRange,
  ContentHash,
  DeviceStore,
  DeviceStoreSnapshot,
  DeviceTransaction,
} from "@obsidockd/protocol";
import { toByteSize, toCounter } from "@obsidockd/protocol";
import {
  createHarness,
  type DeviceStoreSubject,
  failedKitCases,
  runDeviceStoreConformance,
} from "@obsidockd/protocol/testing";
import {
  DEVICE_LOGICAL_STORES,
  type DeviceLogicalStore,
  InMemoryDeviceStore,
  SimulatedStoreCrash,
} from "#src/testing/index.js";

interface StoreSubject extends DeviceStoreSubject {
  readonly double: InMemoryDeviceStore;
}

function subjectOver(double: InMemoryDeviceStore, store: DeviceStore = double): StoreSubject {
  return {
    double,
    store,
    logicalStores: DEVICE_LOGICAL_STORES,
    loseLogicalStore: (name) => double.loseLogicalStore(name as DeviceLogicalStore),
    disagreeStamp: (name) => double.disagreeStamp(name as DeviceLogicalStore),
    removeStamp: (name) => double.removeStamp(name as DeviceLogicalStore),
    crashInsideNextWrite: (writes) => double.crashInsideNextWrite(writes),
  };
}

function run(
  make: () => StoreSubject = () => subjectOver(new InMemoryDeviceStore()),
  reopen: (subject: StoreSubject) => StoreSubject = (subject) =>
    subjectOver(subject.double.crash()),
) {
  return runDeviceStoreConformance(
    createHarness<DeviceStoreSubject>({
      make,
      reopen: (subject) => reopen(subject as StoreSubject),
    }),
  );
}

test("InMemoryDeviceStore passes the kit", async () => {
  const report = await run();
  assert.equal(report.cases.length, 20);
});

test("a commit that names the same key twice changes nothing", () => {
  const store = new InMemoryDeviceStore();
  assert.throws(
    () =>
      store.commit({
        state: stateFixture(),
        putHeld: [held()],
        removeHeld: [held().path],
      }),
    RangeError,
  );
  assert.deepEqual(store.load(), { kind: "lost" });
});

test("a commit on a lost store needs the state that creates it again", () => {
  const store = new InMemoryDeviceStore();
  assert.throws(() => store.commit({ removeHeld: [] }), RangeError);
});

test("an intact store refuses a commit that changes its stamp", () => {
  const store = new InMemoryDeviceStore();
  store.commit({ state: stateFixture() });
  const other = { ...stateFixture(), storeStamp: new Uint8Array(16).fill(9) };
  assert.throws(() => store.commit({ state: other }), RangeError);
});

test("bytes staged before the first commit survive that commit", () => {
  const store = new InMemoryDeviceStore();
  store.stage(HASH, Uint8Array.of(1, 2));
  store.commit({ state: stateFixture() });
  assert.deepEqual(store.readStaged(HASH), Uint8Array.of(1, 2));
});

test("a store instance that crashed cannot be used again", () => {
  const store = new InMemoryDeviceStore();
  store.crash();
  assert.throws(() => store.load(), /crash/);
});

test("a scripted crash inside a commit throws SimulatedStoreCrash", () => {
  const store = new InMemoryDeviceStore();
  store.crashInsideNextWrite(0);
  assert.throws(() => store.commit({ state: stateFixture() }), SimulatedStoreCrash);
  assert.deepEqual(store.crash().load(), { kind: "lost" });
});

const HASH = `sha256:${"a".repeat(64)}` as ContentHash;

function stateFixture(): DeviceStoreSnapshot["state"] {
  return {
    storeStamp: new Uint8Array(16).fill(1),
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

function held(): NonNullable<DeviceTransaction["putHeld"]>[number] {
  return {
    path: "a.md" as never,
    contentHash: HASH,
    fileId: null,
    epoch: "9b2f6c1e-0d3a-4c5b-8e7f-1a2b3c4d5e6f" as never,
  };
}

/** Writes each table on its own, so a crash between them leaves part of a transaction. */
class TornCommitStore implements DeviceStore {
  #writesLeft: number | null = null;
  readonly inner: InMemoryDeviceStore;
  constructor(inner: InMemoryDeviceStore) {
    this.inner = inner;
  }
  armCrash(writes: number): void {
    this.#writesLeft = writes;
  }
  #tick(): void {
    if (this.#writesLeft === 0) throw new SimulatedStoreCrash();
    if (this.#writesLeft !== null) this.#writesLeft--;
  }
  load() {
    return this.inner.load();
  }
  commit(transaction: DeviceTransaction): void {
    const { state, ...rest } = transaction;
    if (state !== undefined) this.inner.commit({ state });
    for (const [key, value] of Object.entries(rest)) {
      this.#tick();
      this.inner.commit({ [key]: value });
    }
    this.#writesLeft = null;
  }
  stage(hash: ContentHash, bytes: Uint8Array): void {
    this.inner.stage(hash, bytes);
  }
  readStaged(hash: ContentHash, range?: ByteRange) {
    return this.inner.readStaged(hash, range);
  }
}

/** Acknowledges every second commit before it reaches the durable copy. */
class WriteBehindStore implements DeviceStore {
  #commits = 0;
  readonly visible: InMemoryDeviceStore;
  readonly durable: InMemoryDeviceStore;
  constructor(visible: InMemoryDeviceStore, durable: InMemoryDeviceStore) {
    this.visible = visible;
    this.durable = durable;
  }
  load() {
    return this.visible.load();
  }
  commit(transaction: DeviceTransaction): void {
    this.visible.commit(transaction);
    this.#commits++;
    if (this.#commits % 2 === 0) this.durable.commit(transaction);
  }
  stage(hash: ContentHash, bytes: Uint8Array): void {
    this.visible.stage(hash, bytes);
    this.durable.stage(hash, bytes);
  }
  readStaged(hash: ContentHash, range?: ByteRange) {
    return this.visible.readStaged(hash, range);
  }
}

/** Keeps staged bytes in memory only. */
class VolatileStageStore implements DeviceStore {
  readonly #memory = new Map<ContentHash, Uint8Array>();
  readonly inner: InMemoryDeviceStore;
  constructor(inner: InMemoryDeviceStore) {
    this.inner = inner;
  }
  load() {
    return this.inner.load();
  }
  commit(transaction: DeviceTransaction): void {
    this.inner.commit(transaction);
  }
  stage(hash: ContentHash, bytes: Uint8Array): void {
    this.#memory.set(hash, Uint8Array.from(bytes));
  }
  readStaged(hash: ContentHash, range?: ByteRange) {
    const bytes = this.#memory.get(hash);
    if (bytes === undefined) return null;
    return range ? bytes.slice(range.offset, range.offset + range.length) : bytes.slice();
  }
}

/** Reads one byte too many from a range. */
function longRangeSubject(inner: InMemoryDeviceStore): StoreSubject {
  const store: DeviceStore = {
    load: () => inner.load(),
    commit: (transaction) => inner.commit(transaction),
    stage: (hash, bytes) => inner.stage(hash, bytes),
    readStaged: (hash, range) =>
      range
        ? inner.readStaged(hash, { offset: range.offset, length: toByteSize(range.length + 1) })
        : inner.readStaged(hash),
  };
  return subjectOver(inner, store);
}

/** Writes half of the bytes first, so a crash between the halves leaves a partial file. */
class TornStageStore implements DeviceStore {
  #armed = false;
  readonly inner: InMemoryDeviceStore;
  constructor(inner: InMemoryDeviceStore) {
    this.inner = inner;
  }
  arm(): void {
    this.#armed = true;
  }
  load() {
    return this.inner.load();
  }
  commit(transaction: DeviceTransaction): void {
    this.inner.commit(transaction);
  }
  stage(hash: ContentHash, bytes: Uint8Array): void {
    this.inner.stage(hash, bytes.subarray(0, bytes.length >> 1));
    if (this.#armed) throw new SimulatedStoreCrash();
    this.inner.stage(hash, bytes);
  }
  readStaged(hash: ContentHash, range?: ByteRange) {
    return this.inner.readStaged(hash, range);
  }
}

/** Keeps the caller's own array. */
class AliasingStore extends InMemoryDeviceStore {
  readonly #kept = new Map<ContentHash, Uint8Array>();
  override stage(hash: ContentHash, bytes: Uint8Array): void {
    this.#kept.set(hash, bytes);
  }
  override readStaged(hash: ContentHash, range?: ByteRange) {
    const bytes = this.#kept.get(hash);
    if (bytes === undefined) return null;
    return range ? bytes.subarray(range.offset, range.offset + range.length) : bytes;
  }
}

/** Runs the kit against a store whose `load` changes what an intact store returns. */
function loadFaultRun(change: (snapshot: DeviceStoreSnapshot) => DeviceStoreSnapshot) {
  const faulty = (inner: InMemoryDeviceStore): StoreSubject =>
    subjectOver(inner, {
      load: () => {
        const loaded = inner.load();
        return "kind" in loaded ? loaded : change(loaded);
      },
      commit: (transaction) => inner.commit(transaction),
      stage: (hash, bytes) => inner.stage(hash, bytes),
      readStaged: (hash, range) => inner.readStaged(hash, range),
    });
  return run(
    () => faulty(new InMemoryDeviceStore()),
    (subject) => faulty(subject.double.crash()),
  );
}

/** Runs the kit against a store that does not read part of a commit. */
function unreadRun(read: (transaction: DeviceTransaction) => DeviceTransaction) {
  const faulty = (inner: InMemoryDeviceStore): StoreSubject =>
    subjectOver(inner, {
      load: () => inner.load(),
      commit: (transaction) => inner.commit(read(transaction)),
      stage: (hash, bytes) => inner.stage(hash, bytes),
      readStaged: (hash, range) => inner.readStaged(hash, range),
    });
  return run(
    () => faulty(new InMemoryDeviceStore()),
    (subject) => faulty(subject.double.crash()),
  );
}

const FAULTS: readonly {
  name: string;
  run: () => ReturnType<typeof run>;
  caughtBy: string;
}[] = [
  {
    name: "writes a transaction one table at a time",
    run: () =>
      run(
        () => {
          const inner = new InMemoryDeviceStore();
          const store = new TornCommitStore(inner);
          return {
            ...subjectOver(inner, store),
            crashInsideNextWrite: (writes) => store.armCrash(writes),
          };
        },
        (subject) => subjectOver(subject.double.crash()),
      ),
    caughtBy: "rule 1: a crash inside a commit leaves all of it or none of it",
  },
  {
    name: "acknowledges a commit before it is durable",
    run: () =>
      run(
        () => {
          const visible = new InMemoryDeviceStore();
          const durable = new InMemoryDeviceStore();
          return subjectOver(durable, new WriteBehindStore(visible, durable));
        },
        (subject) => subjectOver(subject.double.crash()),
      ),
    caughtBy: "rule 1: a resolved commit returns whole after a crash",
  },
  {
    name: "takes the decided offers of a commit for all of them",
    run: () => unreadRun(({ keepDecided: _kept, ...rest }) => rest),
    caughtBy: "rule 1: a commit keeps the decided offers it says it keeps",
  },
  {
    name: "takes the steps of a commit for all of them",
    run: () => unreadRun(({ keepSteps: _kept, putSteps: _put, ...rest }) => rest),
    caughtBy: "rule 1: an intent keeps the steps the commit says it keeps",
  },
  {
    name: "does not notice a lost logical store",
    run: () =>
      run(() => ({
        ...subjectOver(new InMemoryDeviceStore()),
        loseLogicalStore: () => {},
      })),
    caughtBy: "rule 2: losing any logical store reports lost",
  },
  {
    name: "does not compare storeStamp values",
    run: () => run(() => ({ ...subjectOver(new InMemoryDeviceStore()), disagreeStamp: () => {} })),
    caughtBy: "rule 2: a storeStamp that disagrees reports lost",
  },
  {
    name: "does not need a stamp record",
    run: () => run(() => ({ ...subjectOver(new InMemoryDeviceStore()), removeStamp: () => {} })),
    caughtBy: "rule 2: a missing stamp record reports lost",
  },
  {
    name: "keeps staged bytes only in memory",
    run: () =>
      run(() => {
        const inner = new InMemoryDeviceStore();
        return subjectOver(inner, new VolatileStageStore(inner));
      }),
    caughtBy: "rule 5: staged bytes read back identical after a crash",
  },
  {
    name: "returns too many bytes for a range",
    run: () =>
      run(
        () => longRangeSubject(new InMemoryDeviceStore()),
        (subject) => longRangeSubject(subject.double.crash()),
      ),
    caughtBy: "rule 5: a byte range returns exactly those bytes after a crash",
  },
  {
    name: "writes staged bytes in two halves",
    run: () =>
      run(() => {
        const inner = new InMemoryDeviceStore();
        const store = new TornStageStore(inner);
        return { ...subjectOver(inner, store), crashInsideNextWrite: () => store.arm() };
      }),
    caughtBy: "rule 5: a crash inside stage never leaves partial bytes",
  },
  {
    name: "keeps the caller's array",
    run: () =>
      run(
        () => subjectOver(new AliasingStore()),
        (subject) => subject,
      ),
    caughtBy: "the store shares no memory with its caller",
  },
  {
    name: "leaves the staged list out of load",
    run: () => loadFaultRun((snapshot) => ({ ...snapshot, staged: [] })),
    caughtBy: "rule 1: load lists every staged content until it is dropped",
  },
  {
    name: "keeps dropped content on the staged list",
    run: () =>
      loadFaultRun((snapshot) => ({
        ...snapshot,
        staged: [{ contentHash: HASH, bytesRef: "kept" }, ...snapshot.staged],
      })),
    caughtBy: "rule 1: load lists every staged content until it is dropped",
  },
  {
    name: "returns the queue in reverse order",
    run: () => loadFaultRun((snapshot) => ({ ...snapshot, queue: [...snapshot.queue].reverse() })),
    caughtBy: "rule 1: load returns the queue in record order",
  },
  {
    name: "returns the queue ordered by operation ID",
    run: () =>
      loadFaultRun((snapshot) => ({
        ...snapshot,
        queue: [...snapshot.queue].sort((a, b) => (a.operationId < b.operationId ? -1 : 1)),
      })),
    caughtBy: "rule 1: load returns the queue in record order",
  },
];

for (const fault of FAULTS) {
  test(`the kit catches a store that ${fault.name}`, async () => {
    const failed = await failedKitCases(fault.run);
    assert.ok(failed.includes(fault.caughtBy), `failed cases: ${failed.join("; ")}`);
  });
}
