/**
 * Plain-file steps (machine-interface section 4.6, FR-027, FR-137, FR-141, FR-142).
 *
 * The machine applies the changes of one commit, or every pending change of a vault, one
 * `apply-plain-file` at a time and in order of `seq`, then `ordinal`, so a folder move's members
 * are applied as a group. The store does the rest of each step: a source that equals or nests
 * with a target moves to a temporary name outside the vault tree, a step behind an earlier
 * unapplied change on one of its paths returns `waiting`, a file changed on disk is overwritten
 * only when it holds one of the step's `preservedDiskHashes`, a missing file is written again
 * and its finding ended, and displaced bytes are kept aside until their hash is checked.
 *
 * A step that fails stays pending and alerts the owner. It never withholds a result (FR-027),
 * and the `plain-file-retry` timer tries it again, repeating the alert while it fails.
 */
import type { VaultPath } from "@obsidockd/protocol";
import type { PlannedServerEffect } from "./effects.js";
import type { PendingPlainChange, PlainFileResult } from "./ports/index.js";

/** Changes apply in order of `seq`, then `ordinal` (data-model 2.14). */
export function byApplyOrder(a: PendingPlainChange, b: PendingPlainChange): number {
  if (a.seq !== b.seq) return a.seq < b.seq ? -1 : 1;
  return a.ordinal - b.ordinal;
}

export interface PlainRun {
  readonly steps: readonly PendingPlainChange[];
  /** The step whose result is awaited. */
  readonly index: number;
  /** True once a step failed or waited, so the timer must retry. */
  readonly retry: boolean;
  /** Steps left unfinished at startup alert with cause `pending-at-startup` (FR-135). */
  readonly atStartup: boolean;
}

export function applyEffect(step: PendingPlainChange): PlannedServerEffect {
  return { kind: "apply-plain-file", step };
}

function pathOf(step: PendingPlainChange): VaultPath | null {
  return step.toPath ?? step.fromPath;
}

/** Starts a run over the given changes, or returns null when there is nothing to apply. */
export function startPlainRun(
  steps: readonly PendingPlainChange[],
  atStartup: boolean,
): { readonly run: PlainRun; readonly plan: readonly PlannedServerEffect[] } | null {
  const ordered = steps.filter((step) => step.state === "pending").sort(byApplyOrder);
  const first = ordered[0];
  if (first === undefined) return null;
  return { run: { steps: ordered, index: 0, retry: false, atStartup }, plan: [applyEffect(first)] };
}

export interface PlainStep {
  /** The run with its next step awaited, or null when the run is over. */
  readonly run: PlainRun | null;
  readonly plan: readonly PlannedServerEffect[];
  /** Set when the run is over: whether any step needs the retry timer. */
  readonly retry: boolean;
}

/** Takes one step's result: alert on a failure, then apply the next step. */
export function onPlainResult(run: PlainRun, result: PlainFileResult): PlainStep {
  const step = run.steps[run.index] as PendingPlainChange;
  const plan: PlannedServerEffect[] = [];
  let retry = run.retry;
  if (result.kind === "failed") {
    retry = true;
    const path = pathOf(step);
    if (path !== null) {
      const cause = run.atStartup && result.cause === "io" ? "pending-at-startup" : result.cause;
      plan.push({
        kind: "alert",
        alert: { kind: "plain-file-failure", vault: step.vaultId, path, cause },
      });
    }
  } else if (result.kind === "waiting") {
    retry = true;
  }
  const next = run.steps[run.index + 1];
  if (next === undefined) return { run: null, plan, retry };
  plan.push(applyEffect(next));
  return { run: { ...run, index: run.index + 1, retry }, plan, retry };
}

export function isPlainFileResult(value: unknown): value is PlainFileResult {
  if (typeof value !== "object" || value === null) return false;
  const result = value as { kind?: unknown; cause?: unknown };
  if (result.kind === "applied" || result.kind === "waiting") return true;
  return result.kind === "failed" && (result.cause === "io" || result.cause === "disk-changed");
}
