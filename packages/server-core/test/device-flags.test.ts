import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type DeviceReport,
  type OperationId,
  type Seq,
  type ServerTimeMs,
  toSeq,
  toServerTimeMs,
  utf8Encode,
} from "@obsidockd/protocol";
import {
  BEHIND_AFTER_MS,
  deviceFlags,
  endedFlagsCleared,
  type FlagFacts,
  flagsAfterAcceptance,
} from "#src/device-state.js";
import type { DeviceFlag, DeviceRecord } from "#src/ports/index.js";
import { blankDeviceRecord } from "#src/testing/index.js";
import { Device, Harness } from "./support/harness.js";
import { createOp, REPORT, VAULT } from "./support/requests.js";

const DAY = BEHIND_AFTER_MS;
const T0 = toServerTimeMs(1_000_000);
const at = (offset: number): ServerTimeMs => toServerTimeMs(T0 + offset);
const seq = (value: number): Seq => toSeq(BigInt(value));
const QUIET: DeviceReport = { ...REPORT, queueLength: 0 };
const QUEUED: DeviceReport = { ...REPORT, queueLength: 3 };

function record(fields: Partial<DeviceRecord>): DeviceRecord {
  return { ...blankDeviceRecord("device-a", VAULT), ...fields };
}

function facts(fields: Partial<FlagFacts> = {}): FlagFacts {
  return { belowHead: false, floor: seq(0), nowMs: at(0), ...fields };
}

// The conditions (FR-106), as pure functions of the record and the server's clock.

test("FR-106: behind once the cursor is below the head and has not advanced for 24 hours", () => {
  const device = record({ lastDeclaredCursor: seq(3), cursorAdvancedAt: T0, report: QUIET });
  assert.deepEqual(deviceFlags(device, facts({ belowHead: true, nowMs: at(DAY - 1) })), []);
  assert.deepEqual(deviceFlags(device, facts({ belowHead: true, nowMs: at(DAY) })), ["behind"]);
  assert.deepEqual(
    deviceFlags(device, facts({ belowHead: false, nowMs: at(3 * DAY) })),
    [],
    "a device at the head is never behind for its cursor",
  );
});

test("FR-106: behind once a non-empty queue has had no acknowledgement for 24 hours", () => {
  const device = record({
    lastDeclaredCursor: seq(3),
    cursorAdvancedAt: at(DAY),
    lastAckAt: T0,
    report: QUEUED,
  });
  assert.deepEqual(deviceFlags(device, facts({ nowMs: at(DAY - 1) })), []);
  assert.deepEqual(deviceFlags(device, facts({ nowMs: at(DAY) })), ["behind"]);
  const empty = { ...device, report: QUIET };
  assert.deepEqual(deviceFlags(empty, facts({ nowMs: at(5 * DAY) })), [], "an empty queue");
  const fresh = { ...device, lastAckAt: at(4 * DAY) };
  assert.deepEqual(deviceFlags(fresh, facts({ nowMs: at(5 * DAY - 1) })), [], "a recent ack");
});

test("FR-106: a device never acknowledged measures its queue from its cursor's advance", () => {
  const device = record({ lastDeclaredCursor: seq(3), cursorAdvancedAt: T0, report: QUEUED });
  assert.deepEqual(deviceFlags(device, facts({ nowMs: at(DAY - 1) })), []);
  assert.deepEqual(deviceFlags(device, facts({ nowMs: at(DAY) })), ["behind"]);
  const unknown = record({ report: QUEUED });
  assert.deepEqual(
    deviceFlags(unknown, facts({ nowMs: at(100 * DAY) })),
    [],
    "with no server time to measure from, it is not flagged",
  );
});

test("FR-106: beyond retention while the declared cursor is below the floor", () => {
  const device = record({ lastDeclaredCursor: seq(4), cursorAdvancedAt: T0 });
  assert.deepEqual(deviceFlags(device, facts({ floor: seq(5) })), ["beyond-retention"]);
  assert.deepEqual(deviceFlags(device, facts({ floor: seq(4) })), [], "a cursor at the floor");
  assert.deepEqual(
    deviceFlags(record({}), facts({ floor: seq(5), belowHead: true, nowMs: at(9 * DAY) })),
    [],
    "a device with no declared cursor is neither below the head nor below the floor",
  );
});

