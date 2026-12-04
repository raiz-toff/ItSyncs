import {
  type DeviceId,
  type DeviceReport,
  type MaybePromise,
  type Seq,
  toSafeCount,
  toServerTimeMs,
  type VaultId,
} from "@obsidockd/protocol";
import { type ConformanceHarness, type KitReport, runKit } from "@obsidockd/protocol/testing";
import type { DeviceRecord, DeviceState, DeviceStateView } from "../../ports/index.js";

/**
 * A `DeviceStateView` over a store the kit can write to. The subject opens both vaults before the
 * kit runs, and `vault` starts with no device and no journal entry.
 */
export interface DeviceStateViewSubject {
  readonly view: DeviceStateView;
  readonly vault: VaultId;
  /** A second open vault, whose devices must never appear in `vault`'s listing. */
  readonly otherVault: VaultId;
  /** Commits the device record as the store keeps it, replacing any earlier one. */
  putDevice(record: DeviceRecord): MaybePromise<void>;
  /**
   * Commits `count` more journal entries to `vault`: the first one ever creates one file, and every
   * later one is a content-only edit of it. Returns the sequence of each entry it committed.
   */
  appendEntries(count: number): MaybePromise<readonly Seq[]>;
  /** Removes the entries retention allows (superseded content-only edits). Returns how many. */
  compact(): MaybePromise<number>;
}

const REPORT_A: DeviceReport = {
  queueLength: toSafeCount(3),
  blockedCount: toSafeCount(1),
  heldCount: toSafeCount(2),
  missingCount: toSafeCount(4),
  lastErrorCode: "network-unavailable",
  protocolVersion: toSafeCount(1),
  softwareVersion: "1.2.3",
};

const REPORT_B: DeviceReport = {
  queueLength: toSafeCount(0),
  blockedCount: toSafeCount(0),
  heldCount: toSafeCount(0),
  missingCount: toSafeCount(0),
  lastErrorCode: null,
  protocolVersion: toSafeCount(1),
  softwareVersion: "1.2.4",
};

/** A device record of the vault, with nothing recorded yet. */
export function blankDeviceRecord(deviceId: DeviceId, vaultId: VaultId): DeviceRecord {
  return {
    deviceId,
    vaultId,
    currentLineage: null,
    lastCounter: null,
    lastRequestDigest: null,
    lastDeclaredCursor: null,
    reconcileOpen: false,
    cursorAdvancedAt: null,
    lastAckAt: null,
    report: null,
    lastContactAt: null,
    lastRejection: null,
    flags: [],
  };
}

const ZERO = 0n as Seq;

