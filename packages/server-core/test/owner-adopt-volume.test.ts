/**
 * Adopt a volume (machine-interface section 4.3, FR-077, FR-083, FR-131): the durable
 * `adopt-volume` effect runs first, the hold is left, a durable `wrong-volume` hold is cleared at
 * startup once `startup-check` no longer reports it, and steps 2 to 5 run before any request, so
 * a journal behind the evidence gets a new epoch and suspended tokens first.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Rejection, toSeq, toServerTimeMs } from "@obsidockd/protocol";
import type { ActionResult } from "#src/effects.js";
import { genesis } from "#src/journal/chain.js";
import type { SyncHoldReason } from "#src/ports/index.js";
import { heldMeta, syncHold } from "#src/sync-hold.js";
import { Harness } from "./support/harness.js";
import { E1, VAULT } from "./support/requests.js";

function kinds(h: Harness, from = 0): string[] {
  return h.effects.slice(from).map((e) => e.kind);
}

function adopt(h: Harness, correlation = "adopt"): ActionResult | null {
  h.step({
    kind: "owner-action",
    correlation,
    action: { action: "adopt-volume", vault: VAULT, target: null },
  });
  h.pump();
  const message = h.sent.find((m) => m.to === "initiator" && m.correlation === correlation);
  return message?.to === "initiator" ? message.result : null;
}

/** A hold committed as a running server would have, before a restart. */
function seedHold(h: Harness, reason: SyncHoldReason): void {
  const meta = h.store.loadBoot().meta;
  const result = h.store.commit({
    vault: VAULT,
    expect: { head: toSeq(0n), files: [] },
    meta: heldMeta(meta, syncHold(reason, { nowMs: toServerTimeMs(5) })),
  });
  assert.equal(typeof result, "object");
}

/** The server starts on a volume the storage check reports as wrong, with the hold on record. */
function wrongVolume(durable = true): Harness {
  const h = new Harness();
  if (durable) seedHold(h, "wrong-volume");
  h.evidence.reportProblem("wrong-volume");
  h.start();
  assert.deepEqual(h.state.phase, { kind: "held", epoch: E1, reason: "wrong-volume" });
  return h;
}

test("FR-131, SP-172: adopting the volume runs adopt-volume first, ends the hold, then steps 2 to 5", () => {
  const h = wrongVolume();
  const mark = h.effects.length;
  assert.deepEqual(adopt(h), { kind: "done", outcome: null, result: {} });
  assert.deepEqual(kinds(h, mark).slice(0, 8), [
    "adopt-volume",
    "send",
    "load-boot",
    "startup-check",
    "commit",
    "read-pending",
    "commit",
    "disk-check",
  ]);
  const clearing = h.effects.slice(mark).find((e) => e.kind === "commit");
  assert.ok(clearing?.kind === "commit");
  assert.equal(clearing.transaction.meta?.syncHold, null, "one commit clears the durable hold");
  assert.equal(h.store.loadBoot().meta.syncHold, null);
  assert.deepEqual(h.state.phase, { kind: "serving", epoch: E1, vaultIds: [VAULT] });
  const a = h.device();
  assert.equal(a.pull().kind, "pull-page");
});

test("FR-077, FR-083, FR-131: a journal behind the evidence gets a new epoch and suspended tokens before any request", () => {
  const h = wrongVolume();
  h.evidence.recordServed({
    epoch: E1,
    vaults: [{ vault: VAULT, head: toSeq(5n), headCheck: genesis("elsewhere") }],
  });
  const a = h.device();
  const mark = h.effects.length;
  h.step({
    kind: "owner-action",
    correlation: "adopt",
    action: { action: "adopt-volume", vault: VAULT, target: null },
  });
  h.step({ kind: "request", connection: "waiting", token: a.token, body: a.pullBody() });
  h.pump();
  const after = kinds(h, mark);
  const steps = after.filter((kind) => kind !== "send");
  assert.deepEqual(steps.slice(0, 9), [
    "adopt-volume",
    "load-boot",
    "startup-check",
    "commit",
    "commit",
    "accept-journal",
    "commit",
    "read-pending",
    "commit",
  ]);
  assert.ok(after.indexOf("authenticate") > after.indexOf("disk-check"), "steps 2 to 5 first");
  const meta = h.store.loadBoot().meta;
  assert.notEqual(meta.currentEpoch, E1, "a volume problem does not hide the restore check");
  assert.equal(meta.devicesSuspendedSince, meta.currentEpoch);
  assert.equal(meta.syncHold, null);
  assert.equal(meta.evidenceAcceptPending, false);
  const epoch = h.store.loadBoot().epochs.find((r) => r.status === "current");
  assert.equal(epoch?.cause, "restore-detected");
  const answer = h.sent.find((m) => m.to === "connection" && m.connection === "waiting");
  assert.ok(answer?.to === "connection");
  assert.equal((answer.response as Rejection).code, "device-suspended");
  assert.equal((answer.response as Rejection).epoch, meta.currentEpoch);
});

test("FR-131: a wrong volume reported only by the storage check needs no clearing commit", () => {
  const h = wrongVolume(false);
  const mark = h.effects.length;
  adopt(h);
  assert.deepEqual(kinds(h, mark).slice(0, 5), [
    "adopt-volume",
    "send",
    "load-boot",
    "startup-check",
    "read-pending",
  ]);
  assert.deepEqual(h.state.phase, { kind: "serving", epoch: E1, vaultIds: [VAULT] });
});

test("FR-131: a crash after adopt-volume clears the durable hold at the next start", () => {
  const h = wrongVolume();
  h.before("send", () => {
    throw new CrashSignal();
  });
  assert.throws(() => adopt(h), CrashSignal);
  assert.equal(h.store.loadBoot().meta.syncHold?.reason, "wrong-volume", "still on record");
  const mark = h.effects.length;
  h.restart();
  assert.deepEqual(kinds(h, mark).slice(0, 4), [
    "load-boot",
    "startup-check",
    "commit",
    "read-pending",
  ]);
  assert.equal(h.store.loadBoot().meta.syncHold, null);
  assert.deepEqual(h.state.phase, { kind: "serving", epoch: E1, vaultIds: [VAULT] });
});

test("FR-080: a durable wrong-volume hold the storage check still reports stays at restart", () => {
  const h = wrongVolume();
  const mark = h.effects.length;
  h.restart();
  assert.deepEqual(kinds(h, mark), ["load-boot", "startup-check"]);
  assert.equal(h.store.loadBoot().meta.syncHold?.reason, "wrong-volume");
  assert.deepEqual(h.state.phase, { kind: "held", epoch: E1, reason: "wrong-volume" });
});

test("FR-131: adopting a volume with no wrong-volume hold in force is refused and records nothing", () => {
  const serving = new Harness().start();
  const mark = serving.effects.length;
  assert.deepEqual(adopt(serving), { kind: "refused", reason: "not-held", detail: "none" });
  assert.deepEqual(kinds(serving, mark), ["send"]);
  const held = new Harness();
  seedHold(held, "restore-suspected");
  held.start();
  assert.deepEqual(adopt(held), {
    kind: "refused",
    reason: "not-held",
    detail: "restore-suspected",
  });
  assert.equal(held.store.loadBoot().meta.syncHold?.reason, "restore-suspected");
  assert.equal(held.state.phase.kind, "held");
});

class CrashSignal extends Error {}