test("FR-106: both flags at once, in their stored order", () => {
  const device = record({ lastDeclaredCursor: seq(1), cursorAdvancedAt: T0, report: QUIET });
  const now = facts({ belowHead: true, floor: seq(2), nowMs: at(DAY) });
  assert.deepEqual(deviceFlags(device, now), ["behind", "beyond-retention"]);
});

test("FR-106: clearing removes only flags whose condition ended and never adds one", () => {
  const both: DeviceFlag[] = ["behind", "beyond-retention"];
  const device = record({ lastDeclaredCursor: seq(1), cursorAdvancedAt: T0, flags: both });
  assert.deepEqual(
    endedFlagsCleared(device, facts({ belowHead: true, floor: seq(2), nowMs: at(DAY) })),
    both,
  );
  assert.deepEqual(
    endedFlagsCleared(device, facts({ belowHead: false, floor: seq(2), nowMs: at(DAY) })),
    ["beyond-retention"],
  );
  const unflagged = { ...device, flags: [] };
  assert.deepEqual(
    endedFlagsCleared(unflagged, facts({ belowHead: true, floor: seq(2), nowMs: at(DAY) })),
    [],
    "a condition that holds adds nothing outside the timer",
  );
  assert.deepEqual(flagsAfterAcceptance(device, seq(1), seq(0), at(DAY)), []);
});

// Through the machine: the `timer` input, by the server's clock.

/** A device whose reports state an empty queue, so only its cursor can make it behind. */
class QuietDevice extends Device {
  override envelope() {
    return { ...super.envelope(), report: QUIET };
  }
}

let nextOp = 1;
function freshOp(): OperationId {
  const bytes = Buffer.alloc(16, 0xcd);
  bytes.writeUInt16BE(nextOp++, 14);
  return bytes.toString("base64url") as OperationId;
}

/** B creates files, so the head moves on past A's cursor. */
function writeFiles(h: Harness, count: number): void {
  const hash = h.hold(utf8Encode("flagged"));
  const b = new QuietDevice(h, "device-b", "BQUFBQUFBQUFBQUFBQUFBQ" as never);
  b.push(
    Array.from({ length: count }, (_, i) => createOp(freshOp(), `f/${nextOp}-${i}.md`, hash, 7)),
  );
}

function deviceRecord(h: Harness, device = "device-a"): DeviceRecord {
  const found = h.store.readDeviceStates(VAULT).find((fact) => fact.device.deviceId === device);
  assert.ok(found !== undefined, `the store has ${device}`);
  return found.device;
}

function evaluate(h: Harness): void {
  h.step({ kind: "timer", purpose: "device-state" });
  h.pump();
}

function behindSetup(): { h: Harness; a: QuietDevice } {
  const h = new Harness().start();
  const a = new QuietDevice(h, "device-a", "AQEBAQEBAQEBAQEBAQEBAQ" as never);
  a.pull();
  writeFiles(h, 2);
  return { h, a };
}

test("SP-199: a cursor below the head that has not advanced for 24 hours is flagged behind", () => {
  const { h } = behindSetup();
  h.advanceClock(DAY - 1);
  evaluate(h);
  assert.deepEqual(deviceRecord(h).flags, [], "not yet 24 hours of server time");
  h.advanceClock(1);
  evaluate(h);
  assert.deepEqual(deviceRecord(h).flags, ["behind"]);
});

test("SP-200: a device flagged behind is cleared when it reports a cursor at the head", () => {
  const { h, a } = behindSetup();
  h.advanceClock(DAY);
  evaluate(h);
  assert.deepEqual(deviceRecord(h).flags, ["behind"]);
  // A pull declares the cursor A held before it, so the head is reported by the next request.
  a.pullAll();
  assert.deepEqual(deviceRecord(h).flags, ["behind"], "the cursor A declared is still below");
  a.pull();
  assert.equal(
    deviceRecord(h).lastDeclaredCursor,
    h.store.loadBoot().vaults[0]?.head,
    "A declared the head",
  );
  assert.deepEqual(deviceRecord(h).flags, [], "cleared in the commit that accepted the request");
  evaluate(h);
  assert.deepEqual(deviceRecord(h).flags, [], "and the timer does not raise it again");
});

