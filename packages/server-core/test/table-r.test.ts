import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type AuthTag,
  type ContentHash,
  type Counter,
  canonicalRequest,
  type FileId,
  type RevisionId,
  type SequencedRequest,
  type ServerTimeMs,
  sha256,
  toCounter,
  toSafeCount,
  toSeq,
} from "@obsidockd/protocol";
import { FixedSecretCrypto } from "@obsidockd/protocol/testing";
import {
  type AuthView,
  type CheckContext,
  type CheckVerdict,
  evaluateChecks,
  PLAIN_FILE_PENDING,
} from "#src/checks/table-r.js";
import { genesis } from "#src/journal/chain.js";
import type { DeviceRecord, RequestFacts } from "#src/ports/index.js";
import {
  begin,
  COLD,
  DEVICE_A,
  DEVICE_B,
  E0,
  E1,
  E9,
  editOp,
  L0,
  L1,
  L2,
  manifest,
  offer,
  opId,
  PORT,
  pull,
  push,
  report,
  signer,
  VAULT,
  viewOf,
  wire,
} from "./support/requests.js";

const A = signer(DEVICE_A);
const B = signer(DEVICE_B);
const CHECK_90 = genesis("check-90");
const CHECK_100 = genesis("check-100");
const FLOOR = toSeq(10n);
const VALID: AuthView = { kind: "valid", device: DEVICE_A, issuedUnderEpoch: E1 };

function device(overrides: Partial<DeviceRecord> = {}): DeviceRecord {
  return {
    deviceId: DEVICE_A,
    vaultId: VAULT,
    currentLineage: L1,
    lastCounter: toCounter(5n),
    lastRequestDigest: null,
    lastDeclaredCursor: toSeq(90n),
    reconcileOpen: false,
    cursorAdvancedAt: null,
    lastAckAt: null,
    report: null,
    lastContactAt: null,
    lastRejection: null,
    flags: [],
    ...overrides,
  };
}

function facts(overrides: Partial<RequestFacts> = {}): RequestFacts {
  return {
    meta: {
      currentEpoch: E1,
      secretGeneration: toSafeCount(1),
      secretReplaced: false,
      syncHold: null,
      evidenceAcceptPending: false,
      devicesSuspendedSince: null,
    },
    vault: {
      vaultId: VAULT,
      nextSeq: toSeq(101n),
      head: toSeq(100n),
      headCheck: CHECK_100,
      entryCount: toSafeCount(100),
    },
    device: device(),
    epochRecords: [
      {
        epoch: E1,
        status: "current",
        origin: "issued",
        cause: "first-start",
        createdAt: 1 as ServerTimeMs,
      },
      {
        epoch: E0,
        status: "earlier",
        origin: "issued",
        cause: "first-start",
        createdAt: 0 as ServerTimeMs,
      },
    ],
    lineageRecords: [
      { lineage: L1, deviceId: DEVICE_A, epoch: E1, status: "current" },
      { lineage: L0, deviceId: DEVICE_A, epoch: E1, status: "superseded" },
    ],
    positionRecords: [
      { vaultId: VAULT, seq: toSeq(90n), check: CHECK_90 },
      { vaultId: VAULT, seq: toSeq(100n), check: CHECK_100 },
    ],
    coldStart: null,
    plainFilesPending: false,
    ...overrides,
  };
}

const WELL_PLACED = { cursor: A.position(90n, CHECK_90), seen: A.position(100n, CHECK_100) };

function run(
  request: SequencedRequest | Record<string, unknown>,
  overrides: Partial<CheckContext> & { sequenced?: boolean } = {},
): CheckVerdict {
  const typed = typeof (request as { nonce?: { counter?: unknown } }).nonce?.counter === "bigint";
  const body = typed ? wire(request as SequencedRequest) : request;
  return evaluateChecks({
    request: viewOf(body, overrides.sequenced ?? true),
    auth: VALID,
    facts: facts(),
    floor: FLOOR,
    supportedVersions: [1],
    cryptoPort: PORT,
    ...overrides,
  });
}

function rejected(verdict: CheckVerdict): { check: string; code: string; reason: string | null } {
  assert.equal(verdict.kind, "rejected", JSON.stringify(verdict));
  if (verdict.kind !== "rejected") throw new Error("unreachable");
  return { check: verdict.check, code: verdict.code, reason: verdict.reason };
}

const GOOD = pull(A, WELL_PLACED);

