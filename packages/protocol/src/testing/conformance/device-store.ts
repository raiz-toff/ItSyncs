import {
  authTagFromBytes,
  type CanonicalKey,
  type ContentHash,
  coldStartIdFromBytes,
  epochIdFromBytes,
  type FileId,
  fileIdFromBytes,
  historyCheckFromBytes,
  type JournalPosition,
  lineageIdFromBytes,
  type OperationId,
  operationIdFromBytes,
  type RevisionRef,
  revisionIdFromBytes,
  type SignedLineage,
  type VaultPath,
} from "../../ids.js";
import { type SafeCount, toByteSize, toCounter, toSafeCount, toSeq } from "../../numbers.js";
import {
  type Binding,
  type BlockedItem,
  blockedKey,
  type DecidedOffer,
  type DeviceStore,
  type DeviceStoreSnapshot,
  type DeviceSyncState,
  type DeviceTransaction,
  type GroupMoveStep,
  type HeldItem,
  type LocalExclusion,
  type MaybePromise,
  type MissingItem,
  type QueueItem,
  type VaultIntent,
} from "../../ports/index.js";
import { sha256ContentHash } from "../../sha256.js";
import { cloneData } from "../clone.js";
import {
  type ConformanceHarness,
  dataEqual,
  type KitReport,
  runKit,
  throwsOrRejects,
} from "./harness.js";

export interface DeviceStoreSubject {
  readonly store: DeviceStore;
  /** The names of the logical stores, each of which holds its own stamp record. */
  readonly logicalStores: readonly string[];
  /** Removes one logical store and its stamp, as partial data loss would. */
  loseLogicalStore(name: string): MaybePromise<void>;
  /** Replaces one logical store's stamp with a different value. */
  disagreeStamp(name: string): MaybePromise<void>;
  /** Removes one logical store's stamp record and keeps its data. */
  removeStamp(name: string): MaybePromise<void>;
  /**
   * The next `commit` or `stage` crashes after this many internal writes. It throws or rejects, and
   * the kit then calls `crashAndReopen`. With more writes than the call needs, it completes.
   */
  crashInsideNextWrite(writes: number): MaybePromise<void>;
}

const filled = (length: number, value: number): Uint8Array => new Uint8Array(length).fill(value);
const STAMP = Uint8Array.from({ length: 16 }, (_, i) => i + 1);
const NEW_STAMP = Uint8Array.from({ length: 16 }, (_, i) => 200 - i);
const EPOCH = epochIdFromBytes(filled(16, 7));
const FILE_A: FileId = fileIdFromBytes(filled(16, 1));
const FILE_B: FileId = fileIdFromBytes(filled(16, 2));
const OP_A: OperationId = operationIdFromBytes(filled(16, 3));
const OP_B: OperationId = operationIdFromBytes(filled(16, 4));
const OP_C: OperationId = operationIdFromBytes(filled(16, 9));
const REF: RevisionRef = { revision: revisionIdFromBytes(filled(16, 5)), epoch: EPOCH };
const CONTENT_A = Uint8Array.from({ length: 300 }, (_, i) => (i * 7) & 255);
const CONTENT_B = Uint8Array.of(9, 8, 7);
const HASH_A: ContentHash = sha256ContentHash(CONTENT_A);
const HASH_B: ContentHash = sha256ContentHash(CONTENT_B);
const PATH_A = "notes/a.md" as VaultPath;
const PATH_B = "notes/b.md" as VaultPath;
/** Above 2^53, so a store that keeps numbers as doubles loses the low bits. */
const BIG = 9007199254740993n;

const LINEAGE: SignedLineage = {
  lineage: lineageIdFromBytes(filled(16, 6)),
  epoch: EPOCH,
  tag: authTagFromBytes(filled(32, 1)),
};
const POSITION: JournalPosition = {
  seq: toSeq(BIG),
  check: historyCheckFromBytes(filled(32, 2)),
  epoch: EPOCH,
  tag: authTagFromBytes(filled(32, 3)),
};

