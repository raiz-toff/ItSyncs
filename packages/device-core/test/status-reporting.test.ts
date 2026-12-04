/** Status reporting (T245: FR-104, FR-107). */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DeviceEffect } from "#src/effects.js";
import { A_MD, B_MD, C2, C3, Rig, rejection, text } from "./harness.js";

type Report = Extract<DeviceEffect, { kind: "report-status" }>;

const reports = (rig: Rig, from = 0): Report[] =>
  rig.emitted.slice(from).filter((e): e is Report => e.kind === "report-status");

const last = (rig: Rig): Report => {
  const all = reports(rig);
  const report = all[all.length - 1];
  assert.ok(report !== undefined, "a status was reported");
  return report;
};

test("FR-107: syncing is reported while the start pull is outstanding, then synced once it shows the head", () => {
  const rig = Rig.synced();
  rig.boot();
  assert.equal(rig.state.awaiting?.kind, "pull");
  assert.equal(last(rig).state, "syncing");
  assert.equal(last(rig).detail.nextStep, null);
  rig.answerPulls();
  assert.equal(last(rig).state, "synced");
  assert.deepEqual(
    reports(rig).map((r) => r.state),
    ["syncing", "synced"],
    "each status once, in order",
  );
});

test("FR-107: offline is reported with the queue length, and again whenever the length changes", () => {
  const rig = Rig.synced({}, []).ready();
  rig.input({ kind: "connection-lost" });
  assert.equal(last(rig).state, "offline");
  assert.equal(last(rig).detail.queueLength, 0);
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  assert.equal(last(rig).state, "offline");
  assert.equal(last(rig).detail.queueLength, 1);
  rig.vault.userSave(B_MD, text(C3));
  rig.deliverEvents();
  assert.equal(last(rig).state, "offline");
  assert.equal(last(rig).detail.queueLength, 2);
  assert.equal(rig.sent.filter((r) => r.kind === "push").length, 0, "nothing is sent offline");
});

test("FR-107: a stop reaction reports error with a code saying what to do, and the last error code", () => {
  for (const [code, nextStep] of [
    ["version-unsupported", "update-app"],
    ["not-authorized", "pair-again"],
  ] as const) {
    const rig = Rig.synced();
    rig.boot();
    rig.input({ kind: "response", response: rejection(rig.counter(), code) });
    assert.equal(rig.state.phase.kind, "stopped");
    const report = last(rig);
    assert.equal(report.state, "error", code);
    assert.equal(report.detail.nextStep, nextStep, code);
    assert.equal(report.detail.lastErrorCode, code);
  }
});

test("FR-107: waiting on the server's owner reports error with a code saying what to do", () => {
  for (const [code, nextStep] of [
    ["device-suspended", "ask-owner-to-confirm-device"],
    ["sync-unavailable", "wait-for-owner"],
  ] as const) {
    const rig = Rig.synced();
    rig.boot();
    rig.input({ kind: "response", response: rejection(rig.counter(), code) });
    assert.equal(rig.state.phase.kind, "waiting");
    assert.equal(last(rig).state, "error", code);
    assert.equal(last(rig).detail.nextStep, nextStep, code);
  }
});

test("FR-107: every error carries a next step, and no other state does", () => {
  const rig = Rig.synced();
  rig.boot();
  rig.input({ kind: "connection-lost" });
  rig.input({ kind: "timer", purpose: "retry" });
  assert.equal(rig.state.awaiting?.kind, "pull", "the lost pull is sent again");
  rig.input({ kind: "response", response: rejection(rig.counter(), "sync-unavailable") });
  const all = reports(rig);
  assert.ok(all.some((r) => r.state === "error"));
  for (const report of all) {
    assert.equal(report.detail.nextStep !== null, report.state === "error", report.state);
  }
});

test("FR-104: the reported counts are the counts the next sequenced request carries", () => {
  const rig = Rig.synced().ready();
  rig.input({ kind: "connection-lost" });
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  const offline = last(rig).detail;
  rig.input({ kind: "app-state", state: "network-regained" });
  const carried = rig.lastSent().report;
  assert.equal(offline.queueLength, carried.queueLength);
  assert.equal(offline.blockedCount, carried.blockedCount);
  assert.equal(offline.heldCount, carried.heldCount);
  assert.equal(offline.missingCount, carried.missingCount);
  assert.equal(last(rig).state, "syncing");
});

test("a status is reported only when it changes, and never between a job's effect and its result", () => {
  const rig = Rig.synced().ready();
  const from = rig.emitted.length;
  // An ignored duplicate response and a timer that only schedules work change no status.
  rig.input({ kind: "response", response: rejection(rig.counter(), "sync-unavailable") });
  assert.deepEqual(reports(rig, from), []);
  rig.vault.userSave(A_MD, text(C2));
  rig.deliverEvents();
  const kinds = rig.emitted.slice(from).map((e) => e.kind);
  const read = kinds.indexOf("vault-read");
  const commit = kinds.indexOf("device-commit", read);
  assert.ok(read >= 0 && commit > read);
  assert.ok(
    !kinds.slice(read, commit).includes("report-status"),
    "the recording's effects follow one another",
  );
});