test("a request that passes every check is accepted for its device", () => {
  const verdict = run(GOOD);
  assert.deepEqual(verdict, {
    kind: "accepted",
    device: DEVICE_A,
    coldStartRepeat: null,
    namesNoLineage: false,
    coldStartTransfer: null,
  });
});

// Check 1.

test("check 1: an unsupported version is rejected, naming the supported versions", () => {
  const body = { ...wire(GOOD), version: 2 };
  const verdict = run(body);
  assert.equal(rejected(verdict).code, "version-unsupported");
  assert.ok(verdict.kind === "rejected" && verdict.supportedVersions?.[0] === 1);
  assert.equal(verdict.kind === "rejected" && verdict.device, DEVICE_A, "the token was valid");
  assert.equal(rejected(run({ ...wire(GOOD), version: "1" })).code, "version-unsupported");
});

test("check 1: is reported first, even when the token is invalid", () => {
  const verdict = run({ ...wire(GOOD), version: 7 }, { auth: { kind: "invalid" }, facts: null });
  assert.deepEqual(rejected(verdict), { check: "1", code: "version-unsupported", reason: null });
  assert.equal(verdict.kind === "rejected" && verdict.device, null, "nothing is recorded");
});

// Check 2.

test("check 2: an invalid token is not-authorized, and identifies no device to record", () => {
  const verdict = run(GOOD, { auth: { kind: "invalid" }, facts: null });
  assert.equal(rejected(verdict).code, "not-authorized");
  assert.equal(verdict.kind === "rejected" && verdict.device, null);
});

// Check 3.

test("check 3: a token issued before a restore is suspended until the device list is confirmed", () => {
  const suspended = facts({ meta: { ...facts().meta, devicesSuspendedSince: E1 } });
  const old: AuthView = { kind: "valid", device: DEVICE_A, issuedUnderEpoch: E0 };
  assert.equal(rejected(run(GOOD, { facts: suspended, auth: old })).code, "device-suspended");
  assert.equal(run(GOOD, { facts: suspended }).kind, "accepted", "a token issued since is fine");
  const held = facts({
    meta: {
      ...suspended.meta,
      syncHold: { reason: "restore-suspected", startedAt: 1 as ServerTimeMs, evidenceEpochs: [] },
    },
  });
  assert.equal(rejected(run(GOOD, { facts: held, auth: old })).check, "3", "before check 4");
});

// Check 4.

test("check 4: a sync hold is sync-unavailable naming its reason", () => {
  const held = facts({
    meta: {
      ...facts().meta,
      syncHold: { reason: "wrong-volume", startedAt: 1 as ServerTimeMs, evidenceEpochs: [] },
    },
  });
  const forged = pull(A, { ...WELL_PLACED, epoch: { epoch: E1, tag: "A".repeat(43) as AuthTag } });
  assert.deepEqual(rejected(run(forged, { facts: held })), {
    check: "4",
    code: "sync-unavailable",
    reason: "wrong-volume",
  });
});

test("check 4: an unfinished startup plain-file change closes the vault (FR-135)", () => {
  assert.deepEqual(rejected(run(GOOD, { facts: facts({ plainFilesPending: true }) })), {
    check: "4",
    code: "sync-unavailable",
    reason: PLAIN_FILE_PENDING,
  });
});

// Check 4a.

test("check 4a: a forged or foreign value is identity-conflict, alerting with no hold", () => {
  const forged = pull(A, { ...WELL_PLACED, epoch: { epoch: E1, tag: "A".repeat(43) as AuthTag } });
  const verdict = run(forged);
  assert.deepEqual(rejected(verdict), {
    check: "4a",
    code: "identity-conflict",
    reason: "unverified-value",
  });
  assert.ok(
    verdict.kind === "rejected" && verdict.alert === "unverified-value" && verdict.hold === null,
  );
  const foreign = pull(A, { ...WELL_PLACED, cursor: B.position(90n, CHECK_90) });
  assert.equal(rejected(run(foreign)).check, "4a", "a position issued to B fails for A (A2)");
  const lineage = pull(A, { ...WELL_PLACED, lineage: B.lineage() });
  assert.equal(rejected(run(lineage)).check, "4a");
});

test("check 4a: an unreadable epoch, lineage or position is not authentic", () => {
  const body = { ...wire(GOOD), cursor: { seq: "90", check: "x" } };
  assert.equal(rejected(run(body)).check, "4a");
  const lineage = wire(GOOD) as { nonce: Record<string, unknown> };
  assert.equal(rejected(run({ ...lineage, nonce: { ...lineage.nonce, lineage: 5 } })).check, "4a");
});

