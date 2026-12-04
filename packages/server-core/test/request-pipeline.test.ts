import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type AuthTag,
  canonicalRequest,
  decodeRequestV1,
  type LineageId,
  PROTOCOL_VERSION_CURRENT,
  type ReconcileOffer,
  type Rejection,
  type ReportResponse,
  type SequencedRequest,
  sha256,
  toCounter,
  toSeq,
} from "@obsidockd/protocol";
import { genesis } from "#src/journal/chain.js";
import { verifyEpoch, verifyPosition } from "#src/journal/positions.js";
import { Harness } from "./support/harness.js";
import { hash, path } from "./support/lines.js";
import { E1, offer, opId, PORT, REPORT, report, VAULT, wire } from "./support/requests.js";

function rejection(response: unknown): Rejection {
  const r = response as Rejection;
  assert.equal(
    r.kind,
    "rejection",
    JSON.stringify(r, (_k, v) => (typeof v === "bigint" ? `${v}` : v)),
  );
  return r;
}

function deviceRecord(h: Harness, device = "device-a") {
  return h.store.readRequestFacts({
    vault: VAULT,
    device,
    epochs: [],
    lineages: [],
    positions: [],
    coldStartId: null,
  }).device;
}

test("FR-015: authentication runs first, even for a request check 1 rejects, so it may be recorded", () => {
  const h = new Harness().start();
  const a = h.device();
  const body = { ...(a.pullBody() as object), version: 9 };
  h.step({ kind: "request", connection: "c1", token: a.token, body });
  const first = h.effects.at(-1);
  assert.equal(first?.kind, "authenticate");
  h.pump();
  const answer = rejection(
    h.sent.at(-1)?.to === "connection" ? (h.sent.at(-1) as { response: unknown }).response : null,
  );
  assert.equal(answer.code, "version-unsupported");
  assert.deepEqual(answer.supportedVersions, [1]);
  assert.equal(
    answer.version,
    PROTOCOL_VERSION_CURRENT,
    "an unsupported version is answered in the current one",
  );
  assert.equal(
    deviceRecord(h)?.lastRejection,
    "version-unsupported",
    "the valid token lets it be recorded",
  );
});

test("INV-8: a rejected request changes only the device's contact time and last rejection", () => {
  const h = new Harness().start();
  const a = h.device();
  a.pull();
  const before = h.store.mutationCounters();
  const recordBefore = deviceRecord(h);
  const stale = a.pullBody();
  a.pull();
  h.advanceClock(500);
  const answer = rejection(a.send(stale));
  assert.equal(answer.code, "nonce-regressed");
  const after = h.store.mutationCounters();
  assert.equal(after.journal, before.journal);
  assert.equal(after.revisions, before.revisions);
  assert.equal(after.operations, before.operations);
  assert.equal(after.positions, before.positions);
  assert.equal(after.nonces, before.nonces + 1, "only the accepted pull moved the nonce");
  const record = deviceRecord(h);
  assert.equal(record?.lastRejection, "nonce-regressed");
  assert.equal(record?.lastContactAt, 10_500);
  assert.equal(record?.lastCounter, toCounter(4n), "the rejected counter 3 was not recorded");
  assert.notEqual(recordBefore?.lastCounter, record?.lastCounter);
});

test("FR-015: an invalid token records nothing for any device and is not-authorized", () => {
  const h = new Harness().start();
  const a = h.device();
  const before = h.store.mutationCounters();
  const commits = h.effects.filter((e) => e.kind === "commit").length;
  const answer = rejection(h.request(a.pullBody(), "not-a-token")[0]);
  assert.equal(answer.code, "not-authorized");
  assert.equal(answer.signedEpoch, null);
  assert.equal(answer.epoch, E1, "even a rejection carries the current epoch (FR-017)");
  assert.equal(h.effects.filter((e) => e.kind === "commit").length, commits);
  assert.deepEqual(h.store.mutationCounters(), before);
  assert.equal(deviceRecord(h)?.lastRejection, null);
});

test("FR-013, FR-104: acceptance commits the counter, digest, declared cursor, report and contact time", () => {
  const h = new Harness().start();
  const a = h.device();
  const body = a.pullBody();
  a.send(body);
  const record = deviceRecord(h);
  const decoded = decodeRequestV1(body);
  assert.ok(decoded.kind === "request");
  assert.equal(record?.lastCounter, toCounter(2n));
  assert.deepEqual(
    record?.lastRequestDigest,
    sha256(canonicalRequest(decoded.request as SequencedRequest)),
  );
  assert.equal(record?.lastDeclaredCursor, toSeq(0n));
  assert.deepEqual(record?.report, REPORT);
  assert.equal(record?.lastContactAt, 10_000);
  assert.equal(record?.cursorAdvancedAt, 10_000, "a first declared cursor counts as an advance");
});

