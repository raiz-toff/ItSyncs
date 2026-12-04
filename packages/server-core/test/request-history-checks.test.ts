/**
 * Table R checks 4a and 4b through the whole request pipeline (FR-010, FR-076, FR-079, FR-080):
 * an unauthentic value is rejected for that device alone, a value outside the current history
 * alerts the owner and begins `restore-suspected` with its evidence epochs, and after a replaced
 * secret a failing value is answered as the note to Table R requires.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type AuthTag,
  type EpochId,
  type Rejection,
  type Response,
  type SequencedRequest,
  toSeq,
  toServerTimeMs,
  utf8Encode,
} from "@obsidockd/protocol";
import { FixedSecretCrypto } from "@obsidockd/protocol/testing";
import { genesis } from "#src/journal/chain.js";
import { type Device, Harness, LINEAGE_A } from "./support/harness.js";
import {
  begin,
  createOp,
  E1,
  L2,
  opId,
  type Signer,
  signer,
  VAULT,
  wire,
} from "./support/requests.js";

const E2 = "22222222-2222-4222-8222-222222222222" as EpochId;
const E5 = "55555555-5555-4555-8555-555555555555" as EpochId;
/** The secret the server held before it was lost. */
const OLD_PORT = new FixedSecretCrypto({ secret: utf8Encode("the secret the server lost") });

function rejection(response: Response): Rejection {
  assert.ok("code" in response, `expected a rejection, got ${response.kind}`);
  return response as Rejection;
}

/** Commits recorded by the store since `mark`, as the effects carried them. */
function commitsSince(h: Harness, mark: number) {
  return h.effects.slice(mark).flatMap((e) => (e.kind === "commit" ? [e.transaction] : []));
}

/** B pushes a new file, which is committed only while nothing holds sync. */
function bPushes(h: Harness, byte: number): string {
  const b = h.device("device-b");
  return b.push([createOp(opId(byte), `b${byte}.md`, h.hold(utf8Encode(`b${byte}`)), 2)]).results[0]
    ?.outcome as string;
}

/** Device A signing as a server with another secret once did. */
function withSigner(device: Device, sign: Signer): Device {
  Object.assign(device, { sign });
  device.cursor = sign.position(0n, genesis(VAULT));
  device.seen = device.cursor;
  return device;
}

// Check 4a.

test("FR-079, SP-166: a position the server never issued is rejected for that device alone", () => {
  const h = new Harness().start();
  const a = h.device();
  a.cursor = { ...a.cursor, tag: "A".repeat(43) as AuthTag };
  const mark = h.effects.length;
  const answer = rejection(a.send(a.pullBody()));
  assert.equal(answer.code, "identity-conflict");
  assert.equal(answer.reason, "unverified-value");
  assert.deepEqual(h.alerts(), [{ kind: "unverified-value", vault: VAULT, device: "device-a" }]);
  const [only, ...rest] = commitsSince(h, mark);
  assert.deepEqual(rest, []);
  assert.equal(only?.device?.deviceId, "device-a");
  assert.equal(only?.device?.lastRejection, "identity-conflict");
  assert.equal(only?.meta, undefined, "no sync hold begins");
  assert.equal(h.state.phase.kind, "serving");
  assert.equal(bPushes(h, 1), "committed", "B is not affected");
});

test("FR-079: a value signed under another secret, before any replacement, is identity-conflict", () => {
  const h = new Harness().start();
  const a = withSigner(h.device(), signer("device-a", OLD_PORT));
  const answer = rejection(a.send(a.pullBody()));
  assert.equal(answer.code, "identity-conflict");
  assert.equal(h.store.loadBoot().meta.syncHold, null);
  assert.equal(bPushes(h, 2), "committed");
});

// Check 4b.

test("FR-080, SP-160: a cursor ahead of the head alerts the owner and holds sync", () => {
  const h = new Harness().start();
  const a = h.device();
  a.cursor = a.sign.position(100n, genesis(VAULT));
  const answer = rejection(a.send(a.pullBody()));
  assert.equal(answer.code, "cursor-outside-history");
  assert.deepEqual(h.alerts(), [{ kind: "restore-suspected", vault: VAULT }]);
  const hold = h.store.loadBoot().meta.syncHold;
  assert.equal(hold?.reason, "restore-suspected");
  assert.deepEqual(hold?.evidenceEpochs, [E1]);
  assert.deepEqual(h.state.phase, { kind: "held", epoch: E1, reason: "restore-suspected" });
  const b = h.device("device-b");
  const next = rejection(b.send(b.pullBody()));
  assert.equal(next.code, "sync-unavailable");
  assert.equal(next.reason, "restore-suspected");
});

test("FR-079, SP-162: a seen position beyond the head is outside the history", () => {
  const h = new Harness().start();
  const a = h.device();
  a.seen = a.sign.position(110n, genesis(VAULT));
  assert.equal(rejection(a.send(a.pullBody())).code, "cursor-outside-history");
  assert.equal(h.store.loadBoot().meta.syncHold?.reason, "restore-suspected");
});

