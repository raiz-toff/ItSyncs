/**
 * Asking the server for its capabilities (FR-088, FR-094, FR-145). Only a device that supports
 * several protocol versions asks, once per run of its machine, before its first sequenced request.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { type CapabilitiesResponse, PROTOCOL_VERSION_CURRENT } from "@obsidockd/protocol";
import type { DeviceEffect } from "#src/effects.js";
import { REPLY_TIMEOUT_MS } from "#src/settings.js";
import { A_MD, C1, C2, E1, page, Rig, syncState, text } from "./harness.js";

const N = PROTOCOL_VERSION_CURRENT;

type Ask = Extract<DeviceEffect, { kind: "send-capabilities" }>;

function capabilities(current: number, previous: number | null): CapabilitiesResponse {
  return {
    version: current,
    epoch: E1,
    currentVersion: current,
    previousVersion: previous,
    chunkSize: 65_536,
    singleHost: true,
  };
}

const asks = (rig: Rig): Ask[] =>
  rig.emitted.filter((e): e is Ask => e.kind === "send-capabilities");

function lastAsk(rig: Rig): Ask {
  const ask = asks(rig).at(-1);
  assert.ok(ask !== undefined, "the device asked for the server's capabilities");
  return ask;
}

const retryTimers = (rig: Rig): number =>
  rig.emitted.filter((e) => e.kind === "schedule-timer" && e.purpose === "retry").length;

/** A synced device that supports `versions`, booted and waiting for the capabilities answer. */
function asking(versions: readonly number[]): Rig {
  const rig = Rig.synced({ protocolVersions: versions });
  rig.boot();
  return rig;
}

test("a device that supports one version never asks for the server's capabilities", () => {
  const rig = Rig.synced().ready();
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  assert.equal(rig.lastSent().kind, "push");
  assert.deepEqual(asks(rig), []);
  assert.equal(rig.state.serverCapabilities ?? null, null);
});

test("a device with several versions asks once, at its highest version, before any sequenced request", () => {
  const rig = asking([N, N + 1]);
  assert.deepEqual(rig.capabilitiesAsked, [{ kind: "capabilities", version: N + 1 }]);
  assert.equal(lastAsk(rig).replyTimeoutMs, REPLY_TIMEOUT_MS, "the reply timer guards it");
  assert.equal(rig.sent.length, 0, "no sequenced request leaves while the answer is awaited");
  assert.equal(rig.state.awaiting, null, "it is not a sequenced request");
  assert.equal(rig.snapshot().state.counter, syncState().counter, "no counter is spent on it");
  // Local work goes on meanwhile: an edit is recorded, but not pushed.
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  assert.equal(rig.queue().length, 1);
  assert.equal(rig.sent.length, 0);
});

test("SP-176: the answer decides the version, and every request after it is sent there", () => {
  const rig = asking([N, N + 1]);
  rig.input({ kind: "capabilities", capabilities: capabilities(N, null) });
  const pull = rig.lastSent();
  assert.equal(pull.kind, "pull");
  assert.equal(pull.version, N);
  assert.equal(pull.report.protocolVersion, N);
  rig.input({ kind: "response", response: page(pull.nonce.counter, []) });
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  assert.equal(rig.lastSent().kind, "push");
  assert.deepEqual(new Set(rig.sent.map((r) => r.version)), new Set([N]));
  assert.equal(asks(rig).length, 1, "it asks once per run of its machine");
  assert.equal(rig.state.reply.guards?.kind, "request", "the answer disarmed its reply timer");
});

test("the device uses the highest version both sides support", () => {
  const rig = asking([N - 1, N, N + 1]);
  rig.input({ kind: "capabilities", capabilities: capabilities(N + 1, N) });
  assert.equal(rig.lastSent().version, N + 1);
  const older = asking([N - 1, N]);
  older.input({ kind: "capabilities", capabilities: capabilities(N + 1, N) });
  assert.equal(older.lastSent().version, N);
});

test("FR-088: sharing no version, the device stops, keeps files and queue and tells the user", () => {
  const rig = asking([N + 1, N + 2]);
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  const queue = rig.queue();
  rig.input({ kind: "capabilities", capabilities: capabilities(N, N - 1) });
  assert.equal(rig.state.phase.kind, "stopped");
  assert.deepEqual(rig.notices, ["stop-update"]);
  assert.equal(rig.state.lastError, "version-unsupported");
  assert.equal(rig.sent.length, 0);
  assert.deepEqual(rig.queue(), queue);
  assert.equal(rig.read(A_MD), C2);
});