function state(counter: bigint, stamp: Uint8Array = STAMP): DeviceSyncState {
  return {
    storeStamp: stamp,
    epoch: { epoch: EPOCH, tag: authTagFromBytes(filled(32, 4)) },
    lineage: LINEAGE,
    counter: toCounter(counter),
    cursor: POSITION,
    seen: POSITION,
    outstanding: { counter: toCounter(BIG), kind: "push", operationIds: [OP_A] },
    lastPull: { atHead: true, epoch: EPOCH },
    firstPullPending: false,
    coldStart: null,
  };
}

function binding(fileId: FileId, path: VaultPath, seq: bigint): Binding {
  return {
    fileId,
    path,
    canonicalKey: path as unknown as CanonicalKey,
    base: REF,
    baseHash: HASH_A,
    heldContentSeq: toSeq(seq),
    lastAck: null,
    appliedSeq: toSeq(seq),
    needsCurrent: false,
    pending: null,
  };
}

function queueItem(operationId: OperationId, position: number): QueueItem {
  return {
    operationId,
    position: toSafeCount(position),
    kind: "edit",
    status: "recorded",
    target: { kind: "file", file: FILE_A },
    base: REF,
    contentHash: HASH_A,
    deviceVersionHash: null,
    derivedFromHash: HASH_B,
    derivedFromPath: null,
    staleRounds: toSafeCount(0),
    movedOutOfSyncedSet: false,
    fromQueuedOperation: false,
  };
}

function intent(id: number, path: VaultPath): VaultIntent {
  return {
    intentId: toSafeCount(id),
    action: "group-move",
    started: true,
    awaitingCopy: false,
    waiting: false,
    steps: [
      {
        fileId: FILE_A,
        fromPath: path,
        toPath: PATH_B,
        temporaryPath: null,
        expectedSource: HASH_A,
        expectedTarget: "absent",
        memberIndex: toSafeCount(0),
        state: "pending",
      },
    ],
    nextStep: toSafeCount(0),
    path,
    toPath: PATH_B,
    contentHash: null,
    expectedSource: HASH_A,
    expectedTarget: "absent",
  };
}

const blocked = (path: VaultPath, fileId: FileId = FILE_A): BlockedItem => ({
  path,
  reason: "path-collision",
  fileId,
  operationId: OP_A,
  contentHash: HASH_A,
  targetPath: null,
});
const held = (path: VaultPath): HeldItem => ({
  path,
  contentHash: HASH_A,
  fileId: FILE_A,
  epoch: EPOCH,
});
const missing = (fileId: FileId): MissingItem => ({ fileId, path: PATH_A, holdId: null });
const exclusion = (fileId: FileId): LocalExclusion => ({
  fileId,
  path: PATH_A,
  kind: "quarantine",
});

/** Fills every table. */
const FIRST: DeviceTransaction = {
  state: state(BIG),
  putBindings: [binding(FILE_A, PATH_A, BIG), binding(FILE_B, PATH_B, 3n)],
  putQueue: [queueItem(OP_A, 1)],
  putBlocked: [blocked(PATH_A)],
  putHeld: [held(PATH_A)],
  putMissing: [missing(FILE_A)],
  putExclusions: [exclusion(FILE_A)],
  putIntents: [intent(1, PATH_A)],
};

const decided = (n: number): DecidedOffer => ({
  path: `offers/${n}.md` as VaultPath,
  hash: HASH_B,
  outcome: "committed",
});

/** A reconcile under way whose commit names these decisions. */
function reconciling(offers: readonly DecidedOffer[]): DeviceSyncState {
  return {
    ...state(1n),
    coldStart: {
      coldStartId: coldStartIdFromBytes(filled(16, 8)),
      beganUnder: EPOCH,
      lineage: null,
      snapshot: null,
      seen: null,
      manifestPage: null,
      decidedOffers: offers,
      frozenOffers: [],
    },
  };
}

