import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type ColdStartBeginResponse,
  type ColdStartId,
  type LineageId,
  type Rejection,
  type Response,
  type SignedLineage,
  utf8Encode,
} from "@obsidockd/protocol";
import { verifyLineage } from "#src/journal/positions.js";
import type { DeviceRecord, LineageRecord } from "#src/ports/index.js";
import { Harness, LINEAGE_A, LINEAGE_B } from "./support/harness.js";
import {
  begin,
  COLD,
  createOp,
  E1,
  manifest,
  opId,
  PORT,
  pull,
  push,
  type Signer,
  signer,
  VAULT,
  wire,
} from "./support/requests.js";

const COLD_2 = "BAQEBAQEBAQEBAQEBAQEBA" as ColdStartId;

function show(value: unknown): string {
  return JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? `${v}` : v));
}

function begun(responses: readonly Response[]): ColdStartBeginResponse {
  assert.equal(responses.length, 1, "one answer per request");
  const response = responses[0] as Response;
  assert.equal(response.kind, "cold-start-begun", show(response));
  return response as ColdStartBeginResponse;
}

function rejected(responses: readonly Response[]): Rejection {
  assert.equal(responses.length, 1, "one answer per request");
  const response = responses[0] as Response;
  assert.equal(response.kind, "rejection", show(response));
  return response as Rejection;
}

function deviceOf(h: Harness, device = "device-a"): DeviceRecord | null {
  return h.store.readRequestFacts({
    vault: VAULT,
    device,
    epochs: [],
    lineages: [],
    positions: [],
    coldStartId: null,
  }).device;
}

function lineageRecords(h: Harness, lineages: readonly LineageId[]): readonly LineageRecord[] {
  return h.store.readRequestFacts({
    vault: VAULT,
    device: "device-a",
    epochs: [],
    lineages,
    positions: [],
    coldStartId: null,
  }).lineageRecords;
}

function coldStartOf(h: Harness, device: string, coldStartId: ColdStartId) {
  return h.store.readRequestFacts({
    vault: VAULT,
    device,
    epochs: [],
    lineages: [],
    positions: [],
    coldStartId,
  }).coldStart;
}

/** A begin from device A naming its current lineage L_A, as after `nonce-regressed`. */
function beginNamingCurrent(
  sign: Signer,
  counter: bigint,
  coldStartId: ColdStartId = COLD,
  lineage: LineageId = LINEAGE_A,
) {
  const named = sign.lineage(lineage);
  return wire(begin(sign, { lineage: named, priorLineage: named, counter, coldStartId }));
}

/** Device A reaches a declared cursor, a last counter and a request digest first. */
function syncedA(h: Harness): { sign: Signer; token: string } {
  const a = h.device();
  a.pull();
  const record = deviceOf(h);
  assert.notEqual(record?.lastCounter, null);
  assert.notEqual(record?.lastDeclaredCursor, null);
  return { sign: a.sign, token: a.token };
}

test("FR-062, SP-122: begin issues a new lineage, supersedes the old one and clears the counter and cursor", () => {
  const h = new Harness().start();
  const { sign, token } = syncedA(h);
  const answer = begun(h.request(beginNamingCurrent(sign, 1n), token));
  const issued = answer.lineage.lineage;
  assert.notEqual(issued, LINEAGE_A, "a new lineage");
  assert.equal(answer.lineage.epoch, E1, "bound to the current epoch");
  assert.equal(
    verifyLineage(PORT, { vault: VAULT, device: "device-a" }, answer.lineage),
    true,
    "the lineage is signed for this device",
  );
  const record = deviceOf(h);
  assert.equal(record?.currentLineage, issued);
  assert.equal(record?.lastCounter, null, "last counter cleared");
  assert.equal(record?.lastRequestDigest, null);
  assert.equal(record?.lastDeclaredCursor, null, "last declared cursor cleared");
  const records = lineageRecords(h, [LINEAGE_A, issued]);
  assert.deepEqual(
    records.map((r) => [r.lineage, r.status, r.deviceId, r.epoch]),
    [
      [LINEAGE_A, "superseded", "device-a", E1],
      [issued, "current", "device-a", E1],
    ],
  );
  assert.deepEqual(coldStartOf(h, "device-a", COLD), {
    deviceId: "device-a",
    coldStartId: COLD,
    lineage: issued,
    epoch: E1,
  });
  assert.deepEqual(h.alerts(), [], "a begin naming the current lineage raises no alert");
});

