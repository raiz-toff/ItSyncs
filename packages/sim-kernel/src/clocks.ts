/**
 * The device wall clocks of a run (FR-008). Each device reads a wall clock only as the modification
 * times its vault reports, and the device core ignores them (machine-interface: the device core has
 * no clock in `env`). The kernel's virtual time, which orders every event of the run, is never
 * skewed: a skew changes only what a device's clock reads, so protocol correctness that holds with
 * steady clocks must hold with skewed ones.
 *
 * A fault type skews the clocks through a skew source (`FaultHooks.clock`). With no source, every
 * device clock reads the virtual time, so a run with no clock fault is unchanged.
 */
import type { NodeId } from "./network.js";

/** One source of skew on device clocks, such as the `clock-skew` fault. */
export interface ClockSkewSource {
  readonly id: string;
  /**
   * How far `device`'s clock reads from the virtual time `virtualMs`, in milliseconds. A skew that
   * falls as `virtualMs` rises makes the clock run slow, or backwards. Must be a safe integer.
   */
  skewMs(device: NodeId, virtualMs: number): number;
}

/** The skew sources of one run, which every device clock reads through. */
export class DeviceClocks {
  readonly #sources: ClockSkewSource[] = [];

  /** Adds a source. Every device clock reads through it from now on. */
  addSkew(source: ClockSkewSource): void {
    this.#sources.push(source);
  }

  /** The total skew of `device`'s clock at virtual time `virtualMs`. Zero with no source. */
  skewMs(device: NodeId, virtualMs: number): number {
    let total = 0;
    for (const source of this.#sources) {
      const skew = source.skewMs(device, virtualMs);
      if (!Number.isSafeInteger(skew)) {
        throw new RangeError(`clock skew source ${source.id} gave ${skew}, not a safe integer`);
      }
      total += skew;
    }
    return total;
  }

  /** What `device`'s clock reads at virtual time `virtualMs`. */
  readingMs(device: NodeId, virtualMs: number): number {
    return virtualMs + this.skewMs(device, virtualMs);
  }
}
