/**
 * Confirm restore (machine-interface section 4.3, FR-077, FR-081, FR-083, FR-116): one commit
 * assigns a never-used epoch with `evidenceAcceptPending` set, suspends earlier tokens, records the
 * evidence epochs as earlier and ends the hold. Startup then runs `accept-journal`, clears the
 * flag and runs steps 2 to 5 before any request is accepted.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type EpochId,
  epochIdFromBytes,
  type Rejection,
  toSeq,
  toServerTimeMs,
} from "@obsidockd/protocol";
import type { ActionResult } from "#src/effects.js";
import { genesis } from "#src/journal/chain.js";
import type { EpochRecord, ServerMeta } from "#src/ports/index.js";
import { epochChange } from "#src/startup.js";
import { Harness } from "./support/harness.js";
import { E1, VAULT } from "./support/requests.js";

const E5 = "55555555-5555-4555-8555-555555555555" as EpochId;

function kinds(h: Harness, from = 0): string[] {
  return h.effects.slice(from).map((e) => e.kind);
}

/** Device A's pull carries a cursor ahead of the head, so check 4b begins the hold. */
function suspectRestore(h: Harness, epoch: EpochId = E1): void {
  const a = h.device();
  if (epoch !== E1) Object.assign(a, { epoch });
  a.cursor = a.sign.position(50n, genesis(VAULT), epoch);
  a.seen = a.cursor;
  const answer = a.send(a.pullBody()) as Rejection;
  assert.equal(answer.code, "cursor-outside-history");
  assert.equal(h.state.phase.kind, "held");
}

function owner(h: Harness, action: string, correlation = action): ActionResult | null {
  h.step({
    kind: "owner-action",
    correlation,
    action: { action, vault: VAULT, target: null } as never,
  });
  h.pump();
  const message = h.sent.find((m) => m.to === "initiator" && m.correlation === correlation);
  return message?.to === "initiator" ? message.result : null;
}

function current(records: readonly EpochRecord[]): EpochRecord[] {
  return records.filter((r) => r.status === "current");
}

test("FR-081, SP-165: confirming the restore assigns a new epoch E2 and ends the hold", () => {
  const h = new Harness().start();
  suspectRestore(h);
  const answer = owner(h, "confirm-restore");
  assert.deepEqual(answer, { kind: "done", outcome: null, result: {} });
  const { meta, epochs } = h.store.loadBoot();
  const e2 = meta.currentEpoch;
  assert.notEqual(e2, E1);
  assert.equal(meta.syncHold, null, "the hold has ended");
  assert.equal(meta.evidenceAcceptPending, false, "the accept finished and cleared the flag");
  assert.deepEqual(h.state.phase, { kind: "serving", epoch: e2, vaultIds: [VAULT] });
  assert.deepEqual(current(epochs), [
    {
      epoch: e2,
      status: "current",
      origin: "issued",
      cause: "restore-confirmed",
      createdAt: 10_000,
    },
  ]);
  assert.equal(epochs.find((r) => r.epoch === E1)?.status, "earlier");
});

test("FR-083, SP-165: tokens issued before the confirmed restore stay suspended", () => {
  const h = new Harness().start();
  suspectRestore(h);
  owner(h, "confirm-restore");
  const meta = h.store.loadBoot().meta;
  assert.equal(meta.devicesSuspendedSince, meta.currentEpoch);
  const b = h.device("device-b");
  const answer = b.send(b.pullBody()) as Rejection;
  assert.equal(answer.code, "device-suspended", "check 3 comes before the epoch check");
  assert.equal(answer.epoch, meta.currentEpoch);
});

test("FR-077, FR-078: the epoch commit sets evidenceAcceptPending, then accept-journal runs and the flag is cleared", () => {
  const h = new Harness().start();
  suspectRestore(h);
  const mark = h.effects.length;
  owner(h, "confirm-restore");
  const after = h.effects.slice(mark);
  assert.deepEqual(kinds(h, mark).slice(0, 8), [
    "load-boot",
    "commit",
    "send",
    "load-boot",
    "accept-journal",
    "commit",
    "startup-check",
    "read-pending",
  ]);
  const [epochCommit, cleared] = after.flatMap((e) => (e.kind === "commit" ? [e.transaction] : []));
  const set = epochCommit?.meta as ServerMeta;
  assert.equal(set.evidenceAcceptPending, true, "set in the same commit as the epoch");
  assert.equal(set.syncHold, null);
  assert.notEqual(set.currentEpoch, E1);
  assert.equal(set.devicesSuspendedSince, set.currentEpoch);
  assert.ok(
    epochCommit?.epochs?.some((r) => r.epoch === set.currentEpoch && r.status === "current"),
  );
  assert.equal(cleared?.meta?.evidenceAcceptPending, false);
  assert.equal(cleared?.meta?.currentEpoch, set.currentEpoch, "no second epoch");
  const accept = after.find((e) => e.kind === "accept-journal");
  assert.equal(accept?.kind === "accept-journal" ? accept.served.epoch : null, set.currentEpoch);
});

