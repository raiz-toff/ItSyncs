/**
 * The crash fault types (FR-110): `server-crash` and `device-crash`. Each is a source of random
 * crashes in the driver, drawing only from its own `fault:<id>` stream, and each crashes a node the
 * same way a scripted crash does (rule M6): the machine's state and everything in flight are gone,
 * and the doubles keep only what was flushed. The driver restarts the node from its durable state
 * after a downtime the fault drew.
 *
 * A type is asked at every crash boundary of a running node of its kind (contract section 4: an
 * input received, an effect emitted, an effect performed, a result delivered) and draws exactly one
 * value to decide, plus the downtime and, unless fixed, the fate of messages already sent when it
 * crashes the node. It draws nothing at a boundary of a node of the other kind. The heal phase ends
 * both (`EffectDriver.endRandomCrashes`), and restarts any node still down.
 */
import type { CrashContext, RandomCrash, RandomCrashes } from "../driver.js";
import { type NodeId, type OutboundFate, SERVER_NODE } from "../network.js";
import type { RandomStream } from "../rng.js";
import type { Odds } from "./network-faults.js";
import type { FaultContext, FaultId, FaultRegistration } from "./registry.js";

export interface CrashFaultOptions {
  /** The chance of a crash at each boundary of a node of this kind. Defaults to 1 in 1,000. */
  readonly odds?: Odds;
  /** The shortest time the node stays down. Defaults to 1 ms. */
  readonly minDownMs?: number;
  /** The longest time the node stays down. Defaults to 30,000 ms for the server, 120,000 for a device. */
  readonly maxDownMs?: number;
  /**
   * What happens to messages the node had already sent: always lost, always delivered, or `either`,
   * drawn evenly for each crash. Defaults to `either`.
   */
  readonly outbound?: OutboundFate | "either";
}

const DEFAULT_CRASH_ODDS: Odds = { numerator: 1, denominator: 1_000 };
const DEFAULT_MIN_DOWN_MS = 1;
const DEFAULT_SERVER_MAX_DOWN_MS = 30_000;
const DEFAULT_DEVICE_MAX_DOWN_MS = 120_000;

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

function drawOutbound(random: RandomStream, outbound: OutboundFate | "either"): OutboundFate {
  if (outbound !== "either") return outbound;
  return random.chance(1, 2) ? "deliver" : "drop";
}

/** A registration that may crash, at each boundary, a node that `covers` names. */
function crashFault(
  id: FaultId,
  covers: (node: NodeId) => boolean,
  defaultMaxDownMs: number,
  options: CrashFaultOptions,
): FaultRegistration {
  const odds = options.odds ?? DEFAULT_CRASH_ODDS;
  const minDownMs = options.minDownMs ?? DEFAULT_MIN_DOWN_MS;
  const maxDownMs = options.maxDownMs ?? defaultMaxDownMs;
  const outbound = options.outbound ?? "either";
  assertOdds(odds, id);
  assertRange(minDownMs, maxDownMs, `${id} downtime`);
  if (outbound !== "drop" && outbound !== "deliver" && outbound !== "either") {
    throw new RangeError(`${id}: outbound must be drop, deliver or either`);
  }
  return {
    id,
    install: ({ crashes, random }: FaultContext) => {
      const source: RandomCrashes = {
        id,
        decide: (context: CrashContext): RandomCrash | null => {
          if (!covers(context.node)) return null;
          if (!random.chance(odds.numerator, odds.denominator)) return null;
          return {
            downMs: random.nextInRange(minDownMs, maxDownMs),
            outbound: drawOutbound(random, outbound),
          };
        },
      };
      crashes.addRandomCrashes(source);
    },
  };
}

/** `server-crash`: the server crashes at a random step and restarts after a random downtime. */
export function serverCrashFault(options: CrashFaultOptions = {}): FaultRegistration {
  return crashFault(
    "server-crash",
    (node) => node === SERVER_NODE,
    DEFAULT_SERVER_MAX_DOWN_MS,
    options,
  );
}

/** `device-crash`: a device crashes at a random step and restarts after a random downtime. */
export function deviceCrashFault(options: CrashFaultOptions = {}): FaultRegistration {
  return crashFault(
    "device-crash",
    (node) => node !== SERVER_NODE,
    DEFAULT_DEVICE_MAX_DOWN_MS,
    options,
  );
}

/** The crash fault types with their default rates, in registration order. */
export function crashFaults(): readonly FaultRegistration[] {
  return [serverCrashFault(), deviceCrashFault()];
}
