/**
 * The device and storage fault types (FR-110): `device-state-loss`, `device-clone`, `flush-delay`
 * and `live-connection-down`. Each draws only from its own `fault:<id>` stream, and each draws
 * nothing about an event it does not cover, so enabling one never shifts another's choices.
 *
 * - `device-state-loss` is asked at every crash boundary of a running device, as `device-crash` is.
 *   When it fires, the device crashes and its store is destroyed, as when a phone's app storage is
 *   wiped. Its vault and its identity stay. The driver restarts it after a downtime the fault drew,
 *   with nothing in its store.
 * - `device-clone` is asked at the same boundaries, but only while a spare device exists: one the run
 *   names but has never started. When it fires, the device's durable store, its vault and its
 *   identity are copied onto a spare, as when a laptop image is restored onto a second machine, and
 *   the spare starts. The device itself keeps running.
 * - `flush-delay` is asked about every durable effect it covers as it is emitted, and holds that
 *   write's flush back for a drawn time. Until the flush, the write is in no durable layer: no read
 *   sees it, a crash loses it, and its result cannot be delivered (FR-039, SP-002).
 * - `live-connection-down` is asked about every hint the server sends. When it fires, the device's
 *   live-update connection goes down for a drawn time: that hint is lost, and so is every hint to
 *   that device sent or arriving before the connection is back. Requests and responses are not
 *   affected, so the device still reaches the server through its own checks (FR-123).
 *
 * The heal phase ends all four. A device already down from a lost state still comes back when its
 * time is up, and a flush already held still completes.
 */
import { type DurableEffectKind, isDurableEffectKind } from "@obsidockd/protocol";
import type {
  CrashContext,
  FlushContext,
  RandomDeviceFault,
  RandomDeviceFaults,
} from "../driver.js";
import { type NodeId, SERVER_NODE, type WireMessage } from "../network.js";
import type { RandomStream } from "../rng.js";
import type { Odds } from "./network-faults.js";
import {
  type FaultContext,
  type FaultId,
  type FaultRegistration,
  FaultRegistryError,
} from "./registry.js";

export interface DeviceStateLossOptions {
  /** The chance of a lost state at each boundary of a running device. Defaults to 1 in 5,000. */
  readonly odds?: Odds;
  /** The shortest time the device stays down. Defaults to 1 ms. */
  readonly minDownMs?: number;
  /** The longest time the device stays down. Defaults to 120,000 ms. */
  readonly maxDownMs?: number;
}

export interface DeviceCloneOptions {
  /** The chance of a clone at each boundary of a running device. Defaults to 1 in 5,000. */
  readonly odds?: Odds;
}

/** Which nodes' writes a flush delay covers. */
export type FlushDelayNodes = "server" | "devices" | "all";

export interface FlushDelayOptions {
  /** The chance that a covered write's flush is held. Defaults to 1 in 20. */
  readonly odds?: Odds;
  /** The shortest hold. Defaults to 1 ms. */
  readonly minMs?: number;
  /** The longest hold. Defaults to 5,000 ms. */
  readonly maxMs?: number;
  /** Whose writes it covers. Defaults to `all`. */
  readonly nodes?: FlushDelayNodes;
  /** The durable effect kinds it covers. Defaults to every durable kind. */
  readonly kinds?: readonly DurableEffectKind[];
  /**
   * Narrows the covered writes further, such as to the commits that add a journal entry (SP-002).
   * It is given the effect as plain data and must draw nothing. Defaults to every covered write.
   */
  readonly where?: (context: FlushContext) => boolean;
}

export interface LiveConnectionDownOptions {
  /** The chance that a device's live-update connection goes down as a hint is sent to it. */
  readonly odds?: Odds;
  /** The shortest time it stays down. Defaults to 1,000 ms. */
  readonly minMs?: number;
  /** The longest time it stays down. Defaults to 600,000 ms, longer than FR-123's 5 minutes. */
  readonly maxMs?: number;
}