/** The rules of table-h-interfaces section 12 for `DeviceStateView` (FR-105). */
export function runDeviceStateViewConformance(
  harness: ConformanceHarness<DeviceStateViewSubject>,
): Promise<KitReport> {
  const { assert } = harness;

  const one = (states: readonly DeviceState[], device: DeviceId): DeviceState => {
    const found = states.filter((state) => state.device === device);
    assert.equal(found.length, 1, `exactly one entry for ${device}`);
    return found[0] as DeviceState;
  };

  return runKit(harness, "DeviceStateView", {
    "a vault with no device lists none": async () => {
      const subject = await harness.make();
      assert.deepEqual(await subject.view.devices(subject.vault), [], "no device, no entry");
    },
    "exactly one entry per device of the vault, and none of another vault": async () => {
      const subject = await harness.make();
      const { vault, otherVault } = subject;
      await subject.putDevice(blankDeviceRecord("device-one", vault));
      await subject.putDevice(blankDeviceRecord("device-two", vault));
      await subject.putDevice(blankDeviceRecord("device-other", otherVault));
      await subject.putDevice({ ...blankDeviceRecord("device-one", vault), report: REPORT_A });
      const states = await subject.view.devices(vault);
      assert.deepEqual(
        states.map((state) => state.device).sort(),
        ["device-one", "device-two"],
        "every device of the vault once, and no other",
      );
      for (const state of states) assert.equal(state.vault, vault, "each entry names its vault");
      const other = await subject.view.devices(otherVault);
      assert.deepEqual(
        other.map((state) => state.device),
        ["device-other"],
        "the other vault lists its own device",
      );
    },
    "lag is the number of journal entries after the cursor": async () => {
      const subject = await harness.make();
      const seqs = await subject.appendEntries(4);
      assert.equal(seqs.length, 4, "the subject committed four entries");
      const head = seqs[3] as Seq;
      const middle = seqs[1] as Seq;
      await subject.putDevice({
        ...blankDeviceRecord("at-head", subject.vault),
        lastDeclaredCursor: head,
      });
      await subject.putDevice({
        ...blankDeviceRecord("in-middle", subject.vault),
        lastDeclaredCursor: middle,
      });
      await subject.putDevice({
        ...blankDeviceRecord("at-start", subject.vault),
        lastDeclaredCursor: ZERO,
      });
      const states = await subject.view.devices(subject.vault);
      assert.equal(one(states, "at-head").lag, 0, "a device at the head has no lag");
      assert.equal(one(states, "in-middle").lag, 2, "two entries follow the second");
      assert.equal(one(states, "at-start").lag, 4, "all four entries follow the start");
      assert.equal(one(states, "in-middle").cursor, middle, "the declared cursor");
    },
    "lag counts entries, never a subtraction of sequences": async () => {
      const subject = await harness.make();
      await subject.putDevice({
        ...blankDeviceRecord("device-one", subject.vault),
        lastDeclaredCursor: ZERO,
      });
      const seqs = await subject.appendEntries(5);
      const removed = await subject.compact();
      assert.ok(removed > 0, "compaction left gaps in the sequences");
      const [state] = await subject.view.devices(subject.vault);
      const head = seqs[seqs.length - 1] as Seq;
      assert.equal(state?.lag, seqs.length - removed, "the entries still retained after 0");
      assert.notEqual(`${state?.lag}`, `${head}`, "not the head minus the cursor");
    },
    "a device that declared no cursor has neither cursor nor lag": async () => {
      const subject = await harness.make();
      await subject.appendEntries(2);
      await subject.putDevice(blankDeviceRecord("device-one", subject.vault));
      const [state] = await subject.view.devices(subject.vault);
      assert.equal(state?.cursor, null, "no cursor");
      assert.equal(state?.lag, null, "no lag to report");
      assert.equal(state?.report, null, "no report yet");
      assert.equal(state?.lastContactAt, null, "never in contact");
    },
    "the last accepted report is shown whole": async () => {
      const subject = await harness.make();
      const base = blankDeviceRecord("device-one", subject.vault);
      await subject.putDevice({ ...base, report: REPORT_A });
      const [first] = await subject.view.devices(subject.vault);
      assert.deepEqual(first?.report, REPORT_A, "queue, blocked, held, missing, error, versions");
      await subject.putDevice({ ...base, report: REPORT_B });
      const [second] = await subject.view.devices(subject.vault);
      assert.deepEqual(second?.report, REPORT_B, "the later report replaces the earlier one");
    },
    "the contact time and the last rejection are the ones the server recorded": async () => {
      const subject = await harness.make();
      const contact = toServerTimeMs(1_700_000_000_000);
      await subject.putDevice({
        ...blankDeviceRecord("device-one", subject.vault),
        lastContactAt: contact,
        lastRejection: "epoch-mismatch",
      });
      const [state] = await subject.view.devices(subject.vault);
      assert.equal(state?.lastContactAt, contact, "the server's own clock, as recorded");
      assert.equal(state?.lastRejection, "epoch-mismatch", "the last rejection");
    },
    "the flags are shown as recorded": async () => {
      const subject = await harness.make();
      const base = blankDeviceRecord("device-one", subject.vault);
      await subject.putDevice({ ...base, flags: ["behind", "beyond-retention"] });
      const [flagged] = await subject.view.devices(subject.vault);
      assert.deepEqual(flagged?.flags, ["behind", "beyond-retention"], "both flags");
      await subject.putDevice({ ...base, flags: [] });
      const [cleared] = await subject.view.devices(subject.vault);
      assert.deepEqual(cleared?.flags, [], "a cleared flag is gone");
    },
    "an entry the caller changes does not change the next listing": async () => {
      const subject = await harness.make();
      await subject.putDevice({
        ...blankDeviceRecord("device-one", subject.vault),
        report: REPORT_A,
        flags: ["behind"],
      });
      const [state] = await subject.view.devices(subject.vault);
      const mutable = state as unknown as { report: { queueLength: number }; flags: string[] };
      mutable.report.queueLength = 99;
      mutable.flags.push("beyond-retention");
      const [again] = await subject.view.devices(subject.vault);
      assert.deepEqual(again?.report, REPORT_A, "the report is the store's");
      assert.deepEqual(again?.flags, ["behind"], "the flags are the store's");
    },
  });
}