test("SP-201: a declared cursor below the retention floor is flagged beyond retention", () => {
  const { h, a } = behindSetup();
  h.retention.proposeFloor(VAULT, seq(2));
  h.retention.runMaintenance(VAULT);
  evaluate(h);
  assert.deepEqual(deviceRecord(h).flags, ["beyond-retention"], "no 24 hours needed");
  // Its pull is rejected `cursor-expired`, and a rejection changes no flag (INV-8).
  const answer = a.send(a.pullBody());
  assert.ok(answer.kind === "rejection" && answer.code === "cursor-expired");
  assert.deepEqual(deviceRecord(h).flags, ["beyond-retention"]);
  // The condition ends when the device no longer declares that cursor, as after a cold start.
  const record = deviceRecord(h);
  const cleared = flagsAfterAcceptance(
    { ...record, lastDeclaredCursor: null },
    seq(2),
    seq(2),
    at(0),
  );
  assert.deepEqual(cleared, []);
});

test("SP-202: a non-empty queue with no acknowledgement for 24 hours is flagged behind", () => {
  const h = new Harness().start();
  const a = h.device();
  a.pull();
  assert.equal(deviceRecord(h).report?.queueLength, 1, "A reports a queued operation");
  h.advanceClock(DAY - 1);
  evaluate(h);
  assert.deepEqual(deviceRecord(h).flags, []);
  h.advanceClock(1);
  evaluate(h);
  assert.deepEqual(deviceRecord(h).flags, ["behind"], "A is at the head, but its queue is stuck");
  const hash = h.hold(utf8Encode("unstuck"));
  a.push([createOp(freshOp(), "unstuck.md", hash, 7)]);
  assert.equal(deviceRecord(h).lastAckAt, toServerTimeMs(10_000 + DAY), "acknowledged now");
  // A's own create moved the head past the cursor its push declared; it catches up first.
  a.pullAll();
  a.pull();
  evaluate(h);
  assert.deepEqual(deviceRecord(h).flags, [], "an acknowledged operation ends the condition");
});

test("FR-106: the timer evaluates every device of the vault and commits only what changed", () => {
  const { h } = behindSetup();
  h.advanceClock(DAY);
  const before = h.effects.length;
  evaluate(h);
  const commits = h.effects.slice(before).filter((effect) => effect.kind === "commit");
  assert.equal(commits.length, 2, "A and B are both behind: B declared the start when it pushed");
  for (const effect of commits) {
    assert.ok(effect.kind === "commit");
    const { transaction } = effect;
    assert.deepEqual(Object.keys(transaction).sort(), ["device", "expect", "vault"]);
    assert.deepEqual(transaction.device?.flags, ["behind"]);
  }
  const again = h.effects.length;
  evaluate(h);
  assert.equal(
    h.effects.slice(again).filter((effect) => effect.kind === "commit").length,
    0,
    "nothing changed, so nothing is committed",
  );
});

test("FR-106: flags are evaluated while the server is held", () => {
  const { h } = behindSetup();
  const boot = h.store.loadBoot();
  const head = boot.vaults[0]?.head ?? seq(0);
  const held = h.store.commit({
    vault: VAULT,
    expect: { head, files: [] },
    meta: {
      ...boot.meta,
      syncHold: { reason: "restore-suspected", startedAt: T0, evidenceEpochs: [] },
    },
  });
  assert.equal(typeof held, "object");
  h.restart();
  assert.equal(h.state.phase.kind, "held");
  h.advanceClock(DAY);
  evaluate(h);
  assert.deepEqual(deviceRecord(h).flags, ["behind"]);
  assert.equal(h.state.phase.kind, "held", "the hold is untouched");
});

test("FR-106: with an interval configured the device-state timer repeats", () => {
  const h = new Harness({ deviceStateIntervalMs: 3_600_000 }).start();
  assert.deepEqual(
    h.timers.filter((timer) => timer.purpose === "device-state"),
    [{ purpose: "device-state", delayMs: 3_600_000 }],
    "requested once when serving begins",
  );
  evaluate(h);
  assert.equal(h.timers.filter((timer) => timer.purpose === "device-state").length, 2);
  const plain = new Harness().start();
  assert.equal(plain.timers.filter((timer) => timer.purpose === "device-state").length, 0);
});
