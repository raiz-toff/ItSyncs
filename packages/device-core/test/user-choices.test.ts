/**
 * Held-item and missing-item choices (machine-interface section 5.7, FR-074, FR-119, FR-134,
 * FR-138).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  ConfirmHeldResponse,
  ContentHash,
  Counter,
  EpochId,
  HoldId,
  JournalPosition,
  SequencedRequest,
} from "@obsidockd/protocol";
import type { DeviceEffect } from "#src/effects.js";
import type { DeviceInput } from "#src/machine.js";
import {
  A_MD,
  binding,
  C1,
  C2,
  C3,
  E1,
  E2,
  F1,
  hashOf,
  path,
  pos,
  Rig,
  rejection,
  rev,
  serveContents,
  syncState,
  TAG,
  text,
} from "./harness.js";

const H_MD = path("notes/held.md");
const HELD = hashOf(C2);

function confirmation(
  counter: Counter,
  results: { hash: ContentHash; state: "held" | "not-held" }[],
  epoch: EpochId = E1,
  seen: JournalPosition = pos(100),
): ConfirmHeldResponse {
  return {
    kind: "held-confirmation",
    version: 1,
    epoch,
    signedEpoch: { epoch, tag: TAG },
    requestCounter: counter,
    results,
    seen,
  };
}

/** A running device holding notes/held.md (C2) as a held item decided under E1. */
function heldRig(state = syncState()): Rig {
  const rig = new Rig();
  rig.seed([], state);
  rig.store.commit({ putHeld: [{ path: H_MD, contentHash: HELD, fileId: null, epoch: E1 }] });
  rig.vault.seedFile(H_MD, text(C2));
  rig.ready();
  return rig;
}

const removeLocalCopy: DeviceInput = {
  kind: "user-choice",
  choice: { item: "held", path: H_MD, choice: "remove-local-copy" },
};

function confirmRequests(rig: Rig): Extract<SequencedRequest, { kind: "confirm-held" }>[] {
  return rig.sent.filter(
    (r): r is Extract<SequencedRequest, { kind: "confirm-held" }> => r.kind === "confirm-held",
  );
}

function sentNoDeleteOrMove(rig: Rig): void {
  for (const request of rig.sent) {
    if (request.kind !== "push") continue;
    for (const op of request.operations) {
      assert.ok(
        op.kind !== "delete" && op.kind !== "move" && op.kind !== "folder-move",
        `a choice sent a ${op.kind}`,
      );
    }
  }
}

const isRemoveHeld = (e: DeviceEffect) =>
  e.kind === "vault-apply" && e.intent.action === "remove-held";

test("FR-134: keep changes nothing and sends nothing", () => {
  const rig = heldRig();
  const before = rig.snapshot();
  const effects = rig.step({
    kind: "user-choice",
    choice: { item: "held", path: H_MD, choice: "keep" },
  });
  assert.deepEqual(effects, []);
  rig.run();
  assert.deepEqual(rig.snapshot(), before);
  assert.equal(rig.read(H_MD), C2);
});

test("FR-138: remove-local-copy first asks the server, in the current epoch, about the held hash", () => {
  const rig = heldRig();
  rig.input(removeLocalCopy);
  const request = rig.lastSent();
  assert.equal(request.kind, "confirm-held");
  assert.deepEqual((request as Extract<SequencedRequest, { kind: "confirm-held" }>).hashes, [HELD]);
  assert.equal(request.epoch?.epoch, E1);
  assert.equal(rig.read(H_MD), C2, "nothing is removed before the answer");
  assert.equal(rig.snapshot().held.length, 1);
  assert.equal(rig.snapshot().state.outstanding?.kind, "confirm-held");
});

