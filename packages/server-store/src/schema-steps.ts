/** Brings one database forward, a version at a time, inside the transaction that opens it. */
import type { Write } from "./database.js";

/**
 * `steps[n]` changes a database of version `n` into one of version `n + 1`. It is handed the time,
 * for a record it writes for the owner.
 */
export type SchemaSteps = Readonly<Record<number, (write: Write, nowMs: number) => void>>;

/** A moment of an update, at which a test ends the process. */
export type UpdateMoment =
  | { readonly at: "copy-started" | "copy-made"; readonly file: string }
  | { readonly at: "step-done"; readonly from: number };

export type UpdatePoint = (moment: UpdateMoment) => void;

/** The version the database carries. A file that was never prepared carries 0. */
export function versionOf(write: Pick<Write, "get">): number {
  return Number(write.get("PRAGMA user_version")?.user_version ?? 0n);
}

/** Whether a step leads on from every version between the two. */
export function stepsLead(steps: SchemaSteps, from: number, to: number): boolean {
  for (let version = from; version < to; version++) {
    if (steps[version] === undefined) return false;
  }
  return true;
}

/**
 * Runs every step from the version the database has to `to`, and writes each new version down with
 * its step. The caller's transaction holds all of it, so a stop anywhere leaves the old version whole.
 */
export function runSteps(
  write: Write,
  steps: SchemaSteps,
  to: number,
  point: UpdatePoint = () => {},
  nowMs: number = Date.now(),
): void {
  for (let version = versionOf(write); version < to; version++) {
    const step = steps[version];
    if (step === undefined) throw new RangeError(`no step leads on from version ${version}`);
    step(write, nowMs);
    write.run(`PRAGMA user_version = ${version + 1}`);
    point({ at: "step-done", from: version });
  }
}
