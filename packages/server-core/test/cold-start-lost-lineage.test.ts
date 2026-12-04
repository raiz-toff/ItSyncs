/**
 * Table R check 6 for a cold-start request that is not a begin (FR-060, decision BJ): a lineage
 * that verifies but that the server has no record of is a lost lineage, as after a restore, and is
 * answered as check 4b answers it. A lineage that is on record and not current stays superseded.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  ColdStartBeginResponse,
  LineageId,
  Rejection,
  Response,
  SequencedRequest,
} from "@obsidockd/protocol";
import { FixedSecretCrypto } from "@obsidockd/protocol/testing";
import { type Device, Harness, LINEAGE_A } from "./support/harness.js";
import {
  begin,
  E1,
  L2,
  manifest,
  offer,
  pull,
  type Signer,
  signer,
  VAULT,
  wire,
} from "./support/requests.js";

function rejection(response: Response | undefined): Rejection {
  assert.ok(
    response !== undefined && "code" in response,
    `expected a rejection, got ${response?.kind}`,
  );
  return response as Rejection;
}

/** Device A has begun a reconcile and holds the lineage the server issued for it. */
function reconciling(): {
  h: Harness;
  a: Device;
  issued: ColdStartBeginResponse;
} {
  const h = new Harness().start();
  const a = h.device();
  const named = a.sign.lineage(LINEAGE_A);
  const body = wire(begin(a.sign, { lineage: named, priorLineage: named, counter: 2n }));
  const issued = h.request(body, a.token)[0] as ColdStartBeginResponse;
  assert.equal(issued.kind, "cold-start-begun");
  return { h, a, issued };
}

function send(h: Harness, a: Device, request: SequencedRequest): Response | undefined {
  return h.request(wire(request), a.token)[0];
}

const UNKNOWN = L2 as LineageId;

test("decision BJ: an offer naming a verifying lineage with no record is answered as a suspected restore", () => {
  const { h, a } = reconciling();
  const lost = a.sign.lineage(UNKNOWN);
  const answer = rejection(send(h, a, offer(a.sign, [], { lineage: lost, counter: 3n })));
  assert.equal(answer.code, "cursor-outside-history");
  assert.deepEqual(h.alerts().at(-1), {
    kind: "restore-suspected",
    vault: VAULT,
  });
  const hold = h.store.loadBoot().meta.syncHold;
  assert.equal(hold?.reason, "restore-suspected");
  assert.deepEqual(hold?.evidenceEpochs, [E1]);
});

test("decision BJ: a manifest request naming such a lineage is answered the same way", () => {
  const { h, a } = reconciling();
  const lost = a.sign.lineage(UNKNOWN);
  const answer = rejection(send(h, a, manifest(a.sign, { lineage: lost, counter: 3n })));
  assert.equal(answer.code, "cursor-outside-history");
});

test("FR-060: a lineage on record that is not the current one stays superseded", () => {
  const { h, a } = reconciling();
  const old = a.sign.lineage(LINEAGE_A);
  const answer = rejection(send(h, a, offer(a.sign, [], { lineage: old, counter: 3n })));
  assert.equal(answer.code, "identity-conflict");
  assert.equal(answer.reason, "superseded-lineage");
  assert.deepEqual(h.alerts().at(-1), {
    kind: "superseded-lineage",
    vault: VAULT,
    device: "device-a",
  });
  assert.equal(h.store.loadBoot().meta.syncHold, null);
});

test("FR-010: a cold-start request whose lineage does not verify is rejected as before", () => {
  const { h, a } = reconciling();
  const other: Signer = signer(
    "device-a",
    new FixedSecretCrypto({ secret: new Uint8Array([1, 2, 3]) }),
  );
  const bad = other.lineage(UNKNOWN);
  const answer = rejection(send(h, a, offer(a.sign, [], { lineage: bad, counter: 3n })));
  assert.equal(answer.code, "identity-conflict");
  assert.equal(answer.reason, "unverified-value");
  assert.equal(h.store.loadBoot().meta.syncHold, null);
});

test("FR-060: a begin naming a verifying lineage with no record is accepted as before", () => {
  const { h, a } = reconciling();
  const lost = a.sign.lineage(UNKNOWN);
  const answer = send(h, a, begin(a.sign, { lineage: lost, priorLineage: lost, counter: 3n }));
  assert.equal(answer?.kind, "cold-start-begun");
});

test("FR-060: a cold-start request with the current lineage is served as before", () => {
  const { h, a, issued } = reconciling();
  const answer = send(h, a, manifest(a.sign, { lineage: issued.lineage, counter: 3n }));
  assert.notEqual(
    answer !== undefined && "code" in answer ? answer.code : null,
    "identity-conflict",
  );
  assert.ok(
    answer !== undefined && !("code" in answer),
    JSON.stringify(answer, (_k, v) => (typeof v === "bigint" ? `${v}` : v)),
  );
});

test("FR-060: a request that is not a cold start with a lineage with no record is unchanged", () => {
  const { h, a } = reconciling();
  const lost = a.sign.lineage(UNKNOWN);
  const answer = rejection(send(h, a, pull(a.sign, { lineage: lost, counter: 3n })));
  assert.equal(answer.code, "cursor-outside-history");
});