test("check 4a: after a secret replacement a failing value is epoch-mismatch instead", () => {
  const replaced = facts({ meta: { ...facts().meta, secretReplaced: true } });
  const old = new FixedSecretCrypto({ secret: new Uint8Array(32).fill(4) });
  const stale = signer(DEVICE_A, old);
  const verdict = run(pull(stale, { cursor: stale.position(90n, CHECK_90) }), { facts: replaced });
  assert.deepEqual(rejected(verdict), { check: "4a", code: "epoch-mismatch", reason: null });
  assert.ok(verdict.kind === "rejected" && verdict.alert === null);
});

test("check 4a: after a replacement a cold-start request's failing epoch or position counts as absent", () => {
  const replaced = facts({ meta: { ...facts().meta, secretReplaced: true } });
  const old = signer(DEVICE_A, new FixedSecretCrypto({ secret: new Uint8Array(32).fill(4) }));
  const request = manifest(A, { epoch: old.epoch(), cursor: old.position(90n, CHECK_90) });
  assert.equal(run(request, { facts: replaced }).kind, "accepted");
  const lineage = manifest(A, { lineage: old.lineage() });
  assert.equal(rejected(run(lineage, { facts: replaced })).code, "epoch-mismatch", "not a begin");
});

test("check 4a: after a replacement a begin's failing lineage counts as naming no lineage", () => {
  const replaced = facts({ meta: { ...facts().meta, secretReplaced: true } });
  const old = signer(DEVICE_A, new FixedSecretCrypto({ secret: new Uint8Array(32).fill(4) }));
  const verdict = run(begin(A, { priorLineage: old.lineage(L0) }), { facts: replaced });
  assert.equal(verdict.kind, "accepted");
  assert.ok(verdict.kind === "accepted" && verdict.namesNoLineage);
});

// Check 4b.

test("check 4b: a cursor ahead of the head begins a restore-suspected hold and alerts", () => {
  const ahead = pull(A, { cursor: A.position(150n, CHECK_90), seen: A.position(150n, CHECK_90) });
  const verdict = run(ahead);
  assert.deepEqual(rejected(verdict), {
    check: "4b",
    code: "cursor-outside-history",
    reason: null,
  });
  assert.ok(verdict.kind === "rejected");
  assert.equal(verdict.alert, "restore-suspected");
  assert.deepEqual(verdict.hold, { evidenceEpochs: [E1] });
});

test("check 4b: a position whose history check differs is outside the history", () => {
  const differs = pull(A, { cursor: A.position(90n, CHECK_100) });
  assert.equal(rejected(run(differs)).code, "cursor-outside-history");
  const noRecord = pull(A, { seen: A.position(95n, CHECK_90) });
  assert.equal(rejected(run(noRecord)).code, "cursor-outside-history", "no record at 95");
});

test("check 4b: an authentic epoch or lineage the server has no record of is outside the history", () => {
  const unknownEpoch = pull(A, { ...WELL_PLACED, epoch: A.epoch(E9) });
  const verdict = run(unknownEpoch);
  assert.equal(rejected(verdict).code, "cursor-outside-history");
  assert.ok(verdict.kind === "rejected" && verdict.hold?.evidenceEpochs.includes(E9));
  const unknownLineage = pull(A, { ...WELL_PLACED, lineage: A.lineage(L2) });
  assert.equal(rejected(run(unknownLineage)).code, "cursor-outside-history");
});

test("check 4b skip: a cursor below the floor is not compared, and continues to check 8", () => {
  const below = pull(A, { cursor: A.position(5n, CHECK_100) });
  assert.deepEqual(rejected(run(below)), { check: "8", code: "cursor-expired", reason: null });
  const seenBelow = pull(A, { cursor: A.position(90n, CHECK_90), seen: A.position(5n, CHECK_100) });
  assert.equal(run(seenBelow).kind, "accepted", "a seen position below the floor is not compared");
});

test("check 4b skip: an epoch on record as earlier skips 4b, and check 5 rejects", () => {
  const earlier = pull(A, { epoch: A.epoch(E0), cursor: A.position(500n, CHECK_90, E0) });
  assert.deepEqual(rejected(run(earlier)), { check: "5", code: "epoch-mismatch", reason: null });
});

test("check 4b skip: cold-start requests skip 4b, 5, 8 and 10", () => {
  const request = manifest(A, {
    epoch: A.epoch(E9),
    cursor: A.position(3n, CHECK_90, E9),
    counter: 7n,
  });
  assert.equal(run(request).kind, "accepted");
});

