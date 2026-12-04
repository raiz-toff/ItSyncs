import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type AuthTag,
  type EpochId,
  type HistoryCheck,
  type LineageId,
  toSeq,
} from "@obsidockd/protocol";
import { FixedSecretCrypto } from "@obsidockd/protocol/testing";
import { genesis } from "#src/journal/chain.js";
import {
  genesisPosition,
  judgePosition,
  positionRecord,
  signEpoch,
  signLineage,
  signPosition,
  verifyEpoch,
  verifyLineage,
  verifyPosition,
} from "#src/journal/positions.js";

const PORT = new FixedSecretCrypto();
const OTHER_SECRET = new FixedSecretCrypto({ secret: new Uint8Array(32).fill(9) });
const A = { vault: "vault-1", device: "device-a" };
const B = { vault: "vault-1", device: "device-b" };
const OTHER_VAULT = { vault: "vault-2", device: "device-a" };
const E1 = "11111111-1111-4111-8111-111111111111" as EpochId;
const E2 = "22222222-2222-4222-8222-222222222222" as EpochId;
const L1 = "AQEBAQEBAQEBAQEBAQEBAQ" as LineageId;
const L2 = "AgICAgICAgICAgICAgICAg" as LineageId;
const CHECK = genesis("vault-1");
const OTHER_CHECK = genesis("vault-9");

test("A2: a signed epoch verifies for its device and vault, and for no other", () => {
  const signed = signEpoch(PORT, A, E1);
  assert.equal(signed.epoch, E1);
  assert.equal(verifyEpoch(PORT, A, signed), true);
  assert.equal(verifyEpoch(PORT, B, signed), false, "another device");
  assert.equal(verifyEpoch(PORT, OTHER_VAULT, signed), false, "another vault");
  assert.equal(verifyEpoch(PORT, A, { ...signed, epoch: E2 }), false, "a changed epoch");
  assert.equal(verifyEpoch(OTHER_SECRET, A, signed), false, "another secret");
});

test("FR-010: a lineage is authenticated and bound to the epoch it was issued under", () => {
  const signed = signLineage(PORT, A, L1, E1);
  assert.deepEqual({ lineage: signed.lineage, epoch: signed.epoch }, { lineage: L1, epoch: E1 });
  assert.equal(verifyLineage(PORT, A, signed), true);
  assert.equal(verifyLineage(PORT, A, { ...signed, epoch: E2 }), false, "rebound to an epoch");
  assert.equal(verifyLineage(PORT, A, { ...signed, lineage: L2 }), false);
  assert.equal(verifyLineage(PORT, B, signed), false);
});

test("A4: a position covers its epoch, sequence and history check", () => {
  const big = toSeq((1n << 62n) + 3n);
  const signed = signPosition(PORT, A, E1, big, CHECK);
  assert.deepEqual(
    { seq: signed.seq, check: signed.check, epoch: signed.epoch },
    { seq: big, check: CHECK, epoch: E1 },
  );
  assert.equal(verifyPosition(PORT, A, signed), true);
  assert.equal(verifyPosition(PORT, A, { ...signed, seq: toSeq(big + 1n) }), false);
  assert.equal(verifyPosition(PORT, A, { ...signed, check: OTHER_CHECK }), false);
  assert.equal(verifyPosition(PORT, A, { ...signed, epoch: E2 }), false);
  assert.equal(verifyPosition(PORT, B, signed), false, "a position issued to A fails for B");
});

test("A1: a tag is not readable as a secret, and a forged tag fails", () => {
  const signed = signEpoch(PORT, A, E1);
  assert.equal(verifyEpoch(PORT, A, { ...signed, tag: "A".repeat(43) as AuthTag }), false);
  assert.equal(verifyEpoch(PORT, A, { ...signed, tag: "nonsense" as unknown as AuthTag }), false);
  assert.equal(JSON.stringify(signed).includes("secret"), false);
});

test("data-model 2.7: position records, and the genesis record of a new vault", () => {
  assert.deepEqual(positionRecord("vault-1", toSeq(5n), CHECK), {
    vaultId: "vault-1",
    seq: 5n,
    check: CHECK,
  });
  assert.deepEqual(genesisPosition("vault-1"), { vaultId: "vault-1", seq: 0n, check: CHECK });
});

test("FR-079: a position is judged against the floor, the head and the records", () => {
  const head = toSeq(100n);
  const floor = toSeq(10n);
  const at = (seq: bigint, check: HistoryCheck = CHECK) => ({ seq: toSeq(seq), check });
  const record = (seq: bigint, check: HistoryCheck = CHECK) =>
    positionRecord("vault-1", toSeq(seq), check);
  assert.equal(judgePosition(at(9n), head, floor, undefined), "below-floor", "below the floor");
  assert.equal(judgePosition(at(101n), head, floor, record(101n)), "ahead");
  assert.equal(judgePosition(at(50n), head, floor, undefined), "differs", "no record");
  assert.equal(judgePosition(at(50n), head, floor, record(50n, OTHER_CHECK)), "differs");
  assert.equal(judgePosition(at(50n), head, floor, record(49n)), "differs", "the wrong record");
  assert.equal(judgePosition(at(50n), head, floor, record(50n)), "matches");
  assert.equal(judgePosition(at(10n), head, floor, record(10n)), "matches", "at the floor");
  assert.equal(judgePosition(at(100n), head, floor, record(100n)), "matches", "at the head");
});