test("FR-106: cursorAdvancedAt is written only when the declared cursor advances", () => {
  const h = new Harness().start();
  const a = h.device();
  a.pull();
  h.advanceClock(1000);
  a.pull();
  assert.equal(deviceRecord(h)?.cursorAdvancedAt, 10_000, "the same cursor is no advance");
  const b = h.device("device-b");
  b.pull();
  h.hold(new Uint8Array([1]));
  a.pull();
  assert.equal(deviceRecord(h)?.lastContactAt, 11_000);
});

test("FR-120: the first accepted pull clears reconcileOpen in its acceptance commit", () => {
  const h = new Harness().start();
  const record = deviceRecord(h);
  assert.ok(record !== null);
  h.store.commit({
    vault: VAULT,
    expect: { head: toSeq(0n), files: [] },
    device: { ...record, reconcileOpen: true },
  });
  const a = h.device();
  assert.equal(
    rejection(a.send(a.pushBody([]))).code,
    "cold-start-violation",
    "a push waits for the pull",
  );
  a.pull();
  assert.equal(deviceRecord(h)?.reconcileOpen, false);
  assert.equal(a.push([]).results.length, 0, "then a push is accepted");
});

test("FR-104: a report is answered with ReportResponse carrying the signed head as seen", () => {
  const h = new Harness().start();
  const a = h.device();
  const body = wire({ ...a.envelope(), kind: "report" } as SequencedRequest);
  const response = a.send(body) as ReportResponse;
  assert.equal(response.kind, "report-accepted");
  assert.equal(response.seen.seq, 0n);
  assert.equal(response.seen.check, genesis(VAULT));
  assert.ok(verifyPosition(PORT, { vault: VAULT, device: "device-a" }, response.seen));
  assert.deepEqual(deviceRecord(h)?.report, REPORT);
});

test("FR-017, FR-086: every response states the version and the current epoch, signed for the device", () => {
  const h = new Harness().start();
  const a = h.device();
  const page = a.pull();
  const rejected = rejection(a.send({ ...(a.pullBody() as object), version: 9 }));
  for (const response of [page, rejected]) {
    assert.equal(response.version, 1);
    assert.equal(response.epoch, E1);
    assert.ok(response.signedEpoch !== null);
    assert.ok(verifyEpoch(PORT, { vault: VAULT, device: "device-a" }, response.signedEpoch));
  }
  assert.equal(page.requestCounter, toCounter(2n));
});

test("FR-059: an exact copy of the last accepted request is request-duplicate and changes nothing", () => {
  const h = new Harness().start();
  const a = h.device();
  const body = a.pullBody();
  a.send(body);
  const before = h.store.mutationCounters();
  assert.equal(rejection(a.send(body)).code, "request-duplicate");
  const after = h.store.mutationCounters();
  assert.equal(after.nonces, before.nonces);
  assert.equal(after.cursors, before.cursors);
});

test("FR-080: check 4b holds sync durably, alerts, and later requests are sync-unavailable", () => {
  const h = new Harness().start();
  const a = h.device();
  a.cursor = a.sign.position(50n, genesis(VAULT));
  const answer = rejection(a.send(a.pullBody()));
  assert.equal(answer.code, "cursor-outside-history");
  assert.deepEqual(h.alerts(), [{ kind: "restore-suspected", vault: VAULT }]);
  const meta = h.store.loadBoot().meta;
  assert.equal(meta.syncHold?.reason, "restore-suspected");
  assert.deepEqual(meta.syncHold?.evidenceEpochs, [E1]);
  assert.deepEqual(h.state.phase, { kind: "held", epoch: E1, reason: "restore-suspected" });
  const b = h.device("device-b");
  const next = rejection(b.send(b.pullBody()));
  assert.equal(next.code, "sync-unavailable");
  assert.equal(next.reason, "restore-suspected");
});