test("FR-010, SP-161: a position at a sequence the journal holds, with another history check, differs", () => {
  const h = new Harness().start();
  const a = h.device();
  a.cursor = a.sign.position(0n, genesis("an earlier history"));
  assert.equal(rejection(a.send(a.pullBody())).code, "cursor-outside-history");
  assert.ok(!h.sent.some((m) => m.to === "connection" && m.response.kind === "pull-page"));
});

test("FR-080, SP-231: an authentic lineage the server has no record of begins the hold", () => {
  const h = new Harness().start();
  const a = h.device("device-a", L2);
  assert.equal(rejection(a.send(a.pullBody())).code, "cursor-outside-history");
  assert.deepEqual(h.store.loadBoot().meta.syncHold?.evidenceEpochs, [E1]);
});

test("FR-116, SP-232: an authentic epoch with no record is named among the evidence epochs", () => {
  const h = new Harness().start();
  const a = h.device();
  Object.assign(a, { epoch: E5 });
  a.cursor = a.sign.position(0n, genesis(VAULT), E5);
  a.seen = a.cursor;
  assert.equal(rejection(a.send(a.pullBody())).code, "cursor-outside-history");
  const hold = h.store.loadBoot().meta.syncHold;
  assert.deepEqual(hold?.evidenceEpochs, [E5]);
  assert.equal(hold?.startedAt, h.env.nowMs());
});

test("FR-080: a hold begun by check 4b is committed once, with the device's rejection", () => {
  const h = new Harness().start();
  const a = h.device();
  a.cursor = a.sign.position(100n, genesis(VAULT));
  const mark = h.effects.length;
  a.send(a.pullBody());
  const [only, ...rest] = commitsSince(h, mark);
  assert.deepEqual(rest, []);
  assert.equal(only?.device?.lastRejection, "cursor-outside-history");
  assert.equal(only?.meta?.syncHold?.reason, "restore-suspected");
  assert.equal(only?.meta?.currentEpoch, E1, "the rest of the record is unchanged");
});

test("FR-076, SP-276: a position under an epoch on record as earlier is epoch-mismatch, with no hold", () => {
  const h = new Harness();
  const meta = h.store.loadBoot().meta;
  h.store.commit({
    vault: VAULT,
    expect: { head: toSeq(0n), files: [] },
    meta: { ...meta, currentEpoch: E2 },
    epochs: [
      {
        epoch: E1,
        status: "earlier",
        origin: "issued",
        cause: "first-start",
        createdAt: toServerTimeMs(1),
      },
      {
        epoch: E2,
        status: "current",
        origin: "issued",
        cause: "restore-confirmed",
        createdAt: toServerTimeMs(2),
      },
    ],
  });
  h.start();
  const a = h.device();
  Object.assign(a, { epoch: E2 });
  assert.equal(rejection(a.send(a.pullBody())).code, "epoch-mismatch");
  assert.equal(h.store.loadBoot().meta.syncHold, null);
  assert.deepEqual(h.alerts(), []);
  const b = h.device("device-b");
  Object.assign(b, { epoch: E2 });
  b.cursor = b.sign.position(0n, genesis(VAULT), E2);
  b.seen = b.cursor;
  const result = b.push([createOp(opId(3), "b.md", h.hold(utf8Encode("b")), 1)]);
  assert.equal(result.results[0]?.outcome, "committed");
});

// After a replaced secret.

/** A server whose secret was replaced: the old one signed what device A holds. */
function replacedSecret(): Harness {
  const h = new Harness();
  h.store.replaceSecret();
  h.start();
  assert.equal(h.store.loadBoot().meta.secretReplaced, true);
  return h;
}

test("FR-010: after a replaced secret, a value that fails check 4a is epoch-mismatch", () => {
  const h = replacedSecret();
  const a = withSigner(h.device(), signer("device-a", OLD_PORT));
  const answer = rejection(a.send(a.pullBody()));
  assert.equal(answer.code, "epoch-mismatch");
  assert.equal(answer.epoch, h.store.loadBoot().meta.currentEpoch);
  assert.deepEqual(h.alerts(), [], "no unverified-value alert");
  assert.equal(h.store.loadBoot().meta.syncHold, null, "and no hold");
});

test("FR-010, SP-275: after a replaced secret, a begin carrying old values names no lineage", () => {
  const h = replacedSecret();
  const old = signer("device-a", OLD_PORT);
  const a = h.device();
  const body = wire(
    begin(old, {
      epoch: old.epoch(E1),
      priorLineage: old.lineage(LINEAGE_A, E1),
      cursor: old.position(0n, genesis(VAULT)),
      counter: 9n,
    }) as SequencedRequest,
  );
  const responses = h.request(body, a.token);
  assert.equal(responses[0]?.kind, "cold-start-begun");
  // Naming no lineage replaces A's active one (FR-117), and nothing is unverified.
  assert.deepEqual(h.alerts(), [{ kind: "lineage-replaced", vault: VAULT, device: "device-a" }]);
});
