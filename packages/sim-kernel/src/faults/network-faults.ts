/**
 * The network fault types (FR-110): `message-loss`, `message-duplicate`, `message-reorder`,
 * `message-delay` and `partition`. Each is a source of random message faults on the simulated
 * network, drawing only from its own `fault:<id>` stream, and each acts through the same message
 * faults a script can ask for, so random and scripted faults behave alike on the wire.
 *
 * Every source is asked about every message sent while it is active, and draws exactly one value to
 * decide, plus the values that shape a fault it chose. A partition draws nothing for a message its
 * partition already loses. The heal phase ends them all (`SimNetwork.restore`).
 */
import {
  type NodeId,
  type RandomMessageFaults,
  SERVER_NODE,
  type WireMessage,
} from "../network.js";
import type { RandomStream } from "../rng.js";
import type { FaultContext, FaultId, FaultRegistration } from "./registry.js";

/** A probability, `numerator` in `denominator`. */
export interface Odds {
  readonly numerator: number;
  readonly denominator: number;
}

export interface MessageLossOptions {
  /** The chance that a message is lost. Defaults to 1 in 50. */
  readonly odds?: Odds;
}

export interface MessageDuplicateOptions {
  /** The chance that a message arrives more than once. Defaults to 1 in 50. */
  readonly odds?: Odds;
  /** The most extra copies of one message. Defaults to 2. */
  readonly maxCopies?: number;
  /** The longest gap between copies. Defaults to 50 ms. */
  readonly maxGapMs?: number;
}

export interface MessageReorderOptions {
  /** The chance that a message is overtaken by the next one on its path. Defaults to 1 in 50. */
  readonly odds?: Odds;
  /** How long it is held when no later message comes. Defaults to 5,000 ms. */
  readonly maxHoldMs?: number;
}

export interface MessageDelayOptions {
  /** The chance that a message is delayed. Defaults to 1 in 20. */
  readonly odds?: Odds;
  /** The shortest extra delay. Defaults to 1 ms. */
  readonly minMs?: number;
  /** The longest extra delay. Defaults to 10,000 ms. */
  readonly maxMs?: number;
}

export interface PartitionOptions {
  /** The chance that a message's link goes down as it is sent. Defaults to 1 in 200. */
  readonly odds?: Odds;
  /** The shortest partition. Defaults to 1,000 ms. */
  readonly minMs?: number;
  /** The longest partition. Defaults to 120,000 ms. */
  readonly maxMs?: number;
}

const DEFAULT_LOSS_ODDS: Odds = { numerator: 1, denominator: 50 };
const DEFAULT_DUPLICATE_ODDS: Odds = { numerator: 1, denominator: 50 };
const DEFAULT_REORDER_ODDS: Odds = { numerator: 1, denominator: 50 };
const DEFAULT_DELAY_ODDS: Odds = { numerator: 1, denominator: 20 };
const DEFAULT_PARTITION_ODDS: Odds = { numerator: 1, denominator: 200 };
const DEFAULT_MAX_COPIES = 2;
const DEFAULT_MAX_GAP_MS = 50;
const DEFAULT_MAX_HOLD_MS = 5_000;
const DEFAULT_DELAY_MIN_MS = 1;
const DEFAULT_DELAY_MAX_MS = 10_000;
const DEFAULT_PARTITION_MIN_MS = 1_000;
const DEFAULT_PARTITION_MAX_MS = 120_000;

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

/** A registration whose source decides each message with one draw, then shapes what it chose. */
function perMessage(
  id: FaultId,
  odds: Odds,
  shape: (random: RandomStream) => ReturnType<RandomMessageFaults["decide"]>,
): FaultRegistration {
  assertOdds(odds, id);
  return {
    id,
    install: ({ network, random }: FaultContext) => {
      network.addRandomFaults({
        id,
        decide: () => (hits(random, odds) ? shape(random) : null),
      });
    },
  };
}