/** An intent of three steps. */
function stepped(nextStep: number): VaultIntent & { readonly steps: readonly GroupMoveStep[] } {
  const one = intent(1, PATH_A);
  const [step] = one.steps as readonly [GroupMoveStep];
  const steps = [0, 1, 2].map((n) => ({ ...step, memberIndex: toSafeCount(n) }));
  return { ...one, steps, nextStep: toSafeCount(nextStep) };
}

/** Changes every table, and removes from each one. */
const SECOND: DeviceTransaction = {
  state: state(BIG + 1n),
  putBindings: [binding(FILE_A, PATH_B, BIG + 1n)],
  removeBindings: [FILE_B],
  putQueue: [queueItem(OP_B, 2)],
  removeQueue: [OP_A],
  dropStaged: [HASH_A],
  putBlocked: [blocked(PATH_B)],
  removeBlocked: [blockedKey(blocked(PATH_A))],
  putHeld: [held(PATH_B)],
  removeHeld: [PATH_A],
  putMissing: [missing(FILE_B)],
  removeMissing: [FILE_A],
  putExclusions: [exclusion(FILE_B)],
  removeExclusions: [FILE_A],
  putIntents: [intent(2, PATH_B)],
  removeIntents: [toSafeCount(1) as SafeCount],
};

/** A snapshot in a form two implementations can be compared by. */
function comparable(snapshot: DeviceStoreSnapshot): unknown {
  const by = <T>(items: readonly T[], key: (item: T) => string): T[] =>
    [...items].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
  return {
    state: snapshot.state,
    bindings: by(snapshot.bindings, (item) => item.fileId),
    queue: by(snapshot.queue, (item) => item.operationId),
    staged: snapshot.staged.map((item) => item.contentHash).sort(),
    blocked: by(snapshot.blocked, (item) => blockedKey(item)),
    held: by(snapshot.held, (item) => item.path),
    missing: by(snapshot.missing, (item) => item.fileId),
    exclusions: by(snapshot.exclusions, (item) => item.fileId),
    intents: by(snapshot.intents, (item) => `${item.intentId}`),
  };
}

function isLost(loaded: DeviceStoreSnapshot | { kind: "lost" }): loaded is { kind: "lost" } {
  return "kind" in loaded && loaded.kind === "lost";
}

