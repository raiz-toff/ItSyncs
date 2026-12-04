/**
 * The worker pool `sim run` and `sim golden` use, and the worker entry it starts (contract
 * section 1). Each worker thread runs one seed at a time and posts back a plain summary, so a run
 * of the budget spreads over several threads while every seed stays a pure function of its
 * configuration (K1). Results come back in task order, whatever order the threads finish in.
 *
 * Per-seed time is read with `process.hrtime` before and after the run, never during it: the
 * ambient guard makes every source of real time throw while a run is active (K5).
 *
 * This file and `cli.ts` are the kernel's only files allowed to use `node:` modules (repo-checks
 * section 1).
 */
import { scheduler } from "node:timers/promises";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { ProfileNotImplementedError } from "./profiles.js";
import type { FailureFingerprint } from "./replay.js";
import { fingerprintOf } from "./replay.js";
import type {
  CoverageCounts,
  PlantedFaultId,
  ProfileId,
  RunResult,
  ScriptedSchedule,
  Violation,
} from "./run.js";
import { type RandomRunOptions, runSeedOnce, runSeedReport } from "./run-seed.js";

/** What a worker is asked to do. */
export type WorkerTask =
  | {
      /** A seed's full random run, with its twin, as `sim run` runs it. */
      readonly kind: "seed";
      readonly seed: number;
      readonly profile: ProfileId;
      readonly source: "budget" | "regression";
      readonly options?: RandomRunOptions;
      /** Profiles to treat as not built, for a test of the skip path. Empty in production. */
      readonly unavailableProfiles?: readonly string[];
      /** A planted fault to run the seed with (`sim planted`), named so it crosses the thread. */
      readonly planted?: PlantedFaultId;
    }
  | {
      /** A seed's run without its twin, for its trace digest only (`sim golden`). */
      readonly kind: "golden";
      readonly seed: number;
      readonly profile: ProfileId;
      readonly options?: RandomRunOptions;
      /** Profiles to treat as not built, for a test of the skip path. Empty in production. */
      readonly unavailableProfiles?: readonly string[];
    };

/** What a worker posts back for one task. Plain data, so it crosses the thread boundary. */
export type WorkerOutcome =
  | {
      readonly kind: "ran";
      readonly seed: number;
      readonly profile: ProfileId;
      readonly status: RunResult["status"];
      readonly violations: readonly Violation[];
      readonly unfiredScript: readonly string[];
      readonly steps: number;
      readonly traceDigest: string;
      readonly finalStateDigest: string;
      readonly coverage: CoverageCounts;
      readonly actionsApplied: number;
      readonly fingerprint: FailureFingerprint | null;
      readonly decisionLog?: ScriptedSchedule;
      /** Wall time of the run, twin included, in milliseconds. */
      readonly ms: number;
    }
  | {
      /** The seed's profile does not exist yet (`ProfileNotImplementedError`). */
      readonly kind: "skipped";
      readonly seed: number;
      readonly profile: ProfileId;
      readonly reason: string;
    }
  | {
      /** The run took longer than the pool's time limit, and its thread was ended. */
      readonly kind: "timeout";
      readonly seed: number;
      readonly profile: ProfileId;
      readonly limitMs: number;
    }
  | {
      /** The run threw, which is a kernel bug or a caller's mistake. */
      readonly kind: "error";
      readonly seed: number;
      readonly profile: ProfileId;
      readonly message: string;
    };

const { hrtime } = process;

function elapsedMs(start: bigint): number {
  return Number((hrtime.bigint() - start) / 1000n) / 1000;
}

/** Runs one task in this thread. The pool's workers call this, and so can a caller in-process. */
export function runTask(task: WorkerTask): WorkerOutcome {
  const { seed, profile } = task;
  const options = task.options ?? {};
  const start = hrtime.bigint();
  try {
    if (task.unavailableProfiles?.includes(profile) === true) {
      throw new ProfileNotImplementedError(profile);
    }
    if (task.kind === "golden") {
      const { report } = runSeedOnce({ seed, profile }, options, false, false);
      return {
        kind: "ran",
        seed,
        profile,
        status: report.result.status,
        violations: report.result.violations,
        unfiredScript: report.result.unfiredScript,
        steps: report.result.steps,
        traceDigest: report.result.traceDigest,
        finalStateDigest: report.result.finalStateDigest,
        coverage: {},
        actionsApplied: report.actionsApplied,
        fingerprint: null,
        ms: elapsedMs(start),
      };
    }
    const planted = task.planted;
    const report = runSeedReport(
      { seed, profile, ...(planted === undefined ? {} : { planted }) },
      options,
    );
    const { result } = report;
    return {
      kind: "ran",
      seed,
      profile,
      status: result.status,
      violations: result.violations,
      unfiredScript: result.unfiredScript,
      steps: result.steps,
      traceDigest: result.traceDigest,
      finalStateDigest: result.finalStateDigest,
      coverage: result.coverage,
      actionsApplied: report.actionsApplied,
      fingerprint: fingerprintOf(result, planted === undefined ? {} : { planted }),
      ...(result.decisionLog === undefined ? {} : { decisionLog: result.decisionLog }),
      ms: elapsedMs(start),
    };
  } catch (error) {
    if (error instanceof Error && error.name === "ProfileNotImplementedError") {
      return { kind: "skipped", seed, profile, reason: error.message };
    }
    const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
    return { kind: "error", seed, profile, message };
  }
}