// Check 5.

test("check 5: an earlier epoch on the request, a lineage or a position is epoch-mismatch", () => {
  const lineage = pull(A, { ...WELL_PLACED, lineage: A.lineage(L1, E0) });
  assert.equal(rejected(run(lineage)).code, "epoch-mismatch");
  assert.equal(rejected(run(pull(A, { ...WELL_PLACED, epoch: null }))).code, "epoch-mismatch");
});

test("check 5: a revision reference from an earlier epoch is epoch-mismatch (FR-005)", () => {
  const file = Buffer.alloc(16, 1).toString("base64url") as FileId;
  const base = Buffer.alloc(16, 2).toString("base64url") as RevisionId;
  const hash = `sha256:${"ab".repeat(32)}` as ContentHash;
  const request = push(A, [editOp(opId(1), file, base, hash, 1, E0)], WELL_PLACED);
  assert.deepEqual(rejected(run(request)), { check: "5", code: "epoch-mismatch", reason: null });
  const current = push(A, [editOp(opId(1), file, base, hash, 1, E1)], WELL_PLACED);
  assert.equal(run(current).kind, "accepted");
});

// Check 6.

test("check 6: a lineage that is not the device's current one is superseded, alerting", () => {
  const superseded = pull(A, { ...WELL_PLACED, lineage: A.lineage(L0) });
  const verdict = run(superseded);
  assert.deepEqual(rejected(verdict), {
    check: "6",
    code: "identity-conflict",
    reason: "superseded-lineage",
  });
  assert.ok(verdict.kind === "rejected" && verdict.alert === "superseded-lineage");
});

test("check 6 skip: a begin naming no lineage, or an authentic one with no record, skips it", () => {
  assert.equal(run(begin(A, { counter: 1n })).kind, "accepted");
  const unrecorded = begin(A, { priorLineage: A.lineage(L2), counter: 1n });
  assert.equal(run(unrecorded).kind, "accepted");
  const superseded = begin(A, { priorLineage: A.lineage(L0) });
  assert.equal(
    rejected(run(superseded)).check,
    "6",
    "a superseded lineage on record stays rejected",
  );
});

test("check 6 and 7 skip: a repeat of a known cold-start ID is answered from its record", () => {
  const record = { deviceId: DEVICE_A, coldStartId: COLD, lineage: L2, epoch: E1 };
  const repeat = begin(A, { priorLineage: A.lineage(L0), counter: 1n });
  const verdict = run(repeat, { facts: facts({ coldStart: record }) });
  assert.equal(verdict.kind, "accepted");
  assert.deepEqual(verdict.kind === "accepted" && verdict.coldStartRepeat, record);
});

// Check 7.

test("check 7: a counter not above the last accepted is nonce-regressed", () => {
  assert.deepEqual(rejected(run(pull(A, { ...WELL_PLACED, counter: 5n }))), {
    check: "7",
    code: "nonce-regressed",
    reason: null,
  });
  assert.equal(rejected(run(pull(A, { ...WELL_PLACED, counter: 2n }))).code, "nonce-regressed");
});

test("check 7: an exact copy of the last accepted request is request-duplicate", () => {
  const last = pull(A, { ...WELL_PLACED, counter: 5n });
  const digest = sha256(canonicalRequest(last));
  const known = facts({ device: device({ lastRequestDigest: digest }) });
  assert.equal(rejected(run(last, { facts: known })).code, "request-duplicate");
  const changed = pull(A, { ...WELL_PLACED, counter: 5n, pageSize: 3 });
  assert.equal(rejected(run(changed, { facts: known })).code, "nonce-regressed");
});

test("check 7 skip: a cold-start begin is not compared with the last counter", () => {
  assert.equal(run(begin(A, { counter: 1n })).kind, "accepted");
});

// Checks 8 and 10.

test("check 8: a cursor below the retention floor is cursor-expired (FR-056)", () => {
  const verdict = run(pull(A, { cursor: A.position(9n, CHECK_90) }));
  assert.equal(rejected(verdict).code, "cursor-expired");
});

test("check 10: a cursor below the last declared one is cursor-regressed (FR-061)", () => {
  const verdict = run(pull(A, { cursor: A.position(90n, CHECK_90) }), {
    facts: facts({ device: device({ lastDeclaredCursor: toSeq(95n) }) }),
  });
  assert.deepEqual(rejected(verdict), { check: "10", code: "cursor-regressed", reason: null });
});