test("FR-134: a held answer removes the file only through a remove-held intent checking its hash", () => {
  const rig = heldRig();
  rig.input(removeLocalCopy);
  const open = rig.input(
    { kind: "response", response: confirmation(rig.counter(), [{ hash: HELD, state: "held" }]) },
    isRemoveHeld,
  );
  assert.ok(open !== null && open.kind === "vault-apply");
  assert.equal(open.intent.expectedSource, HELD);
  assert.equal(open.intent.expectedTarget, "absent");
  assert.deepEqual(
    rig.snapshot().intents.map((i) => i.action),
    ["remove-held"],
    "the intent is durable before the removal",
  );
  rig.run();
  rig.deliverEvents();
  assert.equal(rig.read(H_MD), null, "the local copy is removed");
  assert.deepEqual(rig.snapshot().held, [], "the item is cleared");
  assert.deepEqual(rig.snapshot().intents, []);
  assert.deepEqual(rig.queue(), [], "nothing is queued");
  assert.equal(rig.snapshot().state.outstanding, null);
  sentNoDeleteOrMove(rig);
});

test("FR-138: a not-held answer keeps the file and queues it as a new local file", () => {
  const rig = heldRig();
  rig.input(removeLocalCopy);
  rig.input({
    kind: "response",
    response: confirmation(rig.counter(), [{ hash: HELD, state: "not-held" }]),
  });
  assert.equal(rig.read(H_MD), C2, "the file is kept");
  assert.deepEqual(rig.snapshot().held, []);
  const create = rig.queue().find((q) => q.kind === "create");
  assert.equal(create?.contentHash, HELD);
  assert.ok(rig.emitted.every((e) => !isRemoveHeld(e)));
  sentNoDeleteOrMove(rig);
});

test("FR-074, FR-134: content changed before the intent ran keeps the file as a new local file", () => {
  const rig = heldRig();
  rig.input(removeLocalCopy);
  rig.input(
    { kind: "response", response: confirmation(rig.counter(), [{ hash: HELD, state: "held" }]) },
    isRemoveHeld,
  );
  rig.vault.userSave(H_MD, text(C3));
  rig.run();
  rig.deliverEvents();
  assert.equal(rig.read(H_MD), C3, "the changed file stays");
  assert.deepEqual(rig.snapshot().held, []);
  assert.deepEqual(rig.snapshot().intents, []);
  assert.deepEqual(
    rig.queue().map((q) => [q.kind, q.contentHash]),
    [["create", hashOf(C3)]],
  );
  sentNoDeleteOrMove(rig);
});

test("FR-074: content changed before the answer leaves nothing for the answer to remove", () => {
  const rig = heldRig();
  rig.input(removeLocalCopy);
  const counter = rig.counter();
  rig.vault.userSave(H_MD, text(C3));
  rig.deliverEvents();
  assert.deepEqual(rig.snapshot().held, [], "the change made it a new local file");
  rig.input({
    kind: "response",
    response: confirmation(counter, [{ hash: HELD, state: "held" }]),
  });
  assert.equal(rig.read(H_MD), C3);
  assert.ok(rig.emitted.every((e) => !isRemoveHeld(e)));
});

test("FR-138: a rejection is no answer, so nothing is removed and the item stays held", () => {
  const rig = heldRig();
  rig.input(removeLocalCopy);
  rig.input({ kind: "response", response: rejection(rig.counter(), "sync-unavailable") });
  rig.input({ kind: "timer", purpose: "retry" });
  rig.answerPulls();
  assert.equal(rig.read(H_MD), C2);
  assert.equal(rig.snapshot().held.length, 1);
  assert.ok(rig.emitted.every((e) => !isRemoveHeld(e)));
  assert.equal(confirmRequests(rig).length, 1, "the dropped choice is not asked again");
});

test("FR-138, FR-145: a lost confirmation removes nothing and is asked again", () => {
  const rig = heldRig();
  rig.input(removeLocalCopy);
  const first = rig.counter();
  rig.input({ kind: "connection-lost" });
  assert.equal(rig.read(H_MD), C2);
  rig.input({ kind: "timer", purpose: "retry" });
  rig.answerPulls();
  const asked = confirmRequests(rig);
  assert.equal(asked.length, 2, "asked again");
  assert.ok((asked[1]?.nonce.counter ?? 0n) > first, "with a higher counter");
  assert.equal(rig.snapshot().held.length, 1);
});