/** `message-loss`: a message is lost on the wire, and its sender's transport reports a failure. */
export function messageLossFault(options: MessageLossOptions = {}): FaultRegistration {
  return perMessage("message-loss", options.odds ?? DEFAULT_LOSS_ODDS, () => ({ kind: "drop" }));
}

/** `message-duplicate`: a message arrives, then one or more copies arrive after it. */
export function messageDuplicateFault(options: MessageDuplicateOptions = {}): FaultRegistration {
  const maxCopies = options.maxCopies ?? DEFAULT_MAX_COPIES;
  const maxGapMs = options.maxGapMs ?? DEFAULT_MAX_GAP_MS;
  assertRange(1, maxCopies, "message-duplicate copies");
  assertRange(1, maxGapMs, "message-duplicate gap");
  return perMessage("message-duplicate", options.odds ?? DEFAULT_DUPLICATE_ODDS, (random) => ({
    kind: "duplicate",
    copies: random.nextInRange(1, maxCopies),
    gapMs: random.nextInRange(1, maxGapMs),
  }));
}

/** `message-reorder`: a message is held back until the next one on its path has arrived. */
export function messageReorderFault(options: MessageReorderOptions = {}): FaultRegistration {
  const maxHoldMs = options.maxHoldMs ?? DEFAULT_MAX_HOLD_MS;
  assertRange(1, maxHoldMs, "message-reorder hold");
  return perMessage("message-reorder", options.odds ?? DEFAULT_REORDER_ODDS, () => ({
    kind: "reorder",
    maxHoldMs,
  }));
}

/** `message-delay`: a message arrives late, and later messages may overtake it. */
export function messageDelayFault(options: MessageDelayOptions = {}): FaultRegistration {
  const minMs = options.minMs ?? DEFAULT_DELAY_MIN_MS;
  const maxMs = options.maxMs ?? DEFAULT_DELAY_MAX_MS;
  assertRange(minMs, maxMs, "message-delay");
  return perMessage("message-delay", options.odds ?? DEFAULT_DELAY_ODDS, (random) => ({
    kind: "delay",
    byMs: random.nextInRange(minMs, maxMs),
  }));
}

/** The device at the far end of a message from the server. The network is a star. */
function deviceOf(message: WireMessage): NodeId {
  return message.from === SERVER_NODE ? message.to : message.from;
}

/**
 * `partition`: the link between one device and the server goes down for a while. Each message on a
 * link that is up may take it down as it is sent, and is then lost. While it is down, every message
 * on it in either direction is lost, both as it is sent and as it arrives, so traffic already on the
 * wire when the link went down is lost too. The link comes back when its time is up.
 */
export function partitionFault(options: PartitionOptions = {}): FaultRegistration {
  const odds = options.odds ?? DEFAULT_PARTITION_ODDS;
  const minMs = options.minMs ?? DEFAULT_PARTITION_MIN_MS;
  const maxMs = options.maxMs ?? DEFAULT_PARTITION_MAX_MS;
  assertOdds(odds, "partition");
  assertRange(minMs, maxMs, "partition");
  return {
    id: "partition",
    install: ({ network, random, record }: FaultContext) => {
      /** When each partitioned link comes back. */
      const downUntil = new Map<NodeId, number>();
      const isDown = (device: NodeId, now: number): boolean =>
        now < (downUntil.get(device) ?? Number.NEGATIVE_INFINITY);
      network.addRandomFaults({
        id: "partition",
        decide: (message, now) => {
          const device = deviceOf(message);
          if (isDown(device, now)) return { kind: "drop" };
          if (!hits(random, odds)) return null;
          const until = now + random.nextInRange(minMs, maxMs);
          downUntil.set(device, until);
          record("fault-partition", [
            ["device", device],
            ["until", until],
          ]);
          return { kind: "drop" };
        },
        blocksArrival: (message, now) => isDown(deviceOf(message), now),
      });
    },
  };
}

/** The network fault types with their default rates, in registration order. */
export function networkFaults(): readonly FaultRegistration[] {
  return [
    messageLossFault(),
    messageDuplicateFault(),
    messageReorderFault(),
    messageDelayFault(),
    partitionFault(),
  ];
}