const DEFAULT_STATE_LOSS_ODDS: Odds = { numerator: 1, denominator: 5_000 };
const DEFAULT_CLONE_ODDS: Odds = { numerator: 1, denominator: 5_000 };
const DEFAULT_FLUSH_ODDS: Odds = { numerator: 1, denominator: 20 };
const DEFAULT_LIVE_DOWN_ODDS: Odds = { numerator: 1, denominator: 50 };
const DEFAULT_MIN_DOWN_MS = 1;
const DEFAULT_DEVICE_MAX_DOWN_MS = 120_000;
const DEFAULT_FLUSH_MIN_MS = 1;
const DEFAULT_FLUSH_MAX_MS = 5_000;
const DEFAULT_LIVE_MIN_MS = 1_000;
const DEFAULT_LIVE_MAX_MS = 600_000;

function assertOdds(odds: Odds, name: string): void {
  const { numerator, denominator } = odds;
  if (!Number.isSafeInteger(denominator) || denominator < 1) {
    throw new RangeError(`${name}: the denominator must be a positive whole number`);
  }
  if (!Number.isSafeInteger(numerator) || numerator < 0 || numerator > denominator) {
    throw new RangeError(`${name}: the numerator must be a whole number from 0 to the denominator`);
  }
}

function assertRange(min: number, max: number, name: string): void {
  if (!Number.isSafeInteger(min) || min < 1 || !Number.isSafeInteger(max) || max < min) {
    throw new RangeError(`${name} must be whole numbers from at least 1, in order`);
  }
}

function hits(random: RandomStream, odds: Odds): boolean {
  return random.chance(odds.numerator, odds.denominator);
}

/** The device faults act through the driver's `devices` hook, which a test's own hooks may omit. */
function addDeviceSource(id: FaultId, context: FaultContext, source: RandomDeviceFaults): void {
  if (context.devices === undefined) {
    throw new FaultRegistryError(`fault ${id} needs the devices hook`);
  }
  context.devices.addRandomDeviceFaults(source);
}

/** A device boundary. The server is never a device fault's subject. */
function isDevice(context: CrashContext): boolean {
  return context.node !== SERVER_NODE;
}

/**
 * `device-state-loss`: a device crashes at a random step and its store is destroyed. It restarts
 * after a random downtime with an empty store, and its vault and identity as they were.
 */
export function deviceStateLossFault(options: DeviceStateLossOptions = {}): FaultRegistration {
  const odds = options.odds ?? DEFAULT_STATE_LOSS_ODDS;
  const minDownMs = options.minDownMs ?? DEFAULT_MIN_DOWN_MS;
  const maxDownMs = options.maxDownMs ?? DEFAULT_DEVICE_MAX_DOWN_MS;
  assertOdds(odds, "device-state-loss");
  assertRange(minDownMs, maxDownMs, "device-state-loss downtime");
  return {
    id: "device-state-loss",
    install: (context: FaultContext) => {
      const { random } = context;
      addDeviceSource("device-state-loss", context, {
        id: "device-state-loss",
        decide: (boundary): RandomDeviceFault | null => {
          if (!isDevice(boundary) || !hits(random, odds)) return null;
          return { kind: "lose-state", downMs: random.nextInRange(minDownMs, maxDownMs) };
        },
      });
    },
  };
}

/**
 * `device-clone`: a running device's durable store, vault and identity are copied onto a spare
 * device at a random step, and the spare starts as a second instance of the same device. With more
 * than one spare, which one is drawn. With none left, it draws nothing.
 */
export function deviceCloneFault(options: DeviceCloneOptions = {}): FaultRegistration {
  const odds = options.odds ?? DEFAULT_CLONE_ODDS;
  assertOdds(odds, "device-clone");
  return {
    id: "device-clone",
    install: (context: FaultContext) => {
      const { random } = context;
      addDeviceSource("device-clone", context, {
        id: "device-clone",
        decide: (boundary, _now, spares): RandomDeviceFault | null => {
          if (!isDevice(boundary) || spares.length === 0 || !hits(random, odds)) return null;
          const index = spares.length === 1 ? 0 : random.nextInRange(0, spares.length - 1);
          return { kind: "clone", target: spares[index] as NodeId };
        },
      });
    },
  };
}