test("FR-138: an answer under another epoch confirms nothing", () => {
  const rig = heldRig();
  rig.input(removeLocalCopy);
  rig.input({
    kind: "response",
    response: confirmation(rig.counter(), [{ hash: HELD, state: "held" }], E2, pos(1, "x", E2)),
  });
  assert.equal(rig.read(H_MD), C2);
  assert.equal(rig.snapshot().held.length, 1);
  assert.ok(rig.emitted.every((e) => !isRemoveHeld(e)));
});

test("FR-138: an answer that omits the hash removes nothing", () => {
  const rig = heldRig();
  rig.input(removeLocalCopy);
  rig.input({ kind: "response", response: confirmation(rig.counter(), []) });
  assert.equal(rig.read(H_MD), C2);
  assert.equal(rig.snapshot().held.length, 1);
  assert.equal(notConfirmedNotices(rig).length, 1, "no answer for the hash tells the user");
});

/** The user notices telling that a removal could not be confirmed (FR-138, SP-357). */
function notConfirmedNotices(rig: Rig) {
  return rig.emitted.filter(
    (e): e is Extract<DeviceEffect, { kind: "notify-user" }> =>
      e.kind === "notify-user" && e.code === "held-item" && e.detail.reason === "not-confirmed",
  );
}

test("FR-138, SP-357: a lost confirmation tells the user once, not on every retry", () => {
  const rig = heldRig();
  rig.input(removeLocalCopy);
  rig.input({ kind: "connection-lost" });
  const told = notConfirmedNotices(rig);
  assert.equal(told.length, 1, "the user is told the removal was not confirmed");
  assert.equal(told[0]?.detail.path, H_MD);
  rig.input({ kind: "timer", purpose: "retry" });
  rig.answerPulls();
  assert.equal(confirmRequests(rig).length, 2, "asked again");
  rig.input({ kind: "connection-lost" });
  assert.equal(notConfirmedNotices(rig).length, 1, "a retry that fails again tells nothing more");
  assert.equal(rig.read(H_MD), C2);
  assert.equal(rig.snapshot().held.length, 1);
});

test("FR-138, SP-357: a rejection tells the user the removal was not confirmed", () => {
  const rig = heldRig();
  rig.input(removeLocalCopy);
  rig.input({ kind: "response", response: rejection(rig.counter(), "sync-unavailable") });
  const told = notConfirmedNotices(rig);
  assert.equal(told.length, 1);
  assert.equal(told[0]?.detail.path, H_MD);
  assert.equal(rig.read(H_MD), C2);
  assert.equal(rig.snapshot().held.length, 1);
});

test("FR-138: an answer under another epoch tells the user the removal was not confirmed", () => {
  const rig = heldRig();
  rig.input(removeLocalCopy);
  rig.input({
    kind: "response",
    response: confirmation(rig.counter(), [{ hash: HELD, state: "held" }], E2, pos(1, "x", E2)),
  });
  assert.equal(notConfirmedNotices(rig).length, 1);
});

test("FR-138: a lost and then rejected confirmation tells the user only once", () => {
  const rig = heldRig();
  rig.input(removeLocalCopy);
  rig.input({ kind: "connection-lost" });
  rig.input({ kind: "timer", purpose: "retry" });
  rig.answerPulls();
  rig.input({ kind: "response", response: rejection(rig.counter(), "sync-unavailable") });
  assert.equal(notConfirmedNotices(rig).length, 1);
});

test("FR-138: an answered choice tells the user nothing about a failure", () => {
  for (const state of ["held", "not-held"] as const) {
    const rig = heldRig();
    rig.input(removeLocalCopy);
    rig.input({ kind: "response", response: confirmation(rig.counter(), [{ hash: HELD, state }]) });
    rig.run();
    assert.equal(notConfirmedNotices(rig).length, 0, state);
  }
});

test("section 5.7: a pending choice is volatile, so a restart drops it and the item stays held", () => {
  const rig = heldRig();
  rig.input(removeLocalCopy);
  rig.crash();
  rig.boot();
  rig.answerPulls();
  assert.equal(confirmRequests(rig).length, 1, "not asked again after the restart");
  assert.equal(rig.snapshot().held.length, 1);
  assert.equal(rig.read(H_MD), C2);
});