/** Marks a thread this file started, so the module knows to serve tasks. */
const WORKER_ROLE = "itsyncs-sim-worker";

export interface PoolOptions {
  /** How many threads to start. At least 1, and never more than there are tasks. */
  readonly workers: number;
  /** Called as each task finishes, in finishing order, for progress output. */
  readonly onOutcome?: (outcome: WorkerOutcome, index: number) => void;
  /**
   * Ends a task that runs longer than this, in wall-clock milliseconds: its thread is terminated,
   * the task is reported as `timeout`, and a fresh thread takes the next task. None by default.
   */
  readonly taskTimeoutMs?: number;
}

/**
 * Runs every task on a pool of worker threads and returns the outcomes in task order. A thread
 * that dies on its own rejects the whole pool, because a lost seed would make the run count wrong.
 *
 * The time limit is the host's, never a run's: it is waited on here, in the main thread, outside
 * any run, so it cannot touch a run's determinism (K1, K5).
 */
export function runPool(
  tasks: readonly WorkerTask[],
  options: PoolOptions,
): Promise<WorkerOutcome[]> {
  const outcomes: WorkerOutcome[] = new Array(tasks.length);
  if (tasks.length === 0) return Promise.resolve(outcomes);
  const size = Math.max(1, Math.min(options.workers, tasks.length));
  const url = new URL(import.meta.url);
  return new Promise((resolve, reject) => {
    const live = new Set<Worker>();
    const retired = new Set<Worker>();
    const limits = new Map<Worker, AbortController>();
    let next = 0;
    let done = 0;
    let failed = false;
    const retire = (worker: Worker) => {
      retired.add(worker);
      live.delete(worker);
      limits.get(worker)?.abort();
      limits.delete(worker);
      void worker.terminate();
    };
    const fail = (error: Error) => {
      if (failed) return;
      failed = true;
      for (const worker of [...live]) retire(worker);
      reject(error);
    };
    const finish = (index: number, outcome: WorkerOutcome) => {
      outcomes[index] = outcome;
      options.onOutcome?.(outcome, index);
      done++;
      if (done === tasks.length) {
        for (const worker of [...live]) retire(worker);
        resolve(outcomes);
        return true;
      }
      return false;
    };
    const feed = (worker: Worker) => {
      if (next >= tasks.length) {
        retire(worker);
        return;
      }
      const index = next++;
      const task = tasks[index] as WorkerTask;
      worker.postMessage({ index, task });
      const limit = options.taskTimeoutMs;
      if (limit === undefined) return;
      const controller = new AbortController();
      limits.set(worker, controller);
      scheduler.wait(limit, { signal: controller.signal }).then(
        () => {
          if (failed || retired.has(worker) || limits.get(worker) !== controller) return;
          retire(worker);
          const ended = finish(index, {
            kind: "timeout",
            seed: task.seed,
            profile: task.profile,
            limitMs: limit,
          });
          if (!ended) feed(start());
        },
        () => {},
      );
    };
    const start = (): Worker => {
      const worker = new Worker(url, { workerData: { role: WORKER_ROLE } });
      live.add(worker);
      worker.on("message", (message: { index: number; outcome: WorkerOutcome }) => {
        if (failed || retired.has(worker)) return;
        limits.get(worker)?.abort();
        limits.delete(worker);
        if (!finish(message.index, message.outcome)) feed(worker);
      });
      worker.on("error", (error) => {
        if (!retired.has(worker)) fail(error);
      });
      worker.on("exit", (code) => {
        if (retired.has(worker) || code === 0) return;
        fail(new Error(`a simulation worker exited with code ${code}`));
      });
      return worker;
    };
    for (let i = 0; i < size; i++) feed(start());
  });
}

// The worker entry: a thread this file started serves tasks until the pool ends it.
if (!isMainThread && parentPort !== null && workerData?.role === WORKER_ROLE) {
  const port = parentPort;
  port.on("message", (message: { index: number; task: WorkerTask }) => {
    port.postMessage({ index: message.index, outcome: runTask(message.task) });
  });
}
