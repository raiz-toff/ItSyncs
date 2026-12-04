/** What a commit leaves out because the store holds it (`row-changes.ts`, data-model 3.6 and 3.7). */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type DecidedOffer,
  type DeviceStoreSnapshot,
  type DeviceTransaction,
  type GroupMoveStep,
  toSafeCount,
  type VaultIntent,
} from "@obsidockd/protocol";
import { asRowChanges } from "#src/row-changes.js";
import { InMemoryDeviceStore } from "#src/testing/index.js";
import { E1, fileId, hashOf, path, syncState } from "./harness.js";

const decided = (n: number): DecidedOffer => ({
  path: path(`${n}.md`),
  hash: hashOf(`${n}`),
  outcome: "committed",
});

function reconciling(decidedOffers: readonly DecidedOffer[]) {
  return syncState({
    coldStart: {
      coldStartId: "C1" as never,
      beganUnder: E1,
      lineage: null,
      snapshot: null,
      seen: null,
      manifestPage: null,
      decidedOffers,
      frozenOffers: [],
    },
  });
}

const step = (n: number): GroupMoveStep => ({
  fileId: fileId(`F${n}`),
  fromPath: path(`a/${n}`),
  toPath: path(`b/${n}`),
  temporaryPath: null,
  memberIndex: toSafeCount(n),
  expectedSource: hashOf(`${n}`),
  expectedTarget: "absent",
  state: "pending",
});

const group = (steps: readonly GroupMoveStep[], nextStep = 0): VaultIntent => ({
  intentId: toSafeCount(1),
  action: "group-move",
  started: true,
  awaitingCopy: false,
  waiting: false,
  steps,
  nextStep: toSafeCount(nextStep),
  fileId: null,
  path: path("a/0"),
  toPath: path("b/0"),
  contentHash: null,
  expectedSource: hashOf("0"),
  expectedTarget: "absent",
});

function loaded(store: InMemoryDeviceStore): DeviceStoreSnapshot {
  const found = store.load();
  assert.ok(!("kind" in found));
  return found;
}

/** The store after the first commit, and the same after `tx` whole and as it leaves. */
function bothWays(
  first: DeviceTransaction,
  change: (held: DeviceStoreSnapshot) => DeviceTransaction,
) {
  const whole = new InMemoryDeviceStore();
  const changed = new InMemoryDeviceStore();
  whole.commit(first);
  changed.commit(first);
  const held = loaded(changed);
  const tx = change(held);
  const leaves = asRowChanges(held, tx);
  whole.commit(tx);
  changed.commit(leaves);
  assert.deepEqual(loaded(changed), loaded(whole), "the store holds the same either way");
  return leaves;
}

test("a decision more writes that one only, and the store holds them all", () => {
  const leaves = bothWays({ state: reconciling([decided(1), decided(2)]) }, (held) => {
    const before = held.state.coldStart?.decidedOffers ?? [];
    return { state: reconciling([...before, decided(3)]) };
  });
  assert.equal(leaves.keepDecided, 2);
  assert.deepEqual(leaves.state?.coldStart?.decidedOffers, [decided(3)]);
});

test("near misses: decisions that are not those held are all written", () => {
  const first = { state: reconciling([decided(1), decided(2)]) };
  const other = bothWays(first, () => ({ state: reconciling([decided(1), decided(2)]) }));
  assert.equal(other.keepDecided, undefined, "equal, and not the ones held");
  const fewer = bothWays(first, (held) => ({
    state: reconciling((held.state.coldStart?.decidedOffers ?? []).slice(0, 1)),
  }));
  assert.equal(fewer.keepDecided, 1);
  const ended = bothWays(first, () => ({ state: syncState() }));
  assert.equal(ended.keepDecided, undefined, "a reconcile that ends keeps none");
  const again = bothWays({ state: reconciling([]) }, () => ({ state: reconciling([decided(1)]) }));
  assert.equal(again.keepDecided, undefined, "nothing is held");
});

test("a step done writes that step only, and the store holds them all", () => {
  const steps = Array.from({ length: 500 }, (_, n) => step(n));
  const leaves = bothWays({ state: syncState(), putIntents: [group(steps)] }, (held) => {
    const [intent] = held.intents as [VaultIntent];
    const now = (intent.steps ?? []).map((s, n) =>
      n === 7 ? { ...s, state: "done" as const } : s,
    );
    return { putIntents: [{ ...intent, steps: now, nextStep: toSafeCount(8) }] };
  });
  assert.deepEqual(leaves.keepSteps, [1]);
  assert.deepEqual(leaves.putSteps, [
    { intentId: 1, index: 7, step: { ...step(7), state: "done" } },
  ]);
  assert.deepEqual(leaves.putIntents?.[0]?.steps, []);
  assert.equal(leaves.putIntents?.[0]?.nextStep, 8);
  assert.ok(JSON.stringify(leaves).length < 1_000);
});

test("near misses: steps added, taken away, all new or of a new intent are all written", () => {
  const first = { state: syncState(), putIntents: [group([step(0), step(1)])] };
  const of = (held: DeviceStoreSnapshot) => held.intents[0] as VaultIntent;
  for (const change of [
    (held: DeviceStoreSnapshot) => ({ ...of(held), steps: [...(of(held).steps ?? []), step(2)] }),
    (held: DeviceStoreSnapshot) => ({ ...of(held), steps: (of(held).steps ?? []).slice(1) }),
    () => group([step(1), step(0)]),
    () => ({ ...group([step(0), step(1)]), intentId: toSafeCount(2) }),
  ]) {
    const leaves = bothWays(first, (held) => ({ putIntents: [change(held)] }));
    assert.equal(leaves.keepSteps, undefined);
  }
  const started = bothWays(first, (held) => ({ putIntents: [{ ...of(held), started: false }] }));
  assert.deepEqual(started.keepSteps, [1], "an intent changed beside its steps keeps them");
  assert.equal(started.putSteps, undefined);
});
