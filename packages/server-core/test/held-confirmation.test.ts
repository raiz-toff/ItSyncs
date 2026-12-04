import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type ConfirmHeldResponse,
  type ContentHash,
  type Rejection,
  type SequencedRequest,
  toSeq,
} from "@obsidockd/protocol";
import { verifyPosition } from "#src/journal/positions.js";
import type { CommitTransaction, DeviceRecord } from "#src/ports/index.js";
import { type Device, Harness } from "./support/harness.js";
import { hash } from "./support/lines.js";
import { PORT, VAULT, wire } from "./support/requests.js";

const bytes = (text: string) => new TextEncoder().encode(text);

function confirmBody(a: Device, hashes: readonly ContentHash[]): unknown {
  return wire({ ...a.envelope(), kind: "confirm-held", hashes: [...hashes] } as SequencedRequest);
}

function confirmation(response: unknown): ConfirmHeldResponse {
  const r = response as ConfirmHeldResponse;
  assert.equal(
    r.kind,
    "held-confirmation",
    JSON.stringify(r, (_k, v) => (typeof v === "bigint" ? `${v}` : v)),
  );
  return r;
}

function rejection(response: unknown): Rejection {
  const r = response as Rejection;
  assert.equal(r.kind, "rejection");
  return r;
}

function pinCommits(h: Harness): CommitTransaction[] {
  return h.effects.flatMap((effect) =>
    effect.kind === "commit" && effect.transaction.pins !== undefined ? [effect.transaction] : [],
  );
}

function deviceRecord(h: Harness, device = "device-a"): DeviceRecord | null {
  return h.store.readRequestFacts({
    vault: VAULT,
    device,
    epochs: [],
    lineages: [],
    positions: [],
    coldStartId: null,
  }).device;
}

test("FR-138: a held hash is pinned in its own commit, then answered held", () => {
  const h = new Harness().start();
  const a = h.device();
  const kept = h.hold(bytes("kept"));
  const answer = confirmation(a.send(confirmBody(a, [kept])));
  assert.deepEqual(answer.results, [{ hash: kept, state: "held" }]);
  assert.deepEqual(
    pinCommits(h).map((t) => t.pins),
    [[kept]],
    "one commit pins it",
  );
  assert.equal(h.store.releaseContent(VAULT, kept), false, "retention may not remove it now");
  assert.equal(deviceRecord(h)?.lastCounter, a.counter, "the request was accepted first");
});

test("FR-138: the answer is sent only after the pin commit returned", () => {
  const h = new Harness().start();
  const a = h.device();
  const kept = h.hold(bytes("kept"));
  const before = h.effects.length;
  confirmation(a.send(confirmBody(a, [kept])));
  const kinds = h.effects.slice(before).map((effect) => effect.kind);
  const pin = h.effects.findIndex(
    (effect, i) => i >= before && effect.kind === "commit" && effect.transaction.pins !== undefined,
  );
  const send = h.effects.findIndex((effect, i) => i >= before && effect.kind === "send");
  assert.ok(pin >= 0 && send > pin, `pin before send: ${kinds.join(", ")}`);
});

test("FR-138: content the vault does not hold is answered not-held and records nothing", () => {
  const h = new Harness().start();
  const a = h.device();
  const lost = hash(7);
  const answer = confirmation(a.send(confirmBody(a, [lost])));
  assert.deepEqual(answer.results, [{ hash: lost, state: "not-held" }]);
  assert.equal(h.store.contentHeld(VAULT, lost), false);
});

test("FR-138: one lost hash does not keep another from being pinned", () => {
  const h = new Harness().start();
  const a = h.device();
  const kept = h.hold(bytes("kept"));
  const lost = hash(9);
  const answer = confirmation(a.send(confirmBody(a, [lost, kept])));
  assert.deepEqual(answer.results, [
    { hash: lost, state: "not-held" },
    { hash: kept, state: "held" },
  ]);
  assert.equal(h.store.releaseContent(VAULT, kept), false, "the held one is pinned");
});