/** Whether a flush delay covers a write of this node. */
function coversNode(nodes: FlushDelayNodes, node: NodeId): boolean {
  if (nodes === "all") return true;
  return (node === SERVER_NODE) === (nodes === "server");
}

/**
 * `flush-delay`: the flush of a durable write is held back for a random time. The write becomes
 * durable, and its result can reach the machine, only when the hold ends.
 */
export function flushDelayFault(options: FlushDelayOptions = {}): FaultRegistration {
  const odds = options.odds ?? DEFAULT_FLUSH_ODDS;
  const minMs = options.minMs ?? DEFAULT_FLUSH_MIN_MS;
  const maxMs = options.maxMs ?? DEFAULT_FLUSH_MAX_MS;
  const nodes = options.nodes ?? "all";
  const kinds = new Set<string>(options.kinds ?? []);
  const where = options.where;
  assertOdds(odds, "flush-delay");
  assertRange(minMs, maxMs, "flush-delay hold");
  if (nodes !== "server" && nodes !== "devices" && nodes !== "all") {
    throw new RangeError("flush-delay: nodes must be server, devices or all");
  }
  for (const kind of kinds) {
    if (!isDurableEffectKind(kind)) {
      throw new RangeError(`flush-delay: ${kind} is not a durable effect kind`);
    }
  }
  const covers = (context: FlushContext): boolean =>
    coversNode(nodes, context.node) &&
    (kinds.size === 0 || kinds.has(context.kind)) &&
    (where === undefined || where(context));
  return {
    id: "flush-delay",
    install: ({ storage, random }: FaultContext) => {
      if (storage === undefined)
        throw new FaultRegistryError("fault flush-delay needs the storage hook");
      storage.addFlushDelays({
        id: "flush-delay",
        decide: (context) => {
          if (!covers(context) || !hits(random, odds)) return null;
          return random.nextInRange(minMs, maxMs);
        },
      });
    },
  };
}

/** The device a hint is for, or null for any other message. */
function hintTarget(message: WireMessage): NodeId | null {
  return message.channel === "hint" ? message.to : null;
}

/**
 * `live-connection-down`: a device's live-update connection drops as a hint is sent to it, and
 * stays down for a random time. Every hint to that device in that time is lost, as it is sent or as
 * it arrives. Nothing else on the wire is affected.
 */
export function liveConnectionDownFault(
  options: LiveConnectionDownOptions = {},
): FaultRegistration {
  const odds = options.odds ?? DEFAULT_LIVE_DOWN_ODDS;
  const minMs = options.minMs ?? DEFAULT_LIVE_MIN_MS;
  const maxMs = options.maxMs ?? DEFAULT_LIVE_MAX_MS;
  assertOdds(odds, "live-connection-down");
  assertRange(minMs, maxMs, "live-connection-down");
  return {
    id: "live-connection-down",
    install: ({ network, random, record }: FaultContext) => {
      /** When each dropped live-update connection comes back. */
      const downUntil = new Map<NodeId, number>();
      const isDown = (device: NodeId, now: number): boolean =>
        now < (downUntil.get(device) ?? Number.NEGATIVE_INFINITY);
      network.addRandomFaults({
        id: "live-connection-down",
        decide: (message, now) => {
          const device = hintTarget(message);
          if (device === null) return null;
          if (isDown(device, now)) return { kind: "drop" };
          if (!hits(random, odds)) return null;
          const until = now + random.nextInRange(minMs, maxMs);
          downUntil.set(device, until);
          record("fault-live-connection-down", [
            ["device", device],
            ["until", until],
          ]);
          return { kind: "drop" };
        },
        blocksArrival: (message, now) => {
          const device = hintTarget(message);
          return device !== null && isDown(device, now);
        },
      });
    },
  };
}

/** The device and storage fault types with their default rates, in registration order. */
export function deviceFaults(): readonly FaultRegistration[] {
  return [deviceStateLossFault(), deviceCloneFault(), flushDelayFault(), liveConnectionDownFault()];
}