test("FR-079: an unauthentic value alerts for that device alone and begins no hold", () => {
  const h = new Harness().start();
  const a = h.device();
  const body = {
    ...(a.pullBody() as object),
    epoch: { epoch: E1, tag: "A".repeat(43) as AuthTag },
  };
  const answer = rejection(a.send(body));
  assert.equal(answer.code, "identity-conflict");
  assert.equal(answer.reason, "unverified-value");
  assert.deepEqual(h.alerts(), [{ kind: "unverified-value", vault: VAULT, device: "device-a" }]);
  assert.equal(h.store.loadBoot().meta.syncHold, null);
  assert.equal(h.state.phase.kind, "serving");
});

test("FR-060: a superseded lineage is identity-conflict and alerts the owner", () => {
  const h = new Harness().start();
  const superseded = "AgICAgICAgICAgICAgICAg" as LineageId;
  h.store.commit({
    vault: VAULT,
    expect: { head: toSeq(0n), files: [] },
    lineages: [{ lineage: superseded, deviceId: "device-a", epoch: E1, status: "superseded" }],
  });
  const old = h.device("device-a", superseded);
  const answer = rejection(old.send(old.pullBody()));
  assert.equal(answer.reason, "superseded-lineage");
  assert.deepEqual(h.alerts(), [{ kind: "superseded-lineage", vault: VAULT, device: "device-a" }]);
});

test("FR-124: an acceptance whose precondition fails reads the facts again and decides again", () => {
  const h = new Harness().start();
  const a = h.device();
  h.store.failNextCommitPrecondition((t) => t.device?.deviceId === "device-a");
  const page = a.pull();
  assert.equal(page.kind, "pull-page");
  const reads = h.effects.filter((e) => e.kind === "read-request-facts").length;
  assert.equal(reads, 2, "the facts were read again");
});

test("FR-124: three failed acceptance preconditions answer sync-unavailable and alert", () => {
  const h = new Harness().start();
  const a = h.device();
  let failures = 0;
  const failAgain = (): void => {
    if (failures++ >= 3) return;
    h.store.failNextCommitPrecondition();
    h.beforeCommit = failAgain;
  };
  h.beforeCommit = failAgain;
  const answer = rejection(a.send(a.pullBody()));
  assert.equal(answer.code, "sync-unavailable");
  assert.equal(answer.reason, "commit-recheck-exhausted");
  assert.deepEqual(h.alerts(), [
    { kind: "commit-recheck-exhausted", vault: VAULT, operationId: null },
  ]);
  assert.equal(deviceRecord(h)?.lastCounter, null, "nothing was accepted");
});

test("FR-138: confirm-held requests pass Table R, then are answered with a held-confirmation", () => {
  const h = new Harness().start();
  const a = h.device();
  const body = { ...(report(a.sign, { counter: 9n }) as object), hashes: [hash(1)] };
  const answer = a.send(wire({ ...body, kind: "confirm-held" } as SequencedRequest));
  assert.equal(answer.kind, "held-confirmation");
  assert.equal(deviceRecord(h)?.lastCounter, 9n, "the acceptance was committed");
});

test("FR-069: reconcile offers pass Table R and are answered with an offer-result", () => {
  const h = new Harness().start();
  const a = h.device();
  const reconcile: ReconcileOffer = {
    kind: "reconcile-offer",
    operationId: opId(1),
    envelope: null,
    path: path("notes/a.md"),
    content: { hash: hash(1), size: 1 },
    fromQueuedOperation: false,
  };
  const answer = a.send(wire(offer(a.sign, [reconcile], { counter: 9n })));
  assert.equal(answer.kind, "offer-result");
});

test("data-model 2.7: a vault with no record opens at check(0) in the acceptance commit", () => {
  const h = new Harness({ bare: true });
  h.store.commit({
    vault: "other",
    expect: { head: toSeq(0n), files: [] },
    epochs: [
      {
        epoch: E1,
        status: "current",
        origin: "issued",
        cause: "first-start",
        createdAt: 1 as never,
      },
    ],
  });
  h.pair("device-a", "AQEBAQEBAQEBAQEBAQEBAQ" as never, "other");
  assert.equal(
    h.store.loadBoot().vaults.some((v) => v.vaultId === VAULT),
    false,
  );
  h.start();
  const a = h.device();
  const page = a.pull();
  assert.equal(page.head.seq, 0n);
  assert.equal(page.head.check, genesis(VAULT));
  const vault = h.store.loadBoot().vaults.find((v) => v.vaultId === VAULT);
  assert.equal(vault?.headCheck, genesis(VAULT));
  assert.equal(vault?.nextSeq, 1n);
});