test("FR-062, FR-064: the lineage is committed, then bound to the token, then sent", () => {
  const h = new Harness().start();
  const { sign, token } = syncedA(h);
  const from = h.effects.length;
  const answer = begun(h.request(beginNamingCurrent(sign, 1n), token));
  const kinds = h.effects.slice(from).map((e) => e.kind);
  const commit = kinds.lastIndexOf("commit");
  const bind = kinds.indexOf("bind-lineage");
  const send = kinds.indexOf("send");
  assert.ok(commit >= 0 && commit < bind && bind < send, kinds.join(", "));
  assert.equal(kinds.filter((k) => k === "commit").length, 1, "one transaction issues the lineage");
  const transaction = h.effects
    .slice(from)
    .find((e) => e.kind === "commit" && e.transaction.coldStart !== undefined);
  assert.ok(transaction?.kind === "commit");
  assert.equal(transaction.transaction.device?.currentLineage, answer.lineage.lineage);
  assert.equal(transaction.transaction.lineages?.length, 2, "the new and the superseded record");
  assert.deepEqual(h.auth.boundLineages("device-a"), [answer.lineage.lineage]);
});

test("FR-062, SP-125: a retried begin with the same cold-start ID returns the same lineage", () => {
  const h = new Harness().start();
  const { sign, token } = syncedA(h);
  const first = begun(h.request(beginNamingCurrent(sign, 1n), token));
  const commits = h.effects.filter((e) => e.kind === "commit").length;
  // The response was lost, so the device retries begin with K1, still naming its old lineage.
  const again = begun(h.request(beginNamingCurrent(sign, 2n), token));
  assert.deepEqual(again.lineage, first.lineage, "the same lineage, not an identity conflict");
  assert.equal(h.effects.filter((e) => e.kind === "commit").length, commits, "nothing committed");
  assert.equal(
    h.effects.filter((e) => e.kind === "bind-lineage").length,
    2,
    "bind-lineage repeats, harmlessly",
  );
  assert.equal(deviceOf(h)?.currentLineage, first.lineage.lineage);
  assert.deepEqual(h.alerts(), []);
});

test("FR-062: the issued lineage is flushed before the response, so it survives a crash", () => {
  const h = new Harness().start();
  const { sign, token } = syncedA(h);
  const first = begun(h.request(beginNamingCurrent(sign, 1n), token));
  h.restart();
  const again = begun(h.request(beginNamingCurrent(sign, 2n), token));
  assert.deepEqual(again.lineage, first.lineage);
});

test("FR-120: begin opens the reconcile, a push is refused until the first accepted pull", () => {
  const h = new Harness().start();
  const { sign, token } = syncedA(h);
  const issued: SignedLineage = begun(h.request(beginNamingCurrent(sign, 1n), token)).lineage;
  assert.equal(deviceOf(h)?.reconcileOpen, true);
  const hash = h.hold(utf8Encode("x"));
  const refused = rejected(
    h.request(
      wire(push(sign, [createOp(opId(1), "n.md", hash)], { lineage: issued, counter: 2n })),
      token,
    ),
  );
  assert.equal(refused.code, "cold-start-violation");
  const a = h.device();
  const page = h.request(
    wire(pull(sign, { lineage: issued, counter: 3n, cursor: a.cursor })),
    token,
  );
  assert.equal(page[0]?.kind, "pull-page", show(page));
  assert.equal(deviceOf(h)?.reconcileOpen, false, "the first accepted pull closes it");
  const pushed = h.request(
    wire(push(sign, [createOp(opId(2), "n.md", hash)], { lineage: issued, counter: 4n })),
    token,
  );
  assert.equal(pushed[0]?.kind, "push-result", show(pushed));
});