test("FR-131: after confirming, startup steps 2 to 5 run before a waiting request is accepted", () => {
  const h = new Harness().start();
  suspectRestore(h);
  const b = h.device("device-b");
  h.step({
    kind: "owner-action",
    correlation: "confirm",
    action: { action: "confirm-restore", vault: VAULT, target: null },
  });
  h.step({ kind: "request", connection: "waiting", token: b.token, body: b.pullBody() });
  const mark = h.effects.length;
  h.pump();
  const after = kinds(h, mark);
  assert.ok(after.indexOf("disk-check") >= 0);
  assert.ok(after.indexOf("authenticate") > after.indexOf("disk-check"));
  assert.equal(h.state.phase.kind, "serving");
});

test("FR-116: the evidence epochs are recorded as earlier, so the same value begins no second hold", () => {
  const h = new Harness().start();
  suspectRestore(h, E5);
  assert.deepEqual(h.store.loadBoot().meta.syncHold?.evidenceEpochs, [E5]);
  owner(h, "confirm-restore");
  const { meta, epochs } = h.store.loadBoot();
  assert.deepEqual(
    epochs.find((r) => r.epoch === E5),
    {
      epoch: E5,
      status: "earlier",
      origin: "recorded-from-request",
      cause: "restore-confirmed",
      createdAt: 10_000,
    },
  );
  // A device paired again under the new epoch sends the same value.
  h.auth.issueUnder("device-a", meta.currentEpoch);
  const a = h.device();
  Object.assign(a, { epoch: E5 });
  a.cursor = a.sign.position(50n, genesis(VAULT), E5);
  a.seen = a.cursor;
  const answer = a.send(a.pullBody()) as Rejection;
  assert.equal(answer.code, "epoch-mismatch");
  assert.equal(h.store.loadBoot().meta.syncHold, null, "no second hold");
  assert.equal(h.state.phase.kind, "serving");
});

test("FR-078: a crash between the epoch commit and accept-journal assigns no second epoch", () => {
  const h = new Harness().start();
  suspectRestore(h);
  h.before("accept-journal", () => {
    throw new CrashSignal();
  });
  assert.throws(() => owner(h, "confirm-restore"), CrashSignal);
  const pending = h.store.loadBoot().meta;
  assert.equal(pending.evidenceAcceptPending, true);
  const e2 = pending.currentEpoch;
  h.restart();
  const { meta, epochs } = h.store.loadBoot();
  assert.equal(meta.currentEpoch, e2, "the same epoch");
  assert.equal(meta.evidenceAcceptPending, false);
  assert.equal(meta.syncHold, null);
  assert.equal(
    epochs.filter((r) => r.origin === "issued" && r.cause === "restore-confirmed").length,
    1,
  );
  assert.deepEqual(h.state.phase, { kind: "serving", epoch: e2, vaultIds: [VAULT] });
});

test("FR-081: confirm restore with no suspected restore in force is refused and changes nothing", () => {
  const h = new Harness().start();
  const before = h.store.loadBoot();
  const mark = h.effects.length;
  assert.deepEqual(owner(h, "confirm-restore"), {
    kind: "refused",
    reason: "not-held",
    detail: "none",
  });
  assert.deepEqual(kinds(h, mark), ["send"]);
  assert.deepEqual(h.store.loadBoot(), before);
});

test("FR-081: confirm restore under another hold is refused and the hold stays", () => {
  const h = new Harness();
  const meta = h.store.loadBoot().meta;
  h.store.commit({
    vault: VAULT,
    expect: { head: toSeq(0n), files: [] },
    meta: {
      ...meta,
      syncHold: { reason: "journal-unusable", startedAt: toServerTimeMs(5), evidenceEpochs: [] },
    },
  });
  h.start();
  assert.deepEqual(owner(h, "confirm-restore"), {
    kind: "refused",
    reason: "not-held",
    detail: "journal-unusable",
  });
  assert.equal(h.store.loadBoot().meta.currentEpoch, E1);
  assert.deepEqual(h.state.phase, { kind: "held", epoch: E1, reason: "journal-unusable" });
});

test("FR-077: the new epoch is never one on record, even when the random draw repeats one", () => {
  const used = epochIdFromBytes(new Uint8Array(16).fill(7));
  const meta: ServerMeta = {
    currentEpoch: E1,
    secretGeneration: 1 as never,
    secretReplaced: false,
    syncHold: null,
    evidenceAcceptPending: false,
    devicesSuspendedSince: null,
  };
  const epochs: EpochRecord[] = [
    {
      epoch: E1,
      status: "current",
      origin: "issued",
      cause: "first-start",
      createdAt: toServerTimeMs(1),
    },
    {
      epoch: used,
      status: "earlier",
      origin: "issued",
      cause: "restore-detected",
      createdAt: toServerTimeMs(2),
    },
  ];
  let draws = 0;
  const random = (bytes: number) => new Uint8Array(bytes).fill(draws++ < 2 ? 7 : 9);
  const change = epochChange(
    { meta, epochs },
    { cause: "restore-confirmed", restore: true, secretLost: false, evidence: [E1] },
    { nowMs: toServerTimeMs(3), random },
  );
  assert.equal(change.epoch, epochIdFromBytes(new Uint8Array(16).fill(9)));
  assert.equal(draws, 3);
  assert.equal(change.meta.evidenceAcceptPending, true);
  assert.equal(change.meta.devicesSuspendedSince, change.epoch);
  assert.equal(
    change.records.filter((r) => r.epoch === E1).length,
    1,
    "an evidence epoch already on record is not recorded twice",
  );
});

class CrashSignal extends Error {}