/** Rules 1, 2 and 5 of table-h-interfaces section 10. */
export function runDeviceStoreConformance(
  harness: ConformanceHarness<DeviceStoreSubject>,
): Promise<KitReport> {
  const { assert } = harness;

  const loaded = async (store: DeviceStore): Promise<DeviceStoreSnapshot> => {
    const result = await store.load();
    if (isLost(result)) return assert.fail("the store reported lost");
    return result;
  };

  /** A store holding FIRST and both staged contents. */
  const seeded = async (): Promise<DeviceStoreSubject> => {
    const subject = await harness.make();
    await subject.store.stage(HASH_A, CONTENT_A);
    await subject.store.stage(HASH_B, CONTENT_B);
    await subject.store.commit(FIRST);
    return subject;
  };

  const expectLostAfter = async (
    fault: (subject: DeviceStoreSubject, name: string) => MaybePromise<void>,
    label: string,
  ): Promise<void> => {
    const { logicalStores } = await harness.make();
    assert.ok(logicalStores.length > 0, "the subject names its logical stores");
    for (const name of logicalStores) {
      const subject = await seeded();
      await fault(subject, name);
      assert.ok(isLost(await subject.store.load()), `${label} ${name} reports lost`);
      const reopened = await harness.crashAndReopen(subject);
      assert.ok(isLost(await reopened.store.load()), `${label} ${name} stays lost after restart`);
    }
  };

  return runKit(harness, "DeviceStore", {
    "a store that was never created reports lost": async () => {
      const { store } = await harness.make();
      assert.ok(isLost(await store.load()), "no stamp record exists yet");
    },
    "rule 1: a resolved commit returns whole after a crash": async () => {
      const subject = await seeded();
      const before = comparable(await loaded(subject.store));
      const reopened = await harness.crashAndReopen(subject);
      const after = await loaded(reopened.store);
      assert.deepEqual(comparable(after), before, "every table is back");
      assert.equal(after.state.counter, toCounter(BIG), "a counter above 2^53 stays exact");
      assert.deepEqual(after.state.storeStamp, STAMP, "the stamp is unchanged");
    },
    "rule 1: puts replace by key and removes take effect": async () => {
      const subject = await seeded();
      await subject.store.commit(SECOND);
      const snapshot = await loaded(subject.store);
      assert.deepEqual(
        snapshot.bindings.map((item) => [item.fileId, item.path]),
        [[FILE_A, PATH_B]],
        "one binding remains, at its new path",
      );
      assert.deepEqual(
        snapshot.queue.map((item) => item.operationId),
        [OP_B],
        "the queue",
      );
      assert.deepEqual(
        snapshot.blocked.map((item) => item.path),
        [PATH_B],
        "blocked items",
      );
      assert.deepEqual(
        snapshot.held.map((item) => item.path),
        [PATH_B],
        "held items",
      );
      assert.deepEqual(
        snapshot.missing.map((item) => item.fileId),
        [FILE_B],
        "missing items",
      );
      assert.deepEqual(
        snapshot.exclusions.map((item) => item.fileId),
        [FILE_B],
        "exclusions",
      );
      assert.deepEqual(
        snapshot.intents.map((item) => item.intentId),
        [2],
        "intents",
      );
      assert.equal(await subject.store.readStaged(HASH_A), null, "dropped content is gone");
    },
    "rule 1: a crash inside a commit leaves all of it or none of it": async () => {
      const reference = await seeded();
      const none = comparable(await loaded(reference.store));
      await reference.store.commit(SECOND);
      const all = comparable(await loaded(reference.store));

      let crashes = 0;
      for (let writes = 0; writes < 256; writes++) {
        const subject = await seeded();
        await subject.crashInsideNextWrite(writes);
        const crashed = await throwsOrRejects(() => subject.store.commit(SECOND));
        if (!crashed) break;
        crashes++;
        const reopened = await harness.crashAndReopen(subject);
        const found = comparable(await loaded(reopened.store));
        assert.ok(
          dataEqual(found, none) || dataEqual(found, all),
          `a crash after ${writes} writes left a partial transaction`,
        );
      }
      assert.ok(crashes > 0, "the commit crashed at least once");
    },
    "rule 1: a commit keeps the decided offers it says it keeps": async () => {
      const offers = async (store: DeviceStore): Promise<readonly DecidedOffer[] | null> =>
        (await loaded(store)).state.coldStart?.decidedOffers ?? null;
      const subject = await harness.make();
      await subject.store.commit({ state: reconciling([decided(1), decided(2)]) });
      const keeping = { state: reconciling([decided(3)]), keepDecided: toSafeCount(2) };
      await subject.store.commit(keeping);
      const all = [decided(1), decided(2), decided(3)];
      assert.deepEqual(await offers(subject.store), all, "the new one follows those kept");
      const reopened = await harness.crashAndReopen(subject);
      assert.deepEqual(await offers(reopened.store), all, "after a crash too");
      await reopened.store.commit({ putHeld: [held(PATH_A)] });
      assert.deepEqual(await offers(reopened.store), all, "a commit without a state changes none");
      const same = { state: reconciling([]), keepDecided: toSafeCount(3) };
      await reopened.store.commit(same);
      assert.deepEqual(await offers(reopened.store), all, "all of them kept");
      const tooMany = { state: reconciling([]), keepDecided: toSafeCount(4) };
      const refused = await throwsOrRejects(() => reopened.store.commit(tooMany));
      assert.ok(refused, "a commit cannot keep what the store does not hold");
      const again = await harness.crashAndReopen(reopened);
      assert.deepEqual(await offers(again.store), all, "and a refused commit changes nothing");
      const fewer = { state: reconciling([decided(9)]), keepDecided: toSafeCount(1) };
      await again.store.commit(fewer);
      assert.deepEqual(await offers(again.store), [decided(1), decided(9)], "the rest are gone");
      await again.store.commit({ state: reconciling([decided(4)]) });
      assert.deepEqual(await offers(again.store), [decided(4)], "the whole list, with none kept");
      await again.store.commit({ state: state(2n) });
      assert.equal(await offers(again.store), null, "the reconcile ended");
      await again.store.commit({ state: reconciling([]) });
      assert.deepEqual(await offers(again.store), [], "and left no decision to the next one");
    },
    "rule 1: an intent keeps the steps the commit says it keeps": async () => {
      const steps = async (store: DeviceStore): Promise<readonly (readonly string[])[]> =>
        (await loaded(store)).intents.map((one) => (one.steps ?? []).map((step) => step.state));
      const next = async (store: DeviceStore): Promise<readonly number[]> =>
        (await loaded(store)).intents.map((one) => one.nextStep);
      const subject = await harness.make();
      const { steps: _all, ...header } = stepped(1);
      const step = stepped(0).steps[0] as GroupMoveStep;
      const first = {
        putIntents: [{ ...header, steps: [] }],
        keepSteps: [header.intentId],
        putSteps: [
          {
            intentId: header.intentId,
            index: toSafeCount(0),
            step: { ...step, state: "done" as const },
          },
        ],
      } satisfies DeviceTransaction;
      await subject.store.commit({ state: state(1n), putIntents: [stepped(0)] });
      await subject.store.commit(first);
      const now = [["done", "pending", "pending"]];
      assert.deepEqual(await steps(subject.store), now, "one step changed");
      assert.deepEqual(await next(subject.store), [1], "and the intent with it");
      const reopened = await harness.crashAndReopen(subject);
      assert.deepEqual(await steps(reopened.store), now, "after a crash too");
      for (const wrong of [
        { ...first, putSteps: [{ ...first.putSteps[0], index: toSafeCount(3) }] },
        { ...first, keepSteps: [] },
        { ...first, keepSteps: [toSafeCount(7)], putSteps: [] },
        { ...first, putIntents: [{ ...header, intentId: toSafeCount(7), steps: [] }] },
      ] as readonly DeviceTransaction[]) {
        const refused = await throwsOrRejects(() => reopened.store.commit(wrong));
        assert.ok(refused, "a commit cannot change steps the store does not hold");
      }
      const again = await harness.crashAndReopen(reopened);
      assert.deepEqual(await steps(again.store), now, "a refused commit changes nothing");
      const whole = stepped(2);
      await again.store.commit({ putIntents: [{ ...whole, steps: whole.steps.slice(0, 2) }] });
      assert.deepEqual(await steps(again.store), [["pending", "pending"]], "all its steps put");
      await again.store.commit({ removeIntents: [header.intentId] });
      await again.store.commit({ putIntents: [{ ...header, steps: [] }] });
      assert.deepEqual(await steps(again.store), [[]], "a removed intent leaves no step behind");
    },
    "rule 1: a crash inside a commit that keeps rows leaves all of it or none of it": async () => {
      const make = async (): Promise<DeviceStoreSubject> => {
        const subject = await harness.make();
        const offers = [decided(1), decided(2)];
        await subject.store.commit({ state: reconciling(offers), putIntents: [stepped(0)] });
        return subject;
      };
      const step = stepped(0).steps[1] as GroupMoveStep;
      const change: DeviceTransaction = {
        state: reconciling([decided(3)]),
        keepDecided: toSafeCount(1),
        putIntents: [{ ...stepped(2), steps: [] }],
        keepSteps: [toSafeCount(1)],
        putSteps: [
          { intentId: toSafeCount(1), index: toSafeCount(1), step: { ...step, state: "done" } },
        ],
      };
      const reference = await make();
      const none = comparable(await loaded(reference.store));
      await reference.store.commit(change);
      const all = comparable(await loaded(reference.store));
      assert.ok(!dataEqual(none, all), "the commit changes something");
      let crashes = 0;
      for (let writes = 0; writes < 256; writes++) {
        const subject = await make();
        await subject.crashInsideNextWrite(writes);
        if (!(await throwsOrRejects(() => subject.store.commit(change)))) break;
        crashes++;
        const reopened = await harness.crashAndReopen(subject);
        const found = comparable(await loaded(reopened.store));
        assert.ok(
          dataEqual(found, none) || dataEqual(found, all),
          `a crash after ${writes} writes left a partial transaction`,
        );
      }
      assert.ok(crashes > 0, "the commit crashed at least once");
    },
    "rule 1: load lists every staged content until it is dropped": async () => {
      const listed = async (store: DeviceStore): Promise<readonly ContentHash[]> =>
        (await loaded(store)).staged.map((item) => item.contentHash).sort();
      const subject = await seeded();
      const both = [HASH_A, HASH_B].sort();
      assert.deepEqual(await listed(subject.store), both, "both contents are listed");
      const reopened = await harness.crashAndReopen(subject);
      assert.deepEqual(await listed(reopened.store), both, "the list survives a crash");
      await reopened.store.commit({ dropStaged: [HASH_A] });
      assert.deepEqual(await listed(reopened.store), [HASH_B], "dropped content leaves the list");
    },
    "rule 1: load returns the queue in record order": async () => {
      // Neither the identifiers, nor the order of writing, nor its reverse gives the record order.
      const expected = [OP_B, OP_A, OP_C];
      const order = async (store: DeviceStore): Promise<readonly OperationId[]> =>
        (await loaded(store)).queue.map((item) => item.operationId);
      const subject = await harness.make();
      await subject.store.commit({
        state: state(1n),
        putQueue: [queueItem(OP_A, 2), queueItem(OP_C, 5)],
      });
      await subject.store.commit({ putQueue: [queueItem(OP_B, 1)] });
      assert.deepEqual(await order(subject.store), expected, "ordered by position");
      const reopened = await harness.crashAndReopen(subject);
      assert.deepEqual(await order(reopened.store), expected, "still ordered after a crash");
    },
    "rule 1: a queued create's foundAbsent mark returns after a crash, and a later put clears it":
      async () => {
        // Data-model 3.3 `foundAbsent` (2026-11-23): the mark is part of the durable queue item.
        const marked = async (store: DeviceStore): Promise<readonly (boolean | undefined)[]> =>
          (await loaded(store)).queue.map((item) => item.foundAbsent);
        const create: QueueItem = {
          ...queueItem(OP_A, 1),
          kind: "create",
          target: { kind: "path", path: PATH_A },
          base: null,
        };
        const subject = await harness.make();
        await subject.store.commit({ state: state(1n), putQueue: [create] });
        await subject.store.commit({ putQueue: [{ ...create, foundAbsent: true }] });
        const reopened = await harness.crashAndReopen(subject);
        assert.deepEqual(await marked(reopened.store), [true], "the mark is durable");
        await reopened.store.commit({ putQueue: [{ ...create, foundAbsent: false }] });
        const again = await harness.crashAndReopen(reopened);
        assert.notEqual((await marked(again.store))[0], true, "the cleared mark stays cleared");
      },
    "rule 1: a blocked item is keyed by its file and its path together": async () => {
      // Decision AG (2026-11-24): files refused onto one path each keep their own item.
      const at = async (store: DeviceStore): Promise<readonly (FileId | null)[]> =>
        (await loaded(store)).blocked.map((item) => item.fileId).sort();
      const subject = await harness.make();
      await subject.store.commit({
        state: state(1n),
        putBlocked: [blocked(PATH_A, FILE_A), blocked(PATH_A, FILE_B)],
      });
      assert.deepEqual(await at(subject.store), [FILE_A, FILE_B], "both items stand at the path");
      await subject.store.commit({ putBlocked: [blocked(PATH_A, FILE_A)] });
      assert.deepEqual(await at(subject.store), [FILE_A, FILE_B], "a put replaces its own item");
      await subject.store.commit({ removeBlocked: [blockedKey(blocked(PATH_A, FILE_A))] });
      assert.deepEqual(await at(subject.store), [FILE_B], "removing one leaves the other");
      const reopened = await harness.crashAndReopen(subject);
      assert.deepEqual(await at(reopened.store), [FILE_B], "the other survives a crash");
    },
    "rule 2: losing any logical store reports lost": async () => {
      await expectLostAfter((subject, name) => subject.loseLogicalStore(name), "losing");
    },
    "rule 2: a storeStamp that disagrees reports lost": async () => {
      await expectLostAfter((subject, name) => subject.disagreeStamp(name), "a changed stamp in");
    },
    "rule 2: a missing stamp record reports lost": async () => {
      await expectLostAfter((subject, name) => subject.removeStamp(name), "no stamp in");
    },
    "rule 2: a store recreated after a loss keeps nothing from before": async () => {
      const subject = await seeded();
      const [name] = subject.logicalStores;
      await subject.loseLogicalStore(name as string);
      await subject.store.commit({ state: state(1n, NEW_STAMP) });
      const snapshot = await loaded(subject.store);
      assert.deepEqual(snapshot.state.storeStamp, NEW_STAMP, "the new stamp is in force");
      assert.equal(snapshot.bindings.length, 0, "no binding survives the loss");
      assert.equal(snapshot.queue.length, 0, "no queue item survives the loss");
      assert.equal(snapshot.intents.length, 0, "no intent survives the loss");
    },
    "rule 5: staged bytes read back identical after a crash": async () => {
      const subject = await harness.make();
      await subject.store.stage(HASH_A, CONTENT_A);
      const reopened = await harness.crashAndReopen(subject);
      assert.deepEqual(await reopened.store.readStaged(HASH_A), CONTENT_A, "the whole content");
    },
    "rule 5: a byte range returns exactly those bytes after a crash": async () => {
      const subject = await harness.make();
      await subject.store.stage(HASH_A, CONTENT_A);
      const reopened = await harness.crashAndReopen(subject);
      const ranges = [
        [0, 1],
        [0, 300],
        [1, 299],
        [17, 64],
        [299, 1],
        [120, 0],
      ] as const;
      for (const [offset, length] of ranges) {
        const range = { offset: toByteSize(offset), length: toByteSize(length) };
        assert.deepEqual(
          await reopened.store.readStaged(HASH_A, range),
          CONTENT_A.slice(offset, offset + length),
          `offset ${offset}, length ${length}`,
        );
      }
    },
    "rule 5: a crash inside stage never leaves partial bytes": async () => {
      let crashes = 0;
      for (let writes = 0; writes < 64; writes++) {
        const subject = await harness.make();
        await subject.crashInsideNextWrite(writes);
        const crashed = await throwsOrRejects(() => subject.store.stage(HASH_A, CONTENT_A));
        if (!crashed) break;
        crashes++;
        const reopened = await harness.crashAndReopen(subject);
        const found = await reopened.store.readStaged(HASH_A);
        assert.ok(
          found === null || dataEqual(found, CONTENT_A),
          `a crash after ${writes} writes left partial bytes`,
        );
      }
      assert.ok(crashes > 0, "the stage crashed at least once");
    },
    "content that was never staged reads as null": async () => {
      const { store } = await harness.make();
      assert.equal(await store.readStaged(HASH_B), null, "unknown content");
    },
    "the store shares no memory with its caller": async () => {
      const subject = await harness.make();
      const bytes = Uint8Array.from(CONTENT_B);
      await subject.store.stage(HASH_B, bytes);
      bytes.fill(0);
      const read = await subject.store.readStaged(HASH_B);
      assert.deepEqual(read, CONTENT_B, "changing the input does not change the stored bytes");
      read?.fill(0);
      assert.deepEqual(await subject.store.readStaged(HASH_B), CONTENT_B, "nor does the output");

      const transaction = cloneData(FIRST);
      await subject.store.commit(transaction);
      transaction.state?.storeStamp.fill(0);
      const snapshot = await loaded(subject.store);
      assert.deepEqual(snapshot.state.storeStamp, STAMP, "a committed value is a copy");
      snapshot.state.storeStamp.fill(0);
      const again = await loaded(subject.store);
      assert.deepEqual(again.state.storeStamp, STAMP, "a loaded value is a copy");
    },
  });
}