test("FR-145: an unanswered request times out, and the device asks again after the retry wait", () => {
  const rig = asking([N, N + 1]);
  const first = lastAsk(rig);
  rig.input({ kind: "timer", purpose: "reply", effect: first.id });
  assert.equal(rig.sent.length, 0, "a timeout sends no sequenced request");
  assert.equal(retryTimers(rig), 1, "the lost-connection path arms the retry timer");
  assert.equal(rig.state.work.offline, true);
  assert.equal(asks(rig).length, 1, "nothing is asked before the retry wait");
  rig.input({ kind: "timer", purpose: "retry" });
  assert.equal(asks(rig).length, 2, "asked again after the retry wait");
  assert.equal(rig.sent.length, 0);
  // A late answer to the first request still states the server's capabilities.
  rig.input({ kind: "capabilities", capabilities: capabilities(N, null) });
  assert.equal(rig.lastSent().kind, "pull");
  assert.equal(rig.lastSent().version, N);
  assert.equal(rig.state.reply.expiries, 0, "a valid answer ends the back-off");
});

test("FR-145: a reply timer started by an earlier request changes nothing", () => {
  const rig = asking([N, N + 1]);
  rig.input({ kind: "timer", purpose: "reply", effect: lastAsk(rig).id - 1 });
  assert.equal(retryTimers(rig), 0);
  assert.equal(rig.state.serverCapabilities?.kind, "asking");
});

test("a lost connection while asking takes the lost-connection path, and the device asks again", () => {
  const rig = asking([N, N + 1]);
  rig.input({ kind: "connection-lost" });
  assert.equal(rig.state.serverCapabilities ?? null, null);
  assert.equal(retryTimers(rig), 1);
  rig.input({ kind: "timer", purpose: "retry" });
  assert.equal(asks(rig).length, 2);
  rig.input({ kind: "capabilities", capabilities: capabilities(N + 1, N) });
  assert.equal(rig.lastSent().version, N + 1);
});

test("an answer nobody asked for, or one the device cannot read, is ignored", () => {
  const single = Rig.synced().ready();
  single.input({ kind: "capabilities", capabilities: capabilities(N, null) });
  assert.deepEqual(single.state.lastNote, { note: "ignored", reason: "unmatched-response" });
  const rig = asking([N, N + 1]);
  rig.input({ kind: "capabilities", capabilities: { currentVersion: "1" } as never });
  assert.deepEqual(rig.state.lastNote, { note: "ignored", reason: "malformed-input" });
  assert.equal(rig.sent.length, 0);
  rig.input({ kind: "capabilities", capabilities: capabilities(N, null) });
  assert.equal(rig.lastSent().version, N);
  rig.input({ kind: "capabilities", capabilities: capabilities(N + 1, N) });
  assert.deepEqual(rig.state.lastNote, { note: "ignored", reason: "unmatched-response" });
  assert.equal(rig.state.settings.protocolVersion, N, "a second answer changes nothing");
});

test("a known answer survives a lost connection, and a restart asks again", () => {
  const rig = asking([N, N + 1]);
  rig.input({ kind: "capabilities", capabilities: capabilities(N, null) });
  rig.input({ kind: "connection-lost" });
  rig.input({ kind: "timer", purpose: "retry" });
  assert.equal(asks(rig).length, 1, "the device already has its answer");
  assert.equal(rig.lastSent().version, N);
  rig.crash();
  rig.boot();
  assert.equal(asks(rig).length, 2, "the chosen version is volatile, so it asks again");
  assert.equal(rig.state.settings.protocolVersion, N + 1);
});

test("a device in a reconcile asks before its first reconcile request", () => {
  const rig = new Rig({ protocolVersions: [N, N + 1] });
  rig.vault.seedFile(A_MD, text(C1));
  rig.boot();
  assert.equal(rig.state.phase.kind, "cold-start");
  assert.equal(asks(rig).length, 1);
  assert.equal(rig.sent.length, 0);
  rig.input({ kind: "capabilities", capabilities: capabilities(N, null) });
  assert.equal(rig.lastSent().kind, "cold-start-begin");
  assert.equal(rig.lastSent().version, N);
});

test("in a reconcile, an unanswered request pauses it until the retry wait, then asks again", () => {
  const rig = new Rig({ protocolVersions: [N, N + 1] });
  rig.boot();
  assert.equal(rig.state.phase.kind, "cold-start");
  rig.input({ kind: "timer", purpose: "reply", effect: lastAsk(rig).id });
  assert.equal(asks(rig).length, 1, "nothing is asked before the retry wait");
  assert.equal(retryTimers(rig), 1);
  assert.equal(rig.sent.length, 0);
  rig.input({ kind: "timer", purpose: "retry" });
  assert.equal(asks(rig).length, 2);
  rig.input({ kind: "capabilities", capabilities: capabilities(N + 1, N) });
  assert.equal(rig.lastSent().kind, "cold-start-begin");
  assert.equal(rig.lastSent().version, N + 1);
});
