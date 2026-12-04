/**
 * Where the disk stands, for the admin page (spec 007). The store's disk guard stops new content
 * below 5 % of the disk or 1 GB, whichever is more (FR-025). The page warns before that.
 */

/** The disk guard of the store. A test compares these with what the store does. */
export const GUARD_SHARE = 0.05;
export const GUARD_BYTES = 1024 ** 3;
/** The page warns while less than this many times the guard's amount is free. */
export const WARN_TIMES = 2;

export type DiskLevel = "ok" | "low" | "full";

export interface DiskFacts {
  readonly free: number;
  readonly total: number;
  /** With less free than this the server takes no new content. */
  readonly stopsAt: number;
  /** With less free than this the page warns. */
  readonly warnsAt: number;
  readonly state: DiskLevel;
}

/** `guarded` is the store's own word, and it alone decides "full". */
export function diskFacts(disk: {
  readonly free: number;
  readonly total: number;
  readonly guarded: boolean;
}): DiskFacts {
  const stopsAt = Math.max(GUARD_BYTES, Math.ceil(disk.total * GUARD_SHARE));
  const warnsAt = stopsAt * WARN_TIMES;
  const state = disk.guarded ? "full" : disk.free < warnsAt ? "low" : "ok";
  return { free: disk.free, total: disk.total, stopsAt, warnsAt, state };
}
