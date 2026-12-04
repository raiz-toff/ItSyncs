/**
 * Device state for the owner (FR-105) and the `behind` and `beyond retention` flags (FR-106).
 *
 * `createDeviceStateView` is the production `DeviceStateView` (table-h-interfaces section 12). It
 * reads the store's device records and its count of the journal entries after each device's
 * declared cursor, and reports them as they are: lag is the store's count, never a subtraction of
 * sequences (rule N4), the report is the last accepted one, and the contact time is the server's
 * own clock as the request pipeline wrote it (FR-008).
 *
 * The flags are evaluated by the server's clock alone (FR-008):
 *
 * - `behind` holds while the declared cursor is below the head and has not advanced for 24 hours
 *   (`DeviceRecord.cursorAdvancedAt`), or while the last report states a non-empty queue and no
 *   operation of the device was acknowledged for 24 hours (`DeviceRecord.lastAckAt`).
 * - `beyond-retention` holds while the declared cursor is below the retention floor.
 *
 * A device-state `timer` sets and clears the flags of every device of each vault (`DeviceStateJob`).
 * An accepted request also clears a flag whose condition it ended, so the flag clears when its
 * condition ends rather than at the next timer (`flagsAfterAcceptance`). Only the timer sets a flag.
 *
 * Readings the spec leaves open, taken so that a flag is never raised unless its condition is
 * shown to hold:
 *
 * - A device with no declared cursor (never declared, or cleared by a cold-start begin) is neither
 *   below the head nor below the floor.
 * - A device never acknowledged measures its 24 hours from the last time its cursor advanced, the
 *   latest server time it is known to have been syncing with no acknowledgement. With neither
 *   time it is not flagged for its queue.
 */
import type { DeviceId, Seq, ServerTimeMs, VaultId } from "@obsidockd/protocol";
import type { ServerMachineConfig } from "./config.js";
import type { PlannedServerEffect } from "./effects.js";
import type { Advance } from "./pipeline.js";
import type {
  BootFacts,
  DeviceFlag,
  DeviceRecord,
  DeviceState,
  DeviceStateFacts,
  DeviceStateView,
  RequestFacts,
  ServerStore,
} from "./ports/index.js";

// The view (FR-105).

/** One device as the owner sees it. Lag is the store's count of entries (rule N4). */
export function deviceStateOf(facts: DeviceStateFacts): DeviceState {
  const { device } = facts;
  return {
    device: device.deviceId,
    vault: device.vaultId,
    cursor: device.lastDeclaredCursor,
    lag: device.lastDeclaredCursor === null ? null : facts.entriesBehind,
    report: device.report === null ? null : { ...device.report },
    lastRejection: device.lastRejection,
    lastContactAt: device.lastContactAt,
    flags: FLAG_ORDER.filter((flag) => device.flags.includes(flag)),
  };
}

/** The production `DeviceStateView`, over the store (table-h-interfaces section 12). */
export function createDeviceStateView(
  store: Pick<ServerStore, "readDeviceStates">,
): DeviceStateView {
  return {
    async devices(vault: VaultId): Promise<DeviceState[]> {
      const facts = await store.readDeviceStates(vault);
      const seen = new Set<DeviceId>();
      const states: DeviceState[] = [];
      for (const fact of facts) {
        if (fact.device.vaultId !== vault || seen.has(fact.device.deviceId)) continue;
        seen.add(fact.device.deviceId);
        states.push(deviceStateOf(fact));
      }
      return states.sort((a, b) => (a.device < b.device ? -1 : a.device > b.device ? 1 : 0));
    },
  };
}

// The flags (FR-106).

/** 24 hours of server time (FR-106). */
export const BEHIND_AFTER_MS = 24 * 60 * 60 * 1000;

/** The order flags are stored in, so an unchanged set compares equal. */
const FLAG_ORDER: readonly DeviceFlag[] = ["behind", "beyond-retention"];