test("FR-138: a hash named twice is pinned once and answered once", () => {
  const h = new Harness().start();
  const a = h.device();
  const kept = h.hold(bytes("kept"));
  const answer = confirmation(a.send(confirmBody(a, [kept, kept])));
  assert.deepEqual(answer.results, [{ hash: kept, state: "held" }]);
  assert.equal(pinCommits(h).length, 1);
});

test("FR-138: a request naming no hash is answered at once with no pin", () => {
  const h = new Harness().start();
  const a = h.device();
  const answer = confirmation(a.send(confirmBody(a, [])));
  assert.deepEqual(answer.results, []);
  assert.equal(pinCommits(h).length, 0);
});

test("FR-017: the answer carries the current epoch, signed, and the head as seen", () => {
  const h = new Harness().start();
  const a = h.device();
  const kept = h.hold(bytes("kept"));
  const answer = confirmation(a.send(confirmBody(a, [kept])));
  assert.equal(answer.epoch, a.epoch);
  assert.notEqual(answer.signedEpoch, null);
  assert.equal(answer.seen.seq, toSeq(0n));
  assert.ok(verifyPosition(PORT, { vault: VAULT, device: "device-a" }, answer.seen));
});

test("FR-138: Table R comes first, so a request it rejects pins nothing", () => {
  const h = new Harness().start();
  const a = h.device();
  const kept = h.hold(bytes("kept"));
  const stale = confirmBody(a, [kept]);
  a.send(confirmBody(a, [kept]));
  const pins = pinCommits(h).length;
  const answer = rejection(a.send(stale));
  assert.equal(answer.code, "nonce-regressed");
  assert.equal(pinCommits(h).length, pins, "a rejected request pins nothing");
});

test("FR-138: check 12 refuses a confirmation while the device's reconcile is open", () => {
  const h = new Harness().start();
  const a = h.device();
  const kept = h.hold(bytes("kept"));
  const record = deviceRecord(h) as DeviceRecord;
  const opened = h.store.commit({
    vault: VAULT,
    expect: { head: toSeq(0n), files: [] },
    device: { ...record, reconcileOpen: true },
  });
  assert.equal(typeof opened, "object");
  const answer = rejection(a.send(confirmBody(a, [kept])));
  assert.equal(answer.code, "cold-start-violation");
  assert.equal(pinCommits(h).length, 0);
});

test("FR-124: a pin whose precondition failed reads the head again and commits again", () => {
  const h = new Harness().start();
  const a = h.device();
  const kept = h.hold(bytes("kept"));
  h.store.failNextCommitPrecondition((t) => t.pins !== undefined);
  const answer = confirmation(a.send(confirmBody(a, [kept])));
  assert.deepEqual(answer.results, [{ hash: kept, state: "held" }]);
  assert.equal(pinCommits(h).length, 2, "the pin was committed again");
  assert.equal(h.store.releaseContent(VAULT, kept), false);
});

test("FR-138: three failed pin preconditions answer sync-unavailable, so the device removes nothing", () => {
  const h = new Harness().start();
  const a = h.device();
  const kept = h.hold(bytes("kept"));
  const failAgain = (transaction: CommitTransaction) => {
    if (transaction.pins === undefined) {
      h.beforeCommit = failAgain;
      return;
    }
    h.store.failNextCommitPrecondition();
    h.beforeCommit = failAgain;
  };
  h.beforeCommit = failAgain;
  const answer = rejection(a.send(confirmBody(a, [kept])));
  h.beforeCommit = null;
  assert.equal(answer.code, "sync-unavailable");
  assert.equal(answer.reason, "commit-recheck-exhausted");
  assert.deepEqual(h.alerts(), [
    { kind: "commit-recheck-exhausted", vault: VAULT, operationId: null },
  ]);
  assert.equal(pinCommits(h).length, 3);
});
