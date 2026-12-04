/**
 * The `clock-skew` fault type (FR-008, FR-110): device wall clocks that are years out and clocks
 * that run backwards. It skews only what each device's clock reads, which the device sees as the
 * modification times of its vault, through the `clock` hook. The kernel's virtual time, which orders
 * every event of the run, is never skewed, so the fault tests that no outcome depends on a device
 * clock (FR-008, INV-9).
 *
 * Each device's clock is drawn once, from the type's own `fault:clock-skew` stream, the first time
 * that device reads it: an offset, then whether the clock runs backwards. The offset is exactly the
 * largest ahead, exactly the largest behind, or anywhere between in whole seconds, so both
 * extremes of plus and minus 10 years come up often. A clock that runs backwards reads the offset
 * time at that first reading and falls by one millisecond for every millisecond of virtual time
 * after it. Each draw is recorded in the trace.
 */
import type { NodeId } from "../network.js";
import type { RandomStream } from "../rng.js";
import type { Odds } from "./network-faults.js";
import type { FaultContext, FaultRegistration } from "./registry.js";

/** Ten years of 365.25 days, in milliseconds. */
export const TEN_YEARS_MS = 10 * 365.25 * 24 * 60 * 60 * 1000;

export interface ClockSkewOptions {
  /**
   * The furthest a clock is set ahead or behind, in milliseconds. A whole number of seconds, at
   * least one. Defaults to 10 years.
   */
  readonly maxOffsetMs?: number;
  /** The chance that a device's clock runs backwards. Defaults to 1 in 2. */
  readonly backwardsOdds?: Odds;
}

/** How one device's clock was skewed. */
export interface DeviceClockSkew {
  /** How far the clock read from virtual time when the device first read it. */
  readonly offsetMs: number;
  readonly backwards: boolean;
  /** The virtual time of that first reading. */
  readonly sinceMs: number;
}

const DEFAULT_BACKWARDS_ODDS: Odds = { numerator: 1, denominator: 2 };
/** `nextInRange` covers at most 2^32 values, so offsets between the extremes are whole seconds. */
const MAX_OFFSET_SECONDS = 2 ** 31 - 1;

/** The skew of `clock` at virtual time `virtualMs`. */
export function skewAt(clock: DeviceClockSkew, virtualMs: number): number {
  if (!clock.backwards) return clock.offsetMs;
  // The reading is `sinceMs + offsetMs - (virtualMs - sinceMs)`, and the skew is reading minus time.
  return clock.offsetMs - 2 * (virtualMs - clock.sinceMs);
}

function drawOffset(random: RandomStream, maxOffsetMs: number): number {
  const maxSeconds = maxOffsetMs / 1000;
  switch (random.nextInRange(0, 2)) {
    case 0:
      return maxOffsetMs;
    case 1:
      return -maxOffsetMs;
    default:
      return random.nextInRange(-maxSeconds, maxSeconds) * 1000;
  }
}

/** `clock-skew`: each device's clock is set up to 10 years ahead or behind, and may run backwards. */
export function clockSkewFault(options: ClockSkewOptions = {}): FaultRegistration {
  const maxOffsetMs = options.maxOffsetMs ?? TEN_YEARS_MS;
  const odds = options.backwardsOdds ?? DEFAULT_BACKWARDS_ODDS;
  const maxSeconds = maxOffsetMs / 1000;
  if (!Number.isSafeInteger(maxSeconds) || maxSeconds < 1 || maxSeconds > MAX_OFFSET_SECONDS) {
    throw new RangeError("clock-skew: the largest offset must be a whole number of seconds");
  }
  const { numerator, denominator } = odds;
  if (!Number.isSafeInteger(denominator) || denominator < 1) {
    throw new RangeError("clock-skew: the denominator must be a positive whole number");
  }
  if (!Number.isSafeInteger(numerator) || numerator < 0 || numerator > denominator) {
    throw new RangeError(
      "clock-skew: the numerator must be a whole number from 0 to the denominator",
    );
  }
  return {
    id: "clock-skew",
    install: ({ clock, random, record }: FaultContext) => {
      const clocks = new Map<NodeId, DeviceClockSkew>();
      clock.addSkew({
        id: "clock-skew",
        skewMs: (device, virtualMs) => {
          let skew = clocks.get(device);
          if (skew === undefined) {
            const offsetMs = drawOffset(random, maxOffsetMs);
            const backwards = random.chance(numerator, denominator);
            skew = { offsetMs, backwards, sinceMs: virtualMs };
            clocks.set(device, skew);
            record("fault-clock-skew", [
              ["device", device],
              ["offset", offsetMs],
              ["backwards", backwards],
            ]);
          }
          return skewAt(skew, virtualMs);
        },
      });
    },
  };
}