test("FR-060, SP-123, SP-124: the superseded lineage is refused, and the new lineage stays valid", () => {
  const h = new Harness().start();
  const { sign, token } = syncedA(h);
  // Clone A2 holds A's token and lineage, and begins first.
  const issued = begun(h.request(beginNamingCurrent(sign, 51n), token)).lineage;
  const old = sign.lineage(LINEAGE_A);
  const a = h.device();
  const late = rejected(
    h.request(wire(pull(sign, { lineage: old, counter: 52n, cursor: a.cursor })), token),
  );
  assert.equal(late.code, "identity-conflict");
  assert.equal(late.reason, "superseded-lineage");
  const again = rejected(
    h.request(
      wire(begin(sign, { lineage: old, priorLineage: old, counter: 53n, coldStartId: COLD_2 })),
      token,
    ),
  );
  assert.equal(again.code, "identity-conflict");
  assert.equal(deviceOf(h)?.currentLineage, issued.lineage, "A2's lineage stays valid");
  assert.deepEqual(
    h.alerts().filter((alert) => alert.kind === "superseded-lineage"),
    [
      { kind: "superseded-lineage", vault: VAULT, device: "device-a" },
      { kind: "superseded-lineage", vault: VAULT, device: "device-a" },
    ],
  );
  const served = h.request(wire(manifest(sign, { lineage: issued, counter: 54n })), token);
  assert.equal(served[0]?.kind, "manifest-page", show(served));
});

test("FR-117: a begin naming no lineage that replaces an active one alerts the owner and names the device", () => {
  const h = new Harness().start();
  const { sign, token } = syncedA(h);
  const answer = begun(h.request(wire(begin(sign, { lineage: null, counter: 1n })), token));
  assert.deepEqual(h.alerts(), [{ kind: "lineage-replaced", vault: VAULT, device: "device-a" }]);
  const records = lineageRecords(h, [LINEAGE_A]);
  assert.equal(records[0]?.status, "superseded", "the replaced lineage is superseded");
  assert.equal(deviceOf(h)?.currentLineage, answer.lineage.lineage);
  const kinds = h.effects.map((e) => e.kind);
  assert.ok(kinds.lastIndexOf("bind-lineage") < kinds.lastIndexOf("alert"));
  assert.ok(kinds.lastIndexOf("alert") < kinds.lastIndexOf("send"));
});

test("FR-117, SP-116: a first begin on a newly paired device replaces nothing and raises no alert", () => {
  const h = new Harness().start();
  const sign = signer("device-c");
  const token = h.auth.tokenFor("device-c", VAULT);
  assert.equal(deviceOf(h, "device-c"), null, "newly paired: no record yet");
  const answer = begun(
    h.request(wire(begin(sign, { epoch: null, lineage: null, counter: 1n })), token),
  );
  assert.deepEqual(h.alerts(), []);
  const record = deviceOf(h, "device-c");
  assert.equal(record?.currentLineage, answer.lineage.lineage);
  assert.equal(record?.reconcileOpen, true);
  assert.deepEqual(h.auth.boundLineages("device-c"), [answer.lineage.lineage]);
});

test("FR-062: a begin from one device leaves another device's lineage current", () => {
  const h = new Harness().start();
  const { sign, token } = syncedA(h);
  begun(h.request(beginNamingCurrent(sign, 1n), token));
  assert.equal(deviceOf(h, "device-b")?.currentLineage, LINEAGE_B);
  assert.equal(lineageRecords(h, [LINEAGE_B])[0]?.status, "current");
});