test("checks 8 and 10 skip: a cold-start request is not judged by its cursor", () => {
  const request = offer(A, [], { cursor: A.position(9n, CHECK_90), counter: 9n });
  assert.equal(run(request).kind, "accepted");
});

// Check 11.

test("check 11: a malformed body or a non-empty envelope is envelope-unsupported", () => {
  const body = wire(GOOD);
  delete body.report;
  assert.equal(rejected(run(body)).code, "envelope-unsupported");
  const file = Buffer.alloc(16, 1).toString("base64url") as FileId;
  const base = Buffer.alloc(16, 2).toString("base64url") as RevisionId;
  const op = editOp(opId(3), file, base, `sha256:${"ab".repeat(32)}` as ContentHash);
  const withEnvelope = wire(push(A, [op], WELL_PLACED)) as {
    operations: Record<string, unknown>[];
  };
  withEnvelope.operations = [{ ...(withEnvelope.operations[0] ?? {}), envelope: { sealed: true } }];
  assert.equal(rejected(run(withEnvelope)).check, "11");
  assert.equal(rejected(run(pull(A, {}))).reason, "a pull names a cursor");
});

test("check 11 comes after 7: a regressed and malformed request is nonce-regressed", () => {
  const body = wire(pull(A, { ...WELL_PLACED, counter: 1n }));
  delete body.report;
  assert.equal(rejected(run(body)).check, "7");
});

// Check 12.

test("check 12: a cold-start request naming a base, delete or move is cold-start-violation", () => {
  const body = wire(offer(A, [])) as Record<string, unknown>;
  body.offers = [{ kind: "delete", operationId: opId(1), envelope: null }];
  assert.equal(rejected(run(body)).code, "cold-start-violation");
  const withBase = wire(offer(A, [])) as Record<string, unknown>;
  withBase.base = { revision: "x", epoch: E1 };
  assert.equal(rejected(run(withBase)).check, "12");
});

test("check 12: a push or held-content confirmation while the reconcile is open is refused", () => {
  const open = facts({ device: device({ reconcileOpen: true }) });
  assert.equal(
    rejected(run(push(A, [], WELL_PLACED), { facts: open })).code,
    "cold-start-violation",
  );
  assert.equal(run(GOOD, { facts: open }).kind, "accepted", "the first pull is allowed");
  assert.equal(run(report(A, WELL_PLACED), { facts: open }).kind, "accepted");
});

// Transfers (FR-095).

function transfer(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    kind: "upload-status",
    vault: VAULT,
    epoch: A.epoch(),
    lineage: A.lineage(),
    coldStartId: null,
    hash: `sha256:${"cd".repeat(32)}`,
    size: 4,
    chunkSize: 4,
    ...overrides,
  };
}

test("transfers: checks 1 to 6 apply, and nothing from check 7 onward", () => {
  const regressed = facts({ device: device({ lastCounter: toCounter(1000n) as Counter }) });
  assert.equal(run(transfer(), { sequenced: false, facts: regressed }).kind, "accepted");
  assert.equal(rejected(run(transfer({ epoch: A.epoch(E0) }), { sequenced: false })).check, "5");
  const superseded = transfer({ lineage: A.lineage(L0) });
  assert.equal(rejected(run(superseded, { sequenced: false })).check, "6");
  const forged = transfer({ epoch: { epoch: E1, tag: "A".repeat(43) } });
  assert.equal(rejected(run(forged, { sequenced: false })).check, "4a");
});

test("transfers: a valid cold-start ID stands in for the epoch and skips 4b and 5", () => {
  const record = { deviceId: DEVICE_A, coldStartId: COLD, lineage: L1, epoch: E1 };
  const reconciling = facts({ coldStart: record });
  const body = transfer({ epoch: A.epoch(E9), coldStartId: COLD });
  const verdict = run(body, { sequenced: false, facts: reconciling });
  assert.ok(verdict.kind === "accepted" && verdict.coldStartTransfer === COLD);
  const otherLineage = facts({ coldStart: { ...record, lineage: L2 } });
  assert.equal(
    rejected(run(body, { sequenced: false, facts: otherLineage })).check,
    "4b",
    "an invalid cold-start ID counts as none",
  );
});

test("transfers: an unreadable transfer body is refused rather than served", () => {
  const verdict = run(transfer({ hash: "nope" }), { sequenced: false });
  assert.equal(rejected(verdict).code, "envelope-unsupported");
});