test("data-model 3.6: an unfinished removal is never resumed; a file still there stays held", () => {
  const rig = heldRig();
  rig.input(removeLocalCopy);
  rig.input(
    { kind: "response", response: confirmation(rig.counter(), [{ hash: HELD, state: "held" }]) },
    isRemoveHeld,
  );
  rig.crash();
  const applied = rig.emitted.length;
  rig.boot();
  rig.answerPulls();
  assert.ok(
    rig.emitted.slice(applied).every((e) => !isRemoveHeld(e)),
    "not resumed",
  );
  assert.equal(rig.read(H_MD), C2);
  assert.equal(rig.snapshot().held.length, 1, "still held");
  assert.deepEqual(rig.snapshot().intents, [], "the intent is gone");
});

test("data-model 3.6: an unfinished removal whose file is gone at restart clears the item", () => {
  const rig = heldRig();
  rig.input(removeLocalCopy);
  rig.input(
    { kind: "response", response: confirmation(rig.counter(), [{ hash: HELD, state: "held" }]) },
    isRemoveHeld,
  );
  rig.crash();
  rig.vault.userDelete(H_MD);
  rig.vault.takeEvents();
  rig.boot();
  rig.answerPulls();
  assert.deepEqual(rig.snapshot().held, []);
  assert.deepEqual(rig.snapshot().intents, []);
  sentNoDeleteOrMove(rig);
});

test("section 5.7: a choice made before the first pull after a reconcile waits for that pull", () => {
  const rig = new Rig();
  rig.seed([], syncState({ firstPullPending: true }));
  rig.store.commit({ putHeld: [{ path: H_MD, contentHash: HELD, fileId: null, epoch: E1 }] });
  rig.vault.seedFile(H_MD, text(C2));
  rig.boot();
  assert.equal(rig.lastSent().kind, "pull");
  rig.input(removeLocalCopy);
  assert.equal(confirmRequests(rig).length, 0, "it waits");
  rig.answerPulls();
  assert.equal(confirmRequests(rig).length, 1, "asked once the pull is accepted");
});

test("FR-134: remove-local-copy for a path with no held item is refused", () => {
  const rig = heldRig();
  rig.input({
    kind: "user-choice",
    choice: { item: "held", path: A_MD, choice: "remove-local-copy" },
  });
  assert.deepEqual(rig.state.lastNote, { note: "ignored", reason: "choice-not-offered" });
  assert.equal(confirmRequests(rig).length, 0);
});

// Missing items.

function missingRig(holdId: HoldId | null): Rig {
  const rig = new Rig();
  rig.seed([binding({ fileId: F1, path: A_MD })]);
  rig.store.commit({ putMissing: [{ fileId: F1, path: A_MD, holdId }] });
  rig.respondTransfer = serveContents(new Map([["R1", C1]]), {
    revision: rev("R1"),
    path: A_MD,
    content: C1,
  });
  rig.ready();
  return rig;
}

const downloadAgain: DeviceInput = {
  kind: "user-choice",
  choice: { item: "missing", file: F1, choice: "download-again" },
};

test("FR-134: download-again is refused while the item's hold is unresolved", () => {
  const rig = missingRig("HOLD" as HoldId);
  rig.input(downloadAgain);
  assert.deepEqual(rig.state.lastNote, { note: "ignored", reason: "choice-not-offered" });
  assert.equal(rig.read(A_MD), null);
  assert.equal(rig.bindingOf(F1)?.needsCurrent, false);
  assert.equal(rig.snapshot().missing.length, 1);
  assert.equal(rig.transfers.length, 0);
});

test("FR-119, FR-134: download-again fetches the file, and the item clears once it is written", () => {
  const rig = missingRig(null);
  rig.input(downloadAgain);
  rig.answerPulls();
  assert.equal(rig.read(A_MD), C1);
  assert.deepEqual(rig.snapshot().missing, []);
  sentNoDeleteOrMove(rig);
});

test("FR-134: keep on a missing item changes nothing", () => {
  const rig = missingRig(null);
  const before = rig.snapshot();
  assert.deepEqual(
    rig.step({ kind: "user-choice", choice: { item: "missing", file: F1, choice: "keep" } }),
    [],
  );
  assert.deepEqual(rig.snapshot(), before);
});
