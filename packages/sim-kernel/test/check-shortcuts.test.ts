/**
 * The checks' shortcuts (`invariants/shortcuts.ts`) give exactly the findings of the plain
 * computation. Each one is turned off alone, and all together, on runs that include violations: the
 * planted faults that must break INV-2 and INV-7, and random seeds that failed in a survey. The
 * violations, trace and final state must be the same either way. A check given no checkpoint memo,
 * as in `ScriptedRun({ checkpointMemo: false })`, takes no shortcut at all.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CHECK_SHORTCUTS,
  type CheckShortcuts,
  shortcutOn,
  withCheckShortcuts,
} from "#src/invariants/shortcuts.js";
import { CheckpointMemo, NO_MEMO } from "#src/memo.js";
import { PLANTED_FAULTS } from "#src/planted/index.js";
import { runPlantedFault } from "#src/planted/registry.js";
import type { RunResult } from "#src/run.js";
import { runSeedReport } from "#src/run-seed.js";

const SETTINGS: readonly (readonly [string, Partial<CheckShortcuts>])[] = [
  ["the INV-7 queue index", { queueIndex: false }],
  ["the INV-7 recording index", { recordingIndex: false }],
  ["the family cache", { familyCache: false }],
  ["every shortcut", { queueIndex: false, recordingIndex: false, familyCache: false }],
];

function summary(result: RunResult) {
  return {
    status: result.status,
    violations: result.violations,
    traceDigest: result.traceDigest,
    finalStateDigest: result.finalStateDigest,
    steps: result.steps,
  };
}

/** Runs `run` with every shortcut on, then with each setting, and asserts the same results. */
function assertSameWithout(label: string, run: () => RunResult): RunResult {
  const fast = run();
  for (const [name, set] of SETTINGS) {
    const plain = withCheckShortcuts(set, run);
    assert.deepEqual(summary(plain), summary(fast), `${label}: without ${name}`);
  }
  return fast;
}

test("the check shortcuts change no finding of a planted fault, and the faults do break INV-2 and INV-7", () => {
  const found = new Set<string>();
  for (const fault of PLANTED_FAULTS) {
    const result = assertSameWithout(fault.id, () => runPlantedFault(fault));
    for (const violation of result.violations) found.add(violation.invariant);
  }
  assert.ok(found.has("INV-2"), "some planted fault broke INV-2");
  assert.ok(found.has("INV-7"), "some planted fault broke INV-7");
});

// Seeds that failed with INV-2 or INV-7 findings in the survey of 2026-11-22 (20 actions).
const SURVEYED = [
  { seed: 104, profile: "crash-heavy" },
  { seed: 790, profile: "mixed" },
  { seed: 585, profile: "crash-heavy" },
  { seed: 446, profile: "recovery" },
  { seed: 886, profile: "recovery" },
] as const;

test("the check shortcuts change no finding, trace or final state of random seeds", () => {
  for (const { seed, profile } of SURVEYED) {
    assertSameWithout(
      `${profile} seed ${seed}`,
      () => runSeedReport({ seed, profile }, { maxActions: 20 }).result,
    );
  }
});

test("a check with the checkpoint memo takes the shortcuts, and one without it computes afresh", () => {
  const names = Object.keys(CHECK_SHORTCUTS) as (keyof CheckShortcuts)[];
  const memo = new CheckpointMemo();
  for (const name of names) {
    assert.equal(shortcutOn(memo, name), true, name);
    assert.equal(shortcutOn(NO_MEMO, name), false, name);
    assert.equal(
      withCheckShortcuts({ [name]: false }, () => shortcutOn(memo, name)),
      false,
      name,
    );
  }
});
