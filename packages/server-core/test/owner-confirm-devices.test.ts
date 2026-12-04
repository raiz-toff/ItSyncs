/**
 * Confirm device list (machine-interface section 4.3, FR-083): one commit clears
 * `ServerMeta.devicesSuspendedSince` and no epoch is assigned, so a token issued before the epoch
 * change reaches the epoch check again.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { type EpochId, type Rejection, toSeq, toServerTimeMs } from "@obsidockd/protocol";
import type { ActionResult } from "#src/effects.js";
import { genesis } from "#src/journal/chain.js";
import { Harness } from "./support/harness.js";
import { E1, VAULT } from "./support/requests.js";

const E3 = "33333333-3333-4333-8333-333333333333" as EpochId;

function kinds(h: Harness, from = 0): string[] {
  return h.effects.slice(from).map((e) => e.kind);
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

/** A pull ahead of the head begins the hold, and the owner confirms the restore. */
function confirmedRestore(h: Harness): EpochId {
  const a = h.device();
  a.cursor = a.sign.position(50n, genesis(VAULT));
  a.seen = a.cursor;
  assert.equal((a.send(a.pullBody()) as Rejection).code, "cursor-outside-history");
  owner(h, "confirm-restore");
  const meta = h.store.loadBoot().meta;
  assert.notEqual(meta.devicesSuspendedSince, null);
  return meta.currentEpoch;
}

/** Commits a meta record as an earlier run would have, with tokens suspended since `since`. */
function seedSuspended(h: Harness, since: EpochId, hold: boolean): void {
  const meta = h.store.loadBoot().meta;
  const result = h.store.commit({
    vault: VAULT,
    expect: { head: toSeq(0n), files: [] },
    meta: {
      ...meta,
      devicesSuspendedSince: since,
      syncHold: hold
        ? { reason: "restore-suspected", startedAt: toServerTimeMs(5), evidenceEpochs: [] }
        : null,
    },
  });
  assert.equal(typeof result, "object");
}

test("FR-083, SP-158, SP-159: confirming the device list ends the suspension, and E1 then gets epoch-mismatch", () => {
  const h = new Harness().start();
  const e2 = confirmedRestore(h);
  const b = h.device("device-b");
  assert.equal((b.send(b.pullBody()) as Rejection).code, "device-suspended");
  assert.deepEqual(owner(h, "confirm-device-list"), { kind: "done", outcome: null, result: {} });
  assert.equal(h.store.loadBoot().meta.devicesSuspendedSince, null);
  const answer = b.send(b.pullBody()) as Rejection;
  assert.equal(answer.code, "epoch-mismatch", "the device now starts a cold-start reconcile");
  assert.equal(answer.epoch, e2);
});

test("FR-083: confirming the device list assigns no epoch and changes no epoch record", () => {
  const h = new Harness().start();
  const e2 = confirmedRestore(h);
  const before = h.store.loadBoot();
  const mark = h.effects.length;
  owner(h, "confirm-device-list");
  assert.deepEqual(kinds(h, mark), ["load-boot", "commit", "send"]);
  const commit = h.effects.slice(mark).find((e) => e.kind === "commit");
  assert.ok(commit?.kind === "commit");
  assert.equal(commit.transaction.epochs, undefined, "no epoch record is written");
  assert.deepEqual(commit.transaction.meta, { ...before.meta, devicesSuspendedSince: null });
  const after = h.store.loadBoot();
  assert.equal(after.meta.currentEpoch, e2);
  assert.deepEqual(after.epochs, before.epochs);
  assert.deepEqual(h.state.phase, { kind: "serving", epoch: e2, vaultIds: [VAULT] });
});

test("FR-083: the cleared suspension survives a restart", () => {
  const h = new Harness().start();
  confirmedRestore(h);
  owner(h, "confirm-device-list");
  h.restart();
  assert.equal(h.store.loadBoot().meta.devicesSuspendedSince, null);
  assert.equal(h.state.phase.kind, "serving");
});

test("FR-083, section 4.3: confirm device list runs while held, and the hold stays", () => {
  const h = new Harness();
  seedSuspended(h, E3, true);
  h.start();
  assert.deepEqual(h.state.phase, { kind: "held", epoch: E1, reason: "restore-suspected" });
  assert.deepEqual(owner(h, "confirm-device-list"), { kind: "done", outcome: null, result: {} });
  const meta = h.store.loadBoot().meta;
  assert.equal(meta.devicesSuspendedSince, null);
  assert.equal(meta.syncHold?.reason, "restore-suspected", "the hold is not ended");
  assert.equal(meta.currentEpoch, E1);
  assert.deepEqual(h.state.phase, { kind: "held", epoch: E1, reason: "restore-suspected" });
});

test("FR-083: with no suspension in force, confirm device list commits nothing", () => {
  const h = new Harness().start();
  const before = h.store.loadBoot();
  const mark = h.effects.length;
  assert.deepEqual(owner(h, "confirm-device-list"), { kind: "done", outcome: null, result: {} });
  assert.deepEqual(kinds(h, mark), ["load-boot", "send"]);
  assert.deepEqual(h.store.loadBoot(), before);
});

test("FR-083: a repeated confirm device list after a crash is harmless", () => {
  const h = new Harness();
  seedSuspended(h, E3, false);
  h.start();
  h.before("send", () => {
    throw new CrashSignal();
  });
  assert.throws(() => owner(h, "confirm-device-list", "first"), CrashSignal);
  assert.equal(h.store.loadBoot().meta.devicesSuspendedSince, null, "the commit landed");
  h.restart();
  assert.deepEqual(owner(h, "confirm-device-list", "again"), {
    kind: "done",
    outcome: null,
    result: {},
  });
  assert.equal(h.store.loadBoot().meta.currentEpoch, E1);
});

class CrashSignal extends Error {}