/** What the flags are evaluated against, besides the device record. */
export interface FlagFacts {
  /** True when the device's declared cursor is below the vault's head. */
  readonly belowHead: boolean;
  /** The vault's retention floor. */
  readonly floor: Seq;
  /** The server's clock (FR-008). */
  readonly nowMs: ServerTimeMs;
}

function lasted24Hours(since: ServerTimeMs | null, nowMs: ServerTimeMs): boolean {
  return since !== null && nowMs - since >= BEHIND_AFTER_MS;
}

/** The cursor half of `behind`: below the head and not advanced for 24 hours. */
function cursorStuck(device: DeviceRecord, facts: FlagFacts): boolean {
  return (
    device.lastDeclaredCursor !== null &&
    facts.belowHead &&
    lasted24Hours(device.cursorAdvancedAt, facts.nowMs)
  );
}

/** The queue half of `behind`: a non-empty queue and no acknowledgement for 24 hours. */
function queueStuck(device: DeviceRecord, facts: FlagFacts): boolean {
  const queued = device.report !== null && device.report.queueLength > 0;
  return queued && lasted24Hours(device.lastAckAt ?? device.cursorAdvancedAt, facts.nowMs);
}

/** Every flag whose condition holds now (FR-106), in stored order. */
export function deviceFlags(device: DeviceRecord, facts: FlagFacts): DeviceFlag[] {
  const flags: DeviceFlag[] = [];
  if (cursorStuck(device, facts) || queueStuck(device, facts)) flags.push("behind");
  const cursor = device.lastDeclaredCursor;
  if (cursor !== null && cursor < facts.floor) flags.push("beyond-retention");
  return flags;
}

/** The device's flags with every one whose condition has ended removed. It adds none. */
export function endedFlagsCleared(device: DeviceRecord, facts: FlagFacts): DeviceFlag[] {
  const holding = deviceFlags(device, facts);
  return FLAG_ORDER.filter((flag) => device.flags.includes(flag) && holding.includes(flag));
}

/** The flags a device keeps in the commit that accepts its request, given the vault's head. */
export function flagsAfterAcceptance(
  device: DeviceRecord,
  head: Seq,
  floor: Seq,
  nowMs: ServerTimeMs,
): DeviceFlag[] {
  if (device.flags.length === 0) return [];
  const cursor = device.lastDeclaredCursor;
  return endedFlagsCleared(device, { belowHead: cursor !== null && cursor < head, floor, nowMs });
}

function sameFlags(a: readonly DeviceFlag[], b: readonly DeviceFlag[]): boolean {
  return FLAG_ORDER.every((flag) => a.includes(flag) === b.includes(flag));
}

// The device-state timer (machine-interface section 2, FR-106).

/** The device-state interval, or null when none is configured. */
export function deviceStateIntervalMsOf(config: ServerMachineConfig): number | null {
  const interval = config.deviceStateIntervalMs;
  return interval !== undefined && Number.isSafeInteger(interval) && interval > 0 ? interval : null;
}

/**
 * Evaluates the flags of every device of each vault, one vault at a time, as lane work.
 *
 * ```text
 * [load-boot, while held: the vaults to evaluate]
 * per vault: read-device-states --> per device whose flags change:
 *   read-request-facts (the fresh record and the head) --> commit the record with its new flags
 * ```
 *
 * The commit changes the device record alone. A commit whose precondition failed is left for the
 * next timer, which evaluates the flags again, so nothing is lost meanwhile.
 */
export interface DeviceStateJob {
  readonly job: "device-state";
  /** Null until `load-boot` names them, while the server is held. */
  readonly vaults: readonly VaultId[] | null;
  readonly index: number;
  /** The server time the timer fired at, which every device of this run is judged by. */
  readonly nowMs: ServerTimeMs;
  /** The devices of the current vault whose flags change, still to commit. */
  readonly pending: readonly DeviceId[];
}

/** What `read-device-states` returns: the vault's device facts and its retention floor. */
export interface DeviceStatesRead {
  readonly states: readonly DeviceStateFacts[];
  readonly floor: Seq;
}

