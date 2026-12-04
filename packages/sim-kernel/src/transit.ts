/**
 * Where a file a group move parked at a temporary path is bound for (simulation-kernel INV-3,
 * machine-interface 5.5). A member normally arrives at its target. A member whose target is taken
 * after it left moves back to its own source: the device rewrites that arrival step's `toPath` to
 * its `fromPath`, and the step keeps the member's temporary path. Both legs of the member share one
 * temporary path, so the step to judge is the one being applied, not the first that names the path.
 */
import type { GroupMoveStep, VaultIntent, VaultPath } from "@obsidockd/protocol";

/**
 * The step a copy leaving `temporaryPath` during this application of `intent` was bound for: the
 * arrival step being applied, whether to the member's target or back to its source, or otherwise
 * the first step through that temporary path. Undefined when no step names it. The caller still
 * checks that the step's `toPath` now holds the copy's bytes, so different bytes, or none, are a
 * removal.
 */
export function transitStep(
  intent: VaultIntent,
  temporaryPath: VaultPath,
): GroupMoveStep | undefined {
  const steps = intent.steps ?? [];
  const applied = steps[intent.nextStep];
  if (applied?.state === "at-temporary" && applied.temporaryPath === temporaryPath) return applied;
  return steps.find((candidate) => candidate.temporaryPath === temporaryPath);
}
