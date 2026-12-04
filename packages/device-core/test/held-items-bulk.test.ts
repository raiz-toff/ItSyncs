/**
 * The single bulk action for held items (FR-118, machine-interface section 5.7).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  ConfirmHeldResponse,
  ContentHash,
  Counter,
  HeldItem,
  SequencedRequest,
} from "@obsidockd/protocol";
import { chooseAllHeld } from "#src/cold-start/held-items.js";
import type { DeviceEffect } from "#src/effects.js";
import type { DeviceInput, DeviceState } from "#src/machine.js";
import { C2, C3, C9, E1, hashOf, path, pos, Rig, syncState, TAG, text } from "./harness.js";

const P1 = path("old/one.md");
const P2 = path("old/two.md");
const ITEM1: HeldItem = { path: P1, contentHash: hashOf(C2), fileId: null, epoch: E1 };
const ITEM2: HeldItem = { path: P2, contentHash: hashOf(C3), fileId: null, epoch: E1 };

function confirmation(
  counter: Counter,
  results: { hash: ContentHash; state: "held" | "not-held" }[],
): ConfirmHeldResponse {
  return {
    kind: "held-confirmation",
    version: 1,
    epoch: E1,
    signedEpoch: { epoch: E1, tag: TAG },
    requestCounter: counter,
    results,
    seen: pos(100),
  };
}

function seeded(state = syncState()): Rig {
  const rig = new Rig();
  rig.seed([], state);
  rig.store.commit({ putHeld: [ITEM1, ITEM2] });
  rig.vault.seedFile(P1, text(C2));
  rig.vault.seedFile(P2, text(C3));
  return rig;
}

function bulkRequests(rig: Rig): Extract<DeviceEffect, { kind: "request-held-choice" }>[] {
  return rig.emitted.filter(
    (e): e is Extract<DeviceEffect, { kind: "request-held-choice" }> =>
      e.kind === "request-held-choice",
  );
}

function confirmRequests(rig: Rig): Extract<SequencedRequest, { kind: "confirm-held" }>[] {
  return rig.sent.filter(
    (r): r is Extract<SequencedRequest, { kind: "confirm-held" }> => r.kind === "confirm-held",
  );
}

const removals = (rig: Rig) =>
  rig.emitted.filter(
    (e): e is Extract<DeviceEffect, { kind: "vault-apply" }> =>
      e.kind === "vault-apply" && e.intent.action === "remove-held",
  );

const bulk = (choice: "keep" | "remove-local-copy"): DeviceInput => ({
  kind: "user-choice",
  choice: { item: "all-held", choice },
});

function noDeleteSent(rig: Rig): void {
  for (const request of rig.sent) {
    assert.notEqual(request.kind, "push", "a held-item choice sends no operation");
  }
}

test("FR-118: one bulk request names every held item, and asking changes nothing", () => {
  const rig = seeded().ready();
  const requests = bulkRequests(rig);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0]?.request, { scope: "all-held", items: [ITEM1, ITEM2] });
  assert.deepEqual(rig.snapshot().held, [ITEM1, ITEM2]);
  assert.equal(confirmRequests(rig).length, 0);
  rig.input({ kind: "timer", purpose: "periodic-pull" });
  rig.answerPulls();
  assert.equal(bulkRequests(rig).length, 1, "asked once while the items are unchanged");
});

test("FR-118: the bulk action runs only on the user's explicit choice", () => {
  const rig = seeded().ready();
  for (let i = 0; i < 3; i++) {
    rig.input({ kind: "timer", purpose: "periodic-pull" });
    rig.answerPulls();
  }
  assert.equal(removals(rig).length, 0);
  assert.equal(rig.read(P1), C2);
  assert.equal(rig.read(P2), C3);
});

test("section 5.7: no bulk request before the first pull after a reconcile is accepted", () => {
  const rig = seeded(syncState({ firstPullPending: true }));
  rig.boot();
  assert.equal(bulkRequests(rig).length, 0);
  rig.answerPulls();
  assert.equal(bulkRequests(rig).length, 1);
});

test("FR-118: a new held item asks again, naming all of them", () => {
  const rig = new Rig();
  rig.seed();
  rig.store.commit({ putHeld: [ITEM1] });
  rig.vault.seedFile(P1, text(C2));
  rig.ready();
  assert.deepEqual(bulkRequests(rig)[0]?.request, { scope: "all-held", items: [ITEM1] });
  rig.store.commit({ putHeld: [ITEM2] });
  rig.vault.seedFile(P2, text(C3));
  rig.crash();
  rig.ready();
  assert.deepEqual(bulkRequests(rig).at(-1)?.request, { scope: "all-held", items: [ITEM1, ITEM2] });
});

test("FR-118: bulk keep changes nothing", () => {
  const rig = seeded().ready();
  const before = rig.snapshot();
  assert.deepEqual(rig.step(bulk("keep")), []);
  assert.deepEqual(rig.snapshot(), before);
});

test("FR-118, FR-138: bulk remove-local-copy confirms every hash, then removes each item by its own hash-checked intent", () => {
  const rig = seeded().ready();
  rig.input(bulk("remove-local-copy"));
  const asked = confirmRequests(rig);
  assert.equal(asked.length, 1);
  assert.deepEqual([...(asked[0]?.hashes ?? [])].sort(), [hashOf(C2), hashOf(C3)].sort());
  rig.input({
    kind: "response",
    response: confirmation(rig.counter(), [
      { hash: hashOf(C2), state: "held" },
      { hash: hashOf(C3), state: "held" },
    ]),
  });
  rig.deliverEvents();
  const applied = removals(rig);
  assert.deepEqual(
    applied.map((e) => [e.intent.path, e.intent.expectedSource, e.intent.expectedTarget]),
    [
      [P1, hashOf(C2), "absent"],
      [P2, hashOf(C3), "absent"],
    ],
  );
  assert.notEqual(applied[0]?.intent.intentId, applied[1]?.intent.intentId, "one intent each");
  assert.equal(rig.read(P1), null);
  assert.equal(rig.read(P2), null);
  assert.deepEqual(rig.snapshot().held, []);
  assert.deepEqual(rig.queue(), []);
  noDeleteSent(rig);
});

test("FR-118, FR-074: each item is checked on its own; a changed one stays as a new local file", () => {
  const rig = seeded().ready();
  rig.input(bulk("remove-local-copy"));
  const first = (e: DeviceEffect) =>
    e.kind === "vault-apply" && e.intent.action === "remove-held" && e.intent.path === P1;
  rig.input(
    {
      kind: "response",
      response: confirmation(rig.counter(), [
        { hash: hashOf(C2), state: "held" },
        { hash: hashOf(C3), state: "held" },
      ]),
    },
    first,
  );
  rig.vault.userSave(P1, text(C9));
  rig.run();
  rig.deliverEvents();
  assert.equal(rig.read(P1), C9, "the changed file stays");
  assert.equal(rig.read(P2), null, "the other is removed");
  assert.deepEqual(rig.snapshot().held, []);
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.contentHash]),
    [["create", hashOf(C9)]],
  );
  for (const request of rig.sent) {
    if (request.kind !== "push") continue;
    for (const op of request.operations) assert.equal(op.kind, "create");
  }
});

test("FR-118: the choice covers only items the request named that still hold the content named", () => {
  const changed: HeldItem = { ...ITEM1, contentHash: hashOf(C9) };
  const later: HeldItem = {
    path: path("old/three.md"),
    contentHash: hashOf(C9),
    fileId: null,
    epoch: E1,
  };
  const state = {
    store: { held: [changed, ITEM2, later] },
    work: { bulkOffered: [ITEM1, ITEM2] },
  } as unknown as DeviceState;
  const chosen: string[] = [];
  const choose = (s: DeviceState, at: string) => {
    chosen.push(at);
    return s;
  };
  assert.equal(chooseAllHeld(state, "remove-local-copy", choose), state);
  assert.deepEqual(chosen, [P2]);
  chosen.length = 0;
  chooseAllHeld(state, "keep", choose);
  assert.deepEqual(chosen, [], "keep chooses nothing");
});