/** Starts device-state evaluation. With `vaults` null the machine is held and reads them first. */
export function beginDeviceStateWork(
  vaults: readonly VaultId[] | null,
  nowMs: ServerTimeMs,
): Advance<DeviceStateJob> {
  const job: DeviceStateJob = {
    job: "device-state",
    vaults: vaults === null ? null : [...vaults],
    index: 0,
    nowMs,
    pending: [],
  };
  if (vaults === null) return { job, plan: [{ kind: "load-boot" }] };
  return nextVault(job);
}

function nextVault(job: DeviceStateJob): Advance<DeviceStateJob> {
  const vault = job.vaults?.[job.index];
  if (vault === undefined) return { job: null, plan: [] };
  return { job: { ...job, pending: [] }, plan: [{ kind: "read-device-states", vault }] };
}

function nextDevice(job: DeviceStateJob): Advance<DeviceStateJob> {
  const [device] = job.pending;
  const vault = job.vaults?.[job.index];
  if (device === undefined || vault === undefined) {
    return nextVault({ ...job, index: job.index + 1 });
  }
  return {
    job,
    plan: [
      {
        kind: "read-request-facts",
        query: { vault, device, epochs: [], lineages: [], positions: [], coldStartId: null },
      },
    ],
  };
}

function isBootFacts(value: unknown): value is BootFacts {
  return Array.isArray((value as Partial<BootFacts> | null)?.vaults);
}

function isStatesRead(value: unknown): value is DeviceStatesRead {
  const read = value as Partial<DeviceStatesRead> | null;
  return Array.isArray(read?.states) && typeof read?.floor === "bigint";
}

function isFactsRead(value: unknown): value is { facts: RequestFacts; floor: Seq } {
  const read = value as { facts?: unknown; floor?: unknown } | null;
  return typeof read?.floor === "bigint" && typeof read.facts === "object" && read.facts !== null;
}

/** Takes the result of the last effect the job planned. A result it cannot read changes nothing. */
export function advanceDeviceStateWork(
  job: DeviceStateJob,
  effect: string,
  value: unknown,
): Advance<DeviceStateJob> {
  if (effect === "load-boot" && job.vaults === null) {
    if (!isBootFacts(value)) return { job, plan: [] };
    return nextVault({ ...job, vaults: value.vaults.map((vault) => vault.vaultId) });
  }
  if (effect === "read-device-states") {
    if (!isStatesRead(value)) return { job, plan: [] };
    const pending = value.states
      .filter(({ device, entriesBehind }) => {
        const facts = {
          belowHead: entriesBehind !== null && entriesBehind > 0,
          floor: value.floor,
          nowMs: job.nowMs,
        };
        return !sameFlags(device.flags, deviceFlags(device, facts));
      })
      .map(({ device }) => device.deviceId);
    return nextDevice({ ...job, pending });
  }
  if (effect === "read-request-facts") {
    if (!isFactsRead(value)) return { job, plan: [] };
    return commitFlags(job, value.facts, value.floor);
  }
  if (effect === "commit") return nextDevice({ ...job, pending: job.pending.slice(1) });
  return { job, plan: [] };
}

function commitFlags(
  job: DeviceStateJob,
  facts: RequestFacts,
  floor: Seq,
): Advance<DeviceStateJob> {
  const { device, vault } = facts;
  if (device === null || vault === null) {
    return nextDevice({ ...job, pending: job.pending.slice(1) });
  }
  const cursor = device.lastDeclaredCursor;
  const flags = deviceFlags(device, {
    belowHead: cursor !== null && cursor < vault.head,
    floor,
    nowMs: job.nowMs,
  });
  if (sameFlags(device.flags, flags)) return nextDevice({ ...job, pending: job.pending.slice(1) });
  const commit: PlannedServerEffect = {
    kind: "commit",
    transaction: {
      vault: vault.vaultId,
      expect: { head: vault.head, files: [] },
      device: { ...device, flags },
    },
  };
  return { job, plan: [commit] };
}
