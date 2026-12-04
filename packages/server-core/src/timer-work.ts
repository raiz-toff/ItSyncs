/**
 * Timer work in the write lane (machine-interface sections 4.1 to 4.3, FR-012, FR-027, FR-124).
 *
 * A `timer` input is lane work like any other: it waits its turn, and nothing else in the lane
 * runs until its last effect returns. That is what keeps retention inside the compaction limits
 * as far as the machine can: a request never reads facts in the lane and then commits over a
 * compaction that ran between the two, and the store and the retention port enforce the rest of
 * FR-012 inside `run-retention` (table-h-interfaces sections 6 and 7, rule 9).
 *
 * - `retention` runs one durable `run-retention` per serving vault, in vault order, then asks for
 *   the next retention timer when an interval is configured.
 * - `plain-file-retry` applies every pending plain-file change of each serving vault again, in
 *   order. Each step that still fails alerts the owner again, so the alert repeats on every retry
 *   while a change stays pending, and a step that failed or waited asks for another retry.
 * - `device-state` is device-state evaluation (FR-106), which a later task builds.
 *
 * While the server is held, only `device-state` runs (section 4.3).
 */
import { toSafeCount, type VaultId } from "@obsidockd/protocol";
import type { PlannedServerEffect, ServerTimerPurpose } from "./effects.js";
import type { Advance } from "./pipeline.js";
import { isPlainFileResult, onPlainResult, type PlainRun, startPlainRun } from "./plain-files.js";
import type { PendingPlainChange } from "./ports/index.js";

/** The timer's retry of every pending plain-file change (FR-027). */
export interface PlainRetryJob {
  readonly job: "plain-retry";
  readonly vaults: readonly VaultId[];
  readonly index: number;
  readonly run: PlainRun | null;
  readonly retry: boolean;
}

/** Retention maintenance, one vault at a time (FR-012). */
export interface RetentionJob {
  readonly job: "retention";
  readonly vaults: readonly VaultId[];
  /** The vault whose `run-retention` result is awaited. */
  readonly index: number;
}

export type TimerJob = PlainRetryJob | RetentionJob;

/** The timer work that does something in the lane today. */
export type LaneTimerPurpose = Exclude<ServerTimerPurpose, "device-state">;

/** Only device-state evaluation runs while the server is held (section 4.3). */
export function runsWhileHeld(purpose: ServerTimerPurpose): boolean {
  return purpose === "device-state";
}

/** Asks the driver for a later `timer` input. */
export function scheduleTimer(purpose: ServerTimerPurpose, delayMs: number): PlannedServerEffect {
  return { kind: "schedule-timer", purpose, delayMs: toSafeCount(delayMs) };
}

/** Starts the work of a timer that fired, over the vaults the server is serving. */
export function beginTimerWork(
  purpose: LaneTimerPurpose,
  vaults: readonly VaultId[],
): Advance<TimerJob> {
  switch (purpose) {
    case "retention":
      return nextRetentionVault({ job: "retention", vaults: [...vaults], index: 0 });
    case "plain-file-retry":
      return nextRetryVault(
        { job: "plain-retry", vaults: [...vaults], index: 0, run: null, retry: false },
        [],
      );
    default:
      return purpose satisfies never;
  }
}

/** Takes the result of the last effect a timer job planned. A result it cannot read changes nothing. */
export function advanceTimerWork(job: TimerJob, effect: string, value: unknown): Advance<TimerJob> {
  switch (job.job) {
    case "retention":
      return advanceRetention(job, effect);
    case "plain-retry":
      return advancePlainRetry(job, effect, value);
    default:
      return job satisfies never;
  }
}

// Retention.

function nextRetentionVault(job: RetentionJob): Advance<TimerJob> {
  const vault = job.vaults[job.index];
  if (vault === undefined) return { job: null, plan: [], rearmRetention: true };
  return { job, plan: [{ kind: "run-retention", vault }] };
}

function advanceRetention(job: RetentionJob, effect: string): Advance<TimerJob> {
  if (effect !== "run-retention") return { job, plan: [] };
  return nextRetentionVault({ ...job, index: job.index + 1 });
}

// The plain-file retry.

function nextRetryVault(
  job: PlainRetryJob,
  prefix: readonly PlannedServerEffect[],
): Advance<TimerJob> {
  const vault = job.vaults[job.index];
  if (vault === undefined) {
    return { job: null, plan: prefix, retryPlainFiles: job.retry };
  }
  return { job: { ...job, run: null }, plan: [...prefix, { kind: "read-pending", vault }] };
}

function advancePlainRetry(job: PlainRetryJob, effect: string, value: unknown): Advance<TimerJob> {
  if (job.run === null) {
    if (effect !== "read-pending" || !Array.isArray(value)) return { job, plan: [] };
    const started = startPlainRun(value as PendingPlainChange[], false);
    if (started === null) return nextRetryVault({ ...job, index: job.index + 1 }, []);
    return { job: { ...job, run: started.run }, plan: started.plan };
  }
  if (effect !== "apply-plain-file" || !isPlainFileResult(value)) return { job, plan: [] };
  const step = onPlainResult(job.run, value);
  if (step.run !== null) return { job: { ...job, run: step.run }, plan: step.plan };
  return nextRetryVault(
    { ...job, index: job.index + 1, run: null, retry: job.retry || step.retry },
    step.plan,
  );
}
